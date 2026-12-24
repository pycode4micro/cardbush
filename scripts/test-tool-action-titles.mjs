import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { loadChatTranscript } from './helpers/load-chat-transcript.mjs';
import { uiText } from '@cardbush/platform/i18n';

const api = await loadChatTranscript({ source: [
  ['src/backend/runtimeTranscriptEvents.ts', 'toolLifecycle'],
  ['src/backend/contextCompactionPresentation.ts', 'contextCompactionPresentationExecution, contextCompactionPresentationExecutions'],
  ['src/backend/api.ts', 'runtimeHistoryToolExecution'],
  ['src/backend/historyToolAssociation.ts', 'attachHistoryToolExecutions'],
  ['src/features/chatMessages/transcript/toolExecutionMerge.ts', 'mergeToolExecutionUpdate'],
  ['src/features/chatMessages/transcript/liveMessageUpdates.ts', 'appendToolExecution'],
  ['src/features/chatMessages/assistantTranscriptPresentation.ts', 'coalesceAssistantTranscript'],
  ['src/features/tools/ToolExecutionTree.tsx', 'executionBranches'],
  ['src/features/tools/toolExecutionState.ts', 'toolActionTitle, selectToolActivityExecution, toolActivityStatus, compareToolExecutionOrder'],
].map(([file, names]) => `export { ${names} } from ${JSON.stringify(path.resolve(file))};`).join('\n'),
  globals: { console, AbortController, DOMException, TextEncoder, TextDecoder, structuredClone, setTimeout, clearTimeout, process: { env: { NODE_ENV: 'test' } } },
});
const event = (sequence, kind, title) => ({ kind, sequence, turnId: 't', createdAt: '2026-09-26T00:00:00Z',
  payload: { toolCallId: 'one', toolName: 'call_tool', assistantMessageId: 'a', ...(title ? { display: { title } } : {}) } });
const record = { protocol: 'bush.tool_execution_summary.v1', requestId: 'r', sessionId: 's', turnId: 't', round: 1, ordinal: 0, recordedAt: '2026-09-26T00:00:00Z',
  toolCall: { protocol: 'bush.tool_call.v1', id: 'one', name: 'call_tool' }, outcome: 'returned', resultAvailable: true, workspaceChanges: [], display: { title: '核对产品资料' } };

test('native dispatch targets enrich missing titles without leaking commands or overriding intent', () => {
  const cases = [
    ['terminal_exec', { kind: 'command', program: 'Add-Type' }, '运行 Add-Type', 'Run Add-Type'],
    ['read_file', { kind: 'file', file: 'notes.md', startLine: 3, lineCount: 4 }, '读取 notes.md 第 3–6 行', 'Read notes.md lines 3–6'],
    ['apply_patch', { kind: 'patch', files: [{ kind: 'update', file: 'main.ts' }] }, '修改 main.ts', 'Edit main.ts'],
    ['apply_patch', { kind: 'patch', files: [{ kind: 'update', file: 'a', moveTo: 'b' }] }, '移动 a → b', 'Move a → b'],
    ['apply_patch', { kind: 'patch', files: [{ kind: 'add', file: 'a' }, { kind: 'delete', file: 'b' }] }, '修改 2 个文件', 'Edit 2 files'],
  ];
  for (const [name, action, zh, en] of cases) {
    const live = event(1, 'tool_running');
    Object.assign(live.payload, { toolName: name, action });
    const history = api.runtimeHistoryToolExecution({ ...record, toolCall: { ...record.toolCall, name },
      display: undefined, execution: { action }, nativeResult: { command: 'secret' } });
    for (const row of [api.toolLifecycle(live), history]) {
      assert.equal(api.toolActionTitle(row, 'zh'), zh);
      assert.equal(api.toolActionTitle(row, 'en'), en);
      assert.equal(api.toolActionTitle(row, 'zh'), zh);
      row.metadata.displayTitle = 'Verify inventory';
      assert.equal(api.toolActionTitle(row, 'en'), 'Verify inventory');
      assert.equal(api.toolActionTitle(row, 'en', 'step'), en);
    }
  }
  const row = api.runtimeHistoryToolExecution({ ...record, toolCall: { ...record.toolCall, name: 'terminal_exec' }, display: undefined });
  row.metadata.toolAction = { kind: 'command', program: 'node --key secret' };
  assert.equal(api.toolActionTitle(row, 'en'), uiText('en')('toolExecutionState.run_command'));
});

test('live lifecycle, compact history and full details have the same action title', () => {
  const live = api.toolLifecycle(event(1, 'tool_queued', '核对产品资料'));
  const history = api.runtimeHistoryToolExecution(record);
  const detail = api.runtimeHistoryToolExecution({ ...record, protocol: 'bush.tool_execution_record.v1', result: { state: 'queued', jobId: 'job-1' } });
  for (const row of [live, history, detail]) assert.equal(api.toolActionTitle(row, 'zh'), '核对产品资料');
  assert.equal(api.toolActivityStatus(detail, 'zh', true), '已返回', 'queued external work is not described as a finished deliverable');
});

