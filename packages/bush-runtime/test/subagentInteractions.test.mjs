import test from 'node:test';
import assert from 'node:assert/strict';
import { SubagentInteractions, SubagentTaskStore, LocalSubagentInteractions, InMemoryRuntimeEventLog,
  InMemoryRuntimeHost, ToolRegistry, FileSubagentTaskPersistence, registerSubagentTool } from '../dist/index.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const start = (tasks, taskId = 'child-task', extra = {}) => tasks.start({ taskId, parentSessionId: 'parent', parentTurnId: 'parent-turn',
  childSessionId: 'child', childTurnId: taskId, prompt: 'work', inheritContext: true, inheritedMessageCount: 0, ...extra });
const context = (sessionId = 'parent', metadata = {}) => ({ sessionId, turnId: 'parent-turn', turn: { request: { metadata } } });
const control = (task, operation, rest = {}) => ({ profile: 'subagent-remote-proton', version: '0.1', contextId: task.childSessionId, taskId: task.taskId, operation, ...rest });

test('remote queued admission stays queued until worker execution is observed', async () => {
  const tasks = new SubagentTaskStore(), registry = new ToolRegistry(), completion = Promise.withResolvers();
  const remote = { connectionId: 'remote', agentId: 'instance' };
  start(tasks, 'active', { remote });
  let submitted;
  const dispatcher = registerSubagentTool(registry, tasks, async () => assert.fail('local execution'), { asyncDispatch: true, remoteAgents: {
    list: async () => [{ id: 'remote', name: 'Remote', agentId: 'instance' }],
    run: async (request, signal, accepted) => {
      submitted = request;
      accepted({ roomRelayIssue: 'plugin_unavailable' });
      await completion.promise;
      return { status: 'completed', finalResponse: 'done', errorMessage: '', usage: {} };
    },
    control: async ({ control }) => ({ contextId: control.contextId, taskId: control.taskId, cursor: 1, state: 'queued',
      progress: { phase: 'queued', text: '', completedActions: 0, failedActions: 0 }, interactions: [] }),
  } });
  try {
    const result = await dispatcher.dispatch({ ...context(), toolCall: { id: 'queue-call' },
      input: { taskId: 'active', mode: 'fork', prompt: 'Follow-up', delivery: 'queue' } });
    assert.equal(submitted.queue, true); assert.equal(result.status, 'queued');
    assert.equal(result.delivery, 'queue'); assert.equal(result.executionStarted, false);
    assert.equal(result.roomRelayIssue, 'plugin_unavailable');
    let task = tasks.get('parent', result.taskId);
    assert.equal(task.queuedAfterTaskId, 'active'); assert.ok(task.remoteAcceptedAt); assert.equal(task.executionStartedAt, undefined);
    tasks.observe('parent', task.taskId, { ...task.observation, contextId: task.childSessionId, taskId: task.taskId, cursor: 2, state: 'working',
      progress: { phase: 'working', text: '', completedActions: 0, failedActions: 0 }, interactions: [] });
    task = tasks.get('parent', result.taskId);
    assert.ok(task.executionStartedAt, 'execution requires a worker observation, not admission');
    const startedAt = task.executionStartedAt;
    tasks.observe('parent', task.taskId, task.observation, 'connection interrupted');
    assert.equal(tasks.get('parent', task.taskId).executionStartedAt, startedAt);
    completion.resolve();
    await tasks.waitForCompletion('parent', task.taskId, AbortSignal.timeout(1000));
    assert.equal(tasks.get('parent', task.taskId).roomRelayIssue, 'plugin_unavailable');
  } finally { completion.resolve(); }
});

