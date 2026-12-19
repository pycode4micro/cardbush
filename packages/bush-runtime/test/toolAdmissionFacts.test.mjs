import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { commandSandboxPlan } from '../dist/commandSandboxAdmission.js';
import { toolFailureFacts } from '../dist/toolFailureFacts.js';
import {
  InMemoryRuntimeHost, ToolRegistry, ToolExecutionCoordinator, registerWorkspaceTools, TerminalSessionManager,
  ProcessResourceGovernor, defaultProcessResourceLimits, configureProcessResourceClient,
} from '../dist/index.js';

const identity = { requestId: 'admission-r', sessionId: 'admission-s', turnId: 'admission-t', round: 1, ordinal: 0 };
const noExecution = { dispatch: 'not_started', effects: 'none', result: 'known', recovery: 'retry' };
const unknownExecution = { dispatch: 'started', effects: 'possible', result: 'unknown', recovery: 'inspect_existing' };

function fixture(terminals) {
  const registry = new ToolRegistry();
  registerWorkspaceTools(registry, undefined, { terminals });
  const manifest = { owner: 'runtime', operation: 'fixture', effect_kind: 'delegation', risk: 'low', dispatch_scope: 'turn', mutating: true };
  registry.register({ definition: { name: 'delegate_terminal', description: 'Fixture', inputSchema: { type: 'object' } },
    manifest, delegatesToolExecution: true, decodeInput: value => value,
    execute: context => context.invokeTool('terminal_exec', context.input) });
  registry.register({ definition: { name: 'post_dispatch_failure', description: 'Fixture', inputSchema: { type: 'object' } },
    manifest, decodeInput: value => value, execute: () => {
      throw Object.assign(new Error('Failure after dispatch'), { code: 'resource_memory_pressure',
        details: { execution: noExecution, retryable: true } });
    } });
  const schemas = JSON.stringify(registry.definitions());
  const request = { protocol: 'bush.model_request.v1', ...identity, model: 'fixture', tools: registry.definitions(),
    messages: [], permissionMode: 'all_free', metadata: { workspaceDir: process.cwd() } };
  const coordinator = new ToolExecutionCoordinator({ registry });
  return {
    run: (name, input = {}) => coordinator.execute({ protocol: 'bush.tool_call.v1', id: name, name, argumentsText: JSON.stringify(input) },
      identity, undefined, { request, contextMessages: [] }),
    verifySchemas: () => { assert.equal(JSON.stringify(registry.definitions()), schemas); assert.equal(JSON.stringify(request.tools), schemas); },
  };
}

test('transient pressure rechecks the host budget without a second command or model retry', async t => {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'cardbush-admission-'));
  let checks = 0, grants = 0;
  const governor = new ProcessResourceGovernor({ availableMemory: () => ++checks <= 2 ? 1 : 8 * 1024 ** 3 });
  configureProcessResourceClient({ async acquire(...args) {
    const lease = await governor.acquireQueued(...args);
    grants++;
    return lease;
  } });
  const registry = new ToolRegistry(), requests = [];
  const host = new InMemoryRuntimeHost({ toolRegistry: registry, dataRoot: path.join(root, 'state'),
    provider: { async *stream(request) {
      const previous = request.messages.findLast(m => m.role === 'tool');
      const run = !previous || previous.content.includes('resource_memory_pressure') && requests.length < 4;
      requests.push(structuredClone(request));
      const event = { protocol: 'bush.model_event.v1', requestId: request.requestId, createdAt: new Date().toISOString() };
      if (run) yield { ...event, sequence: 0, kind: 'tool_call_delta', index: 0, toolCallId: 'cmd' + requests.length,
        nameDelta: 'terminal_exec', argumentsDelta: JSON.stringify({ command: 'echo checked',
          shell: process.platform === 'win32' ? 'powershell' : 'posix', yield_time_ms: 10000, _display_title: 'Check output' }) };
      else yield { ...event, sequence: 0, kind: 'text_delta', delta: 'done' };
      yield { ...event, sequence: 1, kind: 'response_completed', finishReason: run ? 'tool_calls' : 'stop' };
    } } });
  t.after(async () => {
    configureProcessResourceClient();
    await host.sendCommand({ kind: 'runtime.shutdown', payload: {} });
    assert.equal(path.dirname(root), path.resolve(tmpdir()));
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 });
  });
  const end = await host.runSessionTurn({ protocol: 'bush.session_turn_request.v1', requestId: 'req', sessionId: 's',
    turnId: 't', model: 'fixture', prefixMessages: [], inputMessages: [{ messageId: 'user', message: { role: 'user', content: 'test' } }],
    tools: registry.definitions().filter(tool => tool.name === 'terminal_exec'), permissionMode: 'all_free',
    metadata: { workspaceDir: root, desktopConversation: true, individuation: { habits: false, predictions: false } } });
  assert.equal(end.payload.status, 'completed');
  assert.equal(checks, 3);
  assert.equal(grants, 1);
  assert.equal(requests.length, 2);
  assert.equal(host.events('s', 't').filter(e => e.kind === 'tool_returned').length, 1);
  assert.deepEqual(requests[1].tools, requests[0].tools);
  assert.deepEqual(requests[1].messages.slice(0, requests[0].messages.length), requests[0].messages);
});

