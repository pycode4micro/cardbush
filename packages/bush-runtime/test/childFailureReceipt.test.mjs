import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { assistantProfileSchema, PERSONAL_ASSISTANT_SESSION } from '@cardbush/bush-protocol';
import { InMemoryRuntimeHost, SessionStore, SubagentTaskStore, ToolExecutionStore, ToolRegistry } from '../dist/index.js';
import { childExecutionReceipt } from '../dist/childExecutionReceipt.js';

const shell = process.platform === 'win32' ? 'powershell' : 'posix';
const waitCommand = process.platform === 'win32' ? 'Start-Sleep -Seconds 30' : 'sleep 30';

test('policy-withheld tool results are never offered as child evidence', () => {
  const store = new ToolExecutionStore();
  const actionManifest = { protocol: 'bush.tool.action_manifest.v1', manifest_id: 'fixture', effect_kind: 'mutation',
    operation: 'fixture.publish', risk: 'low', owner: 'fixture', dispatch_scope: 'session', mutating: true };
  for (const id of ['visible', 'withheld']) {
    store.record({ protocol: 'bush.tool_call.v1', id, name: 'publish', argumentsText: '{}' },
      { requestId: 'request', sessionId: 'child', turnId: 'turn', round: 1, ordinal: 0 },
      { kind: 'returned', result: { revision: 1 }, actionManifest, workspaceChanges: [], rejectToolResult: id === 'withheld' });
  }
  const receipt = childExecutionReceipt({ status: 'failed', reason: 'fixture_failure', details: {} }, [], store.listTurnSummaries('child', 'turn'));
  assert.deepEqual(receipt.toolReceipts, [{ tool: 'publish', reference: 'tool-result://child/turn/visible' }]);
});

function* response(request, output) {
  const base = { protocol: 'bush.model_event.v1', requestId: request.requestId, createdAt: new Date().toISOString() };
  if (output === 'reject') {
    yield { ...base, sequence: 0, kind: 'response_failed', code: 'InvalidParameter', message: 'Fixture parameter rejected',
      retryable: false, status: 400, providerRequestId: 'fixture-request-400' };
    return;
  }
  yield { ...base, sequence: 0, kind: 'response_started' };
  yield typeof output === 'string' ? { ...base, sequence: 1, kind: 'text_delta', delta: output }
    : { ...base, sequence: 1, kind: 'tool_call_delta', index: 0, toolCallId: crypto.randomUUID(),
      nameDelta: output.name, argumentsDelta: JSON.stringify(output.args ?? {}) };
  yield { ...base, sequence: 2, kind: 'response_completed', finishReason: typeof output === 'string' ? 'stop' : 'tool_calls' };
}

