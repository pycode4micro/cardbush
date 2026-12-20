import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { getQuickJS } from 'quickjs-emscripten';
import { InMemoryRuntimeHost, ToolRegistry } from '../dist/index.js';
import { RuntimeTurnSignals } from '../dist/turnSignals.js';

const now = '2026-12-03T00:00:00.000Z';
const sessionId = 'script-window-session', turnId = 'script-window-turn';
const script = { name: 'run_tools', args: { code: 'return await tools.read_source({});' } };
const manifest = { effect_kind: 'observation', operation: 'fixture.read', owner: 'test', risk: 'low', dispatch_scope: 'session', mutating: false };
const outcomes = (request, id) => request.messages.flatMap(message => {
  if (message.name === 'background_tool_result') {
    const result = JSON.parse(message.content);
    return result.task_id === id ? [result] : [];
  }
  if (message.role === 'tool') {
    return JSON.parse(message.content).tasks?.filter(task => task.task_id === id && task.result) ?? [];
  }
  return [];
});
const taskId = request => JSON.parse(request.messages.find(message => message.role === 'tool' && message.toolCallId === 'call-1-0').content).task_id;
const awaitTask = (id, legacy = false) => ({ name: 'await', args: { task_ids: [id], ...(legacy ? { mode: 'any' } : {}) } });

async function fixture(t, { execute, authorize, permissionMode = 'all_free', subsequent, initial = [script], failureFeedback, register }) {
  await getQuickJS();
  const root = await mkdtemp(join(tmpdir(), 'cardbush-script-window-'));
  const observed = Promise.withResolvers(), wake = Promise.withResolvers();
  void wake.promise.catch(() => {});
  const wait = RuntimeTurnSignals.prototype.wait;
  let windows = 0, executions = 0;
  t.mock.method(RuntimeTurnSignals.prototype, 'wait', function (session, turn, work, mode, signal, duration) {
    const waiting = wait.call(this, session, turn, work, mode, signal, duration);
    if (duration === 100) {
      windows++;
      observed.resolve();
      void waiting.then(wake.resolve, wake.reject);
    }
    return waiting;
  });
  const registry = new ToolRegistry(), requests = [];
  registry.register({ definition: { name: 'read_source', description: 'Read a source.', inputSchema: { type: 'object' } },
    manifest, decodeInput: value => value, authorize, execute: context => { executions++; return execute(context); } });
  registry.register({ definition: { name: 'independent', description: 'Independent read.', inputSchema: { type: 'object' } },
    manifest, decodeInput: value => value, execute: () => ({ ok: true }) });
  register?.(registry);
  const hooks = [];
  if (failureFeedback) {
    const path = join(root, 'hook.cjs');
    const output = { hookSpecificOutput: { hookEventName: 'PostToolUseFailure', additionalContext: failureFeedback } };
    await writeFile(path, `console.log(JSON.stringify(${JSON.stringify(output)}))`);
    const command = `"${process.execPath}" "${path}"`;
    hooks.push({ id: 'source-failure', pluginId: 'fixture', root, event: 'PostToolUseFailure', matcher: '^read_source$',
      dialect: 'claude', type: 'command', trusted: true, command, commandWindows: command, timeout: 2 });
  }
  const host = new InMemoryRuntimeHost({ dataRoot: root, toolRegistry: registry,
    ...(hooks.length ? { loadPluginExtensions: async () => ({ commands: [], skills: [], agents: [], hooks }) } : {}),
    provider: { async *stream(request) {
    requests.push(structuredClone(request));
    const round = requests.length;
    const calls = round === 1 ? initial : await subsequent(request, round, host);
    const event = (sequence, kind, fields) => ({ protocol: 'bush.model_event.v1', requestId: request.requestId,
      sequence, kind, createdAt: now, ...fields });
    if (!calls?.length) {
      yield event(0, 'text_delta', { delta: 'Finished the source check.' });
      yield event(1, 'response_completed', { finishReason: 'stop' });
      return;
    }
    for (const [index, call] of calls.entries()) yield event(index, 'tool_call_delta', { index, toolCallId: `call-${round}-${index}`,
      nameDelta: call.name, argumentsDelta: JSON.stringify(call.args) });
    yield event(calls.length, 'response_completed', { finishReason: 'tool_calls' });
  } } });
  t.after(async () => {
    await host.sendCommand({ kind: 'runtime.shutdown', payload: {} });
    await rm(root, { recursive: true, force: true });
  });
  // Model the frozen, pre-exec catalog for the legacy 100ms delivery-window regressions.
  if (initial.some(call => call.name === 'run_tools')) t.mock.method(registry, 'modelToolName', name => name);
  const run = () => host.runSessionTurn({ protocol: 'bush.session_turn_request.v1', requestId: 'request', sessionId, turnId, model: 'fixture',
    prefixMessages: [{ role: 'system', content: 'Read the source.' }], inputMessages: [{ messageId: 'user', createdAt: now,
      message: { role: 'user', content: 'Get the result.' } }], tools: registry.definitions(), permissionMode, metadata: { workspaceDir: root } });
  return { host, run, requests, observed: observed.promise, wake: wake.promise, windows: () => windows, executions: () => executions };
}

