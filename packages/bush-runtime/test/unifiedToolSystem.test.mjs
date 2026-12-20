import { presentTool } from '../dist/toolPresentation.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { SandboxFileHandle } from '../dist/workspaceSandboxFile.js';
import { ToolRegistry, ToolExecutionCoordinator, ToolExecutionStore, InMemoryRuntimeEventLog, InMemoryRuntimeHost, registerWorkspaceTools, registerExtendedBuiltins } from '../dist/index.js';
import { ToolResourceScheduler } from '../dist/toolResourceScheduler.js';
import { RuntimeTaskTools } from '../dist/taskTools.js';
import { RuntimeAsyncJobs } from '../dist/runtimeAsyncJobs.js';
import { RuntimePermissionBroker } from '../dist/runtimePermissionBroker.js';
import { registerAsyncInteraction } from '../dist/interactionTools.js';
import { RuntimeSolutionBroker } from '../dist/runtimeSolutionBroker.js';
import { registerToolScript } from '../dist/toolScript.js';
import { BackgroundToolCalls } from '../dist/backgroundToolCalls.js';
import { registerBuiltinToolDisclosure, synchronizeBuiltinSchemas } from '../dist/builtinToolDisclosure.js';
import { modelToolDefinitions } from '../dist/mcpToolDiscovery.js';
import { SubagentTaskStore } from '../dist/subagentTaskStore.js';
import { commandNotStarted, withToolFailureFacts } from '../dist/toolFailureFacts.js';
import { toolExecutionError } from '@cardbush/bush-protocol';
import { summarizeExecution } from '../dist/executionHistory.js';

const manifest = { effect_kind: 'observation', operation: 'fixture', owner: 'runtime', risk: 'low', dispatch_scope: 'session', mutating: false };
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
function fixture(t, coordinatorOptions = {}) {
  const root = mkdtempSync(join(tmpdir(), 'cardbush-tools-unified-'));
  t.after(() => { assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep + 'cardbush-tools-unified-')); rmSync(root, { recursive: true, force: true }); });
  const registry = new ToolRegistry(), store = new ToolExecutionStore(), deliveries = [], controller = new AbortController();
  t.after(() => controller.abort());
  const jobs = new RuntimeAsyncJobs(store, (_s, _t, id, message) => deliveries.push({ id, message }));
  const broker = new RuntimeSolutionBroker(new InMemoryRuntimeEventLog());
  const background = new BackgroundToolCalls(registry, () => {});
  const tasks = new RuntimeTaskTools((ctx, promises, mode, signal, duration) => background.waitForWork(ctx.sessionId, ctx.turnId, promises, mode, signal, duration));
  tasks.addSource(jobs.source); tasks.register(registry);
  registerWorkspaceTools(registry); registerExtendedBuiltins(registry, { dataRoot: root });
  registerToolScript(registry, jobs); registerAsyncInteraction(registry, broker, jobs); registerBuiltinToolDisclosure(registry);
  const request = { protocol: 'bush.model_request.v1', requestId: 'r', sessionId: 's', turnId: 't', model: 'fixture', tools: [], messages: [], metadata: { workspaceDir: root }, permissionMode: 'all_free', requestCapabilities: { interactiveRequests: true } };
  const coordinator = new ToolExecutionCoordinator({ ...coordinatorOptions, registry, observer: { completed: (call, identity, outcome) => store.record(call, identity, outcome) } });
  let ordinal = 0;
  const run = async (name, input, signal, sessionId = 's') => {
    const call = { protocol: 'bush.tool_call.v1', id: 'call-' + (++ordinal), name, argumentsText: JSON.stringify(input) };
    const identity = { requestId: 'r', sessionId, turnId: 't', round: 1, ordinal };
    request.tools = registry.definitions();
    const outcome = await coordinator.execute(call, identity, signal, { request: { ...request, sessionId }, contextMessages: [], signal: controller.signal });
    store.record(call, identity, outcome); return outcome;
  };
  const add = (name, execute, extra = {}) => registry.register({ definition: { name, description: 'Fixture', inputSchema: { type: 'object' } }, manifest, decodeInput: x => x, execute, ...extra });
  const script = async code => {
    const start = await run('exec', { background: true, code }); assert.equal(start.kind, 'returned', JSON.stringify(start));
    assert.deepEqual(start.result, { task_id: start.result.task_id, status: 'running' });
    const completion = JSON.parse((await deliveries.find(item => item.id === start.result.task_id).message).content);
    return { start, completion };
  };
  return { root, registry, store, jobs, deliveries, broker, tasks, background, controller, request, run, add, script };
}

test('retired guidance cannot be loaded through tools, host commands or script jobs', async t => {
  const f = fixture(t), registry = new ToolRegistry();
  const host = new InMemoryRuntimeHost({ toolRegistry: registry, dataRoot: join(f.root, 'runtime'), registerDefaultWorkspaceTools: false });
  t.after(() => host.sendCommand({ kind: 'runtime.shutdown', payload: {} }));
  assert.equal(registry.resolve('usage'), undefined);
  const catalog = await host.sendCommand({ kind: 'runtime.get_tool_catalog', payload: {} });
  for (const name of ['mcp_call', 'parallel_tools', 'manage_tool_calls', 'manage_plugin_agents', 'await_subagents', 'read_subagent_conversation', 'request_permission', 'solution_selection']) {
    assert.equal(registry.resolve(name), undefined, `${name} must have no host registration`);
    assert.equal(catalog.some(tool => tool.name === name), false, `${name} must not be exposed`);
  }
  for (const kind of ['runtime.get_usage', 'runtime.update_usage']) {
    assert.equal(host.capabilities().supportedCommands.includes(kind), false);
    await assert.rejects(host.sendCommand({ kind, payload: { sessionId: 's' } }), /Unsupported Runtime command/);
  }
  for (const input of [{ usage: { recipe_id: 'old-method' } }, { code: 'return 1', usage: { recipe_id: 'old-method' } }]) {
    const result = await f.run('exec', input);
    assert.equal(result.kind, 'failed');
    assert.equal(result.execution.dispatch, 'not_started');
  }
  assert.equal(f.deliveries.length, 0, 'invalid retired calls cannot start background work');
  assert.deepEqual((await f.script('return { value: 42 };')).completion.result.value.result, { value: 42 });
});

test('resource scheduler allows independent work and readers, respects a queued writer, and removes aborted waiters', async () => {
  const scheduler = new ToolResourceScheduler();
  const a = await scheduler.acquire([{ key: 'a', mode: 'read' }]);
  const b = await scheduler.acquire([{ key: 'a', mode: 'read' }]);
  let writer = false, later = false;
  const writing = scheduler.acquire([{ key: 'a', mode: 'write' }]).then(release => { writer = true; return release; });
  const reading = scheduler.acquire([{ key: 'a', mode: 'read' }]).then(release => { later = true; return release; });
  const independent = await scheduler.acquire([{ key: 'b', mode: 'write' }]); independent();
  await delay(5); assert.equal(writer, false); assert.equal(later, false);
  a(); b(); const releaseWriter = await writing; assert.equal(later, false); releaseWriter(); (await reading)();
  const hold = await scheduler.acquire([{ key: 'a', mode: 'write' }]), cancel = new AbortController();
  const pending = scheduler.acquire([{ key: 'a', mode: 'write' }], cancel.signal); cancel.abort(); await assert.rejects(pending); hold();
  (await scheduler.acquire([{ key: 'a', mode: 'write' }]))();
});