test('a rejected display parameter renders as a localized error across live, archived and batch rows', () => {
  const name = '_display_title';
  const error = { kind: 'runtime', code: 'tool_not_exposed', message: 'Tool _display_title is not exposed to this Turn.' };
  const failed = { ...record, toolCall: { ...record.toolCall, name }, display: undefined, outcome: 'failed', error };
  const live = kind => api.toolLifecycle({ ...event(1, kind), payload: {
    ...event(1, kind).payload, toolName: name, ...(kind === 'tool_failed' && { error }),
  } });
  const history = api.runtimeHistoryToolExecution(failed);
  const detail = api.runtimeHistoryToolExecution({ ...failed, protocol: 'bush.tool_execution_record.v1',
    toolCall: { ...failed.toolCall, argumentsText: '{}' } });
  for (const language of ['zh', 'en', 'zh']) {
    const t = uiText(language);
    for (const kind of ['tool_queued', 'tool_running'])
      assert.equal(api.toolActionTitle(live(kind), language), t('toolExecutionState.call_tool'));
    for (const row of [live('tool_failed'), history, detail]) {
      assert.equal(api.toolActionTitle(row, language), t('toolExecutionState.invalidToolCall'));
      assert.equal(api.toolActionTitle(row, language, 'step'), t('toolExecutionState.invalidToolCall'));
      assert.equal(row.metadata.error.message, error.message);
    }
    assert.equal(api.toolActionTitle({ ...history, name: 'read_file' }, language), t('toolExecutionState.read_file'));
    assert.equal(api.toolActionTitle({ ...history, name: 'display_title' }, language), t('toolExecutionState.invalidToolCall'));
    assert.equal(api.toolActionTitle({ ...history, name: 'unknown_action' }, language), 'unknown_action');
    assert.equal(api.toolActionTitle({ ...history, state: 'completed', metadata: { displayTitle: 'Native action' } }, language), 'Native action');
  }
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

test('late lifecycle events cannot blank an enriched receipt, in either delivery order', () => {
  const append = (state, row) => api.appendToolExecution(state, 's', 'a', row);
  const start = api.toolLifecycle(event(1, 'tool_running', 'Verify inputs'));
  const returned = api.toolLifecycle(event(3, 'tool_returned'));
  const full = { ...returned, output: 'full result', durationMs: 45,
    metadata: { ...returned.metadata, nativeResult: { result: 1 } } };
  const oldFailure = { ...api.toolLifecycle(event(2, 'tool_failed')), output: 'old error' };
  for (const rows of [[returned, full, start], [full, returned, oldFailure], [full, oldFailure, returned]]) {
    const state = [start, ...rows].reduce(append, {});
    const [row] = state.s[0].toolExecutions;
    assert.equal(row.state, 'completed');
    assert.equal(row.output, 'full result');
    assert.equal(row.durationMs, 45);
    assert.equal(row.metadata.nativeResult.result, 1);
    assert.equal(row.metadata.lifecycleSequence, 3);
    assert.equal(row.sequence, 1, 'a lifecycle update keeps the original slot');
  }
  assert.equal(api.mergeToolExecutionUpdate(full, api.toolLifecycle(event(4, 'tool_failed'))).state,
    'failed', 'a genuinely newer failure is still visible');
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

test('wait uses the localized action for live and archived background task receipts', () => {
  const row = api.runtimeHistoryToolExecution({ ...record, display: undefined, toolCall: { ...record.toolCall, name: 'wait' } });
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

test('compaction keeps its first event slot during streaming, retries and history hydration', () => {
  const maintenance = (kind, sequence, round) => ({
    ...event(sequence, kind), payload: { compactionId: 'compact', round, attempt: 1,
      assistantMessageId: 'before', assistantContentOffset: 0 },
  });
  const start = maintenance('context_compaction_started', 424, 20);
  const retry = maintenance('context_compaction_retrying', 432, 22);
  const done = maintenance('context_compaction_completed', 457, 27);
  const tool = (id, sequence, kind) => api.toolLifecycle({ ...event(sequence, kind),
    payload: { toolCallId: id, toolName: 'read_file', assistantMessageId: id } });
  let messages = { s: [] };
  const append = row => { messages = api.appendToolExecution(messages, 's', 'placeholder', row); };
  const order = rows => Array.from(rows.slice().sort(api.compareToolExecutionOrder), row => row.id);
  const live = () => api.coalesceAssistantTranscript(messages.s)[0].toolExecutions;
  append(tool('before', 421, 'tool_queued'));
  let row;
  for (const edge of [start, retry, done]) {
    row = api.contextCompactionPresentationExecution(edge, row);
    append(row);
    assert.deepEqual(order(live()), ['before', 'compact']);
  }
  append(tool('after', 486, 'tool_queued'));
  append(tool('before', 490, 'tool_returned'));
  append(api.contextCompactionPresentationExecution(retry));
  assert.deepEqual(order(live()), ['before', 'compact', 'after']);
  assert.equal(live().find(item => item.id === 'compact').state, 'completed');
  assert.equal(api.contextCompactionPresentationExecution(retry, row), row);
  const history = api.contextCompactionPresentationExecutions([done, retry, start, done]);
  assert.equal(history.length, 1);
  assert.equal(history[0].state, 'completed');
  assert.equal(history[0].loopIndex, 20);
  assert.equal(history[0].sequence, 424);
  assert.deepEqual(order([{ id: 'after', loopIndex: 28, sequence: 0 }, ...history,
    { id: 'before', loopIndex: 19, sequence: 0 }]), ['before', 'compact', 'after']);
});

test('reloaded tool-only rounds sort by round before ordinal and respect explicit top-level calls', () => {
  const call = (id, name = 'read_file') => ({ ...record.toolCall, id, name });
  const first = [call('a'), call('batch', 'exec'), call('batch:child:10')];
  const second = [call('later')];
  const messages = [first, second].map((toolCalls, i) => ({
    id: 'message-' + i, role: 'assistant', content: '', turnId: 't', metadata: { toolCalls },
  }));
  const history = (toolCall, round, ordinal) => api.runtimeHistoryToolExecution({ ...record, toolCall, round, ordinal });
  const receipts = [history(second[0], 58, 0), history(call('batch:child:0'), 6, 1001),
    ...first.map((toolCall, i) => history(toolCall, 6, i))];
  const merged = api.coalesceAssistantTranscript(api.attachHistoryToolExecutions(messages, receipts));
  assert.equal(merged.length, 1);
  const branches = api.executionBranches(merged[0].toolExecutions.sort(api.compareToolExecutionOrder));
  assert.deepEqual(Array.from(branches, b => b.root.id), ['a', 'batch', 'batch:child:10', 'later']);
  assert.deepEqual(Array.from(branches[1].steps, step => step.id), ['batch:child:0']);
});

test('shuffled parallel batches keep their own ordered steps even with incomplete legacy rows', () => {
  const row = (id, sequence, extra = {}) => ({
    ...api.toolLifecycle(event(sequence, 'tool_returned', 'Same purpose')), id, ...extra,
  });
  const rows = [row('a', 1, { name: 'exec' }), row('b', 2, { name: 'exec' }),
    row('direct'), row('orphan:child:0'), row('a:child:98', undefined, { assistantMessageId: 'elsewhere' }),
    row('a:child:99', undefined, { turnId: 'other' })];
  for (let i = 0; i < 32; i++) {
    rows.push(row('a:child:' + i, i * 2 + 3), row('b:child:' + i, i * 2 + 4));
  }
  let seed = 12468;
  for (let n = 0; n < 1000; n++) {
    const shuffled = [...rows];
    for (let i = shuffled.length - 1; i > 0; i--) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const j = seed % (i + 1);
      [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    const branches = api.executionBranches(shuffled.sort(api.compareToolExecutionOrder));
    assert.equal(branches.length, 6);
    const ids = Array.from(branches).flatMap(b => [b.root.id, ...b.steps.map(e => e.id)]);
    assert.equal(ids.length, rows.length);
    assert.equal(new Set(ids).size, rows.length);
    for (const root of ['a', 'b']) {
      assert.deepEqual(Array.from(branches.find(b => b.root.id === root).steps, e => e.id),
        Array.from({ length: 32 }, (_, i) => root + ':child:' + i));
    }
  }
});

test('a late script step attaches to its issuing message across a cold history load', () => {
  const message = (id, turnId, toolCalls = []) => ({ id, turnId, role: 'assistant', metadata: { toolCalls } });
  const script = { id: 'batch', name: 'exec' };
  const messages = [message('other', 'other', [script]), message('dispatch', 't', [script]), message('later', 't')];
  const row = (id, name) => api.runtimeHistoryToolExecution({ ...record, toolCall: { ...record.toolCall, id, name } });
  const step = row('batch:child:0', 'read_file');
  const result = api.attachHistoryToolExecutions(messages, [step, row('batch', 'exec'), row('unrelated', 'read_file')]);
  assert.equal(result[0].toolExecutions, undefined);
  assert.equal(result[1].toolExecutions.length, 2);
  assert.equal(result[1].toolExecutions[0].id, step.id);
  assert.equal(result[2].toolExecutions[0].id, 'unrelated');
  const direct = api.attachHistoryToolExecutions([messages[1], message('direct', 't', [{ id: step.id, name: step.name }])], [step]);
  assert.equal(direct[1].toolExecutions[0].id, step.id, 'an explicit tool-call owner wins over an ID suffix');
  const orphan = api.attachHistoryToolExecutions([messages[0], messages[2]], [step]);
  assert.equal(orphan[0].toolExecutions, undefined, 'a matching ID in a different turn cannot adopt a step');
  assert.equal(orphan[1].toolExecutions[0].id, step.id, 'unmatched receipts stay accessible');
});
