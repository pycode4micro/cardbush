import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GOAL_TOOL_NAMES, goalContinuation, isGoalTool } from '@cardbush/bush-protocol';
import { createProductAgentTurnRequest, GOAL_CONTINUATION_PROMPT } from '@cardbush/bush-product-agent';
import { CacheChainTracker, CoordinationStore, InMemoryRuntimeHost, SubagentTaskStore, ToolRegistry } from '../dist/index.js';
import { toResponsesCreateParams } from '@cardbush/bush-provider-openai';
import { responsesInputFingerprint } from '../../bush-provider-openai/dist/responsesInputFingerprint.js';

const create = ['create_goal', { objective: 'Verify the result' }];
const finish = ['update_goal', { status: 'complete', statusReason: 'Verified.' }];
const progress = ['update_goal', { status: 'active', statusReason: 'In progress.' }];
const usage = { inputTokens: 100, cachedInputTokens: 70, outputTokens: 15 };
const sessionId = 'ordinary';
const now = '2026-12-16T00:00:00Z';

function fixture(t, options = {}) {
  const registry = new ToolRegistry(), calls = [], steps = [], events = [];
  const persistence = { load: id => structuredClone(events.filter(e => e.sessionId === id)), append: e => events.push(structuredClone(e)) };
  const store = new CoordinationStore({ persistence });
  const host = new InMemoryRuntimeHost({ toolRegistry: registry, coordinationStore: store,
    goalPolicy: options.policy, subagentTaskStore: options.tasks, dataRoot: options.root, maxAttempts: options.maxAttempts,
    retryDelayMs: () => 0, provider: {
      async countInputTokens() { return { inputTokens: 500, source: 'provider' }; },
      async *stream(r) {
        const ordinal = calls.push(structuredClone(r));
        const event = (sequence, kind, fields) => ({ protocol: 'bush.model_event.v1', requestId: r.requestId,
          createdAt: now, sequence, kind, ...fields });
        const action = r.metadata.agentRole === 'child' ? options.child : steps.shift();
        const step = await (typeof action === 'function' ? action(r) : action);
        assert.ok(step, 'unexpected dispatch ' + ordinal);
        if (step !== 'unmetered') {
          yield event(0, 'usage', { inputTokens: 100 });
          yield event(1, 'usage', usage);
        }
        if (step === 'error') {
          yield event(2, 'response_failed', { code: 'provider_busy', message: 'busy', retryable: true });
          return;
        }
        if (Array.isArray(step)) yield event(2, 'tool_call_delta', { index: 0, toolCallId: 'tool-' + ordinal,
          nameDelta: step[0], argumentsDelta: JSON.stringify(step[1]) });
        else if (step !== 'empty') yield event(2, 'text_delta', { delta: step });
        yield event(3, 'response_completed', { finishReason: Array.isArray(step) ? 'tool_calls' : 'stop' });
      },
    } });
  t.after(() => host.sendCommand({ kind: 'runtime.shutdown', payload: {} }));
  const goal = () => store.getGoal(sessionId);
  let turnCount = 0;
  async function run(actions, { source, legacy, metadata, name, planEnabled = false } = {}) {
    const turnId = 'turn-' + ++turnCount;
    const request = createProductAgentTurnRequest({ requestId: 'request-' + turnId, sessionId, turnId,
      messageId: 'input-' + turnId, createdAt: now, uiLanguage: 'en', model: 'fixture',
      goalManagement: true, desktopConversation: true, permissionMode: 'all_free', planEnabled,
      tools: registry.definitions().filter(tool => !legacy || !isGoalTool(tool.name)),
      workspaceDir: options.root, maxContextTokens: 100000, maxOutputTokens: 1000,
      userText: source ? GOAL_CONTINUATION_PROMPT : 'Work on the task',
      userMessageName: source ? 'goal_continuation' : name });
    if (source) request.metadata.goalContinuation = source;
    Object.assign(request.metadata, metadata);
    steps.push(...actions);
    return host.runSessionTurn(request);
  }
  function next(terminal, actions) {
    const source = goalContinuation(goal(), terminal);
    assert.ok(source, 'expected a continuation');
    return run(actions, { source });
  }
  return { calls, steps, store, run, next, host, goal, persistence, events };
}