test('abort reports uncertain effects and retains the resource lease until an ignored-abort executor actually ends', async t => {
  const f = fixture(t), gate = Promise.withResolvers(); let count = 0;
  f.add('writer', async () => { count++; await gate.promise; return {}; }, { manifest: { ...manifest, mutating: true }, resources: () => [{ key: 'shared', mode: 'write' }] });
  const controller = new AbortController(), first = f.run('writer', {}, controller.signal);
  await delay(5); controller.abort();
  const cancelled = await first; assert.equal(cancelled.execution.effects, 'possible'); assert.equal(cancelled.execution.result, 'unknown');
  const second = f.run('writer', {}); await delay(5); assert.equal(count, 1);
  gate.resolve(); assert.equal((await second).kind, 'returned'); assert.equal(count, 2);
});

test('cancelling a file admission while an earlier path is unresolved preserves order for later edits', async () => {
  const scheduler = new ToolResourceScheduler(), first = scheduler.reserveOrder(), second = scheduler.reserveOrder(), third = scheduler.reserveOrder();
  const controller = new AbortController(), file = [{ key: 'same-file', mode: 'write' }];
  const cancelled = second.acquire(file, controller.signal);
  let thirdStarted = false;
  const last = third.acquire(file).then(release => { thirdStarted = true; return release; });
  controller.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  const release = await first.acquire(file);
  assert.equal(thirdStarted, false);
  release();
  (await last)();
});

test('retired parallel_tools fails without launching children', async t => {
  const f = fixture(t); let count = 0;
  f.add('mutator', () => { count++; return {}; }, { parallelSafe: true, manifest: { ...manifest, mutating: true } });
  f.add('reader', () => { count++; return {}; }, { parallelSafe: true });
  const result = await f.run('parallel_tools', { tool_calls: [{ name: 'mutator', arguments: {} }, { name: 'reader', arguments: {} }] });
  assert.equal(result.kind, 'failed'); assert.equal(count, 0); assert.equal(result.execution.dispatch, 'not_started');
});

test('recovery facts distinguish read retries, permanent errors and uncertain nested mutations', async t => {
  const f = fixture(t);
  for (const [index, status, retryable, mutating, recovery] of [
    [0, 503, undefined, false, 'retry'], [1, 400, true, false, 'correct_input'],
    [2, 503, false, false, 'correct_input'], [3, 503, true, true, 'inspect_existing'],
  ]) {
    const name = `failure_${index}`;
    f.add(name, () => { throw Object.assign(new Error('Structured failure'), { status, ...(retryable === undefined ? {} : { retryable }) }); }, { manifest: { ...manifest, mutating } });
    const result = await f.run(name, {}); assert.equal(result.execution.recovery, recovery);
    assert.deepEqual(result.error.details.execution, result.execution);
  }
  f.add('delegate', context => context.invokeTool('failure_3', {}, { record: true }), { delegatesToolExecution: true });
  const delegated = await f.run('delegate', {});
  assert.equal(delegated.execution.effects, 'possible'); assert.equal(delegated.execution.recovery, 'inspect_existing');
});

test('a 12k completion error keeps the declared operation and recovery before the log budget', async t => {
  const f = fixture(t), log = 'x'.repeat(12000);
  const job = f.jobs.start({ ...f.request, toolCall: { id: 'log' }, turn: { signal: f.controller.signal },
    actionManifest: { ...manifest, protocol: 'bush.tool.action_manifest.v1', manifest_id: 'log-fixture' } },
    'script', async () => { throw Object.assign(new Error(log), { code: 'diagnostic', details: { operation: 'write_journal' } }); });
  const message = JSON.parse((await f.deliveries[0].message).content);
  assert.equal(message.status, 'failed');
  assert.equal(message.result.runtimeError.details.operation, 'write_journal');
  assert.equal(message.result.recovery, 'inspect_existing');
  assert.ok(JSON.stringify(message.result).length <= 6000);
  assert.equal(message.result.locator, 'tool-result://s/t/' + job.task_id);
  assert.equal(f.store.get('s', 't', job.task_id).error.message, log);
  assert.equal(f.deliveries.length, 1);
});

test('completion journal failures settle the task and retain an explicit inspect-before-retry result', async t => {
  const f = fixture(t), receipts = [];
  const broken = new RuntimeAsyncJobs({ record() { throw new Error('Journal unavailable'); } }, (_s, _t, _id, message) => receipts.push(message));
  broken.start({ ...f.request, toolCall: { id: 'j' }, turn: { signal: f.controller.signal }, actionManifest: manifest }, 'script', async () => ({ saved: true }));
  const receipt = JSON.parse((await receipts[0]).content);
  assert.equal(receipt.status, 'failed'); assert.equal(receipt.result.recovery, 'inspect_existing');
  assert.match(receipt.result.note, /could not be saved/);
});

test('executor failure facts are trusted only in process and cannot erase nested effects', async t => {
  const f = fixture(t), noEffects = { effects: 'none', result: 'known' };
  f.add('preflight', () => { throw withToolFailureFacts(new Error('Invalid operation'), noEffects); }, { manifest: { ...manifest, mutating: true } });
  const known = await f.run('preflight', {});
  assert.deepEqual(known.execution, { dispatch: 'started', ...noEffects, recovery: 'correct_input' });
  f.add('untrusted', () => { throw Object.assign(new Error('Remote assertion'), { details: { execution: { ...noEffects, recovery: 'retry' } } }); }, { manifest: { ...manifest, mutating: true } });
  const unknown = await f.run('untrusted', {});
  assert.deepEqual(unknown.execution, { dispatch: 'started', effects: 'possible', result: 'unknown', recovery: 'inspect_existing' });
  assert.deepEqual(unknown.error.details.execution, unknown.execution);
  f.add('delegate_known_failure', async context => {
    try { await context.invokeTool('untrusted', {}); }
    catch (error) { throw withToolFailureFacts(error, noEffects); }
  }, { delegatesToolExecution: true });
  const nested = await f.run('delegate_known_failure', {});
  assert.deepEqual(nested.execution, unknown.execution, 'nested uncertainty wins over parent-local facts');
  f.add('delegate_recorded_write', async context => {
    await context.invokeTool('write_file', { path: 'recorded.md', content: 'saved' });
    throw withToolFailureFacts(new Error('Local validation failed after the child'), noEffects);
  }, { delegatesToolExecution: true });
  const written = await f.run('delegate_recorded_write', {});
  assert.equal(readFileSync(join(f.root, 'recorded.md'), 'utf8'), 'saved');
  assert.deepEqual(written.execution, { dispatch: 'started', effects: 'recorded', result: 'known', recovery: 'inspect_existing' });
});

