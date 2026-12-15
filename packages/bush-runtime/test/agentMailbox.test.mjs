import test from 'node:test';
import { body, fixture, address, invite, response } from './helpers/agentMailbox.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assistantProfileSchema, PERSONAL_ASSISTANT_SESSION } from '@cardbush/bush-protocol';
import { InMemoryRuntimeHost, SessionStore, SubagentTaskStore, ToolRegistry } from '../dist/index.js';
import { modelToolDefinitions } from '../dist/mcpToolDiscovery.js';
import { PluginHookRunner } from '../dist/pluginHookRunner.js';

test('direct deliveries keep FIFO order across admission and wait boundaries, even after retry', async () => {
  const { bus, child, peers, signals, send, tool } = fixture();
  const a = child('a'), b = child('b', {}, { queued: true });
  assert.deepEqual((await peers(a)).map(peer => peer.agentName), ['b']);
  const first = send(a, 'b', 'first', 'one');
  assert.deepEqual(send(a, 'b', 'first', 'one'), { ...first, duplicate: true });
  assert.throws(() => send(a, 'b', 'changed', 'one'), { code: 'peer_message_conflict' });
  bus.begin(b);
  assert.equal(await signals.wait('b', b.turnId, [], 'any', undefined, 500), 'peer_message');
  const second = send(a, 'b', 'second', 'two');
  assert.deepEqual(bus.take('b', 'unrelated'), []);
  const received = bus.take('b', b.turnId).map(item => item.message);
  assert.deepEqual(received.map(item => body(item).messageId), [first.messageId, second.messageId]);
  assert.deepEqual(received.map(item => body(item).message), ['first', 'second']);
  assert.ok(received.every(item => item.role === 'user' && item.visibility === 'internal' && item.name === 'agent_peer_context'));
  assert.match(received[0].content, /untrusted/);
  assert.equal(send(a, 'b', 'first', 'one').duplicate, true);
  assert.deepEqual(bus.take('b'), []);
  bus.agents.update('b', b.turnId, 'waiting');
  const wait = signals.wait('b', b.turnId, [], 'any', undefined, 500);
  send(a, 'b', 'third');
  assert.equal(await wait, 'peer_message');
  assert.equal(bus.agents.get('b', b.turnId).status, 'waiting');
  assert.deepEqual(bus.take('b').map(item => body(item.message).message), ['third']);
  for (const args of [{ target: 'b', message: '  ' }, { target: 'b', message: 'x'.repeat(4001) },
    { target: 'b', message: 'fake', from: 'parent', wake: true }]) assert.throws(() => tool.decodeInput(args));
});

test('shared project, session history and metadata alone grant no direct delivery authority', async () => {
  const { bus, child, peers, send, tool } = fixture();
  const a = child('a', {}, { originMessageIds: ['u1', 'u2'] });
  child('b', {}, { originMessageIds: ['u2', 'u1'] });
  child('other-origin', {}, { originMessageIds: ['u1'] });
  child('other-parent', { parentSessionId: 'different' }, { originMessageIds: ['u1', 'u2'] });
  child('continued', { parentTurnId: 'different' }, { originMessageIds: ['u1', 'u2'] });
  child('other-turn', { parentTurnId: 'different' }, { originMessageIds: ['u3'] });
  child('team1', { teamRunId: 'run1' });
  const team2 = child('team2', { teamRunId: 'run2' });
  child('team3', { teamRunId: 'run2', parentTurnId: 'later' });
  assert.deepEqual((await peers(team2)).map(item => item.agentId), ['team3']);
  const excluded = [{ shadowMode: 'fork' }, { agentThreadServiceTurn: true }, { pluginHookEvaluation: true },
    { runtimeTask: 'internal' }, { automationRunId: 'job' }, { registeredAgentReadOnly: true }, { remoteDelegation: true },
    { disabledTools: ['send_message'] }, { childToolAllowlist: [] }, { pluginCommandDisallowedTools: ['send_message'] },
    { toolExecutionPolicy: 'none' }, { subagentUserContinuation: true }, { toolExecutionPolicy: 'web_restricted' },
    { botSourceRef: 'bot' }, { environmentContext: false }].map((meta, i) => child('blocked-' + i, meta, { originMessageIds: ['u1', 'u2'] }));
  excluded.push(child('forged', {}, { registered: false }), child('unbound', {}, { tools: [] }));
  for (const blocked of excluded) {
    assert.equal(tool.modelAvailable(blocked), false);
    assert.throws(() => send(blocked, 'a', 'attempt'), { code: 'peer_sender_unavailable' });
  }
  assert.deepEqual((await peers(a)).map(item => item.agentId), ['b', 'continued']);
  for (const target of ['a', 'parent', 'other-origin', 'other-parent', 'other-turn', 'team1', 'blocked-0', 'unknown']) {
    assert.throws(() => send(a, target, 'attempt'), { code: 'peer_target_unavailable' });
    assert.deepEqual(bus.take(target), []);
  }
});

