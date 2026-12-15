import test from 'node:test';
import assert from 'node:assert/strict';
import { ToolRegistry, registerExtendedBuiltins, registerWorkspaceTools, RuntimeToolLoop, ToolExecutionStore, InMemoryRuntimeEventLog } from '../dist/index.js';
import { TerminalCompletionNotifications } from '../dist/terminalCompletionNotifications.js';
import { compactReceipt } from '../dist/recordedToolHandoff.js';

test('terminal receipts distinguish nonzero exit and diagnostics without rewriting native results', () => {
  const registry = new ToolRegistry(); registerWorkspaceTools(registry);
  for (const tool of ['terminal_exec', 'terminal_poll', 'terminal_write', 'terminal_stop']) {
    for (const [state, exitCode, stderr, expected] of [
      ['exited', 0, '', undefined],
      ['exited', 7, 'failure\r\n中文😀', /command failed/],
      ['exited', 0, 'warning: progress\r\n', /may include warnings or non-terminating errors/],
      ['running', null, 'progress', /diagnostic output/],
      ['failed', null, '', /command failed/],
    ]) {
      const result = { terminalSessionId: 'terminal-fixture', state, exitCode, stdout: 'saved\r\n', stderr };
      const original = structuredClone(result);
      const text = registry.renderModelResult(tool, result);
      const metadata = JSON.parse(text.split('\n\n')[0]);
      assert.equal(metadata.exitCode, exitCode); assert.equal(metadata.state, state);
      if (expected) assert.match(metadata.runtime_notice, expected);
      else assert.equal(metadata.runtime_notice, undefined);
      assert.ok(text.endsWith(`[stdout]\n${result.stdout}\n\n[stderr]\n${stderr}`));
      assert.deepEqual(result, original);
    }
  }
});

async function projected(result, budget, count = 1, archive = true) {
  const defaults = new ToolRegistry(); registerWorkspaceTools(defaults);
  const registry = new ToolRegistry();
  registry.register({ ...defaults.resolve('terminal_exec'), authorize: () => ({ kind: 'allow' }), execute: () => result });
  const store = new ToolExecutionStore();
  const loop = new RuntimeToolLoop({ registry, executionStore: archive ? store : undefined, eventLog: new InMemoryRuntimeEventLog(),
    identity: { requestId: 'r', sessionId: 's', turnId: 't' } });
  const calls = Array.from({ length: count }, (_, i) => ({ protocol: 'bush.tool_call.v1', id: `call-${i}`, name: 'terminal_exec',
    argumentsText: JSON.stringify({ command: 'fixture', cwd: process.cwd(), yield_time_ms: 1 }) }));
  const response = await loop.execute(calls, { round: 1, assistantMessageId: 'a', modelContextIngressBudgetTokens: budget });
  return { store, response, registry };
}

test('clean successful commands project at 8k with a retrievable original and intact Unicode boundaries', async () => {
  for (const state of ['exited', 'completed']) {
    const result = { terminalSessionId: 'done', state, exitCode: 0, stdout: 'HEAD' + '中文😀'.repeat(2600) + 'TAIL', stderr: '' };
    const { store, response, registry } = await projected(result);
    const text = response.messages[0].content;
    const header = JSON.parse(text.split('\n\n')[0]);
    assert.ok(text.length <= 8000 && text.length > 7900 && text.isWellFormed());
    assert.match(text, /HEAD/); assert.match(text, /TAIL/);
    assert.equal(header.locator, 'tool-result://s/t/call-0');
    const original = store.get('s', 't', 'call-0');
    assert.deepEqual(original.result, result);
    assert.equal(header.originalChars, original.modelText.length);
    registerExtendedBuiltins(registry, { readToolResultText: locator => {
      assert.equal(locator, header.locator);
      return original.modelText;
    } });
    const read = registry.resolve('read_archived_tool_result');
    const page = await read.execute({ sessionId: 's', input: read.decodeInput({ locator: header.locator, max_chars: 16000 }) });
    assert.equal(page.complete, true);
    assert.equal(page.text, registry.renderModelResult('terminal_exec', result));
    const shared = await projected(result, 7200, 2);
    assert.ok(shared.response.messages.reduce((n, msg) => n + msg.content.length, 0) <= 7200);
    for (const message of shared.response.messages) assert.match(message.content, /TAIL/);
  }
});