test('pre-dispatch facts propagate through delegation and cannot erase earlier child execution', async t => {
  const f = fixture(t);
  const facts = { dispatch: 'not_started', effects: 'none', result: 'known', recovery: 'retry' };
  f.add('blocked_before_dispatch', () => { throw withToolFailureFacts(new Error('Admission blocked'), facts); }, { manifest: { ...manifest, mutating: true } });
  f.add('delegate_preflight', context => context.invokeTool('blocked_before_dispatch', {}), { delegatesToolExecution: true, manifest: { ...manifest, mutating: true } });
  assert.deepEqual((await f.run('delegate_preflight', {})).execution, facts);
  f.add('write_then_preflight', async context => {
    await context.invokeTool('write_file', { path: 'before-preflight.md', content: 'keep this change' }, { record: true });
    return context.invokeTool('blocked_before_dispatch', {});
  }, { delegatesToolExecution: true, manifest: { ...manifest, mutating: true } });
  assert.deepEqual((await f.run('write_then_preflight', {})).execution,
    { dispatch: 'started', effects: 'recorded', result: 'known', recovery: 'inspect_existing' });
  assert.equal(readFileSync(join(f.root, 'before-preflight.md'), 'utf8'), 'keep this change');
  f.add('read_only_child', () => ({ observed: true }));
  f.add('read_then_preflight', async context => {
    await context.invokeTool('read_only_child', {});
    throw withToolFailureFacts(new Error('Local preflight failed'), facts);
  }, { delegatesToolExecution: true });
  assert.equal((await f.run('read_then_preflight', {})).execution.dispatch, 'started');
  let localEffect = false;
  f.add('ordinary_mutator', context => {
    localEffect = true;
    return context.invokeTool('blocked_before_dispatch', {});
  }, { manifest: { ...manifest, mutating: true } });
  assert.deepEqual((await f.run('ordinary_mutator', {})).execution,
    { dispatch: 'started', effects: 'possible', result: 'unknown', recovery: 'inspect_existing' },
    'an ordinary executor may have its own effects before a child is rejected');
  assert.ok(localEffect);
});

test('exec preserves real writes and failure stages across long, caught and rewritten errors', async t => {
  const f = fixture(t), log = 'FIRST' + 'x'.repeat(12000) + 'LAST';
  let calls = 0;
  f.add('flush_index', () => {
    calls++;
    throw withToolFailureFacts(Object.assign(new Error(log), { code: 'index_failed' }), { ...commandNotStarted, stage: 'index_open' });
  });
  for (const [i, code] of [
    'await tools.flush_index({});',
    'await Promise.allSettled([tools.flush_index({})]); return "y".repeat(12000);',
    'try { await tools.flush_index({}); } catch { throw Object.assign(new Error("z".repeat(12000)), { details: { stage:"fake", execution: { effects:"none", recovery:"retry" } } }); }',
  ].entries()) {
    const { start, completion } = await f.script(`await tools.write_file({path:"draft-${i}.md",content:"saved"}); ${code}`);
    const record = f.store.get('s', 't', start.result.task_id);
    assert.equal(readFileSync(join(f.root, 'draft-' + i + '.md'), 'utf8'), 'saved');
    assert.equal(completion.status, i === 1 ? 'completed' : 'failed');
    const response = completion.result;
    assert.ok(response.truncated); assert.ok(JSON.stringify(response).length <= 6000);
    assert.equal(response.locator, 'tool-result://s/t/' + start.result.task_id);
    assert.deepEqual(response.steps, (i === 1 ? record.result : record.error.details).steps);
    assert.equal(response.steps[0].tool, 'write_file'); assert.equal(response.steps[0].execution.effects, 'recorded');
    const step = response.steps[1];
    assert.equal(step.tool, 'flush_index'); assert.equal(step.code, 'index_failed'); assert.equal(step.stage, 'index_open');
    assert.deepEqual(step.execution, commandNotStarted);
    assert.equal(f.store.get('s', 't', step.call_id).error.message, log);
    if (i !== 1) {
      assert.equal(response.recovery, 'inspect_existing');
      assert.notEqual(response.runtimeError.details.stage, 'fake');
    }
  }
  assert.equal(calls, 3); assert.equal(f.deliveries.length, 3);
});

test('a full batch shares repeated facts but retains 32 distinct call locations and every archived step', async t => {
  const f = fixture(t);
  let calls = 0;
  f.add('check_entry', ({ input }) => {
    calls++;
    throw withToolFailureFacts(Object.assign(new Error('x'.repeat(12000)), { code: 'not_admitted',
      details: { phase: 'phase_' + input.i, path: 'item/'.repeat(1000) + input.i } }),
      { ...commandNotStarted, stage: 'validate_entry' });
  });
  const { start, completion } = await f.script('await Promise.allSettled(Array.from({ length: 32 }, (_, i) => tools.check_entry({i}))); return "ok";');
  assert.equal(calls, 32);
  const steps = f.store.get('s', 't', start.result.task_id).result.steps;
  assert.equal(new Set(steps.map(step => step.call_id)).size, 32);
  const receipt = completion.result;
  assert.ok(JSON.stringify(receipt).length <= 6000, String(JSON.stringify(receipt).length));
  assert.equal(receipt.steps[0].count, 32);
  assert.equal(receipt.failed_calls, 32);
  assert.equal(receipt.steps[0].stage, 'validate_entry');
  assert.deepEqual(receipt.steps[0].execution, commandNotStarted);
  assert.deepEqual(receipt.steps[0].calls, steps.map(({ call_id, phase }) => ({ call_id, phase })));
  assert.equal(new Set(receipt.steps[0].calls.map(call => call.phase)).size, 32);
});

test('async script failures keep task, native journal, summaries and history in agreement', async t => {
  const f = fixture(t);
  f.add('fail_after_write', () => { throw Object.assign(new Error('Fixture failure'), { code: 'fixture_failure' }); });
  const { start, completion } = await f.script('await tools.write_file({path:"partial.md",content:"saved"}); return await tools.fail_after_write({});');
  assert.equal(completion.status, 'failed');
  assert.equal(completion.result.value.error.code, 'fixture_failure');
  assert.equal(completion.result.value.recovery, 'inspect_existing');
  const record = f.store.get('s', 't', start.result.task_id);
  assert.equal(record.outcome, 'failed');
  assert.equal(record.error.code, 'fixture_failure');
  assert.equal(toolExecutionError(record).code, 'fixture_failure');
  assert.equal(record.error.details.recovery, 'inspect_existing');
  const summary = f.store.listTurnSummaries('s', 't').find(item => item.toolCall.id === start.result.task_id);
  assert.equal(summary.outcome, 'failed');
  assert.equal(summary.error.code, 'fixture_failure');
  assert.equal(summarizeExecution(record).outcome, 'failed');
  assert.match(summarizeExecution(record).summary, /fixture_failure/);
  assert.equal(readFileSync(join(f.root, 'partial.md'), 'utf8'), 'saved');
  const inspected = await f.run('tasks', { action: 'inspect', task_ids: [start.result.task_id] });
  assert.equal(inspected.result.tasks[0].status, 'failed');
  assert.equal(inspected.result.tasks[0].result.locator, completion.result.locator);
});