test('default goal tools, autonomous creation, native receipts and cached prefixes survive multiple turns', async t => {
  const f = fixture(t);
  await f.run(['hello']);
  assert.equal(f.goal(), undefined);
  assert.deepEqual(f.calls[0].tools.map(tool => tool.name).filter(isGoalTool).sort(), [...GOAL_TOOL_NAMES].sort());
  const first = await f.run([create, 'Working.']);
  assert.equal(f.goal().origin, 'agent');
  assert.equal(f.goal().tokenBudget, 100000);
  assert.equal(f.goal().consumedTokens, 90);
  const receipt = JSON.parse(f.calls[2].messages.findLast(m => m.role === 'tool').content);
  assert.equal(receipt.goalId, f.goal().goalId);
  assert.equal(receipt.consumedTokens, 45);
  const done = await f.next(first, [['get_goal', {}], finish, 'Done.']);
  assert.equal(f.goal().status, 'complete');
  assert.equal(f.goal().consumedTokens, 225);
  assert.equal(goalContinuation(f.goal(), done), undefined);
  await f.run(['hello again']);
  assert.equal(f.calls.length, 7);
  assert.equal(f.goal().consumedTokens, 225);
  assertStablePrefixes(f.calls);
});

function assertStablePrefixes(calls) {
  for (const toolSearchMode of ['native', 'function']) {
    const tracker = new CacheChainTracker();
    for (const request of calls) {
      assert.deepEqual(request.tools, calls[0].tools);
      assert.equal(tracker.observe(request).frozenPrefixBreak, false);
      const wire = toResponsesCreateParams(request, { toolSearchMode, compatibilityMode: toolSearchMode === 'function', disableProviderState: true });
      const observed = tracker.observeProviderInput(responsesInputFingerprint(wire, wire, request.providerBinding));
      assert.equal(observed.frozenPrefixBreak, false);
      assert.deepEqual(observed.changedParameters, []);
    }
  }
}

test('bound old sessions use progressive disclosure without rewriting the saved tool contract', async t => {
  const f = fixture(t);
  await f.run(['hello'], { legacy: true });
  f.store.createGoal({ sessionId, goalId: 'explicit', objective: 'Check the task' });
  await f.run([['get_tool_schema', { name: 'update_goal' }], ['call_tool', { name: 'update_goal', arguments: finish[1] }], 'Done.'], { name: 'goal_request' });
  assert.equal(f.goal().status, 'complete');
  assert.equal(f.goal().tokenBudget, undefined);
  assert.equal(f.goal().consumedTokens, 135);
  assert.ok(!f.calls[0].tools.some(tool => isGoalTool(tool.name)));
  assertStablePrefixes(f.calls);
});

test('metered work can continue beyond five turns, stale and replayed wakeups never call the provider', async t => {
  const f = fixture(t);
  let terminal = await f.run([create, 'Working.']);
  const stale = goalContinuation(f.goal(), terminal);
  for (let i = 0; i < 7; i++) terminal = await f.next(terminal, [['update_task_plan', { action: 'replace',
    nodes: [{ id: 'verify', step: 'Verified stage ' + i, status: 'completed' }] }], 'More.']);
  assert.equal(f.store.getPlan(sessionId).revision, 7);
  assert.equal(f.goal().status, 'active');
  assert.equal(f.calls.length, 16);
  await assert.rejects(f.run([], { source: stale }), { code: 'stale_goal_continuation' });
  const source = goalContinuation(f.goal(), terminal);
  await assert.rejects(f.run([], { name: 'goal_continuation' }), { code: 'stale_goal_continuation' });
  await assert.rejects(f.run([], { source, metadata: { goalManagement: false } }), { code: 'stale_goal_continuation' });
  const g = f.goal();
  f.store.updateGoal({ ...g, expectedRevision: g.revision, status: 'cancelled', consumedTokens: 0 });
  assert.equal(f.goal().consumedTokens, 16 * 45);
  assert.throws(() => f.store.updateGoal({ ...g, expectedRevision: f.goal().revision, status: 'active' }), /Stopped/);
  f.store.createGoal({ sessionId, goalId: 'replacement', objective: 'New user work' });
  await assert.rejects(f.run([], { source }), { code: 'stale_goal_continuation' });
  assert.equal(f.calls.length, 16);
  assert.equal(f.goal().goalId, 'replacement');
});