test('restored remote result subscriptions observe the original task without submitting it again', async () => {
  const events = [], persistence = { load: () => events, append: event => events.push(event) };
  let tasks = new SubagentTaskStore({ persistence });
  const task = start(tasks, 'remote-task', { remote: { connectionId: 'remote', agentId: 'instance' } });
  tasks.delivery.watch('parent', task); tasks = new SubagentTaskStore({ persistence });
  let submits = 0, reads = 0;
  const dispatcher = registerSubagentTool(new ToolRegistry(), tasks, async () => assert.fail('local dispatch'), { remoteAgents: {
    list: async () => [], run: async () => { submits++; throw Error('must not resubmit'); },
    control: async ({ control }) => ({ contextId: control.contextId, taskId: control.taskId, cursor: 9, state: 'completed',
      progress: { phase: 'completed', text: '', completedActions: 1, failedActions: 0 }, interactions: [] }),
    read: async () => { reads++; return { sessionId: 'child', turns: [{ turnId: 'remote-task', reason: 'completed', usage: {},
      messages: [{ messageId: 'final', message: { role: 'assistant', toolCalls: [], content: 'Original remote result' } }] }] }; },
  } });
  await dispatcher.refreshResults('parent');
  tasks.delivery.restoreWatching('parent', tasks.list('parent'));
  assert.equal(tasks.delivery.ready('parent').length, 1);
  assert.equal(tasks.get('parent', task.taskId).finalResponse, 'Original remote result');
  await dispatcher.refreshResults('parent');
  assert.equal(reads, 1); assert.equal(submits, 0); assert.equal(tasks.list('parent').length, 1);
});

test('remote observation resumes after a sustained outage and delivers each pending interaction once', async () => {
  const tasks = new SubagentTaskStore(), execution = Promise.withResolvers();
  const finished = Promise.withResolvers(), recovered = Promise.withResolvers();
  const delivered = [];
  let polls = 0, submits = 0;
  const dispatcher = registerSubagentTool(new ToolRegistry(), tasks, async () => assert.fail('local execution'), {
    asyncDispatch: true,
    onAsyncResult: ({ result }) => { void result.then(finished.resolve); return true; },
    onInteraction: (_parent, _task, observation) => {
      delivered.push(...observation.interactions.map(item => item.interactionId));
      if (delivered.length >= 3) recovered.resolve();
    },
    remoteAgents: {
      list: async () => [{ id: 'remote', name: 'Remote', agentId: 'instance' }],
      run: async (_request, _signal, accept) => { submits++; accept(); return execution.promise; },
      control: async ({ control: request }) => {
        assert.equal(request.operation, 'observe');
        const ids = { contextId: request.contextId, taskId: request.taskId, createdAt: '2026-11-29T00:00:00.000Z' };
        const question = { ...ids, kind: 'question', interactionId: 'previous-question', text: 'Choose a plan', suggestions: ['One'], blocking: true };
        polls++;
        if (polls > 1) assert.equal(request.after, polls <= 5 ? 1 : 8);
        if (polls >= 2 && polls <= 4) throw new Error('Temporary network outage');
        if (polls === 5) assert.match(tasks.get('parent', request.taskId).observationError, /Temporary network outage/);
        const interactions = polls === 1 ? [question] : [question, { ...question, interactionId: 'new-question' }, {
          ...ids, kind: 'permission', interactionId: 'new-approval', text: 'Read protected content', actionDigest: 'sha256:' + 'a'.repeat(64),
          operations: ['read'], resources: [{ kind: 'opaque', value: 'fixture://item' }], authority: 'parent_delegate', decisions: ['allow_once', 'deny'],
        }];
        return { contextId: request.contextId, taskId: request.taskId, cursor: polls === 1 ? 1 : 8, state: 'input_required',
          progress: { phase: 'waiting', text: question.text, completedActions: 1, failedActions: 0 }, interactions };
      },
    },
  });
  try {
    const receipt = await dispatcher.dispatch({ ...context(), toolCall: { id: 'recovery-call' },
      input: { targetAgent: 'remote', mode: 'fork', prompt: 'Wait for a plan and approval' } });
    await Promise.race([recovered.promise, delay(6500, undefined, { ref: false }).then(() => assert.fail('The listener did not reconnect'))]);
    assert.equal(tasks.get('parent', receipt.taskId).observationError, undefined);
    await delay(325);
    assert.ok(polls >= 6);
    assert.deepEqual(delivered, ['previous-question', 'new-question', 'new-approval']);
    assert.equal(submits, 1);
    execution.resolve({ status: 'completed', finalResponse: 'Done once', errorMessage: '', usage: {} });
    assert.match((await finished.promise).content, /Done once/);
    const atCompletion = polls;
    await delay(325);
    assert.equal(polls, atCompletion);
    assert.equal(tasks.get('parent', receipt.taskId).status, 'completed');
  } finally {
    dispatcher.closeObservations();
    execution.resolve({ status: 'stopped', finalResponse: '', errorMessage: '', usage: {} });
  }
});