test('a fast sole script reaches the next request with one completion and no await', { timeout: 5000 }, async t => {
  const finish = Promise.withResolvers();
  const f = await fixture(t, { execute: () => finish.promise, subsequent(request, round) {
    assert.equal(round, 2);
    assert.deepEqual(outcomes(request, taskId(request)).map(row => row.result.value.result), [{ value: 'fast' }]);
  } });
  const running = f.run();
  await f.observed;
  finish.resolve({ value: 'fast' });
  assert.equal((await running).payload.status, 'completed');
  assert.equal(await f.wake, 'task_completed');
  assert.equal(f.requests.length, 2);
  assert.equal(f.executions(), 1);
  assert.equal(f.windows(), 1);
});

test('a slow navigation times out in the background and its failure is delivered only once across two awaits', { timeout: 5000 }, async t => {
  const finish = Promise.withResolvers();
  const failureFeedback = 'Inspect the existing page before retrying.';
  const f = await fixture(t, { execute: () => finish.promise, failureFeedback, subsequent(request, round) {
    const id = taskId(request);
    if (round === 2) {
      assert.deepEqual(outcomes(request, id), []);
      finish.reject(Object.assign(new Error('Navigation timed out.'), { code: 'cardbush_browser_timeout' }));
      return [awaitTask(id, true), awaitTask(id, true)];
    }
    assert.equal(round, 3);
    const receipts = outcomes(request, id);
    assert.equal(receipts.length, 1, 'the second await and the automatic queue do not repeat the receipt');
    assert.equal(receipts[0].result.value.error.code, 'cardbush_browser_timeout');
    assert.equal(receipts[0].result.value.recovery, 'inspect_existing');
    assert.ok(receipts[0].result.host_hook_feedback.some(message => message.includes(failureFeedback)));
  } });
  assert.equal((await f.run()).payload.status, 'completed');
  assert.equal(await f.wake, 'yield_timeout');
  assert.equal(f.requests.length, 3);
  assert.equal(f.executions(), 1);
});

test('await after automatic delivery reports status without copying the result', { timeout: 5000 }, async t => {
  const finish = Promise.withResolvers();
  const f = await fixture(t, { execute: () => finish.promise, subsequent(request, round) {
    const id = taskId(request);
    assert.deepEqual(outcomes(request, id).map(row => row.result.value.result), [{ value: 'fast' }]);
    if (round === 2) return [awaitTask(id)];
    const receipt = request.messages.find(message => message.role === 'tool' && message.toolCallId === 'call-2-0');
    const [task] = JSON.parse(receipt.content).tasks;
    assert.equal(task.status, 'completed');
    assert.ok(!('result' in task));
  } });
  const running = f.run();
  await f.observed;
  finish.resolve({ value: 'fast' });
  assert.equal((await running).payload.status, 'completed');
  assert.equal(f.requests.length, 3);
  assert.equal(f.executions(), 1);
  assert.equal(f.windows(), 1);
});