for (const persistent of [false, true]) test(`failed child retains publish evidence and settles only its own terminals (persistent: ${persistent})`, { timeout: 25000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'cardbush-child-receipt-'));
  const workspace = await mkdtemp(join(root, 'workspace-'));
  const peerWorkspace = await mkdtemp(join(root, 'peer-'));
  const file = join(workspace, 'peer-write.txt');
  const sessions = new SessionStore(), tasks = new SubagentTaskStore(), registry = new ToolRegistry();
  const rounds = new Map(), parentReceipts = [], childGate = Promise.withResolvers(); let revision = 0, childTerminal, peerTerminal;
  registry.register({ definition: { name: 'fixture_publish_component', description: 'Publish one fixture revision.', inputSchema: { type: 'object' } },
    manifest: { effect_kind: 'mutation', operation: 'fixture.publish', risk: 'low', owner: 'fixture', dispatch_scope: 'session', mutating: true },
    visibleToChild: true, decodeInput: value => value, execute: () => ({ revision: ++revision }) });
  const starts = (cwd, retain) => ({ name: 'terminal_exec', args: { command: waitCommand, cwd, shell, yield_time_ms: 1,
    exclusive_resources: [cwd], ...(retain ? { notify_on_exit: false } : {}) } });
  const host = new InMemoryRuntimeHost({ dataRoot: join(root, 'runtime'), sessionStore: sessions, subagentTaskStore: tasks, toolRegistry: registry, maxAttempts: 1,
    provider: { async *stream(request) {
      if (request.sessionId === 'parent') parentReceipts.push(request.messages.filter(message => message.name === 'subagent_result'));
      const round = (rounds.get(request.turnId) ?? 0) + 1;
      rounds.set(request.turnId, round);
      let output = 'Fixture finished';
      if (request.metadata.agentRole === 'child') {
        if (round === 1) {
          await childGate.promise;
          output = { name: 'fixture_publish_component' };
        }
        else if (round === 2) output = starts(workspace, persistent);
        else {
          assert.equal(round, 3);
          const terminal = request.messages.findLast(message => message.role === 'tool');
          childTerminal = JSON.parse(terminal.content.split('\n\n')[0]).terminalSessionId;
          assert.ok(childTerminal, terminal.content);
          output = 'reject';
        }
      } else if (request.turnId === 'independent') {
        if (round === 1) output = starts(peerWorkspace, true);
        else peerTerminal = JSON.parse(request.messages.findLast(message => message.role === 'tool').content.split('\n\n')[0]).terminalSessionId;
      } else if (request.turnId === 'dispatch' && round === 1) {
        output = { name: 'subagent', args: { prompt: 'Publish and wait', mode: 'clean', system_prompt: 'Run the fixture.', run_in_background: false } };
      } else if (request.turnId === 'peer-write' && round === 1) output = { name: 'write_file', args: { path: file, content: 'written' } };
      yield* response(request, output);
    } } });
  t.after(async () => {
    childGate.resolve();
    await host.sendCommand({ kind: 'runtime.shutdown', payload: {} });
    assert.equal(dirname(root).toLowerCase(), resolve(tmpdir()).toLowerCase());
    await rm(root, { recursive: true, force: true });
  });
  const run = (sessionId, turnId, cwd) => host.runSessionTurn({ protocol: 'bush.session_turn_request.v1', requestId: turnId, sessionId, turnId,
    model: 'fixture', prefixMessages: [], inputMessages: [{ messageId: turnId, message: { role: 'user', content: 'Run fixture' } }],
    tools: registry.definitions(), permissionMode: 'all_free', metadata: cwd ? { workspaceDir: cwd, projectDir: cwd } : {} });
  const control = (task, action) => {
    const tool = registry.resolve('tasks');
    return tool.execute({ sessionId: 'parent', input: tool.decodeInput({ action, task_ids: [task.taskId] }), turn: { request: { metadata: {} } } });
  };
  const terminalStatus = (sessionId, terminalSessionId) => host.sendCommand({ kind: 'runtime.terminal_control', payload: { sessionId, terminalSessionId, action: 'status' } });
  await run('independent', 'independent', peerWorkspace);
  await run('parent', 'dispatch', workspace);
  const [runningTask] = tasks.list('parent');
  assert.equal(runningTask.status, 'running');
  childGate.resolve();
  await tasks.waitForCompletion('parent', runningTask.taskId, t.signal);
  const task = tasks.get('parent', runningTask.taskId);
  assert.equal(task.status, 'failed');
  assert.equal((await run('parent', 'review', workspace)).payload.status, 'completed');
  assert.equal(task.finalResponse, '');
  assert.equal(revision, 1);
  assert.equal(rounds.get(task.childTurnId), 3);
  const receipt = task.diagnostics.receipt;
  assert.deepEqual(receipt.failure, { stage: 'model_request', code: 'InvalidParameter', round: 3, httpStatus: 400, providerRequestId: 'fixture-request-400' });
  assert.deepEqual(sessions.snapshot(task.childSessionId).turns[0].childReceipt, receipt);
  assert.deepEqual((await control(task, 'inspect')).tasks[0].result.receipt, receipt);
  const locator = receipt.toolReceipts.find(item => item.tool === 'fixture_publish_component').reference;
  const archive = sessionId => host.sendCommand({ kind: 'runtime.read_tool_result_reference', payload: { sessionId, locator } });
  assert.deepEqual(JSON.parse((await archive('parent')).text), { revision: 1 });
  await assert.rejects(archive('independent'), /outside this conversation\/project/);
  assert.equal((await terminalStatus(task.childSessionId, childTerminal)).state, persistent ? 'running' : 'stopped');
  if (persistent) {
    assert.deepEqual(receipt.terminals, [{ terminalSessionId: childTerminal, persistent: true, stopRequested: false }]);
    assert.deepEqual((await control(task, 'stop')).controls[0].result, { status: 'failed', terminals: [] });
    assert.deepEqual((await control(task, 'inspect')).tasks[0].result.receipt.terminals, []);
  } else assert.deepEqual(receipt.terminals, []);
  await run('peer', 'peer-write', workspace);
  assert.equal(await readFile(file, 'utf8'), 'written');
  assert.equal((await terminalStatus('independent', peerTerminal)).state, 'running');
  // Dispatch and acknowledgement finish before the next turn receives the failure.
  assert.deepEqual(parentReceipts.map(messages => messages.length), [0, 0, 1]);
  assert.match(parentReceipts[2][0].content, /fixture-request-400/);
});

