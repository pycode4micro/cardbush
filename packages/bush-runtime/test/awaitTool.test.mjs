import test from 'node:test';
import assert from 'node:assert/strict';
import { ToolRegistry } from '../dist/index.js';
import { RuntimeTaskTools } from '../dist/taskTools.js';
import { RuntimeTurnSignals } from '../dist/turnSignals.js';
import { withToolDisplayTitle, stripToolDisplayTitle } from '../dist/toolDisplay.js';

const flush = () => new Promise(resolve => setImmediate(resolve));
function fixture(source = () => [], pending) {
  const registry = new ToolRegistry(), signals = new RuntimeTurnSignals(pending);
  const tasks = new RuntimeTaskTools((ctx, promises, mode, signal, duration) =>
    signals.wait(ctx.sessionId, ctx.turnId, promises, mode, signal, duration));
  tasks.addSource(source); tasks.register(registry);
  const run = (input = {}, overrides = {}, name = 'wait') => {
    const tool = registry.resolve(name);
    return tool.execute({ sessionId: 's', turnId: 't', ...overrides, input: tool.decodeInput(input) });
  };
  return { registry, signals, run };
}

test('wait advertises asynchronous waits; retired tasks(wait) and stale fields fail before touching tasks', async () => {
  const f = fixture(() => [{ task_id: 'team-run', kind: 'team', status: 'completed', revision: '2', result: { output: 'verified fixture' } }]);
  const tasks = f.registry.resolve('tasks').definition;
  assert.ok(!tasks.inputSchema.properties.action.enum.includes('wait'));
  assert.equal(tasks.inputSchema.properties.mode, undefined);
  assert.equal(tasks.inputSchema.properties.yield_time_ms, undefined);
  assert.deepEqual(Object.keys(f.registry.resolve('wait').definition.inputSchema.properties), ['task_ids']);
  assert.deepEqual(f.registry.resolve('wait').definition.inputSchema.required, ['task_ids']);
  assert.equal(f.registry.resolve('wait').directInvocation, true);
  assert.equal(f.registry.resolve('wait').nestedCallable, false);
  const definition = f.registry.resolve('wait').definition;
  assert.equal(withToolDisplayTitle(definition).inputSchema.properties.display_title, undefined, 'passive waiting needs no model-generated bilingual action prose');
  const input = stripToolDisplayTitle({ task_ids: ['team-run'], _display_title: 'stale title' }, definition);
  assert.deepEqual(input, { task_ids: ['team-run'] });
  assert.throws(() => f.registry.resolve('wait').decodeInput(stripToolDisplayTitle({ ...input, unexpected: true }, definition)), /unexpected/);
  assert.match(definition.description, /Asynchronously wait for all selected tasks/);
  assert.match(definition.description, /call the original tool with its supported wait or timeout/);
  for (const name of ['await_subagents', 'await_team_result', 'manage_tool_calls']) assert.equal(f.registry.resolve(name), undefined);
  const current = await f.run(input);
  assert.deepEqual(current.tasks, [{ task_id: 'team-run', kind: 'team', status: 'completed', revision: '2', result_delivery: 'manual' }]);
  assert.equal((await f.run({ action: 'inspect', ...input }, {}, 'tasks')).tasks[0].result.output, 'verified fixture');
  assert.throws(() => f.run(), /task_ids/);
  assert.throws(() => f.run({ task_ids: [] }), /task_ids/);
  let snapshots = 0;
  const retired = fixture(() => { snapshots++; return []; });
  for (const input of [{ action: 'wait' }, { action: 'wait', task_ids: ['team-run'] },
    { action: 'inspect', task_ids: ['team-run'], mode: 'all' }, { action: 'list', yield_time_ms: 1 }]) {
    assert.throws(() => retired.run(input, {}, 'tasks'));
  }
  assert.throws(() => retired.run({ node_ids: ['final'] }), /node_ids/);
  assert.equal(snapshots, 0);
});

test('wait observes for the whole selection without snapshots between completions or duplicate observers', async () => {
  const slow = Promise.withResolvers(), fast = Promise.withResolvers();
  let snapshots = 0, observers = 0, settled = false;
  const rows = [slow, fast].map((job, index) => ({
    task_id: 'job-' + index, kind: index ? 'team' : 'subagent', status: 'running', revision: '1',
    resultDelivery: 'automatic', wait: () => { observers++; return job.promise; },
    readResult: () => assert.fail('the completion channel owns the payload'),
  }));
  const f = fixture(() => { snapshots++; return rows; });
  const pending = f.run({ task_ids: ['job-0', 'job-1', 'job-1'] }).then(value => { settled = true; return value; });
  await flush();
  Object.assign(rows[1], { status: 'completed', revision: '2' }); fast.resolve();
  await flush();
  assert.equal(settled, false); assert.equal(snapshots, 1); assert.equal(observers, 2);
  Object.assign(rows[0], { status: 'failed', revision: '3' }); slow.resolve();
  const result = await pending;
  assert.equal(result.wake_reason, 'task_completed');
  assert.deepEqual(result.tasks.map(task => [task.status, task.revision]), [['failed', '3'], ['completed', '2']]);
  assert.equal(snapshots, 2);
});