test('retries and repeated usage snapshots charge once per dispatch, budget stops before the next tool and survives replay', async t => {
  const f = fixture(t, { maxAttempts: 3, policy: { autonomousTokenBudget: 135 } });
  const terminal = await f.run([create, 'error', finish]);
  assert.equal(terminal.payload.status, 'stopped');
  assert.equal(f.calls.length, 3);
  assert.equal(f.goal().stopCode, 'budget_exhausted');
  assert.equal(f.goal().consumedTokens, 135);
  assert.equal(f.goal().status, 'blocked');
  assert.equal(f.host.events(sessionId, terminal.turnId).filter(e => e.kind === 'tool_returned').length, 1);
  const reopened = new CoordinationStore({ persistence: f.persistence });
  const g = reopened.getGoal(sessionId);
  assert.deepEqual(g, f.goal());
  const duplicate = reopened.recordGoal(g, { consumedTokens: 999 }, f.events.at(-1).usageId);
  assert.deepEqual(duplicate, g);
  assert.equal(goalContinuation(g, terminal), undefined);
});

test('creation and legacy accounting arguments cannot change a running objective or forge usage', async t => {
  const f = fixture(t);
  const terminal = await f.run([create, ['create_goal', { objective: 'Replace' }],
    ['update_goal', { ...progress[1], consumedTokens: 999999 }], 'Working.']);
  assert.equal(f.goal().objective, create[1].objective);
  assert.equal(f.goal().consumedTokens, 180);
  assert.equal(f.goal().status, 'active');
  assert.throws(() => f.store.createGoal({ sessionId, goalId: 'second', objective: 'Replace' }));
  assert.equal(f.host.events(sessionId, terminal.turnId).filter(e => e.kind === 'tool_failed').length, 1);
});

test('the first metered request can exhaust a goal, while a new explicit budget stays independent', async t => {
  const f = fixture(t, { policy: { autonomousTokenBudget: 30 } });
  const first = await f.run([create]);
  assert.equal(f.calls.length, 1);
  assert.equal(f.goal().consumedTokens, 45);
  assert.equal(f.goal().stopCode, 'budget_exhausted');
  assert.equal(goalContinuation(f.goal(), first), undefined);
  f.store.createGoal({ sessionId, goalId: 'manual', objective: 'Verify', tokenBudget: 90 });
  const next = await f.run([['get_goal', {}], finish], { name: 'goal_request' });
  assert.equal(f.goal().origin, 'user');
  assert.equal(f.goal().tokenBudget, 90);
  assert.equal(f.goal().consumedTokens, 90);
  assert.equal(f.goal().stopCode, 'budget_exhausted');
  assert.equal(goalContinuation(f.goal(), next), undefined);
  assert.deepEqual(f.calls[0].tools, f.calls[1].tools);
});

test('a duplicate remote settlement charges once, ignores unrelated parents and fences pending tool execution', async t => {
  const tasks = new SubagentTaskStore();
  const f = fixture(t, { tasks, policy: { autonomousTokenBudget: 120 } });
  const terminal = await f.run([create, r => {
    for (const id of ['another', sessionId]) {
      const taskId = 'remote-' + id;
      tasks.start({ taskId, parentSessionId: id, parentTurnId: r.turnId, childSessionId: 'worker-' + id,
        childTurnId: 'child', prompt: 'Verify', inheritContext: false, inheritedMessageCount: 0,
        remote: { connectionId: 'worker' } });
      const settled = { taskId, parentSessionId: id, status: 'completed', finalResponse: 'Verified', errorMessage: '', usage };
      tasks.finish(settled);
      tasks.finish(settled);
      tasks.finish({ ...settled, usage: { outputTokens: 15, inputTokens: 100, cachedInputTokens: 70 } });
      tasks.finish({ ...settled, usage: { ...usage, conversationInputTokens: undefined } });
      assert.throws(() => tasks.finish({ ...settled, usage: { ...usage, conversationInputTokens: 0 } }), /already terminal/);
      assert.throws(() => tasks.finish({ ...settled, usage: { ...usage, outputTokens: 16 } }), /already terminal/);
      assert.equal(f.goal().consumedTokens, id === sessionId ? 90 : 45);
    }
    return finish;
  }]);
  assert.equal(terminal.payload.status, 'stopped', JSON.stringify(terminal.payload));
  assert.equal(f.goal().consumedTokens, 135);
  assert.equal(f.goal().stopCode, 'budget_exhausted');
  assert.equal(f.events.filter(e => e.usageId?.startsWith('remote:')).length, 1);
});