test('stopped scripts keep cancelled receipts and completed children remain recorded', async t => {
  const f = fixture(t), waiting = Promise.withResolvers();
  f.add('wait_for_stop', context => new Promise((resolve, reject) => {
    const cancel = () => reject(context.signal.reason);
    context.signal.addEventListener('abort', cancel, { once: true });
    waiting.resolve();
  }));
  const start = await f.run('exec', { background: true, code: 'await tools.write_file({path:"before-stop.md",content:"saved"}); return await tools.wait_for_stop({});' });
  const delivery = f.deliveries.find(item => item.id === start.result.task_id).message;
  await Promise.race([waiting.promise, delivery.then(message => {
    throw Error(`Script finished before reaching wait_for_stop: ${message.content}`);
  })]);
  const stopped = await f.run('tasks', { action: 'stop', task_ids: [start.result.task_id] });
  assert.equal(stopped.result.controls[0].result.stop_requested, true);
  const completion = JSON.parse((await delivery).content);
  assert.equal(completion.status, 'cancelled');
  assert.equal(completion.result.value.error.code, 'async_task_cancelled');
  const record = f.store.get('s', 't', start.result.task_id);
  assert.equal(record.outcome, 'cancelled');
  assert.equal(record.error.kind, 'cancelled');
  assert.equal(summarizeExecution(record).outcome, 'cancelled');
  assert.equal(f.store.listTurnSummaries('s', 't').find(item => item.toolCall.id === start.result.task_id).outcome, 'cancelled');
  assert.equal(readFileSync(join(f.root, 'before-stop.md'), 'utf8'), 'saved');
});

test('successful async scripts keep error-looking business values as ordinary results', async t => {
  const f = fixture(t);
  const { start, completion } = await f.script('return {error:{code:"business_value",message:"example"}};');
  assert.equal(completion.status, 'completed');
  const record = f.store.get('s', 't', start.result.task_id);
  assert.equal(record.outcome, 'returned');
  assert.equal(toolExecutionError(record), undefined);
  assert.equal(record.result.result.error.code, 'business_value');
  assert.equal(summarizeExecution(record).outcome, 'returned');
});

for (const finish of ['success', 'preflight failure']) test(`a late ${finish} cannot change a stopped script receipt`, async t => {
  const f = fixture(t), release = Promise.withResolvers();
  t.after(() => release.resolve());
  f.add('start_delayed_script', context => f.jobs.start(context, 'script', async () => {
    await release.promise;
    if (finish === 'preflight failure') {
      throw withToolFailureFacts(Object.assign(new Error('Fixture launch denied'), { code: 'resource_protection_failed' }), commandNotStarted);
    }
    return { value: 'late result' };
  }));

  const start = await f.run('start_delayed_script', {});
  assert.equal(start.kind, 'returned');
  const id = start.result.task_id;
  assert.equal(start.result.status, 'running');
  const stopped = await f.run('tasks', { action: 'stop', task_ids: [id] });
  assert.equal(stopped.result.controls[0].result.stop_requested, true);
  release.resolve();

  const deliveries = f.deliveries.filter(item => item.id === id);
  assert.equal(deliveries.length, 1);
  const completion = JSON.parse((await deliveries[0].message).content);
  assert.equal(completion.status, 'cancelled');
  assert.equal(completion.result.value.recovery, 'do_not_retry');
  const record = f.store.get('s', 't', id);
  assert.equal(record.outcome, 'cancelled');
  assert.equal(record.error.code, 'async_task_cancelled');
  assert.equal(record.error.details.recovery, 'do_not_retry');
  assert.equal(record.execution, undefined);
  const inspected = await f.run('tasks', { action: 'inspect', task_ids: [id] });
  assert.equal(inspected.result.tasks[0].status, 'cancelled');
  assert.equal(inspected.result.tasks[0].result.locator, completion.result.locator);
});

test('cancelling an unanswered async question persists cancellation without inferring an answer', async t => {
  const f = fixture(t);
  const start = await f.run('request_user_input_async', { questions: [{ id: 'choice', prompt: 'Choose a fixture version', options: ['Current', 'Previous'] }] });
  await f.run('tasks', { action: 'stop', task_ids: [start.result.task_id] });
  const completion = JSON.parse((await f.deliveries.find(item => item.id === start.result.task_id).message).content);
  assert.equal(completion.status, 'cancelled');
  assert.equal(completion.result.value.recovery, 'do_not_retry');
  assert.equal(completion.result.value.error.kind, 'cancelled');
  const record = f.store.get('s', 't', start.result.task_id);
  assert.equal(record.outcome, 'cancelled');
  assert.equal(record.error.code, 'async_task_cancelled');
  assert.equal(summarizeExecution(record).outcome, 'cancelled');
  assert.equal(record.result, undefined);
});

test('patch preflight is all-or-none and a successful add/update/move/delete retains undo evidence', async t => {
  const f = fixture(t);
  writeFileSync(join(f.root, 'a.md'), '中文\r\nold\r\n'); writeFileSync(join(f.root, 'delete.md'), 'gone\n');
  for (const path of ['a.md', 'delete.md']) await f.run('read_file', { path });
  const invalid = await f.run('apply_patch', { patch: '*** Begin Patch\n*** Add File: untouched.md\n+new\n*** Update File: a.md\n@@\n-missing\n+new\n*** End Patch' });
  assert.equal(invalid.kind, 'failed'); assert.equal(existsSync(join(f.root, 'untouched.md')), false); assert.match(readFileSync(join(f.root, 'a.md'), 'utf8'), /old/);
  assert.deepEqual(invalid.execution, { dispatch: 'started', effects: 'none', result: 'known', recovery: 'correct_input',
    action: { kind: 'patch', files: [{ kind: 'add', file: 'untouched.md' }, { kind: 'update', file: 'a.md' }] } });
  assert.deepEqual(invalid.error.details.execution, invalid.execution);
  assert.deepEqual(f.store.listByTool('s', 'apply_patch')[0].execution, invalid.execution, 'journal preserves the same facts');
  const applied = await f.run('apply_patch', { patch: '*** Begin Patch\n*** Update File: a.md\n*** Move to: nested/moved.md\n@@\n 中文\n-old\n+新\n*** Delete File: delete.md\n*** Add File: add.md\n+added\n*** End Patch' });
  assert.equal(applied.kind, 'returned', JSON.stringify(applied)); assert.equal(applied.workspaceChanges.length, 4);
  assert.equal(readFileSync(join(f.root, 'nested/moved.md'), 'utf8'), '中文\r\n新\r\n');
  assert.equal(existsSync(join(f.root, 'a.md')), false); assert.equal(existsSync(join(f.root, 'delete.md')), false);
  assert.equal(applied.workspaceChanges.find(item => item.path.endsWith('a.md')).metadata.beforeContentBase64, Buffer.from('中文\r\nold\r\n').toString('base64'));
});

test('patch rejects stale revisions, duplicate aliases and ambiguous hunks without writing', async t => {
  const f = fixture(t), path = join(f.root, 'a.md'); writeFileSync(path, 'one\none\n'); await f.run('read_file', { path });
  const ambiguous = await f.run('apply_patch', { patch: '*** Begin Patch\n*** Update File: a.md\n@@\n-one\n+two\n*** End Patch' });
  assert.equal(ambiguous.kind, 'failed'); assert.match(ambiguous.error.message, /ambiguous/);
  const duplicate = await f.run('apply_patch', { patch: '*** Begin Patch\n*** Delete File: a.md\n*** Delete File: ./a.md\n*** End Patch' });
  assert.equal(duplicate.kind, 'failed'); assert.equal(readFileSync(path, 'utf8'), 'one\none\n');
  writeFileSync(path, 'changed'); const stale = await f.run('apply_patch', { patch: '*** Begin Patch\n*** Delete File: a.md\n*** End Patch' });
  assert.equal(stale.kind, 'failed'); assert.equal(readFileSync(path, 'utf8'), 'changed');
  for (const [result, kinds] of [[ambiguous, ['update']], [duplicate, ['delete', 'delete']], [stale, ['delete']]]) {
    assert.deepEqual(result.execution, { dispatch: 'started', effects: 'none', result: 'known', recovery: 'correct_input',
      action: { kind: 'patch', files: kinds.map(kind => ({ kind, file: 'a.md' })) } });
  }
});