test('user guidance, peer decisions and cancellation interrupt a wait without stopping the work', async () => {
  const job = Promise.withResolvers();
  let cancelled = 0;
  const task = { task_id: 'a', kind: 'subagent', status: 'running', revision: '1',
    wait: signal => { signal.addEventListener('abort', () => cancelled++); return job.promise; },
    stop: () => assert.fail('wait cancellation must never stop the task') };
  const f = fixture(() => [task]);
  for (const reason of ['user_message', 'peer_message', 'abort']) {
    const controller = new AbortController();
    const pending = f.run({ task_ids: ['a'] }, { signal: controller.signal });
    await flush();
    if (reason === 'abort') {
      controller.abort(); await assert.rejects(pending, /abort/i);
    } else {
      f.signals.wake('s', 't', reason);
      const receipt = await pending;
      assert.equal(receipt.wake_reason, reason);
      assert.equal(receipt.tasks[0].status, 'running');
    }
  }
  assert.equal(cancelled, 3);
  job.resolve();
  const missing = fixture(() => [{ ...task, wait: undefined }]);
  assert.equal((await missing.run({ task_ids: ['a'] })).wake_reason, 'observation_unavailable');
  const lost = fixture(() => [{ ...task, status: 'unavailable' }]);
  assert.equal((await lost.run({ task_ids: ['a'] })).wake_reason, 'observation_unavailable');
  assert.equal((await f.run({ task_ids: ['a'] })).wake_reason, 'observation_unavailable', 'lost observation cannot prove completion');
});

test('retired wait options are rejected even if an old catalog is supplied', () => {
  const f = fixture(() => assert.fail('invalid waits must not touch tasks'));
  const previous = { name: 'await', inputSchema: { properties: { yield_time_ms: { type: 'integer' } } } };
  const turn = { request: { sessionId: 's', turnId: 't', metadata: { mcpModelToolSnapshot: {
    identity: '["s","t"]', tools: [previous] } } } };
  assert.equal(f.registry.resolve(previous.name), undefined);
  for (const input of [{}, { task_ids: [] }, ...[{ mode: 'all' }, { mode: 'any' }, { after: {} },
    { yield_time_ms: 0 }, { yield_time_ms: 100 }].map(extra => ({ task_ids: ['id'], ...extra }))]) {
    assert.throws(() => f.run(input, { turn }));
  }
});

test('queued messages and cancellation stop observation without stopping work', async t => {
  let pending = true, stopped = false;
  const work = Promise.withResolvers();
  const f = fixture(() => [{ task_id: 'child', kind: 'subagent', status: 'running', revision: '1', wait: () => work.promise,
    stop: () => { stopped = true; } }], () => pending ? 'peer_message' : undefined);
  assert.equal((await f.run({ task_ids: ['child'] })).wake_reason, 'peer_message');
  pending = false;
  assert.throws(() => f.run({ task_ids: ['child'], yield_time_ms: 1 }), /yield_time_ms/);
  const controller = new AbortController(); t.after(() => controller.abort());
  const waiting = f.run({ task_ids: ['child'] }, { signal: controller.signal });
  await flush(); controller.abort(); await assert.rejects(waiting, /abort/i);
  assert.equal(stopped, false); work.resolve('still running to completion');
  assert.equal(await work.promise, 'still running to completion');
});

test('wait validates ownership and every handle before subscribing or reading results', async () => {
  let effects = 0;
  const f = fixture(ctx => ctx.sessionId === 's' ? [{ task_id: 'owned', kind: 'team', status: 'running', revision: '1',
    wait: () => { effects++; return new Promise(() => {}); }, readResult: () => { effects++; } }] : []);
  for (const id of ['plugin-job-id', 'employee-id', 'foreign-task']) {
    await assert.rejects(f.run({ task_ids: ['owned', id] }), /not available in this conversation/);
  }
  await assert.rejects(f.run({ task_ids: ['owned'] }, { sessionId: 'other' }), /not available in this conversation/);
  assert.equal(effects, 0);
  const broken = fixture(() => { throw Error('remote status unavailable'); });
  await assert.rejects(broken.run({ task_ids: ['owned'] }), /not available/);
});

test('wait receipts distinguish running and queued tasks on a required decision without reading output', async () => {
  let queued = false;
  const f = fixture(() => [{ task_id: 'child', kind: 'subagent', status: 'running', queued, revision: '1', resultDelivery: 'automatic', needsParent: () => true,
    wait: () => assert.fail('status receipt must not start waiting'), readResult: () => assert.fail('status receipt must not read output') }]);
  assert.deepEqual(await f.run({ task_ids: ['child'] }), { wake_reason: 'peer_message', tasks: [
    { task_id: 'child', kind: 'subagent', status: 'running', revision: '1', result_delivery: 'automatic' },
  ] });
  const stale = { identity: '["parent","old-turn"]', tools: [{ name: 'await', inputSchema: { properties: { yield_time_ms: {} } } }] };
  const turn = { request: { sessionId: 's', turnId: 't', tools: f.registry.definitions(), metadata: { mcpModelToolSnapshot: stale } } };
  const receipt = await f.run({ task_ids: ['child'] }, { turn });
  assert.deepEqual(receipt.tasks, [{ task_id: 'child', kind: 'subagent', status: 'running', revision: '1', result_delivery: 'automatic' }],
    'inheriting a parent snapshot cannot switch a child to legacy waits');
  queued = true;
  assert.equal((await f.run({ task_ids: ['child'] })).tasks[0].status, 'queued');
});