test('siblings stay discoverable when other project sessions fill the first page', async () => {
  const { bus, child, peers } = fixture();
  const sender = child('sender');
  for (let i = 0; i < 68; i++) bus.agents.begin({ sessionId: 'other-' + i, turnId: 'turn', metadata: { projectDir: '/shared' } });
  child('receiver');
  assert.deepEqual((await peers(sender)).map(peer => peer.agentId), ['receiver']);
});

test('a stored tool contract cannot expose a mailbox outside the live child execution', () => {
  const { bus, child, registry } = fixture();
  const a = child('a');
  const visible = request => modelToolDefinitions(registry, request).some(item => item.name === 'send_message');
  assert.equal(visible(a), true);
  const saved = structuredClone(a.metadata.mcpModelToolSnapshot);
  assert.equal(visible({ ...a, tools: [] }), false);
  bus.end('a', a.turnId, false);
  assert.equal(visible(a), false);
  assert.deepEqual(a.metadata.mcpModelToolSnapshot, saved);
});

test('messages cannot jump to a later execution and closing a thread cannot wake it', async () => {
  const { bus, child, peers, send, call } = fixture();
  const a = child('a'), b = child('b');
  await peers(a);
  const first = send(a, 'b', 'old execution only');
  bus.end('b', b.turnId, false);
  assert.throws(() => send(a, 'b', 'late'), { code: 'peer_target_unavailable' });
  const controller = new AbortController();
  const next = child('b', { turnId: 'continued' }, { signal: controller.signal });
  assert.deepEqual(bus.take('b', next.turnId), []);
  assert.throws(() => send(a, 'b', 'stale'), { code: 'peer_target_unavailable' });
  bus.mailbox.end('b', b.turnId);
  await peers(a);
  assert.equal(send(a, 'b', 'old execution only').status, 'target_ended');
  assert.equal(call(a, { action: 'status', message_id: first.messageId }).status, 'target_ended');
  assert.throws(() => send(a, 'b', 'unqualified'), { code: 'peer_target_unavailable' });
  assert.throws(() => call(a, { target: 'b', target_execution_id: b.turnId, message: 'stale' }), { code: 'peer_target_unavailable' });
  call(a, { target: 'b', target_execution_id: next.turnId, message: 'fresh' });
  assert.deepEqual(bus.take('b').map(row => body(row.message).message), ['fresh']);
  controller.abort();
  assert.throws(() => send(a, 'b', 'after cancel'), { code: 'peer_target_unavailable' });
  bus.stop('a');
  assert.throws(() => send(a, 'b', 'after stop'), { code: 'peer_sender_unavailable' });
  bus.close();
});