test('late remote receipts survive an owner change but never charge a new goal', async t => {
  const tasks = new SubagentTaskStore();
  const f = fixture(t, { tasks, policy: { autonomousTokenBudget: 180 } });
  const first = await f.run([create, r => {
    for (const taskId of ['late', 'later']) tasks.start({
      taskId, parentSessionId: sessionId, parentTurnId: r.turnId, childSessionId: taskId,
      childTurnId: 'child', prompt: 'Verify', inheritContext: false, inheritedMessageCount: 0,
      remote: { connectionId: 'worker' },
    });
    return 'Started.';
  }]);
  const second = await f.next(first, ['Waiting.']);
  const reopened = new CoordinationStore({ persistence: f.persistence });
  assert.equal(reopened.goalForTurn(sessionId, first.turnId).ownerTurnId, second.turnId);
  const receipt = { parentSessionId: sessionId, status: 'completed', finalResponse: 'Verified', errorMessage: '', usage };
  tasks.finish({ ...receipt, taskId: 'late' });
  assert.equal(f.goal().consumedTokens, 180);
  assert.equal(f.goal().stopCode, 'budget_exhausted');
  assert.equal(goalContinuation(f.goal(), second), undefined);
  f.store.createGoal({ sessionId, goalId: 'new', objective: 'Independent' });
  tasks.finish({ ...receipt, taskId: 'later' });
  assert.equal(f.goal().consumedTokens, 0);
  assert.equal(f.goal().status, 'active');
});

test('an automatic turn waits on a real child result without polling and accounts the child exactly once', { timeout: 15000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'cardbush-goal-child-'));
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const f = fixture(t, { root, child: async () => { started.resolve(); await release.promise; return 'Inventory verified.'; } });
  t.after(() => rm(root, { recursive: true, force: true }));
  const first = await f.run([create, 'Starting.']);
  const turn = f.next(first, [['subagent', { prompt: 'Verify inventory', name: 'Inventory' }], 'Delegated.', finish, 'Done.']);
  try {
    await Promise.race([started.promise, turn.then(result => { throw new Error(JSON.stringify(result)); })]);
    await delay(120);
    assert.equal(f.calls.filter(r => r.metadata.agentRole !== 'child').length, 4);
  } finally { release.resolve(); }
  const terminal = await turn;
  assert.equal(terminal.payload.status, 'completed');
  assert.equal(f.calls.length, 7);
  assert.equal(f.goal().consumedTokens, 315);
  assert.equal(f.goal().status, 'complete');
  const fork = f.calls.find(r => r.metadata.agentRole === 'child');
  assert.deepEqual(fork.tools.filter(t => isGoalTool(t.name)), f.calls[0].tools.filter(t => isGoalTool(t.name)));
  assert.equal(fork.metadata.goalContinuation, undefined);
  const delivered = f.calls.at(-2).messages.filter(m => m.content.includes('Inventory verified.'));
  assert.equal(delivered.length, 1);
});

test('a fork cannot complete its parent goal even when the provider copies the parent tool declarations', { timeout: 15000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'cardbush-goal-owner-'));
  let attempts = 0;
  const f = fixture(t, { root, child: () => ++attempts === 1 ? finish : 'Reporting to parent.' });
  t.after(() => rm(root, { recursive: true, force: true }));
  const terminal = await f.run([create, ['subagent', { prompt: 'Verify', name: 'Inventory' }], 'Waiting.', 'Received.']);
  const child = f.calls.find(r => r.metadata.agentRole === 'child');
  assert.ok(child.tools.some(tool => tool.name === 'update_goal'));
  assert.ok(f.host.events(child.sessionId, child.turnId).some(e => e.kind === 'tool_failed' && e.payload.toolName === 'update_goal'));
  assert.equal(f.goal().status, 'active');
  assert.ok(goalContinuation(f.goal(), terminal));
  assert.equal(f.goal().consumedTokens, f.calls.length * 45);
});

test('cancelling a running goal fences a late reply and cannot authorize a replacement goal', { timeout: 10000 }, async t => {
  const f = fixture(t);
  const gate = Promise.withResolvers(), entered = Promise.withResolvers();
  const turn = f.run([create, () => { entered.resolve(); return gate.promise; }]);
  try {
    await Promise.race([entered.promise, turn.then(result => { throw new Error(JSON.stringify(result)); })]);
    const g = f.goal();
    await f.host.sendCommand({ kind: 'runtime.update_goal', payload: {
      goalId: g.goalId, sessionId, expectedRevision: g.revision, status: 'cancelled',
      statusReason: 'User cancelled', consumedTokens: 900000,
    } });
  } finally { gate.resolve(finish); }
  const terminal = await turn;
  assert.equal(terminal.payload.status, 'stopped');
  assert.equal(f.calls.length, 2);
  assert.equal(f.goal().status, 'cancelled');
  assert.ok(f.goal().consumedTokens <= 90);
  assert.equal(goalContinuation(f.goal(), terminal), undefined);
  assert.equal(f.host.events(sessionId, terminal.turnId).filter(e => e.kind === 'tool_returned').length, 1);
});

