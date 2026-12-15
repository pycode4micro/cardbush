import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemoryRuntimeHost, SessionStore, SubagentTaskStore, ToolRegistry } from '../dist/index.js';
import { AgentPeerLinks } from '../dist/agentPeerLinks.js';
import { body, fixture, address, invite, response } from './helpers/agentMailbox.mjs';

test('eight unseen preapprovals cannot deny an unrelated invitation or silently grant a channel', () => {
  const { child, call, bus } = fixture();
  const target = child('target');
  const others = Array.from({ length: 8 }, (_, i) => child('source' + i, { parentTurnId: 'source-' + i }));
  for (const source of others) assert.equal(invite(call, source, target, 'allow').status, 'preapproved');
  assert.deepEqual(bus.mailbox.requests('target', target.turnId), []);
  const applicant = child('applicant', { parentTurnId: 'other' });
  const pending = invite(call, applicant, target);
  assert.equal(pending.status, 'pending');
  assert.equal(bus.mailbox.requests('target', target.turnId).length, 1);
  assert.equal(invite(call, target, others[0], 'allow').status, 'preapproved');
  assert.throws(() => call(others[0], { ...address(target), message: 'early' }), { code: 'peer_target_unavailable' });
  assert.equal(invite(call, others[0], target).status, 'connected');
  assert.equal(call(others[0], { ...address(target), message: 'ok' }).status, 'queued');
});

test('control saturation leaves room for revocation, refusal, status and all local data', async () => {
  const { child, bus, call, peers } = fixture();
  const a = child('a'), b = child('b', { parentTurnId: 'foreign' }), c = child('c');
  const d = child('d', { parentTurnId: 'different' });
  const first = invite(call, b, a).requestId;
  const second = invite(call, d, a).requestId;
  call(a, { action: 'accept', request_id: first });
  await peers(a);
  for (let i = 1; i < 128; i++) call(a, { action: 'allow', ...address(b) });
  const queued = call(b, { ...address(a), message: 'pending' });
  assert.equal(call(a, { action: 'close', request_id: first }).status, 'expired');
  assert.equal(call(a, { action: 'reject', request_id: second }).status, 'rejected');
  assert.equal(call(b, { action: 'status', message_id: queued.messageId }).status, 'expired');
  assert.throws(() => call(b, { ...address(a), message: 'revoked' }), { code: 'peer_target_unavailable' });
  assert.deepEqual(bus.take('a'), []);
  for (let i = 0; i < 32; i++) assert.equal(call(a, { ...address(c), message: 'local' }).status, 'queued');
  assert.equal(bus.take('c').length, 32);
});

test('stored session restrictions cannot be lost when the turn omits them', async () => {
  const { child, peers, call, tool } = fixture();
  const a = child('a');
  const policies = [{ registeredAgentReadOnly: true }, { shadowReadOnly: true }, { botSourceRef: 'bot' },
    { remoteDelegation: true }, { agentThreadServiceTurn: true }, { automationRunId: 'job' },
    { toolExecutionPolicy: 'none' }, { disabledTools: ['send_message'] }, { childToolAllowlist: [] },
    { pluginCommandDisallowedTools: ['send_message'] }];
  const restricted = policies.map((sessionMetadata, i) => child('restricted' + i, {}, { sessionMetadata }));
  assert.deepEqual(await peers(a), []);
  assert.deepEqual(call(a, { action: 'list' }).items, []);
  for (const target of restricted) {
    assert.equal(tool.modelAvailable(target), false);
    assert.throws(() => call(target, { action: 'list' }), { code: 'peer_sender_unavailable' });
    assert.throws(() => call(a, { ...address(target), message: 'blocked' }), { code: 'peer_target_unavailable' });
  }
});