for (const stop of ['settled task', 'runtime shutdown']) test(`a late remote observation cannot notify after ${stop}`, async () => {
  const tasks = new SubagentTaskStore(), pending = Promise.withResolvers(), observationEntered = Promise.withResolvers(), execution = Promise.withResolvers();
  let notified = false, observationSignal;
  const dispatcher = registerSubagentTool(new ToolRegistry(), tasks, async () => assert.fail('local execution'), {
    asyncDispatch: true,
    onInteraction: () => { notified = true; },
    remoteAgents: {
      list: async () => [{ id: 'remote', name: 'Remote', agentId: 'instance' }],
      run: async (_request, _signal, accept) => { accept(); return execution.promise; },
      control: async ({ control: request }, signal) => {
        observationSignal = signal;
        observationEntered.resolve();
        await pending.promise;
        return { contextId: request.contextId, taskId: request.taskId, cursor: 3, state: 'input_required',
          progress: { phase: 'waiting', text: 'Late answer', completedActions: 0, failedActions: 0 },
          interactions: [{ contextId: request.contextId, taskId: request.taskId, kind: 'question', interactionId: 'late-answer',
            text: 'Late answer', suggestions: [], blocking: true, createdAt: '2026-11-29T00:00:00.000Z' }] };
      },
    },
  });
  const stopped = { status: 'stopped', finalResponse: '', errorMessage: '', usage: {} };
  try {
    const receipt = await dispatcher.dispatch({ ...context(), toolCall: { id: 'stop-call' },
      input: { targetAgent: 'remote', mode: 'fork', prompt: 'Wait for a plan' } });
    await observationEntered.promise;
    if (stop === 'runtime shutdown') dispatcher.closeObservations();
    else {
      execution.resolve(stopped);
      await tasks.waitForCompletion('parent', receipt.taskId, AbortSignal.timeout(1000));
    }
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(observationSignal.aborted);
    pending.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(notified, false);
    assert.equal(tasks.get('parent', receipt.taskId).observation, undefined);
  } finally {
    dispatcher.closeObservations();
    pending.resolve();
    execution.resolve(stopped);
  }
});

test('remote wait ignores only confirmed responses, including when observations arrive late', async () => {
  const tasks = new SubagentTaskStore(), remote = { connectionId: 'worker', agentId: 'agent' };
  const a = start(tasks, 'a', { remote }), b = start(tasks, 'b', { remote });
  const delayed = Promise.withResolvers();
  const observation = task => ({
    contextId: task.childSessionId, taskId: task.taskId, cursor: 3, state: 'input_required',
    progress: { phase: 'waiting', text: '', completedActions: 0, failedActions: 0 },
    interactions: ['one', 'two'].map(interactionId => ({ contextId: task.childSessionId, taskId: task.taskId,
      kind: 'question', interactionId, text: 'Which version?', suggestions: [], blocking: true, createdAt: '2026-11-29T00:00:00.000Z' })),
  });
  const adapter = { capabilities: { operations: ['observe', 'respond'] }, async control(task, request) {
    if (request.operation === 'observe') return request.waitMs ? delayed.promise : observation(task);
    if (request.messageId === 'failed') throw new Error('response rejected');
    return { selectionId: request.messageId === 'wrong' ? 'two' : 'one', kind: 'text', text: 'Version 3',
      sessionId: 'worker-session', turnId: 'worker-turn' };
  } };
  const channel = new SubagentInteractions(tasks, () => adapter, () => assert.fail());
  const inspect = (task, waitMs = 0) => channel.control(context(), control(task, 'observe', { waitMs }));
  const respond = messageId => channel.control(context(), control(a, 'respond', { messageId,
    response: { kind: 'answer', interactionId: 'one', text: 'Version 3' } }));
  const ids = value => value.interactions.map(item => item.interactionId);
  await inspect(a);
  const stale = inspect(a, 100);
  await assert.rejects(respond('failed'), /rejected/);
  await respond('wrong');
  assert.deepEqual(ids(tasks.get('parent', 'a').observation), ['one', 'two']);
  await respond('confirmed');
  assert.deepEqual(ids(tasks.get('parent', 'a').observation), ['two']);
  delayed.resolve(observation(a));
  assert.deepEqual(ids(await stale), ['two']);
  assert.deepEqual(ids(await inspect(b)), ['one', 'two']);
});