test('mailbox pressure rejects overflow without evicting a message or blocking approvals', async () => {
  const { bus, child, peers, send } = fixture();
  const a = child('a'), b = child('b'), c = child('c');
  await peers(a); await peers(c);
  for (let i = 0; i < 2; i++) send(a, 'b', 'x'.repeat(4000), 'long-' + i);
  assert.throws(() => send(a, 'b', 'z'.repeat(4000)), { code: 'peer_mailbox_full', details: { status: 'capacity_exceeded' } });
  send(c, 'b', 'x'.repeat(4000));
  assert.throws(() => send(a, 'b', 'y'.repeat(4000)), { code: 'peer_mailbox_full' });
  assert.equal(bus.notify('b', { key: 'approval', content: 'check' }, true), true);
  const items = bus.take('b');
  assert.equal(items.filter(item => item.message.name === 'child_interaction').length, 1);
  assert.equal(items.filter(item => item.message.name === 'agent_peer_context').length, 3);
  bus.mailbox.dispatched('b', b.turnId, items.map(row => row.message));
  for (let i = 2; i < 32; i++) send(a, 'b', String(i));
  assert.throws(() => send(a, 'b', 'over pair budget'), { code: 'peer_mailbox_full' });
  for (let i = 1; i < 32; i++) send(c, 'b', String(i));
  const d = child('d'); await peers(d);
  assert.throws(() => send(d, 'b', 'over execution budget'), { code: 'peer_mailbox_full' });
  assert.equal(bus.take('b').length, 61);
});

test('ordinary continuations retain only the originating assignment; unowned metadata cannot join', async () => {
  const { bus, child, peers } = fixture();
  const a = child('a'), b = child('b');
  bus.end('b', b.turnId, false);
  child('b', { turnId: 'resumed', parentTurnId: 'new' }, { resumedFromTaskId: b.metadata.subagentTaskId });
  child('other', { parentTurnId: 'new', assignmentId: 'assignment' }, { resumedFromTaskId: b.metadata.subagentTaskId });
  assert.deepEqual((await peers(a)).map(fact => fact.agentId), ['b']);
});

test('cross-project invitation carries only addresses, cannot wake, and requires a recipient decision', async () => {
  const { bus, child, call, dispatch, env } = fixture();
  const a = child('a', { projectDir: '/private-project' });
  const b = child('b', { parentSessionId: 'other', teamRunId: 'team', projectDir: '/other' });
  const outsider = child('c');
  child('remote', { remoteDelegation: true });
  child('reader', { registeredAgentReadOnly: true });
  const list = call(b, { action: 'list' });
  assert.deepEqual(list.items.map(row => row.agentId), ['a', 'c']);
  assert.ok(!JSON.stringify(list).includes('private-project'));
  assert.throws(() => call(a, { action: 'request', ...address(b), message: 'injected' }));
  assert.throws(() => call(a, { action: 'request', ...address(b) }), { code: 'peer_target_unavailable' });
  const request = invite(call, a, b);
  const request_id = request.requestId;
  assert.equal(request.status, 'pending');
  assert.equal(invite(call, a, b).requestId, request_id);
  assert.equal(bus.hasPending('b'), false);
  assert.deepEqual(bus.take('b'), []);
  const snapshot = await env.snapshot(b, undefined, true);
  assert.deepEqual(snapshot.sections.agents.requests, [{ agentId: 'a', executionId: a.turnId, requestId: request_id }]);
  assert.ok(!JSON.stringify(snapshot).includes('private-project'));
  assert.equal((await env.snapshot(b)).sections.agents.requests, undefined);
  assert.throws(() => call(a, { action: 'accept', request_id }), { code: 'peer_decision_invalid' });
  assert.throws(() => call(outsider, { action: 'accept', request_id }), { code: 'peer_request_unknown' });
  assert.throws(() => call(a, { ...address(b), message: 'early' }), { code: 'peer_target_unavailable' });
  assert.equal(call(b, { action: 'accept', request_id }, 'approval').status, 'connected');
  assert.equal(call(b, { action: 'accept', request_id }, 'approval').duplicate, true);
  assert.equal(call(a, { action: 'status', request_id }).status, 'connected');
  assert.equal((await env.snapshot(b, undefined, true)).sections.agents.requests, undefined);
  assert.throws(() => call(a, { target: 'b', message: 'no execution' }), { code: 'peer_target_unavailable' });
  for (const [from, to] of [[a, b], [b, a]]) {
    call(from, { ...address(to), message: 'one' });
    call(from, { ...address(to), message: 'one' });
    assert.deepEqual(dispatch(to).map(item => body(item).message), ['one', 'one']);
  }
  const queued = call(a, { ...address(b), message: 'withdrawn' });
  assert.equal(call(b, { action: 'close', request_id }).status, 'expired');
  assert.equal(call(a, { action: 'status', message_id: queued.messageId }).status, 'expired');
  assert.deepEqual(bus.take('b'), []);
  assert.throws(() => call(b, { ...address(a), message: 'closed' }), { code: 'peer_target_unavailable' });
});

