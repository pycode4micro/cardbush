import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join, dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { InMemoryRuntimeHost, ToolRegistry, ToolExecutionStore, TerminalSessionManager } from '../dist/index.js';
import { TerminalCompletionNotifications } from '../dist/terminalCompletionNotifications.js';
import { RuntimeTaskTools } from '../dist/taskTools.js';
import { BackgroundToolCalls } from '../dist/backgroundToolCalls.js';

const shell = process.platform === 'win32' ? 'powershell' : 'posix';
const command = script => process.platform === 'win32'
  ? `& '${process.execPath.replaceAll("'", "''")}' -e '${script.replaceAll("'", "''")}'`
  : `'${process.execPath.replaceAll("'", "'\\''")}' -e '${script.replaceAll("'", "'\\''")}'`;
function temporary(t) {
  const root = mkdtempSync(join(tmpdir(), 'cardbush-terminal-notice-'));
  t.after(() => { assert.equal(dirname(resolve(root)), resolve(tmpdir())); assert.ok(root.includes('cardbush-terminal-notice-')); rmSync(root, { recursive: true, force: true }); });
  return root;
}
function* response(request, call, text = 'done') {
  const base = { protocol: 'bush.model_event.v1', requestId: request.requestId, createdAt: new Date().toISOString() };
  yield { ...base, sequence: 0, kind: 'response_started' };
  if (call) yield { ...base, sequence: 1, kind: 'tool_call_delta', index: 0, toolCallId: crypto.randomUUID(), nameDelta: call.name, argumentsDelta: JSON.stringify(call.args) };
  else yield { ...base, sequence: 1, kind: 'text_delta', delta: text };
  yield { ...base, sequence: 2, kind: 'response_completed', finishReason: call ? 'tool_calls' : 'stop' };
}
const manifest = { protocol: 'bush.tool.action_manifest.v1', manifest_id: 'manifest', effect_kind: 'process_execution', operation: 'terminal.execute', risk: 'low', owner: 'runtime', dispatch_scope: 'session', mutating: true };
function context(controller, turnId = 't') { return { requestId: 'r', sessionId: 's', turnId,
  toolCall: { protocol: 'bush.tool_call.v1', id: 'start', name: 'terminal_exec', argumentsText: '{}' },
  actionManifest: manifest, turn: { signal: controller.signal, request: { sessionId: 's', turnId }, contextMessages: [] } }; }

test('idle polls carry the active subscription; a timed wait neither replaces nor cancels its observer', { timeout: 20000 }, async t => {
  const root = temporary(t), registry = new ToolRegistry(), store = new ToolExecutionStore();
  const wait = t.mock.method(TerminalSessionManager.prototype, 'waitForCompletion');
  let initial, round = 0, previous = [];
  const host = new InMemoryRuntimeHost({ dataRoot: root, toolRegistry: registry, toolExecutionStore: store, provider: { async *stream(request) {
    assert.deepEqual(request.messages.slice(0, previous.length), previous);
    previous = structuredClone(request.messages);
    const receipt = () => JSON.parse(request.messages.filter(m => m.role === 'tool').at(-1).content.split('\n\n')[0]);
    if (++round === 1) {
      yield* response(request, { name: 'terminal_exec', args: {
        command: command("setInterval(()=>{if(require('node:fs').existsSync('done')){console.log('finished-once');process.exit(0)}},20)"),
        cwd: root, shell, yield_time_ms: 1, timeout_ms: 12000,
      } });
    } else if (round === 2) {
      initial = receipt();
      assert.equal(initial.result_delivery, 'active_turn');
      yield* response(request, { name: 'terminal_poll', args: { session_id: initial.terminalSessionId, yield_time_ms: 25 } });
    } else if (round === 3) {
      const poll = receipt();
      assert.equal(poll.new_output, false);
      assert.equal(poll.result_delivery, 'active_turn');
      assert.equal(poll.completion_task_id, initial.completion_task_id);
      assert.equal(poll.completion_notification, true);
      assert.equal(poll.task_id, initial.task_id);
      assert.equal(poll.sandbox, undefined);
      yield* response(request, { name: 'tasks', args: { action: 'inspect', task_ids: [poll.task_id] } });
    } else if (round === 4) {
      assert.equal(receipt().tasks[0].status, 'running');
      await writeFile(join(root, 'done'), '');
      yield* response(request, undefined, '');
    } else {
      const notices = request.messages.filter(m => m.name === 'background_tool_result');
      assert.equal(notices.length, 1);
      assert.match(notices[0].content, /finished-once/);
      yield* response(request);
    }
  } } });
  try {
    const result = await host.runModelTurn({ protocol: 'bush.model_request.v1', requestId: 'r', sessionId: 's', turnId: 't',
      model: 'fixture', permissionMode: 'all_free', messages: [{ role: 'user', content: 'run' }],
      tools: registry.definitions(), metadata: { workspaceDir: root } });
    assert.equal(result.payload.status, 'completed', JSON.stringify(result.payload));
    assert.equal(round, 5);
    assert.equal(wait.mock.callCount(), 1);
    assert.equal(store.listByTool('s', 'terminal_completion').length, 1);
    assert.ok(Object.hasOwn(store.listByTool('s', 'terminal_poll')[0].result, 'sandbox'));
  } finally { await host.sendCommand({ kind: 'runtime.shutdown', payload: {} }); }
});