test('approval ends the short wait before the action is dispatched', { timeout: 5000 }, async t => {
  const permission = { reason: 'Approve the source read.', actions: ['observe'],
    targets: [{ kind: 'opaque', value: 'source' }], capabilityIds: ['fixture:source'] };
  const f = await fixture(t, { permissionMode: 'ask_for_approval', execute: () => ({ value: 'approved' }),
    authorize: async () => { await f.observed; return { kind: 'ask', request: permission }; },
    async subsequent(request, round, host) {
      const id = taskId(request);
      if (round === 2) {
        assert.equal(await f.wake, 'task_completed', 'the approval signal wins over the 100 ms timer');
        assert.equal(f.executions(), 0);
        const pending = host.events(sessionId, turnId).find(event => event.kind === 'permission_requested');
        assert.ok(pending, 'the existing approval request has already been published');
        await host.sendCommand({ kind: 'runtime.answer_permission', payload: {
          protocol: 'bush.runtime_permission_answer.v1', permissionId: pending.payload.permissionId, answerId: 'answer',
          decision: 'allow_once', grantedCapabilityIds: permission.capabilityIds,
        } });
        return [awaitTask(id, true)];
      }
      assert.equal(round, 3);
      assert.deepEqual(outcomes(request, id).map(row => row.result.value.result), [{ value: 'approved' }]);
    } });
  assert.equal((await f.run()).payload.status, 'completed');
  assert.equal(f.executions(), 1);
});

test('incoming guidance wakes the short wait without cancelling or repeating the script', { timeout: 5000 }, async t => {
  const finish = Promise.withResolvers(); let nestedSignal;
  const f = await fixture(t, { execute: context => { nestedSignal = context.signal; return finish.promise; }, subsequent(request, round) {
    const id = taskId(request);
    if (round === 2) {
      assert.equal(request.messages.filter(message => message.name === 'turn_guidance').length, 1);
      assert.equal(request.messages.find(message => message.name === 'turn_guidance').content, 'Use the revised source criteria.');
      assert.ok(!nestedSignal?.aborted);
      finish.resolve({ value: 'guided' });
      return [awaitTask(id, true)];
    }
    assert.equal(round, 3);
    assert.deepEqual(outcomes(request, id).map(row => row.result.value.result), [{ value: 'guided' }]);
  } });
  const running = f.run();
  await f.observed;
  await f.host.sendCommand({ kind: 'runtime.enqueue_guidance', payload: { protocol: 'bush.runtime_guidance.v1', sessionId, turnId,
    messageId: 'guidance', content: 'Use the revised source criteria.', createdAt: now, mode: 'interrupt_and_continue' } });
  assert.equal((await running).payload.status, 'completed');
  assert.equal(await f.wake, 'user_message');
  assert.equal(f.executions(), 1);
});

test('stopping during the short wait does not send another model request', { timeout: 5000 }, async t => {
  const dispatched = Promise.withResolvers();
  const f = await fixture(t, { execute: ({ signal }) => {
    dispatched.resolve(signal);
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  }, subsequent() { assert.fail('no model request may run after stop'); } });
  const running = f.run();
  const [signal] = await Promise.all([dispatched.promise, f.observed]);
  await f.host.sendCommand({ kind: 'runtime.stop_turn', payload: { sessionId, turnId } });
  assert.equal((await running).payload.status, 'stopped');
  assert.ok(signal.aborted);
  assert.equal(f.requests.length, 1);
  assert.equal(f.host.events(sessionId, turnId).filter(event => event.kind === 'turn_terminal').length, 1);
});

test('a tool batch containing run_tools and another call does not arm the short wait', { timeout: 5000 }, async t => {
  const finish = Promise.withResolvers();
  const f = await fixture(t, { initial: [script, { name: 'independent', args: {} }], execute: () => finish.promise, subsequent(request, round) {
    const id = taskId(request);
    if (round === 2) {
      assert.deepEqual(outcomes(request, id), []);
      finish.resolve({ value: 'background' });
      return [awaitTask(id, true)];
    }
    assert.deepEqual(outcomes(request, id).map(row => row.result.value.result), [{ value: 'background' }]);
  } });
  assert.equal((await f.run()).payload.status, 'completed');
  assert.equal(f.windows(), 0);
  assert.equal(f.executions(), 1);
});

const exec = (code, background) => ({ name: 'exec', args: { code, background, display_title: 'Read sources' } });
const receipt = (request, id = 'call-1-0') => JSON.parse(request.messages.find(m => m.toolCallId === id).content);