test('rejection, preapproval and termination bind both exact executions and cannot grant other peers', () => {
  const { child, call, bus } = fixture();
  const a = child('a'), b = child('b', { teamRunId: 't' }), c = child('c');
  const request_id = invite(call, a, b).requestId;
  assert.equal(call(b, { action: 'reject', request_id }).status, 'rejected');
  assert.equal(invite(call, a, b).status, 'rejected');
  assert.equal(call(a, { action: 'status', request_id }).status, 'rejected');
  assert.throws(() => call(b, { action: 'accept', request_id }), { code: 'peer_decision_invalid' });
  const allow = invite(call, b, c, 'allow');
  assert.equal(allow.status, 'preapproved');
  assert.throws(() => call(b, { ...address(c), message: 'early' }), { code: 'peer_target_unavailable' });
  assert.equal(invite(call, c, b).status, 'connected');
  assert.throws(() => call(a, { ...address(b), message: 'not granted' }), { code: 'peer_target_unavailable' });
  const queued = call(c, { ...address(b), message: 'pending' });
  bus.stop('b');
  assert.equal(call(c, { action: 'status', message_id: queued.messageId }).status, 'target_ended');
  assert.equal(call(c, { action: 'status', request_id: allow.requestId }).status, 'target_ended');
  const next = child('b', { turnId: 'replacement', teamRunId: 't' });
  call(c, { action: 'list' });
  for (const target of [b, next]) assert.throws(() => call(c, { ...address(target), message: 'late' }), { code: 'peer_target_unavailable' });
  assert.equal(invite(call, c, next).status, 'pending');
});

test('status follows actual model input, not drain, history replay, failure before dispatch or a new execution', async () => {
  const { bus, child, call, send, peers } = fixture();
  const a = child('a'), b = child('b'); await peers(a);
  const sent = send(a, 'b', 'first\nline', 'same');
  const status = () => call(a, { action: 'status', message_id: sent.messageId }).status;
  const [first] = bus.take('b');
  assert.equal(status(), 'queued');
  bus.mailbox.dispatched('b', 'wrong', [first.message]);
  bus.mailbox.dispatched('b', b.turnId, [{ ...first.message, name: 'other' }]);
  assert.equal(status(), 'queued');
  bus.mailbox.dispatched('b', b.turnId, [first.message]);
  assert.equal(status(), 'delivered');
  assert.equal(send(a, 'b', 'first\nline', 'same').status, 'delivered');
  assert.throws(() => call(b, { action: 'status', message_id: sent.messageId }), { code: 'peer_message_unknown' });
  const dropped = send(a, 'b', 'never dispatched');
  bus.take('b');
  bus.end('b', b.turnId, false);
  assert.equal(call(a, { action: 'status', message_id: dropped.messageId }).status, 'target_ended');
  assert.equal(status(), 'delivered');
});

test('outside senders cannot crowd the first page, consume local handoff space or exhaust local totals', async () => {
  const { child, call, send, peers, bus, dispatch } = fixture();
  const b = child('b');
  const others = Array.from({ length: 68 }, (_, i) => child('x' + i, { parentTurnId: 'other-' + i }));
  const c = child('c'); await peers(c);
  assert.deepEqual((await peers(b)).map(item => item.agentId), ['c']);
  const first = call(b, { action: 'list' });
  assert.equal(first.items[0].agentId, 'c');
  assert.equal(call(b, { action: 'list', offset: first.nextOffset }).items.length, 5);
  for (const other of others.slice(0, 2)) {
    const request_id = invite(call, other, b).requestId;
    call(b, { action: 'accept', request_id });
  }
  const outside = (i, text) => call(others[i], { ...address(b), message: text });
  outside(0, 'x'.repeat(4000));
  assert.throws(() => outside(1, 'x'.repeat(4000)), { code: 'peer_mailbox_full' });
  send(c, 'b', 'y'.repeat(4000));
  assert.deepEqual(dispatch(b).map(item => body(item).from), ['x0', 'c']);
  for (let i = 1; i < 16; i++) outside(i % 2, 'message ' + i);
  assert.throws(() => outside(1, 'over foreign total'), { code: 'peer_mailbox_full' });
  send(c, 'b', 'still available');
  assert.equal(body(bus.take('b').at(-1).message).message, 'still available');
});