test('a failed wait notification after admission cannot duplicate or lose the handoff', async () => {
  const { child, send, signals, peers, bus, dispatch } = fixture();
  const a = child('a'), b = child('b');
  await peers(a);
  signals.wake = () => { throw new Error('injected failure'); };
  const first = send(a, 'b', 'handoff', 'one');
  assert.equal(first.status, 'queued');
  assert.equal(first.wakeFailed, true);
  assert.deepEqual(send(a, 'b', 'handoff', 'one'), { ...first, duplicate: true });
  assert.equal(bus.hasPending('b'), true);
  assert.deepEqual(dispatch(b).map(body).map(row => row.messageId), [first.messageId]);
  assert.equal(send(a, 'b', 'handoff', 'one').status, 'delivered');
});

test('a reentrant notification sees a committed call ID even before the first send returns', async () => {
  const { child, send, signals, peers, bus } = fixture();
  const a = child('a'); child('b');
  await peers(a);
  let nested;
  signals.wake = () => {
    signals.wake = () => {};
    nested = send(a, 'b', 'handoff', 'same');
  };
  const first = send(a, 'b', 'handoff', 'same');
  assert.deepEqual(nested, { ...first, duplicate: true });
  assert.equal(bus.take('b').length, 1);
});

test('same-ID retries, malformed controls and stale grants cannot inject data after replacement', () => {
  const { child, call, bus } = fixture();
  const a = child('a'), b = child('b', { parentTurnId: 'other' });
  const req = invite(call, a, b);
  const request_id = req.requestId;
  for (const args of [
    { action: 'accept', request_id, message: 'text' }, { action: 'status', request_id, message_id: request_id },
    { action: 'request', ...address(a), message: 'text' }, { action: 'allow', ...address(a), from: 'a' },
    { action: 'close', request_id, target: 'a' }, { action: 'list', offset: -1 },
    { action: 'send', ...address(a), message: 'x', request_id },
  ]) assert.throws(() => call(b, args));
  call(b, { action: 'accept', request_id }, 'same-id');
  assert.throws(() => call(b, { action: 'close', request_id }, 'same-id'), { code: 'peer_message_conflict' });
  const old = call(a, { ...address(b), message: 'old' }, 'replay');
  bus.end('b', b.turnId, false);
  const next = child('b', { parentTurnId: 'other', turnId: 'next' });
  const newer = invite(call, a, next);
  assert.notEqual(newer.requestId, request_id);
  assert.throws(() => call(next, { action: 'accept', request_id }), { code: 'peer_request_unknown' });
  assert.deepEqual(call(a, { ...address(b), message: 'old' }, 'replay'),
    { ...old, status: 'target_ended', duplicate: true });
  assert.throws(() => call(a, { ...address(next), message: 'old' }, 'replay'), { code: 'peer_message_conflict' });
  assert.deepEqual(bus.take('b'), []);
});

test('both parties follow the consent model in all 10,000 four-operation sequences', () => {
  const operations = ['request', 'allow', 'accept', 'reject', 'close'];
  for (let sequence = 0; sequence < 10000; sequence++) {
    const sides = ['A', 'B'].map(id => new AgentPeerLinks({ agentId: id, executionId: id + '-run' }, id));
    const consent = new Set(), requests = new Set();
    let link, terminal;
    // Independent oracle: two consents and at least one request; no revival
    // after rejection or close. Decisions are legal only for the invited peer.
    for (const digit of String(sequence).padStart(4, '0')) {
      const actor = Number(digit) % 2, other = 1 - actor;
      const op = operations[Math.floor(Number(digit) / 2)];
      const reason = 'sequence ' + sequence + ' on ' + op;
      const connected = !terminal && requests.size > 0 && consent.size === 2;
      const incoming = !terminal && !connected && requests.has(other);
      if (op === 'request' || op === 'allow') {
        const next = sides[actor].invite(op, sides[other]);
        if (link) assert.equal(next.requestId, link.requestId, reason);
        link = next;
        consent.add(actor);
        if (op === 'request') requests.add(actor);
      } else if (!link) {
        assert.throws(() => sides[actor].get('unknown'), { code: 'peer_request_unknown' }, reason);
      } else if (op === 'close') {
        sides[actor].decide(link, op);
        terminal ??= 'expired';
      } else if (incoming) {
        sides[actor].decide(link, op);
        if (op === 'reject') terminal = 'rejected';
        else consent.add(actor);
      } else {
        assert.throws(() => sides[actor].decide(link, op), { code: 'peer_decision_invalid' }, reason);
      }
      const expected = terminal ?? (!link ? undefined : !requests.size ? 'preapproved' : consent.size === 2 ? 'connected' : 'pending');
      for (const side of [0, 1]) {
        const peer = sides[1 - side].address;
        assert.equal(sides[side].find(peer)?.status, expected, reason);
        assert.deepEqual(sides[side].requests(), expected === 'pending' && requests.has(1 - side)
          ? [{ ...peer, requestId: link.requestId }] : [], reason);
      }
    }
  }
});