test('exec waits past the old window, preserves the provider prefix and delivers one aggregate', { timeout: 10000 }, async t => {
  const code = 'const a = await tools.read_source({}); return [a,await tools.independent({})];';
  const f = await fixture(t, { initial: [exec(code)], execute: async () => {
    await new Promise(done => setTimeout(done, 160));
    return { data: 73 };
  }, subsequent() {} });
  assert.equal((await f.run()).payload.status, 'completed');
  assert.equal(f.requests.length, 2);
  const [first, next] = f.requests;
  const names = first.tools.map(tool => tool.name);
  for (const name of ['exec', 'wait', 'exec_command', 'write_stdin']) assert.equal(names.filter(n => n === name).length, 1, name);
  for (const old of ['run_tools', 'await', 'terminal_exec', 'terminal_write']) assert.ok(!names.includes(old), old);
  assert.deepEqual(next.tools, first.tools);
  assert.deepEqual(next.messages.slice(0, first.messages.length), first.messages);
  const [call] = next.messages.find(m => m.toolCalls)?.toolCalls;
  assert.equal(call.name, 'exec');
  assert.equal(call.argumentsText, JSON.stringify(exec(code).args));
  assert.deepEqual(receipt(next), { result: [{ data: 73 }, { ok: true }], calls: 2, failed_calls: 0 });
  assert.ok(!next.messages.some(m => m.name === 'background_tool_result'));
  assert.equal(f.windows(), 0);
  assert.equal(f.executions(), 1);
});

test('only explicit background exec returns a task handle and wait wakes exactly once', { timeout: 10000 }, async t => {
  const finish = Promise.withResolvers();
  const f = await fixture(t, { initial: [exec(script.args.code, true)], execute: () => finish.promise,
    subsequent(request, round) {
      if (round === 2) {
        const id = taskId(request);
        assert.ok(id);
        setTimeout(() => finish.resolve({ marker: 'done' }), 100);
        return [{ name: 'wait', args: { task_ids: [id] } }];
      }
    } });
  assert.equal((await f.run()).payload.status, 'completed');
  assert.equal(f.windows(), 0);
  assert.equal(f.executions(), 1);
  assert.equal(f.requests.length, 3);
  const last = f.requests.at(-1);
  assert.deepEqual(outcomes(last, taskId(last)).map(r => r.result.value.result), [{ marker: 'done' }]);
  assert.equal(receipt(last, 'call-2-0').wake_reason, 'task_completed');
  assert.deepEqual(last.tools, f.requests[0].tools);
});

test('foreground exec cannot bypass approval and stop aborts the pending child', { timeout: 10000 }, async t => {
  const dispatched = Promise.withResolvers();
  const f = await fixture(t, { initial: [exec(script.args.code, false)], permissionMode: 'ask_for_approval',
    authorize: () => ({ kind: 'ask', request: { reason: 'Confirm read.', actions: ['observe'],
      targets: [{ kind: 'opaque', value: 'source' }], capabilityIds: ['fixture:source'] } }),
    execute: ({ signal }) => {
      dispatched.resolve(signal);
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    }, subsequent() { assert.fail('unexpected model wake'); } });
  const running = f.run();
  let approval;
  for (let i = 0; i < 300 && !approval; i++) {
    await new Promise(done => setTimeout(done, 10));
    approval = f.host.events(sessionId, turnId).find(e => e.kind === 'permission_requested');
  }
  assert.ok(approval);
  assert.equal(f.executions(), 0);
  assert.equal(f.requests.length, 1);
  await f.host.sendCommand({ kind: 'runtime.answer_permission', payload: {
    protocol: 'bush.runtime_permission_answer.v1', permissionId: approval.payload.permissionId, answerId: 'test-answer',
    decision: 'allow_once', grantedCapabilityIds: ['fixture:source'] } });
  const signal = await dispatched.promise;
  await f.host.sendCommand({ kind: 'runtime.stop_turn', payload: { sessionId, turnId } });
  assert.equal((await running).payload.status, 'stopped');
  assert.ok(signal.aborted);
  assert.equal(f.executions(), 1);
  assert.equal(f.requests.length, 1);
});