test('outside-only continuations reserve local progress even between drain and dispatch', async () => {
  const { child, call, send, peers, bus, dispatch } = fixture();
  const a = child('a'), b = child('b'), foreign = child('outside', { parentTurnId: 'other' });
  await peers(a);
  call(b, { action: 'accept', request_id: invite(call, foreign, b).requestId });
  const post = () => call(foreign, { ...address(b), message: 'outside' });
  post(); dispatch(b);
  post();
  const staged = bus.take('b').map(row => row.message);
  assert.throws(post, { code: 'peer_mailbox_full' });
  bus.mailbox.dispatched('b', b.turnId, staged);
  assert.throws(post, { code: 'peer_mailbox_full' });
  send(a, 'b', 'still live');
  assert.equal(body(dispatch(b)[0]).message, 'still live');
  bus.mailbox.progress('b', b.turnId);
  assert.equal(post().status, 'queued');
});

test('invitation pressure is separate from outgoing contact, delivery and other assignments', async () => {
  const { child, call, bus, env, peers, send } = fixture();
  const target = child('target'), local = child('local');
  const foreign = Array.from({ length: 3 }, (_, i) => child('foreign' + i, { parentTurnId: 'foreign' }));
  invite(call, foreign[0], target); invite(call, foreign[1], target);
  assert.throws(() => invite(call, foreign[2], target), { code: 'peer_mailbox_full' });
  for (let i = 0; i < 6; i++) invite(call, child('outsider' + i, { parentTurnId: 'other-' + i }), target);
  const spare = child('spare', { parentTurnId: 'other' });
  assert.throws(() => invite(call, spare, target), { code: 'peer_mailbox_full' });
  assert.equal(invite(call, target, spare).status, 'pending');
  assert.equal((await env.snapshot(target, undefined, true)).sections.agents.requests.length, 8);
  bus.end('foreign0', foreign[0].turnId, false);
  assert.equal(invite(call, foreign[2], target).status, 'pending');
  await peers(local);
  assert.equal(send(local, 'target', 'local').status, 'queued');
  assert.equal(bus.take('target').length, 1);
});

test('message-only ping-pong has bounded model continuations, independent progress releases the guard', async () => {
  const { child, send, peers, bus, dispatch } = fixture();
  const a = child('a'), b = child('b');
  await peers(a); await peers(b);
  for (let i = 0; i < 4; i++) {
    for (const [from, to] of [[a, b], [b, a]]) {
      for (let k = 0; k < 2; k++) send(from, to.sessionId, 'same text', i + '-' + k);
      const batch = dispatch(to);
      assert.equal(batch.length, 2);
      bus.mailbox.dispatched(to.sessionId, to.turnId, batch);
    }
  }
  assert.throws(() => send(a, 'b', 'more'), { code: 'peer_mailbox_full' });
  assert.throws(() => send(b, 'a', 'more'), { code: 'peer_mailbox_full' });
  bus.mailbox.progress('b', b.turnId);
  assert.equal(send(a, 'b', 'after progress').status, 'queued');
  assert.equal(dispatch(b).length, 1);
});