test('shared admission rejects foreign owners, child callers, unsupported operations and duplicate mutations', async () => {
  const tasks = new SubagentTaskStore(), task = start(tasks); let calls = 0, queues = 0;
  const adapter = { capabilities: { operations: ['insert', 'queue', 'cancel'] }, control: async () => { calls++; return { accepted: true }; } };
  const channel = new SubagentInteractions(tasks, () => adapter, async () => { queues++; return { taskId: 'queued' }; });
  const insert = control(task, 'message', { delivery: 'insert', messageId: 'first', text: 'Stay read-only' });
  await assert.rejects(channel.control(context('other'), insert), /does not belong/);
  await assert.rejects(channel.control(context('parent', { agentRole: 'child' }), insert), /child|Child/);
  await assert.rejects(channel.control(context('parent', { toolExecutionPolicy: 'web_restricted' }), insert), /forbidden/);
  await assert.rejects(channel.control(context(), { ...insert, contextId: 'other' }), /does not belong/);
  await assert.rejects(channel.control(context(), control(task, 'observe', { waitMs: 0 })), /unavailable/);
  assert.equal(calls, 0);
  assert.deepEqual(await Promise.all([channel.control(context(), insert), channel.control(context(), insert)]), [{ accepted: true }, { accepted: true }]);
  assert.equal(calls, 1);
  await assert.rejects(channel.control(context(), { ...insert, text: 'Different instruction' }), /idempotency_conflict/);
  const queue = { ...insert, delivery: 'queue', messageId: 'next' };
  await Promise.all([channel.control(context(), queue), channel.control(context(), queue)]);
  assert.equal(queues, 1);
  const cancel = control(task, 'cancel', { messageId: 'stop' });
  await channel.control(context(), cancel); await channel.control(context(), cancel);
  assert.equal(calls, 3, 'repeated cancellation reconciles live state');
  await assert.rejects(channel.control(context(), { ...queue, messageId: 'stop' }), /idempotency_conflict/);
});

test('provider call IDs can repeat in later parent turns without losing messages', async () => {
  const registry = new ToolRegistry(), tasks = new SubagentTaskStore(), task = start(tasks), messages = [];
  const dispatcher = registerSubagentTool(registry, tasks, async () => { throw Error('must not launch'); }, {
    guideChild: async request => { messages.push(request); return { accepted: true }; },
  });
  const send = (turnId, prompt) => dispatcher.dispatch({ ...context(), turnId, toolCall: { id: 'call-1' },
    input: { taskId: task.taskId, mode: 'fork', prompt, delivery: 'insert' } });
  await send('first', 'First guidance'); await send('next', 'Next guidance'); await send('next', 'Next guidance');
  assert.equal(messages.length, 2); assert.notEqual(messages[0].messageId, messages[1].messageId);
  await assert.rejects(send('next', 'Different payload'), /idempotency_conflict/);
});