test('a write revision that changes during admission aborts launch and frees the task slot', async t => {
  let ready = false, validations = 0;
  const governor = new ProcessResourceGovernor({ limits: { ...defaultProcessResourceLimits(), maxConcurrentTasks: 1 },
    availableMemory: () => ready ? 8 * 1024 ** 3 : 1 });
  const manager = new TerminalSessionManager({ resourceGovernor: governor });
  t.after(() => manager.close());
  const pending = manager.start({ ownerSessionId: 'probe', command: 'echo unexpected', cwd: process.cwd(),
    shell: process.platform === 'win32' ? 'powershell' : 'posix', yieldTimeMs: 1,
    workspaceWrites: { paths: [], validate: async () => {
      validations++;
      if (ready) throw Object.assign(Error('changed during wait'), { code: 'workspace_revision_conflict' });
    } } });
  ready = true;
  await assert.rejects(pending, error => error.code === 'workspace_revision_conflict' &&
    toolFailureFacts(error).dispatch === 'not_started');
  assert.equal(validations, 1);
  governor.acquire().release();
});

test('terminal resource admission reports no execution through direct and delegated calls without weakening the guard', async () => {
  const limits = defaultProcessResourceLimits(8 * 1024 ** 3);
  const governor = new ProcessResourceGovernor({ limits, availableMemory: () => 1, observe: false });
  const f = fixture(new TerminalSessionManager({ resourceGovernor: governor }));
  const input = { command: 'echo admission-fixture', cwd: process.cwd(), shell: process.platform === 'win32' ? 'powershell' : 'posix', yield_time_ms: 1 };
  // Reusing the same rejected command also proves its starting reservation is released.
  for (const name of ['terminal_exec', 'delegate_terminal', 'terminal_exec']) {
    const outcome = await f.run(name, input);
    assert.equal(outcome.kind, 'failed');
    assert.equal(outcome.error.code, 'resource_memory_pressure');
    assert.match(outcome.error.message, /No process was started/);
    assert.deepEqual(outcome.execution, noExecution);
    assert.deepEqual(outcome.error.details.execution, noExecution);
  }
  assert.deepEqual(governor.limits, limits);
  assert.throws(() => governor.acquire(), { code: 'resource_memory_pressure' });
  assert.deepEqual((await f.run('post_dispatch_failure')).execution, unknownExecution,
    'the same error code or untrusted details cannot prove no execution');
  f.verifySchemas();
});

test('worker resource RPC rejections gain facts at the terminal admission boundary', async t => {
  let acquisitions = 0;
  configureProcessResourceClient({ acquire: async () => {
    acquisitions++;
    // The RPC boundary creates a fresh Error; no in-process marker survives it.
    throw Object.assign(new Error('The concurrent task budget is full.'), { code: 'resource_capacity_busy' });
  } });
  t.after(() => configureProcessResourceClient());
  const f = fixture(new TerminalSessionManager());
  const outcome = await f.run('terminal_exec', { command: 'echo admission-fixture', cwd: process.cwd(),
    shell: process.platform === 'win32' ? 'powershell' : 'posix', yield_time_ms: 1 });
  assert.equal(acquisitions, 1);
  assert.equal(outcome.error.code, 'resource_capacity_busy');
  assert.deepEqual(outcome.execution, noExecution);
  f.verifySchemas();
});