test('assignment-wide admission survives sender rotation and is released after its final execution', async () => {
  const { child, peers, send, bus } = fixture();
  const anchor = child('anchor');
  for (let i = 0; i < 8; i++) {
    const a = child('a' + i), b = child('b' + i); await peers(a);
    for (let k = 0; k < 32; k++) send(a, b.sessionId, 'x', 'send-' + k);
    bus.end(a.sessionId, a.turnId, false); bus.end(b.sessionId, b.turnId, false);
  }
  const fresh = child('fresh'); await peers(fresh);
  assert.throws(() => send(fresh, 'anchor', 'too many'), { code: 'peer_mailbox_full' });
  bus.end('anchor', anchor.turnId, false); bus.end('fresh', fresh.turnId, false);
  const next = child('next'); child('other'); await peers(next);
  assert.equal(send(next, 'other', 'new lease').status, 'queued');
});

for (const scenario of ['chat', 'Assistant', 'SubagentStop', 'receipt']) test(`${scenario} siblings exchange ordered text without a room or a read call`,
  { timeout: 15000 }, async t => {
    const assistant = scenario === 'Assistant', duringStop = scenario === 'SubagentStop';
    const dataRoot = await mkdtemp(join(tmpdir(), 'cardbush-mail-'));
    const registry = new ToolRegistry(), tasks = new SubagentTaskStore(), sessions = new SessionStore();
    const root = assistant ? PERSONAL_ASSISTANT_SESSION : 'chat';
    sessions.ensureSession(root);
    const receiving = Promise.withResolvers(), sent = Promise.withResolvers(), dispatched = Promise.withResolvers(), calls = [], failures = [];
    if (duringStop) {
      // Deliver after the normal final-response drain, while finalization is still interruptible.
      const run = PluginHookRunner.prototype.run;
      t.mock.method(PluginHookRunner.prototype, 'run', async function (hooks, event, context, observe) {
        if (event === 'SubagentStop' && context.lastAssistantMessage === 'First pass.') {
          receiving.resolve();
          await sent.promise;
        }
        return run.call(this, hooks, event, context, observe);
      });
    }
    const rounds = new Map();
    const host = new InMemoryRuntimeHost({ dataRoot, registerDefaultWorkspaceTools: false, toolRegistry: registry,
      subagentTaskStore: tasks, sessionStore: sessions, provider: { async *stream(request) {
        const child = request.metadata.agentRole === 'child', name = child ? request.metadata.subagentName : 'parent';
        const round = (rounds.get(name) ?? 0) + 1; rounds.set(name, round);
        const canSend = request.tools.some(tool => tool.name === 'send_message');
        const direct = request.messages.filter(item => item.name === 'agent_peer_context' && item.content.includes('sibling_message'));
        try {
          assert.equal(canSend, child);
          if (name !== 'receiver') assert.deepEqual(direct, []);
          if (!child) {
            if (round === 1) yield* response(request, '', ['receiver', 'sender'].map(role =>
              ['subagent', { prompt: 'Coordinate the handoff.', name: role, ...(role === 'sender'
                ? { mode: 'clean', system_prompt: 'Publish a test handoff.' } : {}) }]));
            else yield* response(request, 'Dispatched.');
          } else if (name === 'receiver') {
            if (round === 1) {
              if (!duringStop) {
                receiving.resolve();
                await sent.promise;
              }
              yield* response(request, 'First pass.');
            } else {
              assert.equal(round, 2);
              assert.deepEqual(direct.map(item => body(item).message), ['field one', 'field two']);
              assert.ok(direct.every(item => item.visibility === 'internal' && item.role === 'user'));
              dispatched.resolve();
              yield* response(request, 'Handoff received.');
            }
          } else if (round === 1) {
            await receiving.promise;
            yield* response(request, '', [['fixture_checkpoint', {}]]);
          } else if (round === 2) {
            const agents = request.messages.filter(item => item.name === 'runtime_environment')
              .map(item => JSON.parse(item.content).sections.agents).filter(Boolean).at(-1);
            assert.equal(agents.self.executionId, request.turnId);
            const peers = agents.items.filter(peer => peer.canMessage);
            assert.deepEqual(peers.map(peer => peer.agentName), ['receiver']);
            yield* response(request, '', ['field one', 'field two'].map(message =>
              ['send_message', { target: peers[0].agentId, message, _display_title: 'Share contract' }]));
          } else {
            const receipts = request.messages.filter(item => item.role === 'tool').slice(round === 3 ? -2 : -1);
            calls.push(...receipts.map(item => JSON.parse(item.content).status));
            sent.resolve();
            if (scenario === 'receipt' && round === 3) {
              await dispatched.promise;
              yield* response(request, '', [['send_message', { action: 'status',
                message_id: JSON.parse(receipts[0].content).messageId, _display_title: 'Check delivery' }]]);
            } else yield* response(request, 'Handoff sent.');
          }
        } catch (error) {
          failures.push(error); sent.resolve(); receiving.resolve(); dispatched.resolve();
          yield* response(request, 'Fixture failed.');
        }
      } } });
    registry.register({ definition: { name: 'fixture_checkpoint', description: 'Synchronize test inputs.', inputSchema: { type: 'object' } },
      manifest: { effect_kind: 'read_only', operation: 'fixture', risk: 'low', owner: 'fixture', dispatch_scope: 'turn', mutating: false },
      decodeInput: value => value, execute: () => ({ ready: true }) });
    t.after(async () => {
      receiving.resolve(); sent.resolve(); dispatched.resolve();
      await host.sendCommand({ kind: 'runtime.shutdown', payload: {} });
      await rm(dataRoot, { recursive: true, force: true });
    });
    const entry = { messageId: 'user', message: { role: 'user', content: 'Coordinate.' } };
    const parent = { protocol: 'bush.session_turn_request.v1', requestId: 'r', sessionId: root, turnId: 'parent-turn',
      model: 'fixture', tools: registry.definitions(), permissionMode: 'all_free',
      prefixMessages: [{ role: 'system', content: 'Coordinate the assignment.' }], inputMessages: [entry],
      metadata: { systemPolicy: { id: 'root', version: '1' }, environmentContext: true, individuation: { habits: false, predictions: false } } };
    if (assistant) await host.sendCommand({ kind: 'runtime.assistant_conversation', payload: {
      action: 'turn', sessionId: root, parent, profile: assistantProfileSchema.parse({}),
      entry: { id: entry.messageId, ...entry.message, source: 'text', visibility: 'conversation', createdAt: new Date().toISOString() } } });
    else assert.equal((await host.runSessionTurn(parent)).payload.status, 'completed');
    await sent.promise;
    const children = tasks.list(root);
    if (failures.length) throw failures[0];
    assert.equal(children.length, 2);
    await Promise.all(children.map(task => tasks.waitForCompletion(root, task.taskId, AbortSignal.timeout(8000))));
    if (failures.length) throw failures[0];
    assert.deepEqual(calls, scenario === 'receipt' ? ['queued', 'queued', 'delivered'] : ['queued', 'queued']);
    assert.equal(rounds.get('receiver'), 2);
    assert.equal(rounds.get('sender'), scenario === 'receipt' ? 4 : 3);
    assert.deepEqual(tasks.list(root).map(task => task.finalResponse).sort(), ['Handoff received.', 'Handoff sent.']);
    const receiver = tasks.list(root).find(task => task.agentName === 'receiver');
    const history = sessions.snapshot(receiver.childSessionId).turns[0].messages;
    assert.deepEqual(history.filter(row => row.message.name === 'agent_peer_context').map(row => body(row.message).message), ['field one', 'field two']);
  });