test('local observations isolate routed permissions and canceling a wait never cancels the child', async () => {
  const tasks = new SubagentTaskStore(), task = start(tasks), events = new InMemoryRuntimeEventLog();
  let answers = 0, stops = 0;
  const adapter = new LocalSubagentInteractions(tasks, events, { answerQuestion: () => {}, answerPermission: () => { answers++; },
    hasPermission: () => true, stop: async () => { stops++; } });
  const append = (id, source, routing) => events.append({ requestId: 'parent-request', sessionId: 'parent', turnId: 'parent-turn' }, {
    kind: 'permission_requested', payload: { permissionId: id, toolCallId: id, reason: 'Read protected content', actions: ['read'],
      targets: [{ kind: 'opaque', value: 'fixture://private' }], requestedCapabilityIds: ['fixture:read'], sourceSessionId: source,
      sourceTurnId: 'child-task', permissionRouting: routing } });
  append('sibling', 'sibling', 'parent'); append('human', 'child', 'user');
  let observation = await adapter.control(task, control(task, 'observe', { waitMs: 0 }));
  assert.deepEqual(observation.interactions.map(item => item.interactionId), ['human']);
  const permission = observation.interactions[0];
  const reply = control(task, 'respond', { messageId: 'reply', response: { kind: 'permission', interactionId: 'human', actionDigest: permission.actionDigest, decision: 'allow_once' } });
  await assert.rejects(adapter.control(task, reply), /human_authority_required/);
  await assert.rejects(adapter.control(task, { ...reply, response: { kind: 'answer', interactionId: 'human', text: 'approved' } }), /structured_permission_required/);
  await assert.rejects(adapter.control(task, { ...reply, response: { ...reply.response, actionDigest: 'sha256:' + '0'.repeat(64) } }), /action_changed/);
  assert.equal(answers, 0);
  const abort = new AbortController();
  const waiting = adapter.control(task, control(task, 'observe', { after: observation.cursor, waitMs: 30000 }), abort.signal);
  abort.abort(); await assert.rejects(waiting, { name: 'AbortError' });
  assert.equal(stops, 0); assert.equal(tasks.get('parent', task.taskId).status, 'running');
  await adapter.control(task, { ...reply, response: { ...reply.response, decision: 'deny' } });
  assert.equal(answers, 1);
});

test('local observation folds each new event once and rebuilds from persisted events after restart', () => {
  const tasks = new SubagentTaskStore(), task = start(tasks);
  const rows = [];
  const persistence = { load: (session, turn) => rows.filter(event => event.sessionId === session && event.turnId === turn),
    append: event => rows.push(event) };
  const events = new InMemoryRuntimeEventLog({ persistence });
  const eventStream = events.eventStream.bind(events), proxies = new WeakMap();
  let visited = 0;
  events.eventStream = (session, turn) => {
    const source = eventStream(session, turn);
    if (!proxies.has(source)) proxies.set(source, new Proxy(source, {
      get(target, key) { if (typeof key === 'string' && /^\d+$/.test(key)) visited++; return Reflect.get(target, key); },
    }));
    return proxies.get(source);
  };
  const adapter = new LocalSubagentInteractions(tasks, events, {});
  const child = { requestId: 'child-request', sessionId: task.childSessionId, turnId: task.childTurnId };
  const parent = { requestId: 'parent-request', sessionId: task.parentSessionId, turnId: task.parentTurnId };
  const source = { sourceSessionId: child.sessionId, sourceTurnId: child.turnId, permissionRouting: 'parent' };
  const permission = { permissionId: 'approve', toolCallId: 'approved-tool', reason: 'Read protected content', actions: ['read'],
    targets: [{ kind: 'opaque', value: 'fixture://item' }], requestedCapabilityIds: ['fixture:item'], ...source };
  events.append(parent, { kind: 'permission_requested', payload: permission });
  assert.equal(adapter.snapshot(task).interactions[0].interactionId, 'approve');
  events.append(parent, { kind: 'permission_answered', payload: { permissionId: 'approve', toolCallId: 'approved-tool',
    answerId: 'answer', grantedCapabilityIds: ['fixture:item'], ...source } });
  for (let round = 1; round <= 250; round++) {
    const tool = { toolCallId: `call-${round}`, toolName: 'fixture', round, ordinal: 0 };
    events.append(child, { kind: 'tool_queued', payload: tool });
    assert.equal(adapter.snapshot(task).progress.phase, 'tools');
    events.append(child, { kind: 'tool_returned', payload: tool });
    assert.equal(adapter.snapshot(task).progress.completedActions, round);
  }
  const snapshot = adapter.snapshot(task);
  assert.deepEqual(snapshot.interactions, []);
  assert.equal(snapshot.cursor, rows.length);
  assert.equal(visited, rows.length, 'polling does not rescan previous child or parent events');
  const restored = new LocalSubagentInteractions(tasks, new InMemoryRuntimeEventLog({ persistence }), {});
  assert.deepEqual(restored.snapshot(task), snapshot);
});