test('Assistant consumes the failed child receipt through its existing one-result wake-up', { timeout: 15000 }, async t => {
  const sessionId = PERSONAL_ASSISTANT_SESSION;
  const root = await mkdtemp(join(tmpdir(), 'cardbush-assistant-child-receipt-'));
  const tasks = new SubagentTaskStore(), registry = new ToolRegistry(), sessions = new SessionStore();
  sessions.ensureSession(sessionId);
  const ready = Promise.withResolvers();
  const observed = [];
  let foregroundCalls = 0, childCalls = 0;
  const host = new InMemoryRuntimeHost({ dataRoot: root, subagentTaskStore: tasks, toolRegistry: registry, sessionStore: sessions, maxAttempts: 1,
    provider: { async *stream(request) {
      if (request.metadata.agentRole === 'child') {
        childCalls++; await ready.promise;
        yield* response(request, 'reject');
      } else {
        const notification = request.messages.findLast(message => message.name === 'background_task_result');
        if (notification) {
          observed.push(JSON.parse(notification.content));
          yield* response(request, 'Child failure reported.');
        } else {
          foregroundCalls++;
          yield* response(request, foregroundCalls === 1 ? { name: 'subagent', args: { prompt: 'Research fixture' } } : 'Work started.');
        }
      }
    } } });
  t.after(async () => {
    ready.resolve();
    await host.sendCommand({ kind: 'runtime.shutdown', payload: {} });
    assert.equal(dirname(root).toLowerCase(), resolve(tmpdir()).toLowerCase());
    await rm(root, { recursive: true, force: true });
  });
  const command = payload => host.sendCommand({ kind: 'runtime.assistant_conversation', payload: { sessionId, ...payload } });
  const parent = { protocol: 'bush.session_turn_request.v1', requestId: 'parent-request', sessionId, turnId: 'assistant-dispatch',
    model: 'fixture', prefixMessages: [], inputMessages: [{ messageId: 'start', message: { role: 'user', content: 'Research' } }],
    tools: registry.definitions(), permissionMode: 'all_free', metadata: {} };
  const waitForIdle = async (predicate) => {
    const deadline = Date.now() + 5000;
    let status;
    while (Date.now() < deadline) {
      status = await command({ action: 'read' });
      assert.equal(status.error, '');
      if (!status.busy && predicate()) return status;
      await delay(10);
    }
    assert.fail(JSON.stringify({ foregroundCalls, childCalls, results: observed.length, busy: status?.busy, tasks: tasks.list(sessionId) }));
  };
  await command({ action: 'turn', parent, profile: assistantProfileSchema.parse({}),
    entry: { id: 'start', role: 'user', source: 'text', visibility: 'conversation', content: 'Research', createdAt: new Date().toISOString() } });
  await waitForIdle(() => foregroundCalls === 2 && childCalls === 1);
  ready.resolve();
  await waitForIdle(() => observed.length === 1);
  assert.equal(observed[0].status, 'failed');
  assert.equal(observed[0].receipt.failure.providerRequestId, 'fixture-request-400');
  assert.equal(observed[0].receipt.failure.stage, 'model_request');
  assert.deepEqual(observed[0].receipt.toolReceipts, []);
  const [task] = tasks.list(sessionId);
  assert.equal(tasks.delivery.phase(sessionId, task), 'delivered');
  await waitForIdle(() => observed.length === 1);
  assert.deepEqual([foregroundCalls, childCalls, observed.length], [2, 1, 1]);
});
