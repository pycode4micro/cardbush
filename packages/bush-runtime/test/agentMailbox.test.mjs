import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assistantProfileSchema, PERSONAL_ASSISTANT_SESSION } from '@cardbush/bush-protocol';
import { InMemoryRuntimeHost, SessionStore, SubagentTaskStore, ToolRegistry } from '../dist/index.js';
import { RuntimeConversations } from '../dist/runtimeConversations.js';
import { RuntimeEnvironment } from '../dist/runtimeEnvironment.js';
import { modelToolDefinitions } from '../dist/mcpToolDiscovery.js';
import { PluginHookRunner } from '../dist/pluginHookRunner.js';
import { RuntimeTurnSignals } from '../dist/turnSignals.js';

const body = message => JSON.parse(message.content.split('\n').at(-1));
function fixture() {
  const tasks = new SubagentTaskStore(), registry = new ToolRegistry();
  const signals = new RuntimeTurnSignals((id, turn) => bus.hasPending(id, turn) ? 'peer_message' : undefined);
  const bus = new RuntimeConversations({ busy: () => false, signal: (id, turn) => signals.wake(id, turn, 'peer_message'),
    run: async () => assert.fail('must not start another turn'), error: assert.fail });
  bus.mailbox.register(registry);
  const env = new RuntimeEnvironment({ get: bus.agents.get.bind(bus.agents), related: bus.agents.related.bind(bus.agents),
    presentPeers: bus.mailbox.present.bind(bus.mailbox) });
  const tool = registry.resolve('send_message');
  function child(sessionId, meta = {}, { queued, originMessageIds, signal, tools, registered = true } = {}) {
    const turnId = meta.turnId ?? sessionId + '-turn';
    const metadata = { agentRole: 'child', parentSessionId: 'parent', parentTurnId: 'assignment',
      subagentTaskId: 'task-' + turnId, environmentContext: true, projectDir: '/shared', ...meta };
    const request = { sessionId, turnId, metadata, sessionMetadata: {}, tools: tools ?? registry.definitions() };
    if (registered) tasks.start({ parentSessionId: metadata.parentSessionId, parentTurnId: metadata.parentTurnId,
      taskId: metadata.subagentTaskId, childSessionId: sessionId, childTurnId: turnId, agentName: sessionId,
      origin: metadata.teamRunId ? 'team' : 'subagent', originMessageIds, prompt: 'Work', inheritContext: false, inheritedMessageCount: 0 });
    bus.mailbox.open(request, tasks, registry, signal);
    if (queued) bus.agents.begin(request); else bus.begin(request);
    return request;
  }
  const send = (request, target, message, id = message) => tool.execute({ ...request, toolCall: { id }, turn: { request },
    input: tool.decodeInput({ target, message }) });
  const peers = async request => (await env.snapshot(request, undefined, true)).sections.agents.items.filter(agent => agent.canMessage);
  return { bus, signals, child, send, peers, tool, registry };
}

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
  child('other-turn', { parentTurnId: 'different' }, { originMessageIds: ['u1', 'u2'] });
  child('team1', { teamRunId: 'run1' });
  const team2 = child('team2', { teamRunId: 'run2' });
  child('team3', { teamRunId: 'run2' });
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
  assert.deepEqual((await peers(a)).map(item => item.agentId), ['b']);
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
  const { bus, child, peers, send } = fixture();
  const a = child('a'), b = child('b');
  await peers(a);
  send(a, 'b', 'old execution only');
  bus.end('b', b.turnId, false);
  assert.throws(() => send(a, 'b', 'late'), { code: 'peer_target_unavailable' });
  const controller = new AbortController();
  const next = child('b', { turnId: 'continued' }, { signal: controller.signal });
  assert.deepEqual(bus.take('b', next.turnId), []);
  assert.throws(() => send(a, 'b', 'stale'), { code: 'peer_target_unavailable' });
  bus.mailbox.end('b', b.turnId);
  await peers(a);
  send(a, 'b', 'fresh');
  assert.deepEqual(bus.take('b').map(row => body(row.message).message), ['fresh']);
  controller.abort();
  assert.throws(() => send(a, 'b', 'after cancel'), { code: 'peer_target_unavailable' });
  bus.stop('a');
  assert.throws(() => send(a, 'b', 'after stop'), { code: 'peer_sender_unavailable' });
  bus.close();
});