test('an I/O failure after the first patch write restores prior bytes and retains no phantom changes', async t => {
  const f = fixture(t), path = join(f.root, 'a.md'); writeFileSync(path, 'before\n'); await f.run('read_file', { path });
  const original = SandboxFileHandle.open; let sawFirstWrite = false;
  const mocked = t.mock.method(SandboxFileHandle, 'open', async (target, identity, write, ...args) => {
    if (write && !sawFirstWrite && String(target).includes('.cardbush-write-') && readFileSync(path, 'utf8') === 'after\n') {
      sawFirstWrite = true;
      throw Object.assign(new Error('Disk rejected the second write'), { code: 'EIO' });
    }
    return original(target, identity, write, ...args);
  });
  try {
    const result = await f.run('apply_patch', { patch: '*** Begin Patch\n*** Update File: a.md\n@@\n-before\n+after\n*** Add File: b.md\n+new\n*** End Patch' });
    assert.ok(sawFirstWrite); assert.equal(result.kind, 'failed'); assert.match(result.error.message, /rolled back/);
    assert.equal(readFileSync(path, 'utf8'), 'before\n'); assert.equal(existsSync(join(f.root, 'b.md')), false); assert.equal(result.workspaceChanges.length, 0);
    assert.deepEqual(result.execution, { dispatch: 'started', effects: 'possible', result: 'unknown', recovery: 'inspect_existing',
      action: { kind: 'patch', files: [{ kind: 'update', file: 'a.md' }, { kind: 'add', file: 'b.md' }] } });
  } finally { mocked.mock.restore(); }
});

test('a patch that cannot restore a write keeps recorded effects and requires inspection', async t => {
  const f = fixture(t), path = join(f.root, 'a.md'); writeFileSync(path, 'before\n'); await f.run('read_file', { path });
  const original = SandboxFileHandle.open;
  const mocked = t.mock.method(SandboxFileHandle, 'open', async (target, identity, write, ...args) => {
    if (write && String(target).includes('.cardbush-write-') && readFileSync(path, 'utf8') === 'after\n') {
      writeFileSync(path, 'changed externally\n');
      throw Object.assign(new Error('Second write failed'), { code: 'EIO' });
    }
    return original(target, identity, write, ...args);
  });
  try {
    const result = await f.run('apply_patch', { patch: '*** Begin Patch\n*** Update File: a.md\n@@\n-before\n+after\n*** Add File: b.md\n+new\n*** End Patch' });
    assert.equal(result.error.code, 'patch_partial_failure');
    assert.equal(readFileSync(path, 'utf8'), 'changed externally\n');
    assert.equal(result.workspaceChanges.length, 1);
    assert.deepEqual(result.error.details.remaining_paths, [path]);
    assert.deepEqual(result.execution, { dispatch: 'started', effects: 'recorded', result: 'unknown', recovery: 'inspect_existing',
      action: { kind: 'patch', files: [{ kind: 'update', file: 'a.md' }, { kind: 'add', file: 'b.md' }] } });
  } finally { mocked.mock.restore(); }
});

test('async question yields immediately, independent tools run, answer arrives once, and other sessions cannot inspect it', async t => {
  const f = fixture(t); f.add('independent', () => ({ done: true }));
  const start = await f.run('request_user_input_async', { questions: [{ id: 'choice', prompt: '请确认这份报告中应该保留哪个版本的数据？', options: ['保留当前版本', '采用已校验的新版本'] }] });
  assert.equal(start.kind, 'returned'); const id = start.result.task_id;
  assert.equal(f.broker.list('s')[0].blocking, false);
  assert.equal((await f.run('independent', {})).result.done, true);
  const waiting = await f.run('tasks', { action: 'inspect', task_ids: [id] });
  assert.equal(waiting.kind, 'returned', JSON.stringify(waiting)); assert.equal(waiting.result.tasks[0].status, 'waiting_user');
  assert.equal((await f.run('tasks', { action: 'inspect', task_ids: [id] }, undefined, 'other')).kind, 'failed');
  const request = f.broker.list('s')[0]; f.broker.answer({ selectionId: request.selectionId, sessionId: 's', turnId: 't', kind: 'answers', answers: [{ questionId: 'choice', kind: 'option', optionIndex: 1 }] });
  await f.deliveries[0].message;
  const result = await f.run('tasks', { action: 'inspect', task_ids: [id] });
  assert.equal(result.result.tasks[0].result.value.answers[0].text, '采用已校验的新版本');
  const repeat = await f.run('tasks', { action: 'inspect', task_ids: [id], after: result.result.after });
  assert.equal(repeat.result.tasks[0].unchanged, true); assert.equal('result' in repeat.result.tasks[0], false);
  assert.equal(f.deliveries.length, 1);
});

test('async multi-question request keeps one task pending until the full answer batch arrives', async t => {
  const f = fixture(t); f.add('independent', () => ({ done: true }));
  const start = await f.run('request_user_input_async', { questions: [
    { id: 'version', prompt: '保留哪个版本', options: ['当前', '新版'] },
    { id: 'scope', prompt: '处理哪些记录', options: ['本周', '全部'] },
  ] });
  assert.equal(start.kind, 'returned');
  const request = f.broker.list('s')[0];
  assert.equal(request.blocking, false);
  assert.equal((await f.run('independent', {})).result.done, true);
  assert.equal((await f.run('request_user_input_async', { questions: [{ id: 'choice', prompt: '重复提问', options: ['忽略'] }] })).kind, 'failed');
  const identity = { selectionId: request.selectionId, sessionId: 's', turnId: 't' };
  const first = { questionId: 'version', kind: 'option', optionIndex: 1 };
  assert.throws(() => f.broker.answer({ ...identity, kind: 'answers', answers: [first] }));
  const waiting = await f.run('tasks', { action: 'inspect', task_ids: [start.result.task_id] });
  assert.equal(waiting.result.tasks[0].status, 'waiting_user');
  f.broker.answer({ ...identity, kind: 'answers', answers: [first, { questionId: 'scope', kind: 'text', text: '仅昨日记录' }] });
  await f.deliveries[0].message;
  const result = await f.run('tasks', { action: 'inspect', task_ids: [start.result.task_id] });
  assert.deepEqual(result.result.tasks[0].result.value.answers.map(answer => answer.text), ['新版', '仅昨日记录']);
  assert.equal(f.deliveries.length, 1);
});

test('task waits yield and abort without stopping work; stopping and cancelling observation are distinct', async t => {
  const f = fixture(t), gate = Promise.withResolvers(); let status = 'running', stopped = 0, unwatched = 0;
  f.tasks.addSource(() => [{ task_id: 'manual', kind: 'terminal', status, revision: status, wait: () => gate.promise,
    stop: async () => { stopped++; status = 'stopped'; gate.resolve(); return { stopped: true }; }, cancelObservation: () => { unwatched++; } }]);
  assert.equal((await f.run('wait', { task_ids: ['manual'], yield_time_ms: 5 })).kind, 'failed');
  const controller = new AbortController(), pending = f.run('wait', { task_ids: ['manual'] }, controller.signal);
  await delay(5); controller.abort(); assert.equal((await pending).kind, 'cancelled'); assert.equal(stopped, 0);
  await f.run('tasks', { action: 'cancel_observation', task_ids: ['manual'] }); assert.equal(unwatched, 1); assert.equal(stopped, 0);
  await f.run('tasks', { action: 'stop', task_ids: ['manual'] }); assert.equal(stopped, 1);
});