test('an absent archive, pending output, or diagnostics retain the previous preview limit', async () => {
  const result = { state: 'exited', exitCode: 0, stdout: 'x'.repeat(9500), stderr: '' };
  for (const patch of [null, { state: 'running', exitCode: null }, { stderr: 'warning' }, { stderrTruncated: true },
    { shellDiagnostic: { source: 'powershell', phase: 'command' } }, { commandStarted: false }]) {
    const { response } = await projected({ ...result, ...patch }, undefined, 1, patch !== null);
    assert.ok(response.messages[0].content.includes(result.stdout));
    assert.doesNotMatch(response.messages[0].content, /"archived":true/);
  }
});

test('a running handle survives a shared zero budget even with oversized environment diagnostics', async () => {
  const identities = { task_id: 'terminal-1', terminalSessionId: 'terminal-1', completion_task_id: 'terminal-notification',
    completion_notification: true, result_delivery: 'active_turn' };
  const { response } = await projected({ ...identities, state: 'running', stdout: 'x'.repeat(2000), stderr: '',
    environmentDiagnostic: { reason: 'y'.repeat(3000) } }, 0);
  const [header, body] = response.messages[0].content.split('\n\n');
  assert.equal(JSON.parse(header).archived, true);
  assert.deepEqual(JSON.parse(body), { ...identities, state: 'running' });
});

test('12k terminal failure projects through live and history budgets with no lost phases or effects', async () => {
  const result = { state: 'exited', exitCode: 1, stdout: 'x'.repeat(12000), stderr: 'DIAGNOSTIC_END',
    shellDiagnostic: { source: 'powershell', phase: 'command' } };
  const { response, store } = await projected(result);
  const live = response.messages[0].content;
  const history = compactReceipt(live);
  assert.ok(live.length <= 6000); assert.ok(JSON.stringify(history).length <= 2000);
  assert.equal(history.locator, 'tool-result://s/t/call-0');
  assert.equal(history.runtimeError.details.phase, 'command'); assert.equal(history.runtimeError.details.exitCode, 1);
  assert.equal(history.runtimeError.details.execution.recovery, 'inspect_existing');
  assert.deepEqual(history.runtimeError.details.execution, store.get('s', 't', 'call-0').execution);
  assert.deepEqual(store.get('s', 't', 'call-0').result, result);
  assert.match(history.preview, /DIAGNOSTIC_END/);
});

test('large terminal receipts keep exit status and diagnostic tails within single and shared budgets', async () => {
  const result = { terminalSessionId: 'fixture', state: 'exited', exitCode: 7, signal: null,
    stdout: 'start\n' + 'progress 中文😀\n'.repeat(12000) + '\nSTDOUT_END', stderr: 'warning\n'.repeat(3000) + '\nDIAGNOSTIC_END' };
  const original = structuredClone(result);
  for (const [budget, count] of [[undefined, 1], [3000, 1], [3500, 2], [0, 1]]) {
    const { store, response, registry } = await projected(result, budget, count);
    const outputs = response.messages.filter(message => message.role === 'tool').map(message => message.content);
    if (budget > 0) assert.ok(outputs.reduce((sum, text) => sum + text.length, 0) <= budget - 64 * count);
    for (const text of outputs) {
      assert.ok(text.length <= 16000); assert.match(text, /"archived":true/);
      assert.match(text, /"exitCode":7/); assert.match(text, /command failed/);
      if (budget !== 0) { assert.match(text, /DIAGNOSTIC_END/); assert.match(text, /STDOUT_END/); }
      assert.ok(text.isWellFormed(), 'Unicode excerpts never split surrogate pairs');
    }
    const [recovery, ...nativeText] = store.get('s', 't', 'call-0').modelText.split('\n\n');
    assert.equal(JSON.parse(recovery).runtimeError.details.execution.recovery, 'inspect_existing');
    assert.equal(nativeText.join('\n\n'), registry.renderModelResult('terminal_exec', original));
    assert.deepEqual(store.get('s', 't', 'call-0').result, original);
    const summary = store.listTurnSummaries('s', 't')[0];
    assert.equal(summary.outcome, 'returned'); assert.equal(summary.terminalOutcome, 'failed');
    assert.ok(!JSON.stringify(summary).includes('progress'), 'compact history retains status without loading logs');
  }
});