function* respond(request, name, args) {
  const base = { protocol: 'bush.model_event.v1', requestId: request.requestId, createdAt: new Date().toISOString() };
  yield { ...base, sequence: 0, kind: 'response_started' };
  yield name ? { ...base, sequence: 1, kind: 'tool_call_delta', index: 0, toolCallId: crypto.randomUUID(), nameDelta: name, argumentsDelta: JSON.stringify(args) }
    : { ...base, sequence: 1, kind: 'text_delta', delta: 'finished' };
  yield { ...base, sequence: 2, kind: 'response_completed', finishReason: name ? 'tool_calls' : 'stop' };
}
const parentRequest = registry => ({ protocol: 'bush.session_turn_request.v1', requestId: 'parent-request', sessionId: 'parent', turnId: 'parent-turn', model: 'fixture',
  prefixMessages: [], inputMessages: [{ messageId: 'user', message: { role: 'user', content: 'Work' } }], tools: registry.definitions(), permissionMode: 'ask_for_approval',
  metadata: { individuation: { habits: false, predictions: false } } });

for (const [routing, requiresHuman, responder, decision] of [
  ['parent', false, 'parent', 'allow_once'],
  ['parent', false, 'parent', 'deny'],
  ['user', false, 'parent', 'deny'],
  ['parent', true, 'parent', 'deny'],
  ['parent', true, 'user', 'deny'],
  ['parent', false, 'user', 'deny'],
]) test(`local ${routing} permission authority (requires human: ${requiresHuman}, ${responder} ${decision}) is enforced through the real broker`, { timeout: 15000 }, async t => {
  const delegated = routing === 'parent' && !requiresHuman;
  const tasks = new SubagentTaskStore(), registry = new ToolRegistry(); let parentRound = 0, childRound = 0, effects = 0, deniedHuman = false, childReceipt;
  registry.register({ definition: { name: 'protected_action', inputSchema: { type: 'object' } }, decodeInput: input => input, visibleToChild: true,
    manifest: { effect_kind: 'observation', operation: 'fixture.read', risk: 'low', owner: 'fixture', dispatch_scope: 'turn', mutating: false },
    authorize: () => ({ kind: 'ask', request: { reason: 'Read one protected item', actions: ['read'], targets: [{ kind: 'opaque', value: 'fixture://item' }], capabilityIds: ['fixture:item'], requiresHuman } }),
    execute: () => { effects++; return { read: true }; } });
  const provider = { async *stream(request) {
    if (request.metadata.agentRole === 'child') {
      if (++childRound > 1) childReceipt = request.messages.filter(m => m.role === 'tool').at(-1)?.content;
      yield* respond(request, childRound === 1 ? 'protected_action' : undefined, {}); return;
    }
    if (++parentRound === 1) { yield* respond(request, 'subagent', { prompt: 'Read the item' }); return; }
    if (parentRound === 2) { yield* respond(request, 'wait', { task_ids: [tasks.list('parent')[0].taskId] }); return; }
    const task = tasks.list('parent')[0];
    const notice = request.messages.findLast(m => m.name === 'child_interaction' || (m.name === 'plugin_hook_feedback' && m.content.includes('Your child task')));
    const permission = delegated ? JSON.parse(notice.content.split('\n').at(-1)) : task.observation?.interactions.find(item => item.kind === 'permission');
    if (parentRound === 3) {
      assert.equal(permission.authority, delegated ? 'parent_delegate' : 'human_required');
      if (responder === 'user') {
        await host.sendCommand({ kind: 'runtime.answer_permission', payload: { protocol: 'bush.runtime_permission_answer.v1',
          permissionId: permission.interactionId, answerId: 'human-answer', decision } });
        yield* respond(request, 'wait', { task_ids: [tasks.list('parent')[0].taskId] }); return;
      }
      yield* respond(request, 'subagent', { task_id: task.taskId, response: { kind: 'permission', interactionId: permission.interactionId, actionDigest: permission.actionDigest, decision: delegated ? decision : 'allow_once' } }); return;
    }
    if (!delegated && responder === 'parent' && parentRound === 4) {
      assert.equal(effects, 0); assert.match(request.messages.filter(m => m.role === 'tool').at(-1).content, /human_authority_required/); deniedHuman = true;
      yield* respond(request, 'subagent', { task_id: task.taskId, response: { kind: 'permission', interactionId: permission.interactionId, actionDigest: permission.actionDigest, decision: 'deny' } }); return;
    }
    if (task.status === 'running') yield* respond(request, 'wait', { task_ids: [tasks.list('parent')[0].taskId] }); else yield* respond(request);
  } };
  const host = new InMemoryRuntimeHost({ provider, toolRegistry: registry, subagentTaskStore: tasks,
    subagentPermissionPolicy: { permissionRouting: routing === 'parent' ? 'user' : 'parent', childPermissionMode: 'ask_for_approval' } });
  t.after(() => host.sendCommand({ kind: 'runtime.shutdown', payload: {} }));
  const request = parentRequest(registry);
  request.metadata.subagentPermissionRouting = routing;
  const terminal = await host.runSessionTurn(request, { signal: AbortSignal.timeout(12000) });
  assert.equal(terminal.payload.status, 'completed', JSON.stringify(terminal.payload));
  assert.equal(effects, decision === 'allow_once' ? 1 : 0);
  assert.equal(deniedHuman, !delegated && responder === 'parent');
  const task = tasks.list('parent')[0];
  const answered = [...host.events('parent', 'parent-turn'), ...host.events(task.childSessionId, task.childTurnId)].filter(event => event.kind === (decision === 'allow_once' ? 'permission_answered' : 'permission_rejected'));
  assert.equal(answered.length, 1);
  assert.equal(answered[0].payload.answeredBy, responder);
  assert.equal(answered[0].payload.permissionRouting, delegated ? 'parent' : 'user');
  if (decision === 'allow_once') assert.deepEqual(answered[0].payload.grantedCapabilityIds, ['fixture:item']);
  else {
    assert.equal(answered[0].payload.reason, responder + '_rejected');
    const { runtimeError } = JSON.parse(childReceipt);
    assert.match(runtimeError.message, responder === 'parent' ? /parent Agent rejected/ : /user rejected/);
    assert.equal(runtimeError.details.answeredBy, responder);
    assert.equal(runtimeError.details.execution.recovery, 'do_not_retry');
  }
});