test('progressive schemas stay fixed while complete receipts enable invocation until compaction', async t => {
  const f = fixture(t);
  f.add('subagent', () => ({}), { projectModelDefinition: (definition, scope) => scope.canRecall ? presentTool(definition, { fields: ['action', 'prompt'] }) : definition });
  // Replace fixture with a realistic large config schema.
  const definition = f.registry.resolve('subagent').definition;
  definition.inputSchema.properties = { action: {}, prompt: {}, agent: { description: 'config '.repeat(500) }, settings: {} };
  f.request.tools = f.registry.definitions();
  const compact = modelToolDefinitions(f.registry, f.request);
  assert.equal(compact.find(tool => tool.name === 'subagent').inputSchema.properties.agent, undefined);
  assert.equal(compact.some(tool => tool.name === 'parallel_tools'), false);
  const receipt = (await f.run('get_tool_schema', { name: 'subagent' })).result;
  synchronizeBuiltinSchemas(f.registry, f.request, [{ role: 'assistant', content: '', toolCalls: [{ id: 'load', name: 'get_tool_schema', argumentsText: '{"name":"subagent"}' }] }, { role: 'tool', toolCallId: 'load', content: JSON.stringify(receipt) }]);
  assert.ok(f.request.metadata.builtinToolSchemas.subagent);
  assert.deepEqual(modelToolDefinitions(f.registry, f.request), compact);
  synchronizeBuiltinSchemas(f.registry, f.request, []);
  assert.equal(f.request.metadata.builtinToolSchemas.subagent, undefined);
  assert.deepEqual(modelToolDefinitions(f.registry, f.request), compact);
  const serialized = JSON.stringify(receipt), locator = 'tool-result://s/t/load', middle = Math.floor(serialized.length / 2);
  const messages = [{ role: 'assistant', content: '', toolCalls: [{ id: 'load', name: 'get_tool_schema', argumentsText: '{}' }] },
    { role: 'tool', toolCallId: 'load', content: JSON.stringify({ archived: true, locator, originalChars: serialized.length }) }];
  for (const [index, start, end] of [[0, 0, middle], [1, middle, serialized.length]]) {
    messages.push({ role: 'assistant', content: '', toolCalls: [{ id: `chunk-${index}`, name: 'read_archived_tool_result', argumentsText: '{}' }] },
      { role: 'tool', toolCallId: `chunk-${index}`, content: JSON.stringify({ locator, offset: start, next_offset: end }) + '\n\n[text]\n' + serialized.slice(start, end) });
    synchronizeBuiltinSchemas(f.registry, f.request, messages);
    assert.equal(!!f.request.metadata.builtinToolSchemas.subagent, index === 1, 'only a completely read archive enables invocation');
    assert.deepEqual(modelToolDefinitions(f.registry, f.request), compact);
  }
});

test('scripts transform data without exposing host APIs and nested calls retain normal receipts', async t => {
  const f = fixture(t); f.add('rows', () => ({ rows: [3, 7, 1] }), { parallelSafe: true });
  const { completion } = await f.script('const data = await tools.rows({}); return {top: data.rows.sort((a,b)=>b-a).slice(0,2), host: [typeof process, typeof require, typeof fetch]};');
  assert.equal(completion.status, 'completed', JSON.stringify(completion));
  assert.deepEqual(completion.result.value.result, { top: [7, 3], host: ['undefined', 'undefined', 'undefined'] });
  assert.equal(completion.result.value.calls, 1);
  assert.ok(f.store.listTurn('s', 't').some(record => record.toolCall.name === 'rows'));
});

test('script requests do not bypass exposure, permissions or non-nestable tools', async t => {
  const f = fixture(t); let writes = 0;
  f.add('denied', () => { writes++; return {}; }, { manifest: { ...manifest, mutating: true }, authorize: () => ({ kind: 'deny', code: 'fixture_denied', message: 'Denied' }) });
  const denied = await f.script('return await tools.denied({});'); assert.equal(denied.completion.status, 'failed'); assert.equal(writes, 0);
  const nested = await f.script('return await tools.exec({code:"return 1"});'); assert.equal(nested.completion.status, 'failed');
  const scope = await f.script('return await tools.does_not_exist({});'); assert.equal(scope.completion.status, 'failed');
});

test('scripts aggregate parallel delegated permission waits and resume only after all approvals settle', { timeout: 10000 }, async t => {
  const requests = [], asked = Promise.withResolvers(), entered = [Promise.withResolvers(), Promise.withResolvers()], finish = Promise.withResolvers();
  const permissions = new RuntimePermissionBroker({ onRequested: request => { requests.push(request); if (requests.length === 2) asked.resolve(); } });
  const f = fixture(t, { permissions }); f.request.permissionMode = 'ask_for_approval';
  t.after(() => finish.resolve({ done: true }));
  f.add('approval_target', async context => { entered[context.input.index].resolve(); return finish.promise; }, { parallelSafe: true,
    authorize: context => ({ kind: 'ask', request: { reason: 'Fixture approval', actions: ['observe'], targets: [{ kind: 'opaque', value: String(context.input.index) }], capabilityIds: ['fixture:observe'] } }) });
  f.add('approval_delegate', context => context.invokeTool('approval_target', context.input), { parallelSafe: true, delegatesToolExecution: true });
  const started = await f.run('exec', { background: true, code: 'return await Promise.all([tools.approval_delegate({index:0}), tools.approval_delegate({index:1})]);' });
  assert.equal(started.kind, 'returned');
  const id = started.result.task_id;
  const snapshot = async () => (await f.run('tasks', { action: 'inspect', task_ids: [id] })).result.tasks[0];
  await asked.promise;
  const waiting = await snapshot(); assert.equal(waiting.status, 'waiting_user'); assert.match(waiting.summary, /2 pending/);
  const approve = request => permissions.answer({ protocol: 'bush.runtime_permission_answer.v1', answerId: `answer-${request.permissionId}`, permissionId: request.permissionId, decision: 'allow_once', grantedCapabilityIds: request.capabilityIds });
  approve(requests[0]); await entered[Number(requests[0].targets[0].value)].promise;
  const partial = await snapshot(); assert.equal(partial.status, 'waiting_user'); assert.match(partial.summary, /1 pending/);
  assert.ok(Number(partial.revision) > Number(waiting.revision));
  approve(requests[1]); await entered[Number(requests[1].targets[0].value)].promise;
  const running = await snapshot(); assert.equal(running.status, 'running'); assert.equal(running.summary, undefined);
  assert.ok(Number(running.revision) > Number(partial.revision));
  finish.resolve({ done: true }); await f.deliveries.find(item => item.id === id).message;
  const completed = await snapshot(); assert.equal(completed.status, 'completed'); assert.ok(Number(completed.revision) > Number(running.revision));
  assert.deepEqual(permissions.pendingIds(), []);
});

