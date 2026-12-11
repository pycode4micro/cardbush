import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { loadChatTranscript } from './helpers/load-chat-transcript.mjs';
import { uiText } from '@cardbush/platform/i18n';

const api = await loadChatTranscript({ source: [
  ['src/backend/runtimeTranscriptEvents.ts', 'toolLifecycle'],
  ['src/backend/api.ts', 'runtimeHistoryToolExecution'],
  ['src/backend/historyToolAssociation.ts', 'attachHistoryToolExecutions'],
  ['src/features/chatMessages/transcript/toolExecutionMerge.ts', 'mergeToolExecutionUpdate'],
  ['src/features/tools/toolExecutionState.ts', 'toolActionTitle, selectToolActivityExecution, toolActivityStatus, compareToolExecutionOrder'],
].map(([file, names]) => `export { ${names} } from ${JSON.stringify(path.resolve(file))};`).join('\n'),
  globals: { console, AbortController, DOMException, TextEncoder, TextDecoder, structuredClone, setTimeout, clearTimeout, process: { env: { NODE_ENV: 'test' } } },
});
const event = (sequence, kind, title) => ({ kind, sequence, turnId: 't', createdAt: '2026-09-26T00:00:00Z',
  payload: { toolCallId: 'one', toolName: 'call_tool', assistantMessageId: 'a', ...(title ? { display: { title } } : {}) } });
const record = { protocol: 'bush.tool_execution_summary.v1', requestId: 'r', sessionId: 's', turnId: 't', round: 1, ordinal: 0, recordedAt: '2026-09-26T00:00:00Z',
  toolCall: { protocol: 'bush.tool_call.v1', id: 'one', name: 'call_tool' }, outcome: 'returned', resultAvailable: true, workspaceChanges: [], display: { title: '核对产品资料' } };

test('live lifecycle, compact history and full details have the same action title', () => {
  const live = api.toolLifecycle(event(1, 'tool_queued', '核对产品资料'));
  const history = api.runtimeHistoryToolExecution(record);
  const detail = api.runtimeHistoryToolExecution({ ...record, protocol: 'bush.tool_execution_record.v1', result: { state: 'queued', jobId: 'job-1' } });
  for (const row of [live, history, detail]) assert.equal(api.toolActionTitle(row, 'zh'), '核对产品资料');
  assert.equal(api.toolActivityStatus(detail, 'zh', true), '已返回', 'queued external work is not described as a finished deliverable');
});

test('late or duplicated events cannot rewind state or replace a title', () => {
  let row = api.toolLifecycle(event(2, 'tool_running', '核对产品资料'));
  row = api.mergeToolExecutionUpdate(row, api.toolLifecycle(event(1, 'tool_queued', '旧标题')));
  assert.equal(row.state, 'running');
  assert.equal(row.metadata.lifecycleSequence, 2);
  assert.equal(api.toolActionTitle(row, 'zh'), '核对产品资料');
  row = api.mergeToolExecutionUpdate(row, api.toolLifecycle(event(3, 'tool_failed')));
  row = api.mergeToolExecutionUpdate(row, api.toolLifecycle(event(2, 'tool_running')));
  assert.equal(row.state, 'failed');
  assert.equal(api.toolActionTitle(row, 'zh'), '核对产品资料');
});

test('terminal outcomes remain distinct from returned lifecycle in full and compact history', () => {
  for (const [result, outcome, zh, en] of [
    [{ state: 'exited', exitCode: 7 }, 'failed', '执行失败', 'Command failed'],
    [{ state: 'exited', exitCode: 0, stderr: 'warning' }, 'succeeded', '命令已结束', 'Command exited'],
    [{ state: 'running', exitCode: null }, 'running', '已转后台', 'Sent to background'],
    [{ state: 'stopped', exitCode: 1 }, 'stopped', '已停止', 'Stopped'],
    [{ state: 'exited', exitCode: null, signal: 'SIGTERM' }, 'failed', '执行失败', 'Command failed'],
    [{ state: 'disconnected', exitCode: null }, 'failed', '执行失败', 'Command failed'],
  ]) {
    const terminal = { ...record, toolCall: { ...record.toolCall, name: 'terminal_exec' } };
    const full = api.runtimeHistoryToolExecution({ ...terminal, protocol: 'bush.tool_execution_record.v1', result });
    const compact = api.runtimeHistoryToolExecution({ ...terminal, terminalOutcome: outcome, resultError: full.metadata.error });
    for (const row of [full, compact]) {
      assert.equal(row.state, outcome === 'failed' ? 'failed' : 'completed');
      assert.equal(row.success, outcome !== 'failed', 'a returned tool can declare a native command failure');
      assert.equal(api.toolActivityStatus(row, 'zh', false), outcome === 'failed' ? '失败' : zh);
      assert.equal(api.toolActivityStatus(row, 'en', false), outcome === 'failed' ? 'Failed' : en);
    }
    const plugin = api.runtimeHistoryToolExecution({ ...record, result });
    assert.equal(api.toolActivityStatus(plugin, 'zh', false), '已返回', 'external result fields are not interpreted as a terminal receipt');
  }
});

test('historical enrichment from an older agent preserves an existing title', () => {
  const live = api.toolLifecycle(event(1, 'tool_running', '核对产品资料'));
  const legacy = api.runtimeHistoryToolExecution({ ...record, display: undefined });
  const merged = api.mergeToolExecutionUpdate(live, legacy);
  assert.equal(api.toolActionTitle(merged, 'zh'), '核对产品资料');
  const messages = api.attachHistoryToolExecutions([{ id: 'a', role: 'assistant', turnId: 't', toolExecutions: [live] }], [{ ...legacy, assistantMessageId: 'a' }]);
  assert.equal(api.toolActionTitle(messages[0].toolExecutions[0], 'zh'), '核对产品资料');
});