test('turning advance consent into an invitation reserves a slot atomically', () => {
  const { child, call, bus } = fixture();
  const target = child('target'), source = child('source', { parentTurnId: 'source' });
  const grant = invite(call, source, target, 'allow');
  const others = Array.from({ length: 8 }, (_, i) => child('third-' + i, { parentTurnId: 'private-' + i }));
  for (const other of others) invite(call, other, target);
  assert.throws(() => invite(call, source, target), { code: 'peer_mailbox_full' });
  assert.equal(call(source, { action: 'status', request_id: grant.requestId }).status, 'preapproved');
  bus.end(others[0].sessionId, others[0].turnId, false);
  const pending = invite(call, source, target);
  assert.equal(pending.requestId, grant.requestId);
  assert.equal(pending.status, 'pending');
  assert.equal(bus.mailbox.requests('target', target.turnId).filter(item => item.agentId === 'source').length, 1);
  assert.throws(() => call(source, { action: 'accept', request_id: grant.requestId }), { code: 'peer_decision_invalid' });
  assert.equal(call(target, { action: 'accept', request_id: grant.requestId }).status, 'connected');
});

test('repeated addresses, cancellation and same-content retries preserve FIFO across 100 replacements', () => {
  const { child, call, bus, dispatch } = fixture();
  const a = child('a');
  let previous;
  for (let i = 0; i < 100; i++) {
    const controller = new AbortController();
    const b = child('b', { turnId: 'replacement-' + i }, { signal: controller.signal });
    call(a, { action: 'list' });
    if (previous) {
      assert.throws(() => call(a, { ...address(previous), message: 'stale' }), { code: 'peer_target_unavailable' });
      assert.throws(() => call(a, { target: 'b', message: 'unpinned' }), { code: 'peer_target_unavailable' });
      bus.end('b', previous.turnId, true);
    }
    call(b, { action: 'list' });
    const ids = [];
    for (let j = 0; j < 4; j++) {
      const args = { ...address(a), message: 'same' };
      const result = call(b, args, 'row-' + j);
      assert.deepEqual(call(b, args, 'row-' + j), { ...result, duplicate: true });
      ids.push(result.messageId);
    }
    assert.equal(new Set(ids).size, 4);
    assert.deepEqual(dispatch(a).map(row => body(row).messageId), ids);
    bus.mailbox.progress(a.sessionId, a.turnId);
    controller.abort();
    assert.throws(() => call(a, { ...address(b), message: 'late' }), { code: 'peer_target_unavailable' });
    previous = b;
    if (i % 16 === 15) {
      // A receiver's 64-message budget lasts for its execution.
      bus.end(a.sessionId, a.turnId, false);
      Object.assign(a, child('a', { turnId: 'a-' + i }));
      previous = undefined;
    }
  }
});