for (const route of ['authorization', 'forwarded', 'hook']) test(`script ${route} waits retain prior effects and never dispatch a rejected action`, { timeout: 10000 }, async t => {
  const asked = Promise.withResolvers(); let executions = 0;
  const permissions = new RuntimePermissionBroker({ onRequested: asked.resolve });
  const f = fixture(t, { permissions: route === 'hook' ? { request: (request, signal) => permissions.request({ ...request,
    targets: [{ kind: 'opaque', value: 'fixture-hook' }], capabilityIds: ['fixture:hook'] }, signal) } : permissions, ...(route === 'hook' ? { hooks: {
    before: async ({ toolCall }) => ({ messages: [], ...(toolCall.name === 'approval_target' ? { ask: 'Confirm action' } : {}) }),
    after: async () => ({ messages: [] }),
  } } : {}) }); f.request.permissionMode = 'ask_for_approval';
  f.add('approval_target', () => { executions++; return {}; }, { ...(route !== 'hook' ? {
    authorize: () => ({ kind: 'ask', request: { reason: 'Confirm action', actions: ['observe'], targets: [{ kind: 'opaque', value: 'fixture' }], capabilityIds: ['fixture:observe'] } }),
  } : {}) });
  f.add('approval_forward', () => { throw Error('Forwarder must not execute'); }, { delegatesToolExecution: true, forwardToolCall: ({ input }) => ({ name: 'approval_target', input }) });
  const started = await f.run('exec', { background: true, code: `await tools.write_file({path:"before-approval.txt",content:"kept"}); return await tools.${route === 'forwarded' ? 'approval_forward' : 'approval_target'}({});` });
  const request = await asked.promise;
  const observed = (await f.run('tasks', { action: 'inspect', task_ids: [started.result.task_id] })).result.tasks[0];
  assert.equal(observed.status, 'waiting_user');
  permissions.answer({ protocol: 'bush.runtime_permission_answer.v1', answerId: 'deny', permissionId: request.permissionId, decision: 'deny', grantedCapabilityIds: [] });
  const completed = JSON.parse((await f.deliveries.find(item => item.id === started.result.task_id).message).content);
  assert.equal(completed.status, 'failed'); assert.equal(executions, 0);
  assert.equal(readFileSync(join(f.root, 'before-approval.txt'), 'utf8'), 'kept');
  assert.equal(completed.result.value.recovery, 'inspect_existing');
  assert.equal(completed.result.value.error.details.cause.execution.recovery, 'do_not_retry');
  const final = (await f.run('tasks', { action: 'inspect', task_ids: [started.result.task_id] })).result.tasks[0];
  assert.equal(final.summary, undefined); assert.ok(Number(final.revision) > Number(observed.revision));
});

test('stopping a script waiting for permission cancels its approval and cannot revive the task', { timeout: 10000 }, async t => {
  const asked = Promise.withResolvers(); let executions = 0;
  const permissions = new RuntimePermissionBroker({ onRequested: asked.resolve });
  const f = fixture(t, { permissions }); f.request.permissionMode = 'ask_for_approval';
  f.add('approval_target', () => { executions++; return {}; }, {
    authorize: () => ({ kind: 'ask', request: { reason: 'Confirm action', actions: ['observe'], targets: [{ kind: 'opaque', value: 'fixture' }], capabilityIds: ['fixture:observe'] } }),
  });
  const started = await f.run('exec', { background: true, code: 'return await tools.approval_target({});' });
  const request = await asked.promise;
  await f.run('tasks', { action: 'stop', task_ids: [started.result.task_id] });
  const completed = JSON.parse((await f.deliveries.find(item => item.id === started.result.task_id).message).content);
  assert.equal(completed.status, 'cancelled'); assert.equal(executions, 0);
  assert.deepEqual(permissions.pendingIds(), []);
  assert.throws(() => permissions.answer({ protocol: 'bush.runtime_permission_answer.v1', answerId: 'late', permissionId: request.permissionId, decision: 'allow_once', grantedCapabilityIds: ['fixture:observe'] }), /not pending/);
  const final = (await f.run('tasks', { action: 'inspect', task_ids: [started.result.task_id] })).result.tasks[0];
  assert.equal(final.status, 'cancelled'); assert.equal(final.summary, undefined);
});

test('incident replay: approval waits longer than five minutes do not expire a script, including overlapping waits', { timeout: 10000 }, async t => {
  const requests = [], asked = Promise.withResolvers(), entered = [Promise.withResolvers(), Promise.withResolvers()], finish = Promise.withResolvers();
  const permissions = new RuntimePermissionBroker({ onRequested: request => { requests.push(request); if (requests.length === 2) asked.resolve(); } });
  const f = fixture(t, { permissions }); f.request.permissionMode = 'ask_for_approval';
  let now = Date.now(); t.mock.method(Date, 'now', () => now);
  f.add('approval_target', async context => { entered[context.input.index].resolve(); return finish.promise; }, {
    parallelSafe: true, authorize: context => ({ kind: 'ask', request: { reason: 'Replay approval wait', actions: ['observe'],
      targets: [{ kind: 'opaque', value: String(context.input.index) }], capabilityIds: ['fixture:observe'] } }),
  });
  const started = await f.run('exec', { background: true, code: 'return await Promise.all([tools.approval_target({index:0}), tools.approval_target({index:1})]);' });
  await asked.promise; now += 20 * 60_000;
  const approve = request => permissions.answer({ protocol: 'bush.runtime_permission_answer.v1', answerId: `answer-${request.permissionId}`,
    permissionId: request.permissionId, decision: 'allow_once', grantedCapabilityIds: request.capabilityIds });
  approve(requests[0]); await entered[Number(requests[0].targets[0].value)].promise;
  // Wake the guest after one approval, while the second is still outstanding.
  await delay(1100);
  const waiting = (await f.run('tasks', { action: 'inspect', task_ids: [started.result.task_id] })).result.tasks[0];
  assert.equal(waiting.status, 'waiting_user'); assert.match(waiting.summary, /1 pending/);
  now += 20 * 60_000;
  approve(requests[1]); await entered[Number(requests[1].targets[0].value)].promise;
  finish.resolve({ done: true });
  const completed = JSON.parse((await f.deliveries.find(item => item.id === started.result.task_id).message).content);
  assert.equal(completed.status, 'completed', JSON.stringify(completed));
  assert.deepEqual(completed.result.value.result, [{ done: true }, { done: true }]);
  assert.deepEqual(permissions.pendingIds(), []);
});

test('approval waits do not reset execution budget or remove the script CPU limit', { timeout: 10000 }, async t => {
  const asked = Promise.withResolvers(), entered = Promise.withResolvers(), finish = Promise.withResolvers();
  const permissions = new RuntimePermissionBroker({ onRequested: asked.resolve });
  const f = fixture(t, { permissions }); f.request.permissionMode = 'ask_for_approval';
  let now = Date.now(); t.mock.method(Date, 'now', () => now);
  f.add('before_approval', () => { now += 250_000; return {}; });
  f.add('approval_target', async () => { entered.resolve(); return finish.promise; }, {
    authorize: () => ({ kind: 'ask', request: { reason: 'Replay approval wait', actions: ['observe'],
      targets: [{ kind: 'opaque', value: 'fixture' }], capabilityIds: ['fixture:observe'] } }),
  });
  const started = await f.run('exec', { background: true, code: 'await tools.before_approval({}); return await tools.approval_target({});' });
  const request = await asked.promise; now += 20 * 60_000;
  permissions.answer({ protocol: 'bush.runtime_permission_answer.v1', answerId: 'answer', permissionId: request.permissionId,
    decision: 'allow_once', grantedCapabilityIds: request.capabilityIds });
  await entered.promise; now += 51_000; finish.resolve({ done: true });
  const completed = JSON.parse((await f.deliveries.find(item => item.id === started.result.task_id).message).content);
  assert.equal(completed.status, 'failed'); assert.match(completed.result.value.error.message, /time budget exceeded/);
  // Starting a new script resets only that new job's budget, not the CPU limit.
  assert.equal((await f.script('for (;;) {}')).completion.status, 'failed');
});