test('fallbacks avoid raw command/error text and never describe tool counts', () => {
  const row = api.runtimeHistoryToolExecution({ ...record, display: undefined });
  row.name = 'terminal_exec'; row.summary = 'secret command --token=private';
  assert.equal(api.toolActionTitle(row, 'zh'), '执行命令');
  assert.equal(api.toolActionTitle(row, 'en'), 'Run command');
});

test('waiting for child tasks has a localized action in live and archived receipts', () => {
  const row = api.runtimeHistoryToolExecution({ ...record, display: undefined, toolCall: { ...record.toolCall, name: 'await_subagents' } });
  for (const language of ['zh', 'en', 'zh']) assert.equal(api.toolActionTitle(row, language), uiText(language)('toolExecutionState.wait_task_results'));
});

test('await uses the localized action for a background task status receipt', () => {
  const row = api.runtimeHistoryToolExecution({ ...record, display: undefined, toolCall: { ...record.toolCall, name: 'await' } });
  for (const language of ['zh', 'en', 'zh']) assert.equal(api.toolActionTitle(row, language), uiText(language)('toolExecutionState.confirm_background_task_status'));
});

test('specific descriptions follow the UI language through live updates and archived receipts', () => {
  const titles = { zh: '检查项目类型错误', en: 'Check project type errors' };
  const display = { title: titles.en, titles };
  const queued = event(1, 'tool_queued'); queued.payload.display = display;
  const live = api.toolLifecycle(queued);
  const history = api.runtimeHistoryToolExecution({ ...record, display });
  const detail = api.runtimeHistoryToolExecution({ ...record, display, protocol: 'bush.tool_execution_record.v1', result: { state: 'exited' } });
  const late = event(2, 'tool_returned'); late.payload.display = { title: 'stale', titles: { zh: '旧标题', en: 'Old title' } };
  const merged = api.mergeToolExecutionUpdate(live, api.toolLifecycle(late));
  const attached = api.attachHistoryToolExecutions([{ id: 'a', role: 'assistant', turnId: 't', toolExecutions: [live] }],
    [{ ...detail, assistantMessageId: 'a', metadata: { displayTitle: 'stale', displayTitles: { zh: '旧标题', en: 'Old title' } } }]);
  for (const row of [live, history, detail, merged, attached[0].toolExecutions[0]]) {
    for (const language of ['zh', 'en', 'zh']) assert.equal(api.toolActionTitle(row, language), titles[language]);
  }
});

test('single conversation-language titles survive interface language changes without translation', () => {
  const row = api.runtimeHistoryToolExecution({ ...record, toolCall: { ...record.toolCall, name: 'terminal_exec' } });
  assert.equal(api.toolActionTitle(row, 'zh'), '核对产品资料');
  assert.equal(api.toolActionTitle(row, 'en'), '核对产品资料');
  row.metadata.displayTitle = 'Check product information';
  assert.equal(api.toolActionTitle(row, 'en'), 'Check product information');
  assert.equal(api.toolActionTitle(row, 'zh'), 'Check product information');
  row.metadata.displayTitle = 'Vérifier les fichiers';
  for (const language of ['zh', 'en']) assert.equal(api.toolActionTitle(row, language), 'Vérifier les fichiers');
});

test('parallel selection is sticky and permission requests remain visible', () => {
  const first = { ...api.toolLifecycle(event(1, 'tool_running', '第一项工作')), id: 'first' };
  const second = { ...api.toolLifecycle(event(2, 'tool_running', '第二项工作')), id: 'second' };
  assert.equal(api.selectToolActivityExecution([second, first], 'first').id, 'first');
  assert.equal(api.selectToolActivityExecution([{ ...first, state: 'completed' }, second], 'first').id, 'second');
  assert.equal(api.selectToolActivityExecution([{ ...first, state: 'completed' }, { ...second, state: 'completed' }], 'second').id, 'second');
  assert.equal(api.selectToolActivityExecution([first, { ...second, state: 'awaiting_permission' }], 'first').id, 'second');
});

test('JSON-encoded legacy locale titles follow language switching; malformed JSON uses the tool fallback', () => {
  const titles = { zh: '检查接收端改动', en: 'Inspect receiver changes' };
  const legacy = { ...record, toolCall: { ...record.toolCall, name: 'terminal_exec' }, display: { title: JSON.stringify(titles) } };
  const row = api.runtimeHistoryToolExecution(legacy);
  for (const language of ['zh', 'en', 'zh']) assert.equal(api.toolActionTitle(row, language), titles[language]);
  for (const title of ['{"zh":"unfinished', '{"command":"private"}', '["private"]']) {
    row.metadata.displayTitle = title;
    assert.equal(api.toolActionTitle(row, 'zh'), '执行命令');
    assert.equal(api.toolActionTitle(row, 'en'), 'Run command');
  }
});

test('opaque IDs never reorder calls with equal ordering facts', () => {
  const calls = ['job-9', 'job-10', 'job-11'].map(id => ({ ...api.toolLifecycle(event(1, 'tool_returned')), id }));
  assert.deepEqual(calls.sort(api.compareToolExecutionOrder).map(row => row.id), ['job-9', 'job-10', 'job-11']);
});