test('long native error text and stdout-only failures remain inspectable', async () => {
  for (const extra of [ { error: 'error details\n'.repeat(3000) + 'ERROR_END' }, {} ]) {
    const result = { terminalSessionId: 'fixture', state: 'failed', exitCode: null, stdout: 'progress\n'.repeat(20000) + 'STDOUT_END', stderr: '', ...extra };
    const { response } = await projected(result, 3000);
    const text = response.messages[0].content;
    assert.match(text, /STDOUT_END/); if (extra.error) assert.match(text, /ERROR_END/);
    assert.match(text, /"state":"failed"/);
  }
});

test('sandbox and permission facts survive final ingress projection with empty or large output', async () => {
  for (const stdout of ['', 'progress\n'.repeat(20000)]) {
    const result = { state: 'exited', exitCode: 1, stdout, stderr: '', commandStarted: true,
      sandbox: { backend: 'windows-appcontainer', network: 'disabled', writableRoots: ['C:\\work'] },
      shellDiagnostic: { source: 'powershell', phase: 'command', permissionDenied: true, category: 'PermissionDenied' } };
    for (const budget of [0, 3000]) {
      const { response, store } = await projected(result, budget);
      const text = response.messages[0].content;
      assert.match(text, /permissionDenied.*true/); assert.match(text, /windows-appcontainer/);
      assert.match(text, /commandStarted.*true/);
      assert.equal(store.get('s', 't', 'call-0').resultError.kind, 'permission');
      assert.deepEqual(store.get('s', 't', 'call-0').result, result);
    }
  }
  const { registry } = await projected({ state: 'exited', exitCode: 1, stdout: '', stderr: '',
    sandbox: { backend: 'linux-bubblewrap', network: 'disabled' } }, 3000);
  assert.match(registry.renderModelResult('terminal_exec', { state: 'exited', exitCode: 1, stdout: '', stderr: '',
    sandbox: { backend: 'linux-bubblewrap', network: 'disabled' } }), /cause is not established/);
  const startup = { state: 'failed', exitCode: null, supervisorExitCode: 3388997633, commandStarted: false,
    nativeErrorCode: 5, errorCode: 'process_access_denied', error: 'OS startup denial', stdout: '', stderr: '' };
  const { response } = await projected(startup, 0);
  assert.match(response.messages[0].content, /"commandStarted":false/);
  assert.match(response.messages[0].content, /"exitCode":null/);
  assert.match(response.messages[0].content, /"nativeErrorCode":5/);
  assert.match(response.messages[0].content, /process_access_denied/);
});

test('background completion uses the same diagnostic projection and archives full output', async () => {
  const result = { terminalSessionId: 'fixture', state: 'exited', exitCode: 1,
    stdout: 'progress\n'.repeat(20000), stderr: 'background failure details' };
  const store = new ToolExecutionStore(); let delivery;
  const watcher = new TerminalCompletionNotifications({ waitForCompletion: async () => result }, store, undefined,
    (_s, _t, _id, promise) => { delivery = promise; });
  watcher.watch({ sessionId: 's', turnId: 't', requestId: 'r', turn: {}, actionManifest: {
    protocol: 'bush.tool.action_manifest.v1', manifest_id: 'm', effect_kind: 'observation', operation: 'terminal.completion',
    risk: 'low', owner: 'runtime', dispatch_scope: 'session', mutating: false,
  } }, { terminalSessionId: 'fixture' });
  const notice = await delivery;
  const header = JSON.parse(notice.content.split('\n')[1]);
  assert.equal(header.runtimeError.details.execution.effects, 'possible');
  assert.equal(header.runtimeError.details.execution.recovery, 'inspect_existing');
  assert.match(notice.content, /background failure details/);
  assert.match(notice.content, /"exitCode":1/); assert.ok(notice.content.length < 7000);
  assert.deepEqual(store.listByTool('s', 'terminal_completion')[0].result, result);
  watcher.endTurn('s', 't');
});