test('reopening local task journals settles interrupted queue entries without replaying work', async t => {
  const root = mkdtempSync(join(tmpdir(), 'child-queue-'));
  let persistence = new FileSubagentTaskPersistence({ root }), tasks = new SubagentTaskStore({ persistence });
  t.after(() => { persistence.close(); assert.ok(root.startsWith(join(tmpdir(), 'child-queue-'))); rmSync(root, { recursive: true, force: true }); });
  const first = start(tasks); start(tasks, 'queued', { queuedAfterTaskId: first.taskId, resumedFromTaskId: first.taskId });
  persistence.close(); persistence = new FileSubagentTaskPersistence({ root });
  tasks = new SubagentTaskStore({ persistence });
  let round = 0;
  const registry = new ToolRegistry(), host = new InMemoryRuntimeHost({ toolRegistry: registry, subagentTaskStore: tasks, provider: { async *stream(request) {
    assert.notEqual(request.metadata.agentRole, 'child');
    if (++round === 1) yield* respond(request, 'tasks', { action: 'list' }); else yield* respond(request);
  } } });
  const result = await host.runSessionTurn(parentRequest(registry));
  assert.equal(result.payload.status, 'completed');
  assert.deepEqual(tasks.list('parent').map(task => task.status), ['stopped', 'stopped']);
  assert.match(tasks.get('parent', 'queued').errorMessage, /no work was replayed/);
});