test('PowerShell lookup failures report no command execution through native and delegated tools', { skip: process.platform !== 'win32' }, async t => {
  const keys = Object.keys(process.env).filter(key => /^(path|programfiles|localappdata|cardbush_terminal_shell)$/i.test(key));
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];
  const directory = path.join(process.cwd(), 'missing-powershell-fixture');
  process.env.PATH = directory;
  t.after(() => { delete process.env.PATH; Object.assign(process.env, previous); });
  let acquisitions = 0;
  configureProcessResourceClient({ acquire: async () => { acquisitions++; throw new Error('discovery must precede process admission'); } });
  t.after(() => configureProcessResourceClient());
  const terminals = new TerminalSessionManager();
  t.after(() => terminals.close());
  const f = fixture(terminals);
  const input = { command: 'Write-Output must-not-run', cwd: process.cwd(), shell: 'powershell', yield_time_ms: 1 };
  const expected = { dispatch: 'not_started', effects: 'none', result: 'known', recovery: 'correct_input' };
  for (const code of ['powershell_not_found', 'powershell_lookup_failed']) {
    if (code === 'powershell_lookup_failed') {
      const original = fs.statSync;
      t.mock.method(fs, 'statSync', (file, ...args) => {
        if (String(file) === path.join(directory, 'pwsh.exe')) throw Object.assign(new Error('fixture denied'), { code: 'EACCES' });
        return original(file, ...args);
      });
    }
    for (const name of ['terminal_exec', 'delegate_terminal', 'terminal_exec']) {
      const outcome = await f.run(name, input);
      assert.equal(outcome.kind, 'failed');
      assert.equal(outcome.error.code, code);
      assert.deepEqual(outcome.execution, expected);
      assert.deepEqual(outcome.error.details.execution, expected);
      assert.equal(terminals.hasActiveProcesses(), false);
    }
    await assert.rejects(commandSandboxPlan({ mode: 'auto', network: 'disabled', readableRoots: [], writableRoots: [] },
      { input, sessionId: 'admission-s', turn: { request: { permissionMode: 'ask_for_approval', metadata: { workspaceDir: process.cwd() } } } }, process.cwd()), error => {
      assert.equal(error.code, code);
      assert.deepEqual(toolFailureFacts(error), expected, 'sandbox admission and revalidation also precede command execution');
      return true;
    });
  }
  assert.equal(acquisitions, 0);
  assert.deepEqual((await f.run('post_dispatch_failure')).execution, unknownExecution);
  f.verifySchemas();
});

test('missing Windows supervisor reports no command started through native and delegated tools', { skip: process.platform !== 'win32' }, async t => {
  const previous = process.env.CARDBUSH_PROCESS_HOST_PATH;
  process.env.CARDBUSH_PROCESS_HOST_PATH = new URL('./missing-process-host.exe', import.meta.url).pathname;
  t.after(() => { if (previous === undefined) delete process.env.CARDBUSH_PROCESS_HOST_PATH; else process.env.CARDBUSH_PROCESS_HOST_PATH = previous; });
  const governor = new ProcessResourceGovernor({ limits: defaultProcessResourceLimits(8 * 1024 ** 3), availableMemory: () => 8 * 1024 ** 3, observe: false });
  const f = fixture(new TerminalSessionManager({ resourceGovernor: governor }));
  const expected = { dispatch: 'not_started', effects: 'none', result: 'known', recovery: 'do_not_retry' };
  for (const name of ['terminal_exec', 'delegate_terminal']) {
    const outcome = await f.run(name, { command: 'echo must-not-run', cwd: process.cwd(), shell: 'cmd', yield_time_ms: 1 });
    assert.equal(outcome.kind, 'failed');
    assert.equal(outcome.error.code, 'resource_protection_unavailable');
    assert.deepEqual(outcome.execution, expected);
    assert.deepEqual(outcome.error.details.execution, expected);
  }
  const lease = governor.acquire(); lease.release();
  assert.deepEqual((await f.run('post_dispatch_failure')).execution, unknownExecution);
  f.verifySchemas();
});