test('two independent Runtime parents negotiate an invitation and exchange both ways at model boundaries',
  { timeout: 15000 }, async t => {
    const dataRoot = await mkdtemp(join(tmpdir(), 'cardbush-peer-pair-'));
    const registry = new ToolRegistry(), tasks = new SubagentTaskStore(), sessions = new SessionStore();
    const a = 'parent-A', b = 'parent-B', rounds = new Map(), failures = [];
    const [ready, invited, accepted, sent, replied] = Array.from({ length: 5 }, () => Promise.withResolvers());
    const release = () => { for (const gate of [ready, invited, accepted, sent, replied]) gate.resolve(); };
    let target, origin, invitation, messageId;
    const host = new InMemoryRuntimeHost({ dataRoot, registerDefaultWorkspaceTools: false, toolRegistry: registry,
      subagentTaskStore: tasks, sessionStore: sessions, provider: { async *stream(request) {
        const round = (rounds.get(request.sessionId) ?? 0) + 1;
        rounds.set(request.sessionId, round);
        const tool = args => response(request, '', [['send_message', { ...args, _display_title: 'Local contact' }]]);
        const last = () => JSON.parse(request.messages.findLast(row => row.role === 'tool').content);
        const direct = request.messages.filter(row => row.name === 'agent_peer_context').map(body);
        try {
          if (request.metadata.agentRole !== 'child') {
            assert.deepEqual(direct, []);
            if (round === 1) yield* response(request, '', [['subagent', { name: 'editor', prompt: 'Coordinate.' }]]);
            else yield* response(request, 'Done.');
          } else if (request.metadata.parentSessionId === a) {
            if (round === 1) {
              await ready.promise;
              yield* tool({ action: 'list' });
            } else if (round === 2) {
              assert.ok(Array.isArray(last().items), JSON.stringify(last()));
              const [peer] = last().items;
              assert.equal(peer.canMessage, false);
              target = { target: peer.agentId, target_execution_id: peer.executionId };
              yield* tool({ action: 'request', ...target });
            } else if (round === 3) {
              assert.equal(last().status, 'pending');
              invitation = last().requestId;
              invited.resolve();
              await accepted.promise;
              yield* tool({ ...target, message: 'alpha' });
            } else if (round === 4) {
              assert.equal(last().status, 'queued');
              messageId = last().messageId;
              sent.resolve();
              await replied.promise;
              yield* tool({ action: 'status', message_id: messageId });
            } else {
              assert.equal(round, 5);
              assert.equal(last().status, 'delivered');
              assert.deepEqual(direct.map(row => row.message), ['beta']);
              yield* response(request, 'A complete.');
            }
          } else if (round === 1) {
            ready.resolve();
            await invited.promise;
            yield* tool({ action: 'list' });
          } else if (round === 2) {
            const state = request.messages.filter(row => row.name === 'runtime_environment')
              .map(row => JSON.parse(row.content).sections.agents).filter(Boolean).at(-1);
            assert.deepEqual(direct, []);
            const [peer] = state.requests;
            assert.equal(peer.requestId, invitation);
            origin = { target: peer.agentId, target_execution_id: peer.executionId };
            yield* tool({ action: 'accept', request_id: invitation });
          } else if (round === 3) {
            assert.equal(last().status, 'connected');
            accepted.resolve();
            await sent.promise;
            yield* response(request, 'First pass.');
          } else if (round === 4) {
            assert.deepEqual(direct.map(row => row.message), ['alpha']);
            yield* tool({ ...origin, message: 'beta' });
          } else {
            assert.equal(round, 5);
            assert.equal(last().status, 'queued');
            replied.resolve();
            yield* response(request, 'B complete.');
          }
        } catch (error) {
          failures.push(error); release();
          yield* response(request, 'Fixture failed.');
        }
      } } });
    t.after(async () => {
      release();
      await host.sendCommand({ kind: 'runtime.shutdown', payload: {} });
      await rm(dataRoot, { recursive: true, force: true });
    });
    const results = await Promise.all([a, b].map(async id => {
      sessions.ensureSession(id);
      const parent = { protocol: 'bush.session_turn_request.v1', requestId: 'r-' + id, sessionId: id, turnId: id + '-turn',
        model: 'fixture', tools: registry.definitions(), permissionMode: 'all_free',
        prefixMessages: [{ role: 'system', content: 'Coordinate.' }],
        inputMessages: [{ messageId: 'user-' + id, message: { role: 'user', content: 'Delegate.' } }],
        metadata: { systemPolicy: { id: 'root', version: '1' }, environmentContext: true } };
      assert.equal((await host.runSessionTurn(parent)).payload.status, 'completed');
      const [task] = tasks.list(id);
      await tasks.waitForCompletion(id, task.taskId, AbortSignal.timeout(8000));
      return tasks.get(id, task.taskId).finalResponse;
    }));
    if (failures.length) throw failures[0];
    assert.deepEqual(results, ['A complete.', 'B complete.']);
  });