test('exec retains caught step failures and rejects nested controls and invalid background flags', { timeout: 10000 }, async t => {
  const f = await fixture(t, { initial: [
    exec('return await Promise.allSettled([tools.read_source({}),tools.independent({})]);'),
    exec('return await tools.exec({code:"return 42"});'),
    exec('return await tools.wait({task_ids:["wrong"]});'),
    exec(script.args.code, 'true'),
  ], execute() { throw Object.assign(new Error('missing'), { code: 'fixture_missing' }); }, subsequent() {} });
  assert.equal((await f.run()).payload.status, 'completed');
  const last = f.requests.at(-1);
  assert.equal(f.executions(), 1);
  assert.equal(f.requests.length, 2);
  assert.equal(receipt(last).failed_calls, 1);
  assert.equal(receipt(last).steps[0].code, 'fixture_missing');
  for (const index of [1,2,3]) assert.ok(receipt(last, 'call-1-' + index).runtimeError);
  assert.ok(!last.messages.some(m => m.name === 'background_tool_result'));
});

test('direct, nested and gateway calls use one scoped name table and leave third-party arguments untouched', async t => {
  const seen = [];
  const literal = { name: 'exec_command', tool: 'wait', background: true, display_title: 'run_tools' };
  const f = await fixture(t, {
    register(registry) {
      for (const [name, modelName] of [['terminal_exec', 'exec_command'], ['terminal_write', 'write_stdin'], ['external']]) {
        registry.register({ definition: { name, description: 'Fixture', inputSchema: { type: 'object' } },
          modelName, manifest, decodeInput: input => input, execute: ({ input, toolCall }) => {
            seen.push([toolCall.name, input]); return { value: input.value };
          } });
      }
    },
    initial: [
      { name: 'exec_command', args: { value: 1 } },
      exec('const a = await tools.exec_command({value: 2}); return await tools.call("write_stdin", a);'),
      { name: 'call_tool', args: { name: 'exec_command', arguments: { value: 3 } } },
      exec('return await tools.external(' + JSON.stringify(literal) + ');'),
    ],
    subsequent(request, round) {
      if (round === 2) return [{ name: 'get_tool_schema', args: { name: 'exec_command' } }];
      if (round === 3) return [{ name: 'call_tool', args: { name: 'exec_command', arguments: { value: 3 } } }];
    },
  });
  assert.equal((await f.run()).payload.status, 'completed');
  assert.equal(f.requests.length, 4);
  const denied = receipt(f.requests[1], 'call-1-2').runtimeError;
  assert.equal(denied.code, 'builtin_schema_required');
  assert.equal(denied.details.load.arguments.name, 'exec_command');
  assert.equal(receipt(f.requests[2], 'call-2-0').matches[0].name, 'exec_command');
  assert.deepEqual(receipt(f.requests[3], 'call-3-0'), { value: 3 });
  assert.deepEqual(f.requests[3].tools, f.requests[0].tools);
  assert.deepEqual(seen.filter(([name]) => name === 'terminal_exec').map(([, input]) => input.value).sort(), [1, 2, 3]);
  assert.deepEqual(seen.find(([name]) => name === 'terminal_write')[1], { value: 2 });
  assert.deepEqual(seen.find(([name]) => name === 'external')[1], literal);
  assert.deepEqual(receipt(f.requests[1], 'call-1-1'), { result: { value: 2 }, calls: 2, failed_calls: 0 });
});

test('a rejected foreground batch retains completed effects and never replays them', async t => {
  let writes = 0;
  const f = await fixture(t, {
    register(registry) {
      registry.register({ definition: { name: 'save_fixture', description: 'Fixture', inputSchema: { type: 'object' } },
        manifest: { ...manifest, mutating: true, effect_kind: 'mutation' },
        decodeInput: input => input, execute: () => { writes++; return { saved: true }; } });
    },
    initial: [exec('await tools.save_fixture({}); return await tools.read_source({});')],
    execute() { throw Object.assign(new Error('Failed read'), { code: 'read_failed' }); }, subsequent() {},
  });
  assert.equal((await f.run()).payload.status, 'completed');
  const error = receipt(f.requests.at(-1)).runtimeError;
  assert.equal(error.code, 'read_failed');
  assert.equal(writes, 1);
  assert.equal(f.requests.length, 2);
  assert.deepEqual(error.details.steps.map(step => step.tool), ['save_fixture', 'read_source']);
  assert.equal(error.details.steps[1].code, 'read_failed');
});