test('mailbox pressure rejects overflow without evicting a message or blocking approvals', async () => {
  const { bus, child, peers, send } = fixture();
  const a = child('a'); child('b'); await peers(a);
  for (let i = 0; i < 3; i++) send(a, 'b', 'x'.repeat(4000), 'long-' + i);
  assert.throws(() => send(a, 'b', 'y'.repeat(4000)), { code: 'peer_mailbox_full' });
  assert.equal(bus.notify('b', { key: 'approval', content: 'check' }, true), true);
  const items = bus.take('b');
  assert.equal(items.filter(item => item.message.name === 'child_interaction').length, 1);
  assert.equal(items.filter(item => item.message.name === 'agent_peer_context').length, 3);
  for (let i = 3; i < 64; i++) { send(a, 'b', String(i)); bus.take('b'); }
  assert.throws(() => send(a, 'b', 'over budget'), { code: 'peer_mailbox_full' });
});

function* response(request, text, calls = []) {
  const event = { protocol: 'bush.model_event.v1', requestId: request.requestId, createdAt: new Date().toISOString() };
  for (const [index, [name, args]] of calls.entries()) yield { ...event, sequence: index, kind: 'tool_call_delta', index,
    toolCallId: request.turnId + ':' + name + ':' + index, nameDelta: name, argumentsDelta: JSON.stringify(args) };
  if (!calls.length) yield { ...event, sequence: 0, kind: 'text_delta', delta: text };
  yield { ...event, sequence: calls.length || 1, kind: 'response_completed', finishReason: calls.length ? 'tool_calls' : 'stop' };
}

for (const scenario of ['chat', 'Assistant', 'SubagentStop']) test(`${scenario} siblings exchange ordered text without a room or a read call`,
  { timeout: 15000 }, async t => {
    const assistant = scenario === 'Assistant', duringStop = scenario === 'SubagentStop';
    const dataRoot = await mkdtemp(join(tmpdir(), 'cardbush-mail-'));
    const registry = new ToolRegistry(), tasks = new SubagentTaskStore(), sessions = new SessionStore();
    const root = assistant ? PERSONAL_ASSISTANT_SESSION : 'chat';
    sessions.ensureSession(root);
    const receiving = Promise.withResolvers(), sent = Promise.withResolvers(), calls = [], failures = [];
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
            const receipts = request.messages.filter(item => item.role === 'tool' && item.toolCallId.includes(':send_message:'));
            calls.push(...receipts.map(item => JSON.parse(item.content).status));
            sent.resolve();
            yield* response(request, 'Handoff sent.');
          }
        } catch (error) {
          failures.push(error); sent.resolve(); receiving.resolve();
          yield* response(request, 'Fixture failed.');
        }
      } } });
    registry.register({ definition: { name: 'fixture_checkpoint', description: 'Synchronize test inputs.', inputSchema: { type: 'object' } },
      manifest: { effect_kind: 'read_only', operation: 'fixture', risk: 'low', owner: 'fixture', dispatch_scope: 'turn', mutating: false },
      decodeInput: value => value, execute: () => ({ ready: true }) });
    t.after(async () => {
      receiving.resolve(); sent.resolve();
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
    assert.deepEqual(calls, ['queued', 'queued']);
    assert.equal(rounds.get('receiver'), 2);
    assert.equal(rounds.get('sender'), 3);
    assert.deepEqual(tasks.list(root).map(task => task.finalResponse).sort(), ['Handoff received.', 'Handoff sent.']);
    const receiver = tasks.list(root).find(task => task.agentName === 'receiver');
    const history = sessions.snapshot(receiver.childSessionId).turns[0].messages;
    assert.deepEqual(history.filter(row => row.message.name === 'agent_peer_context').map(row => body(row.message).message), ['field one', 'field two']);
  });