for (const action of ['wait', 'inspect']) test(`real terminal exit is delivered once after ${action}, with no model polling and a stable message prefix`, { timeout: 20000 }, async t => {
  const root = temporary(t), registry = new ToolRegistry(), store = new ToolExecutionStore();
  let rounds = 0, worked = false, previous = [], taskId;
  const archived = Promise.withResolvers();
  const record = store.record.bind(store);
  t.mock.method(store, 'record', (...args) => {
    const entry = record(...args);
    if (entry.toolCall.name === 'terminal_completion') archived.resolve(entry);
    return entry;
  });
  registry.register({ definition: { name: 'independent', description: 'independent fixture', inputSchema: { type: 'object' } },
    manifest: { effect_kind: 'observation', operation: 'test', risk: 'low', owner: 'fixture', dispatch_scope: 'session', mutating: false }, decodeInput: v => v,
    execute: () => { worked = true; return { done: true }; } });
  const host = new InMemoryRuntimeHost({ dataRoot: root, toolRegistry: registry, toolExecutionStore: store, provider: { async *stream(request) {
    rounds++;
    assert.deepEqual(request.messages.slice(0, previous.length), previous, 'already sent messages are immutable');
    previous = structuredClone(request.messages);
    if (rounds === 1) yield* response(request, { name: 'terminal_exec', args: { command: command(`const fs=require('node:fs');setInterval(()=>{if(fs.existsSync('release')){console.log('notice-output');process.exit(7)}},20)`), cwd: root, shell, yield_time_ms: 1 } });
    else if (rounds === 2) {
      const receipt = request.messages.filter(m => m.role === 'tool').at(-1).content;
      assert.match(receipt, /"completion_notification":true/);
      assert.doesNotMatch(receipt, /"(?:next_step|nextStep|guidance|recovery_hint)"\s*:/);
      taskId = JSON.parse(receipt.split('\n\n')[0]).completion_task_id;
      yield* response(request, { name: 'independent', args: {} });
    } else if (rounds === 3) {
      if (action === 'inspect') {
        await writeFile(join(root, 'release'), '');
        // Synchronize with the actual journal append, not the speed of shell startup.
        assert.equal((await archived.promise).toolCall.id, taskId);
        assert.equal(store.listByTool('s', 'terminal_completion').length, 1,
          'terminal observer saves the output while the model round is active');
        yield* response(request, { name: 'tasks', args: { action, task_ids: [taskId] } });
      } else yield* response(request, { name: action, args: { task_ids: [taskId] } });
    } else {
      const notices = request.messages.filter(m => m.name === 'background_tool_result');
      let observation;
      if (action === 'inspect') {
        assert.equal(notices.length, 0, 'a committed inspect already delivered the completion');
        const rows = JSON.parse(request.messages.filter(m => m.role === 'tool').at(-1).content).tasks;
        assert.equal(rows[0].status, 'failed');
        assert.match(rows[0].result.completion_reference, /tool-result:\/\//);
        observation = rows[0].result.completion_observation;
      } else {
        const receipt = JSON.parse(request.messages.filter(m => m.role === 'tool').at(-1).content);
        assert.equal(receipt.wake_reason, 'task_completed');
        assert.equal(receipt.tasks[0].status, 'failed');
        assert.equal(receipt.tasks[0].result_delivery, 'automatic');
        assert.ok(!('result' in receipt.tasks[0]));
        assert.equal(notices.length, 1); assert.equal(notices[0].role, 'user'); assert.equal(notices[0].visibility, 'internal');
        observation = notices[0].content;
      }
      assert.match(observation, /notice-output/); assert.match(observation, /"exitCode":7/);
      assert.match(observation, /command failed/); assert.match(observation, /tool-result:\/\//);
      yield* response(request);
    }
  } } });
  const waiter = registry.resolve('wait'), execute = waiter.execute;
  waiter.execute = async context => {
    const pending = execute(context);
    await writeFile(join(root, 'release'), '');
    return pending;
  };
  try {
    const result = await host.runSessionTurn({ protocol: 'bush.session_turn_request.v1', requestId: 'r', sessionId: 's', turnId: 't', model: 'fixture', permissionMode: 'all_free',
      prefixMessages: [], inputMessages: [{ messageId: 'user', message: { role: 'user', content: 'test a long command' } }], tools: registry.definitions(),
      metadata: { workspaceDir: root, individuation: { habits: false, predictions: false } } });
    assert.equal(result.payload.status, 'completed', JSON.stringify(result));
    assert.equal(rounds, 4); assert.equal(worked, true);
    assert.equal(store.listByTool('s', 'terminal_poll').length, 0);
    assert.equal(store.listByTool('s', 'terminal_completion').length, 1);
    const session = await host.sendCommand({ kind: 'runtime.get_session', payload: { sessionId: 's' } });
    assert.deepEqual(session.turns[0].messages.flatMap(item => item.metadata?.taskResultReferences ?? []),
      [{ sessionId: 's', taskId, attempt: 't' }]);
    for (const detail of ['summary', 'full']) {
      const history = await host.sendCommand({ kind: 'runtime.list_turn_tool_executions', payload: { sessionId: 's', turnId: 't', detail } });
      assert.ok(history.every(record => record.toolCall.name !== 'terminal_completion'), 'reloading must not add a phantom tool row');
    }
  } finally { await host.sendCommand({ kind: 'runtime.shutdown', payload: {} }); }
});

for (const timing of ['idle', 'during reply', 'next user turn', 'long continuation', 'expired observation']) test(
  `a final reply releases the conversation and hands off one terminal exit (${timing})`, { timeout: 25000 }, async t => {
    const root = temporary(t), registry = new ToolRegistry(), store = new ToolExecutionStore();
    const requests = [], sessionId = 'exit-owner', turnId = 'launch';
    const expired = Promise.withResolvers();
    if (timing === 'expired observation') {
      t.mock.method(TerminalSessionManager.prototype, 'waitForCompletion', function (owner, id, signal) {
        signal.throwIfAborted();
        return expired.promise.then(() => this.status(owner, id));
      }, { times: 1 });
    }
    const extraSteps = timing === 'long continuation' ? 10 : 0;
    let checks = 0;
    if (extraSteps) registry.register({
      definition: { name: 'inspect_exit', inputSchema: { type: 'object' } }, decodeInput: value => value,
      execute: () => ({ step: ++checks }),
      manifest: { effect_kind: 'observation', operation: 'fixture.inspect', risk: 'low', owner: 'test', dispatch_scope: 'turn', mutating: false },
    });
    const release = () => writeFile(join(root, 'release'), '');
    let taskId;
    const host = new InMemoryRuntimeHost({ dataRoot: root, toolRegistry: registry, toolExecutionStore: store, provider: { async *stream(request) {
      requests.push(structuredClone(request));
      if (requests.length === 1) {
        yield* response(request, { name: 'exec_command', args: {
          command: command("setInterval(()=>{if(require('node:fs').existsSync('release')){console.log('exit-marker');process.exit(0)}},20)"),
          cwd: root, shell, yield_time_ms: 1, timeout_ms: 15000,
        } });
      } else if (requests.length === 2) {
        const start = JSON.parse(request.messages.filter(m => m.role === 'tool').at(-1).content.split('\n\n')[0]);
        taskId = start.completion_task_id;
        assert.equal(start.result_delivery, 'automatic');
        assert.ok(taskId);
        if (timing === 'during reply') {
          await release();
          await t.waitFor(() => assert.equal(store.listByTool(sessionId, 'terminal_completion').length, 1), { timeout: 10000 });
        }
        yield* response(request, undefined, 'Started.');
      } else if (timing === 'next user turn' && requests.length === 3) {
        assert.equal(request.turnId, 'followup');
        yield* response(request, { name: 'wait', args: { task_ids: [taskId] } });
      } else {
        const notices = request.messages.filter(m => m.name === 'background_tool_result');
        assert.equal(notices.length, 1);
        assert.equal(notices[0].visibility, 'internal');
        assert.match(notices[0].content, /exit-marker/);
        if (requests.length <= 2 + extraSteps) {
          yield* response(request, { name: 'inspect_exit', args: {} });
          return;
        }
        yield* response(request, undefined, 'Received.');
      }
    } } });
    const input = id => ({ protocol: 'bush.session_turn_request.v1', requestId: 'req-' + id, sessionId, turnId: id,
      model: 'fixture', permissionMode: 'all_free', prefixMessages: [], inputMessages: [
        { messageId: 'msg-' + id, message: { role: 'user', content: id } },
      ], tools: registry.definitions(), metadata: { workspaceDir: root, individuation: { habits: false, predictions: false } } });
    const history = () => host.sendCommand({ kind: 'runtime.get_session', payload: { sessionId } });
    try {
      const first = await host.runSessionTurn(input(turnId), { signal: t.signal });
      assert.equal(first.payload.status, 'completed');
      assert.equal(first.payload.details.rounds, 2);
      const saved = (await history()).turns[0];
      assert.equal(saved.messages.at(-1).message.content, 'Started.');
      assert.ok(!saved.messages.some(({ message }) => message.name === 'background_tool_result'));
      if (timing !== 'during reply') assert.equal(store.listByTool(sessionId, 'terminal_completion').length, 0);
      if (timing === 'expired observation') {
        expired.resolve();
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(store.listByTool(sessionId, 'terminal_completion').length, 0);
        assert.equal(requests.length, 2);
        assert.deepEqual((await history()).turns, [saved]);
        await release();
      }
      if (timing === 'next user turn') {
        const waiter = registry.resolve('wait'), execute = waiter.execute;
        waiter.execute = async context => {
          const waiting = execute(context);
          await release();
          return waiting;
        };
        const next = await host.runSessionTurn(input('followup'), { signal: t.signal });
        assert.equal(next.payload.status, 'completed');
        assert.equal(requests[3].turnId, 'followup');
        assert.equal(JSON.parse(requests[3].messages.filter(m => m.role === 'tool').at(-1).content).wake_reason, 'task_completed');
      } else {
        if (timing === 'idle' || extraSteps) await release();
        await t.waitFor(async () => assert.equal((await history()).turns.length, 2), { timeout: 12000 });
        assert.equal(requests[2].metadata.peerMessageWake, true);
        assert.notEqual(requests[2].turnId, turnId);
      }
      const { turns } = await history();
      assert.deepEqual(turns[0], saved);
      assert.equal(turns[1].messages.at(-1).message.content, 'Received.');
      assert.deepEqual(turns.flatMap(turn => turn.messages.flatMap(item => item.metadata?.taskResultReferences ?? [])),
        [{ sessionId, taskId, attempt: turnId }]);
      assert.equal(store.listByTool(sessionId, 'terminal_exec').length, 1);
      assert.equal(store.listByTool(sessionId, 'terminal_completion').length, 1);
      assert.equal(requests.length, timing === 'next user turn' ? 4 : 3 + extraSteps);
      assert.equal(checks, extraSteps);
      assert.equal(new Set(requests.slice(2).map(request => request.turnId)).size, 1);
      for (let index = 3; index < requests.length; index++) {
        const previous = requests[index - 1].messages;
        assert.deepEqual(requests[index].messages.slice(0, previous.length), previous);
      }
      for (const request of requests.slice(1)) {
        assert.deepEqual(request.tools, requests[0].tools);
        assert.deepEqual(request.messages.slice(0, requests[0].messages.length), requests[0].messages);
      }
    } finally { await host.sendCommand({kind: 'runtime.shutdown', payload: {}}); }
  });

test('notify_on_exit=false still supports an explicit wait and leaves output for manual polling', { timeout: 20000 }, async t => {
  const root = temporary(t), registry = new ToolRegistry(), store = new ToolExecutionStore();
  const observe = TerminalSessionManager.prototype.waitForCompletion;
  const wait = t.mock.method(TerminalSessionManager.prototype, 'waitForCompletion', function (...args) {
    const pending = observe.apply(this, args);
    writeFileSync(join(root, 'release'), '');
    return pending;
  });
  let round = 0, handle;
  const host = new InMemoryRuntimeHost({ dataRoot: root, toolRegistry: registry, toolExecutionStore: store, provider: { async *stream(request) {
    assert.ok(!request.messages.some(message => message.name === 'background_tool_result'));
    const receipt = () => JSON.parse(request.messages.filter(m => m.role === 'tool').at(-1).content.split('\n\n')[0]);
    if (++round === 1) {
      yield* response(request, { name: 'exec_command', args: {
        command: command("setInterval(()=>{if(require('node:fs').existsSync('release')){console.log('manual-only');process.exit(0)}},20)"),
        cwd: root, shell, yield_time_ms: 1, timeout_ms: 12000, notify_on_exit: false,
      } });
    } else if (round === 2) {
      handle = receipt().terminalSessionId;
      assert.equal(receipt().completion_task_id, undefined);
      assert.equal(wait.mock.callCount(), 0);
      yield* response(request, { name: 'wait', args: { task_ids: [handle] } });
    } else if (round === 3) {
      assert.equal(receipt().wake_reason, 'task_completed');
      assert.equal(receipt().tasks[0].result_delivery, 'manual');
      assert.equal(receipt().tasks[0].status, 'completed');
      yield* response(request, { name: 'terminal_poll', args: { session_id: handle, yield_time_ms: 1 } });
    } else {
      assert.match(request.messages.filter(m => m.role === 'tool').at(-1).content, /manual-only/);
      yield* response(request);
    }
  } } });
  try {
    const result = await host.runModelTurn({ protocol: 'bush.model_request.v1', requestId: 'r', sessionId: 's', turnId: 't',
      model: 'fixture', permissionMode: 'all_free', messages: [{ role: 'user', content: 'run' }],
      tools: registry.definitions(), metadata: { workspaceDir: root } });
    assert.equal(result.payload.status, 'completed', JSON.stringify(result.payload));
    assert.equal(round, 4);
    assert.equal(wait.mock.callCount(), 1);
    assert.equal(store.listByTool('s', 'terminal_completion').length, 0);
  } finally { await host.sendCommand({ kind: 'runtime.shutdown', payload: {} }); }
});

test('a local terminal execution deadline survives yield and delivers one failed receipt', { timeout: 20000 }, async t => {
  const root = temporary(t), registry = new ToolRegistry(), store = new ToolExecutionStore();
  let rounds = 0, sessionId;
  const host = new InMemoryRuntimeHost({ dataRoot: root, toolRegistry: registry, toolExecutionStore: store, provider: { async *stream(request) {
    rounds++;
    const observations = request.messages.filter(message => message.name === 'background_tool_result');
    if (rounds === 1) {
      yield* response(request, { name: 'terminal_exec', args: {
        // The deadline includes interpreter startup. Emit the marker in the shell
        // before launching the long-running child, even on a busy Windows host.
        shell: process.platform === 'win32' ? 'cmd' : 'posix',
        command: process.platform === 'win32'
          ? `echo deadline-fixture-started& "${process.execPath}" -e "setInterval(()=>{},1000)"`
          : `echo deadline-fixture-started; ${command('setInterval(()=>{},1000)')}`,
        cwd: root, yield_time_ms: 1, timeout_ms: 2500,
      } });
    } else if (observations.length === 0) {
      const initial = JSON.parse(request.messages.filter(message => message.role === 'tool').at(-1).content.split('\n\n')[0]);
      assert.equal(initial.state, 'running');
      assert.equal(initial.completion_notification, true);
      sessionId = initial.terminalSessionId;
      yield* response(request, undefined, '');
    } else {
      assert.equal(observations.length, 1);
      // A fast shell can flush before the first yield. That output is consumed by
      // the initial receipt and must not be repeated in the completion notice.
      const delivered = request.messages.filter(m => m.role === 'tool' || m.name === 'background_tool_result')
        .map(m => m.content).join('\n');
      assert.equal(delivered.match(/deadline-fixture-started/g)?.length, 1, delivered);
      assert.match(observations[0].content, /"state":"failed"/);
      assert.match(observations[0].content, /"errorCode":"process_timeout"/);
      if (sessionId) assert.ok(observations[0].content.includes(sessionId));
      yield* response(request);
    }
  } } });
  try {
    const result = await host.runSessionTurn({ protocol: 'bush.session_turn_request.v1', requestId: 'deadline-r', sessionId: 'deadline-s', turnId: 'deadline-t',
      model: 'fixture', permissionMode: 'all_free', prefixMessages: [], inputMessages: [{messageId: 'user', message: {role: 'user', content: 'Run a bounded local command.'}}],
      tools: registry.definitions(), metadata: {workspaceDir: root, individuation: {habits: false, predictions: false}} });
    assert.equal(result.payload.status, 'completed', JSON.stringify(result));
    assert.equal(rounds, sessionId ? 3 : 2);
    const [completion, duplicate] = store.listByTool('deadline-s', 'terminal_completion');
    assert.equal(duplicate, undefined);
    assert.equal(completion.result.state, 'failed');
    assert.equal(completion.result.errorCode, 'process_timeout');
    assert.equal(completion.resultError.code, 'process_timeout');
    assert.equal(store.listByTool('deadline-s', 'terminal_exec').length, 1);
    assert.equal(store.listByTool('deadline-s', 'terminal_poll').length, 0);
  } finally { await host.sendCommand({kind: 'runtime.shutdown', payload: {}}); }
});

test('observer cancellation does not stop the process, drain logs or leak results into another turn', { timeout: 15000 }, async t => {
  const terminals = new TerminalSessionManager(), store = new ToolExecutionStore(), controller = new AbortController(), deliveries = [];
  t.after(() => terminals.close());
  const root = temporary(t);
  const watcher = new TerminalCompletionNotifications(terminals, store, undefined, (s, turn, id, promise) => deliveries.push({ s, turn, id, promise }));
  const fixture = 'observe.cjs';
  await writeFile(join(root, fixture), `
const fs = require('node:fs');
const release = setInterval(() => {
  if (!fs.existsSync('release-observer')) return;
  clearInterval(release);
  console.log('still-ran');
}, 20);
`);
  const directCommand = process.platform === 'win32' ? `"${process.execPath}" ${fixture}` : command(`require('./${fixture}')`);
  const initial = await terminals.start({ ownerSessionId: 's', cwd: root, shell: process.platform === 'win32' ? 'cmd' : shell, command: directCommand, yieldTimeMs: 1 });
  assert.equal(initial.state, 'running');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const observed = t.mock.method(terminals, 'waitForCompletion');
  const observation = watcher.watch(context(controller), initial);
  t.mock.timers.tick(3_600_001);
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.reset();
  assert.equal(observed.mock.callCount(), 1);
  assert.equal(await Promise.race([observed.mock.calls[0].result, 'pending']), 'pending');
  assert.equal(store.listByTool('s', 'terminal_completion').length, 0);
  const job = watcher.find('s', 't', initial.terminalSessionId);
  assert.equal(job.id, observation); assert.equal(job.active, true);
  assert.equal(watcher.find('s', 'other', initial.terminalSessionId), undefined);
  assert.equal(watcher.find('other', 't', initial.terminalSessionId), undefined);
  assert.equal(watcher.list('other', 't').length, 0); assert.equal(watcher.list('s', 'different').length, 0);
  controller.abort();
  assert.equal(job.active, false, 'a cancelled observation cannot be advertised as active while its promise settles');
  assert.match((await deliveries[0].promise).content, /cancelled/);
  await writeFile(join(root, 'release-observer'), '');
  const exit = await terminals.waitForCompletion('s', initial.terminalSessionId);
  assert.equal(exit.state, 'exited'); assert.match(exit.stdout, /still-ran/);
  const polled = await terminals.poll('s', { sessionId: initial.terminalSessionId, yieldTimeMs: 1 });
  assert.match(polled.stdout, /still-ran/, 'observer never consumes manual output');
  assert.equal(store.listTurn('s', 't').length, 0); watcher.endTurn('s', 't'); assert.equal(watcher.list('s', 't').length, 0);
});

test('detached exit observers stay with their owner and cannot wake after stop, workspace change or shutdown', async () => {
  for (const action of ['stop', 'forget', 'close', 'deliver']) {
    const exit = Promise.withResolvers(), store = new ToolExecutionStore(), received = [];
    const watcher = new TerminalCompletionNotifications({ waitForCompletion: () => exit.promise }, store, undefined, () => {});
    const id = watcher.watch(context(new AbortController()), { terminalSessionId: 'terminal', state: 'running' });
    const job = watcher.find('s', 't', 'terminal');
    assert.equal(watcher.find('s', 'later', 'terminal'), undefined);
    watcher.endTurn('s', 't', result => received.push(result));
    assert.equal(watcher.find('s', 'later', 'terminal').id, id);
    assert.equal(watcher.find('different', 'later', 'terminal'), undefined);
    watcher.endTurn('s', 'later');
    watcher.close('different');
    assert.ok(job.active);
    if (action === 'stop') watcher.endTurn('s', 't');
    if (action === 'forget') watcher.close('s');
    if (action === 'close') watcher.close();
    exit.resolve({ terminalSessionId: 'terminal', state: 'exited', exitCode: 0, stdout: '', stderr: '' });
    await job.promise;
    assert.equal(received.length, Number(action === 'deliver'));
    assert.equal(store.listByTool('s', 'terminal_completion').length, received.length);
    assert.equal(watcher.list('s', 'later').length, 0);
  }
});

test('cancelling during renewal silences a running observer without retrying or recording completion', async () => {
  const store = new ToolExecutionStore(), received = [];
  let calls = 0;
  const watcher = new TerminalCompletionNotifications({ async waitForCompletion() {
    calls++;
    return { terminalSessionId: 'terminal', state: 'running', exitCode: null, stopRequested: true };
  } }, store, undefined, () => {});
  const taskId = watcher.watch(context(new AbortController()), { terminalSessionId: 'terminal', state: 'running' });
  watcher.endTurn('s', 't', result => received.push(result));
  await new Promise(resolve => setImmediate(resolve));
  const job = watcher.find('s', 'later', 'terminal');
  assert.equal(job?.id, taskId);
  assert.equal(job.active, true);
  assert.equal(job.locator, undefined);
  watcher.close('s');
  await job.promise;
  assert.equal(job.status, 'cancelled');
  assert.equal(calls, 1);
  assert.deepEqual(received, []);
  assert.equal(store.listByTool('s', 'terminal_completion').length, 0);
});

test('completion status uses process facts, including cancellation and cleanup failures with zero exit', async () => {
  for (const [state, exitCode, status] of [['stopped', null, 'stopped'], ['failed', 0, 'failed'],
    ['disconnected', 0, 'failed'], ['exited', 0, 'completed']]) {
    const result = { terminalSessionId: 'terminal', state, exitCode, stdout: '', stderr: '' };
    const watcher = new TerminalCompletionNotifications({ waitForCompletion: async () => result }, new ToolExecutionStore(), undefined, () => {});
    watcher.watch(context(new AbortController()), { terminalSessionId: 'terminal', state: 'running' });
    const [job] = watcher.list('s', 't');
    const message = await job.promise;
    assert.equal(job.status, status, state);
    assert.ok(message.content.includes(JSON.stringify(result.state)));
    watcher.endTurn('s', 't');
  }
});

test('SSH renewals beyond an hour stay inside one explicit wait and publish only the final exit', { timeout: 5000 }, async t => {
  const controller = new AbortController(), store = new ToolExecutionStore(), deliveries = [];
  let observations = 0, now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const remote = { async request(action, payload, signal) {
    assert.equal(action, 'execute'); assert.equal(payload.name, 'terminal_observe'); assert.equal(payload.owner, 's');
    assert.equal(payload.input.sessionId, 'ssh-handle');
    assert.equal(payload.uri, 'ssh://test/tmp');
    assert.equal(store.listByTool('s', 'terminal_completion').length, 0);
    now += 3_600_001;
    signal.throwIfAborted(); observations++;
    return { terminalSessionId: 'ssh-handle', state: observations < 3 ? 'running' : 'completed', stdout: 'ssh-done', stderr: '', exitCode: observations < 3 ? null : 0 };
  } };
  const watcher = new TerminalCompletionNotifications(new TerminalSessionManager(), store, remote, (_s, _t, _id, promise) => deliveries.push(promise));
  const id = watcher.watch(context(controller), { terminalSessionId: 'ssh-handle', state: 'running', executionEnvironment: { kind: 'ssh', workspaceDir: 'ssh://test/tmp' } });
  const registry = new ToolRegistry(), jobs = new BackgroundToolCalls(registry, () => {}, (s, t) => watcher.list(s, t)); jobs.register();
  const tasks = new RuntimeTaskTools((ctx, promises, mode, signal, duration) => jobs.waitForWork(ctx.sessionId, ctx.turnId, promises, mode, signal, duration));
  tasks.addSource(ctx => watcher.list(ctx.sessionId, ctx.turnId).map(job => ({ task_id: job.id, kind: 'terminal', status: job.status, revision: job.status, wait: () => job.promise })));
  tasks.register(registry);
  const manage = registry.resolve('wait');
  const run = (input, sessionId = 's') => manage.execute({ sessionId, turnId: 't', input: manage.decodeInput(input) });
  await assert.rejects(() => run({ task_ids: [id] }, 'foreign'), /not available in this conversation/);
  const waited = await run({ task_ids: [id] });
  assert.equal(waited.tasks[0].status, 'completed'); assert.equal(observations, 3);
  assert.equal(waited.wake_reason, 'task_completed');
  assert.equal(deliveries.length, 1);
  assert.equal(store.listByTool('s', 'terminal_completion').length, 1);
  assert.match((await deliveries[0]).content, /ssh-done/);
  assert.doesNotMatch((await deliveries[0]).content, /notification_timeout/);
  assert.throws(() => run({ yield_time_ms: 0 }), /task_ids/);
  watcher.endTurn('s', 't');
});

test('stopping while awaiting a terminal never resumes the model; persistent opt-out can finish the turn', { timeout: 20000 }, async t => {
  const root = temporary(t);
  for (const notify of [true, false]) {
    const registry = new ToolRegistry(), controller = new AbortController(), store = new ToolExecutionStore();
    let rounds = 0, handle;
    const host = new InMemoryRuntimeHost({ toolRegistry: registry, toolExecutionStore: store, provider: { async *stream(request) {
      rounds++;
      if (rounds === 1) yield* response(request, { name: 'terminal_exec', args: { command: command('setTimeout(()=>console.log("later"),5000)'), cwd: root, shell, yield_time_ms: 1, notify_on_exit: notify } });
      else {
        assert.equal(rounds, 2, 'a stopped turn must not receive a late callback');
        const receipt = JSON.parse(request.messages.filter(m => m.role === 'tool').at(-1).content.split('\n\n')[0]);
        handle = receipt.terminalSessionId;
        if (notify) {
          assert.equal(receipt.completion_notification, true);
          setTimeout(() => controller.abort(), 40);
          yield* response(request, { name: 'wait', args: { task_ids: [receipt.completion_task_id] } });
        } else { assert.equal(receipt.completion_notification, undefined); yield* response(request); }
      }
    } } });
    try {
      const result = await host.runModelTurn({ protocol: 'bush.model_request.v1', requestId: 'r', sessionId: 's', turnId: 't', model: 'fixture', permissionMode: 'all_free',
        messages: [{ role: 'user', content: 'fixture' }], tools: registry.definitions(), metadata: { workspaceDir: root } }, { signal: controller.signal });
      assert.equal(result.payload.status, notify ? 'stopped' : 'completed');
      assert.equal(rounds, 2); assert.equal(store.listByTool('s', 'terminal_completion').length, 0);
    } finally {
      try {
        if (handle) {
          const stop = registry.resolve('terminal_stop');
          try { await stop.execute({ sessionId: 's', input: stop.decodeInput({ session_id: handle }) }); }
          catch (error) {
            assert.equal(error.code, 'terminal_stop_unconfirmed');
            const poll = registry.resolve('terminal_poll');
            const deadline = Date.now() + 8000;
            let status;
            do { status = await poll.execute({ sessionId: 's', input: poll.decodeInput({ session_id: handle, yield_time_ms: 1000 }) }); }
            while (status.state === 'running' && Date.now() < deadline);
            assert.notEqual(status.state, 'running', 'test process must confirm exit before cleanup');
          }
        }
      } finally { await host.sendCommand({ kind: 'runtime.shutdown', payload: {} }); }
    }
  }
});