test('completion allows the normal display signal and final answer without another continuation', async t => {
  const f = fixture(t);
  const terminal = await f.run([create, finish, ['summary_for_user', {}], 'Verified.']);
  assert.equal(terminal.payload.status, 'completed');
  assert.equal(f.goal().status, 'complete');
  assert.equal(f.goal().consumedTokens, 180);
  assert.equal(goalContinuation(f.goal(), terminal), undefined);
  assert.equal(f.calls.length, 4);
});

test('display signals alone cannot keep an automatic goal alive', async t => {
  const f = fixture(t, { policy: { consecutiveIdleTurns: 2 } });
  const first = await f.run([create, 'Starting.']);
  const second = await f.next(first, [['summary_for_user', {}], 'Still going.']);
  const last = await f.next(second, [['summary_for_user', {}], 'Still going.']);
  assert.equal(f.goal().stopCode, 'no_progress');
  assert.equal(goalContinuation(f.goal(), last), undefined);
  assert.equal(f.calls.length, 6);
});

test('once the agent closes a goal, the final reply cannot run more work', async t => {
  const f = fixture(t);
  const terminal = await f.run([create, finish, ['update_task_plan', { nodes: [{ step: 'Extra', status: 'pending' }] }]]);
  assert.equal(terminal.payload.reason, 'goal_closed');
  assert.equal(f.goal().status, 'complete');
  assert.equal(f.store.getPlan(sessionId), undefined);
  assert.equal(f.calls.length, 3);
});

test('automatic idle protection counts consecutive turns without work, never routine user turns', async t => {
  const f = fixture(t);
  let turn = await f.run([create, 'Starting.']);
  for (let n = 0; n < 3; n++) turn = await f.next(turn, ['Still here.']);
  assert.equal(f.goal().stopCode, 'no_progress');
  assert.equal(goalContinuation(f.goal(), turn), undefined);
  assert.equal(f.calls.length, 5);
});

for (const [label, actions, stopCode] of [
  ['empty replies', ['empty', 'empty'], 'turn_failed'],
  ['exhausted retries', ['error', 'error', 'error'], 'turn_failed'],
  ['missing provider usage', ['unmetered', 'unmetered', 'unmetered'], 'usage_missing'],
  ['control-only tool loop', [progress, progress, progress], 'no_progress'],
  ['rejected operations', Array(3).fill(['create_goal', { objective: 'invalid', tokenBudget: 999 }]), 'execution_failed'],
]) test(`stops ${label} without additional requests`, async t => {
  const f = fixture(t, { maxAttempts: null });
  const first = await f.run([create, 'Working.']);
  let terminal = first;
  if (stopCode === 'usage_missing') {
    for (const action of actions) terminal = await f.next(terminal, [action]);
  } else terminal = await f.next(first, actions);
  assert.equal(f.calls.length, actions.length + 2);
  assert.equal(f.goal().stopCode, stopCode);
  assert.equal(goalContinuation(f.goal(), terminal), undefined);
});

test('plan handoff keeps the active goal and suppresses automatic scheduling', async t => {
  const f = fixture(t);
  const terminal = await f.run([create, ['update_task_plan', { nodes: [
    { step: 'Confirm', status: 'waiting', waitingKind: 'user', waitingFor: 'Needs approval' },
  ] }], 'Please confirm.'], { planEnabled: true });
  assert.equal(terminal.payload.reason, 'task_plan_waiting');
  assert.equal(f.goal().status, 'active');
  assert.equal(goalContinuation(f.goal(), terminal), undefined);
  assert.equal(f.calls.length, 3);
});

for (const metadata of [{ agentRole: 'child', disabledTools: [] }, { shadowMode: 'fork' },
  { goalManagement: false }, { botSourceRef: 'bot' }]) test(`no autonomous goal access for ${JSON.stringify(metadata)}`, async t => {
  const f = fixture(t);
  await f.run([create, 'Denied.'], { metadata });
  assert.equal(f.goal(), undefined);
  assert.equal(f.calls[0].tools.some(tool => isGoalTool(tool.name)), false);
});