test('a failing tool interleaved with peer-only traffic cannot renew the round budget', { timeout: 20000 }, async t => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'peer-loop-'));
  const registry = new ToolRegistry(), tasks = new SubagentTaskStore(), sessions = new SessionStore();
  const root = 'parent';
  sessions.ensureSession(root);
  const ready = Array.from({ length: 6 }, () => Promise.withResolvers());
  const sent = Array.from({ length: 6 }, () => Promise.withResolvers());
  const release = () => { for (const gate of [...ready, ...sent]) gate.resolve(); };
  const rounds = new Map(), statuses = [], delivered = [], errors = [];
  let receiver;
  const host = new InMemoryRuntimeHost({ dataRoot, registerDefaultWorkspaceTools: false, toolRegistry: registry,
    subagentTaskStore: tasks, sessionStore: sessions, provider: { async *stream(request) {
      const role = request.metadata.subagentName ?? 'parent';
      const round = rounds.get(role) ?? 0; rounds.set(role, round + 1);
      const last = () => JSON.parse(request.messages.findLast(message => message.role === 'tool').content);
      const invoke = args => response(request, '', [['send_message', { ...args, _display_title: 'Deliver' }]]);
      try {
        if (role === 'parent') {
          if (round === 0) yield* response(request, '', ['receiver', 'sender'].map(name => ['subagent', { name, prompt: 'Coordinate.' }]));
          else yield* response(request, 'Done.');
        } else if (role === 'receiver') {
          if (round < 6) {
            ready[round].resolve();
            await sent[round].promise;
            yield* response(request, '', [[round === 4 ? 'fixture_success' : 'fixture_error', {}]]);
          } else {
            delivered.push(...request.messages.filter(item => item.name === 'agent_peer_context').map(body).map(item => item.message));
            yield* response(request, 'Received.');
          }
        } else if (round === 0) {
          await ready[0].promise;
          yield* invoke({ action: 'list' });
        } else {
          if (round === 1) {
            const [peer] = last().items;
            receiver = { target: peer.agentId, target_execution_id: peer.executionId };
          } else {
            const result = last();
            statuses.push(result.status ?? result.runtimeError?.details?.status ?? result.runtimeError?.code);
            sent[round - 2].resolve();
          }
          if (round <= 6) {
            await ready[round - 1].promise;
            yield* invoke({ ...receiver, message: 'message-' + (round - 1) });
          } else yield* response(request, 'Sent.');
        }
      } catch (error) { errors.push(error); release(); yield* response(request, 'Failed.'); }
    } } });
  t.after(async () => {
    release();
    await host.sendCommand({ kind: 'runtime.shutdown', payload: {} });
    await rm(dataRoot, { recursive: true, force: true });
  });
  for (const name of ['fixture_error', 'fixture_success']) registry.register({
    definition: { name, description: 'Controlled tool result.', inputSchema: { type: 'object' } },
    manifest: { effect_kind: 'read_only', operation: 'fixture', risk: 'low', owner: 'fixture', dispatch_scope: 'turn', mutating: false },
    decodeInput: value => value, execute: () => {
      if (name === 'fixture_error') throw new Error('Controlled failure');
      return { success: true };
    },
  });
  const parent = { protocol: 'bush.session_turn_request.v1', requestId: 'r', sessionId: root, turnId: 'parent-turn',
    model: 'fixture', tools: registry.definitions(), permissionMode: 'all_free',
    prefixMessages: [{ role: 'system', content: 'Coordinate.' }],
    inputMessages: [{ messageId: 'user', message: { role: 'user', content: 'Delegate.' } }],
    metadata: { systemPolicy: { id: 'root', version: '1' }, environmentContext: true } };
  assert.equal((await host.runSessionTurn(parent)).payload.status, 'completed');
  const children = tasks.list(root);
  assert.equal(children.length, 2);
  await Promise.all(children.map(task => tasks.waitForCompletion(root, task.taskId, AbortSignal.timeout(10000))));
  if (errors.length) throw errors[0];
  assert.deepEqual(statuses, ['queued', 'queued', 'queued', 'queued', 'capacity_exceeded', 'queued']);
  assert.deepEqual(delivered, ['message-0', 'message-1', 'message-2', 'message-3', 'message-5']);
});