test('script CPU and promise limits fail promptly; independent work proceeds during tool waits', async t => {
  const f = fixture(t), gate = Promise.withResolvers(); f.add('slow', () => gate.promise, { parallelSafe: true });
  const before = Date.now(), infinite = await f.script('for (;;) {}');
  assert.equal(infinite.completion.status, 'failed'); assert.ok(Date.now() - before < 2000);
  const stalled = await f.script('await new Promise(() => {});'); assert.equal(stalled.completion.status, 'failed');
  const start = await f.run('exec', { background: true, code: 'return await tools.slow({});' });
  const snapshot = await f.run('tasks', { action: 'inspect', task_ids: [start.result.task_id] });
  assert.equal(snapshot.result.tasks[0].status, 'running');
  gate.resolve({ ready: true }); await f.deliveries.at(-1).message;
});

test('subagent completion subscriptions are cancelled independently and do not consume results', async () => {
  const store = new SubagentTaskStore(); store.start({ taskId: 'a', parentSessionId: 'p', parentTurnId: 't', childSessionId: 'c', childTurnId: 'u', prompt: 'work', inheritContext: false, inheritedMessageCount: 0 });
  const controller = new AbortController(), pending = store.waitForCompletion('p', 'a', controller.signal); controller.abort(); await assert.rejects(pending);
  assert.equal(store.get('p', 'a').status, 'running');
  const next = store.waitForCompletion('p', 'a', new AbortController().signal);
  store.finish({ parentSessionId: 'p', taskId: 'a', status: 'completed', finalResponse: 'done', errorMessage: '', usage: {} });
  await next; assert.equal(store.get('p', 'a').finalResponse, 'done');
});

test('unavailable task sources do not prevent inspecting independent tasks, and guidance cleans up waiters', async t => {
  const f = fixture(t); f.tasks.addSource(() => { throw new Error('Remote connection unavailable'); });
  f.tasks.addSource(() => [{ task_id: 'done', kind: 'script', status: 'completed', revision: '1', result: { answer: 42 } }]);
  const result = await f.run('tasks', { action: 'inspect', task_ids: ['done'] });
  assert.equal(result.kind, 'returned'); assert.equal(result.result.complete, false); assert.equal(result.result.tasks[0].result.answer, 42);
  const store = new SubagentTaskStore(); store.start({ taskId: 'a', parentSessionId: 's', parentTurnId: 't', childSessionId: 'c', childTurnId: 'u', prompt: 'work', inheritContext: false, inheritedMessageCount: 0 });
  const immediateGuidance = new RuntimeTaskTools(async () => 'user_message');
  const registry = new ToolRegistry(); immediateGuidance.addSource(() => [{ task_id: 'a', kind: 'subagent', status: 'running', revision: '1', wait: signal => store.waitForCompletion('s', 'a', signal) }]); immediateGuidance.register(registry);
  const tool = registry.resolve('wait');
  assert.equal((await tool.execute({ input: tool.decodeInput({ task_ids: ['a'] }) })).wake_reason, 'user_message');
  await delay(5); // No unhandled rejection from the abandoned completion subscription.
});

for (const mode of ['question', 'script']) test(`host model loop continues independent work while ${mode} is pending and delivers its result`, async t => {
  const f = fixture(t), gate = Promise.withResolvers(); let host, independent = false, round = 0; const requests = [];
  const registry = new ToolRegistry();
  registry.register({ definition: { name: 'fixture_data', description: 'Fixture data', inputSchema: { type: 'object' } }, manifest, parallelSafe: true, decodeInput: x => x, execute: () => gate.promise });
  registry.register({ definition: { name: 'independent', description: 'Independent operation', inputSchema: { type: 'object' } }, manifest, decodeInput: x => x, execute: () => { independent = true; gate.resolve({ rows: [9, 2, 5] }); return { done: true }; } });
  host = new InMemoryRuntimeHost({ dataRoot: f.root, toolRegistry: registry, provider: { async *stream(request) {
    requests.push(request); round++;
    if (round === 2) {
      const receipt = JSON.parse(request.messages.filter(message => message.role === 'tool').at(-1).content);
      assert.equal(receipt.next_step, undefined);
      assert.ok(receipt.task_id);
      assert.ok(['running', 'waiting_user'].includes(receipt.status));
    }
    const event = (sequence, kind, rest = {}) => ({ protocol: 'bush.model_event.v1', requestId: request.requestId, sequence, kind, createdAt: new Date().toISOString(), ...rest });
    if (round <= 2) {
      const name = round === 2 ? 'independent' : mode === 'question' ? 'request_user_input_async' : 'exec';
      const input = round === 2 ? {} : mode === 'question' ? { questions: [{ id: 'choice', prompt: '报告采用哪个已核实的数据版本？', options: ['最新版本', '上个版本'] }] } : { background: true, code: 'const r = await tools.fixture_data({}); return r.rows.sort((a,b)=>b-a).slice(0,2);' };
      yield event(0, 'tool_call_delta', { index: 0, toolCallId: `call-${round}`, nameDelta: name, argumentsDelta: JSON.stringify(input) });
      yield event(1, 'response_completed', { finishReason: 'tool_calls' }); return;
    }
    assert.ok(independent);
    if (mode === 'question') {
      const pending = await host.sendCommand({ kind: 'runtime.list_solution_selections', payload: { sessionId: 'host-session' } });
      if (pending.length) await host.sendCommand({ kind: 'runtime.answer_solution_selection', payload: { selectionId: pending[0].selectionId, sessionId: 'host-session', turnId: 'host-turn', kind: 'answers', answers: [{ questionId: 'choice', kind: 'option', optionIndex: 0 }] } });
    }
    yield event(0, 'text_delta', { delta: '完成。' }); yield event(1, 'response_completed', { finishReason: 'stop' });
  } } });
  const terminal = await host.runModelTurn({ protocol: 'bush.model_request.v1', requestId: 'host-request', sessionId: 'host-session', turnId: 'host-turn', model: 'fixture',
    messages: [{ role: 'user', content: '同时处理独立工作。' }], tools: registry.definitions(), permissionMode: 'all_free', requestCapabilities: { interactiveRequests: true }, metadata: { workspaceDir: f.root } });
  assert.equal(terminal.payload.status, 'completed', JSON.stringify(terminal));
  assert.ok(requests.some(request => request.messages.some(message => message.name === 'background_tool_result' && message.content.includes(mode === 'script' ? '9,5' : '最新版本'))));
  assert.equal(requests[0].tools.some(tool => tool.name === 'solution_selection'), false);
});
