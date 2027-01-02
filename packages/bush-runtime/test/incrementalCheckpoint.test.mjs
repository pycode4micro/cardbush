import assert from 'node:assert/strict';
import test from 'node:test';
import { IncrementalCheckpoint } from '../dist/incrementalCheckpoint.js';
import { ContextCompactionTransaction } from '../dist/contextCompactionTransaction.js';
import { locateContextCompactionSources } from '../dist/contextCompaction.js';
import { InMemoryRuntimeHost, SessionStore, assembleContext, ToolRegistry, InMemoryRuntimeCheckpointStore,
  InMemoryRuntimeEventLog } from '../dist/index.js';
import { toResponsesCreateParams } from '@cardbush/bush-provider-openai';

const now = '2026-09-16T09:00:00Z';
const notice = { role: 'developer', name: 'context_pressure', content: 'Choose pending sources.' };
const state = { revision: 3, totalTurns: 2, unsummarizedTurnIds: ['a', 'b'], activeTurn: { turnId: 'current', throughMessageId: 'last-tool' } };
const result = (id, input) => ({ status: 'completed', text: '', reasoning: 'Keep source facts distinct.', usage: {}, finishReason: 'tool_calls',
  toolCalls: [{ protocol: 'bush.tool_call.v1', id, name: 'checkpoint_context', argumentsText: typeof input === 'string' ? input : JSON.stringify(input) }] });
const receipt = loop => JSON.parse(loop.history.at(-1).content);
const event = (request, sequence, kind, payload = {}) => ({ protocol: 'bush.model_event.v1', requestId: request.requestId,
  sequence, kind, createdAt: now, ...payload });
function* checkpoint(request, id, updates) {
  yield event(request, 0, 'reasoning_delta', { delta: 'Only summarize selected original sources.' });
  yield event(request, 1, 'tool_call_delta', { index: 0, toolCallId: id, nameDelta: 'checkpoint_context', argumentsDelta: JSON.stringify({ updates }) });
  yield event(request, 2, 'response_completed', { finishReason: 'tool_calls' });
}
const user = content => ({ role: 'user', content });
const assistant = content => ({ role: 'assistant', content, toolCalls: [] });
const history = [
  [user('先做本地预览，不能发布。'), assistant('建议先写草稿。')],
  [user('可以，按这个来。'), assistant('draft.svg 已写入，发布未执行。')],
  [user('继续，草稿保留；仍然不要发布。'), assistant('发布未执行。')],
];
const summaries = ['用户要求本地预览，不授权发布。', '“可以”承接本地草稿方案。draft.svg 已写入，发布未执行。', '用户要求保留草稿并继续，发布仍未授权且未执行。'];
function seeded(turns = history) {
  const journal = [];
  const store = new SessionStore({ persistence: { load: () => journal, append: event => journal.push(event) } });
  turns.forEach((messages, index) => store.commitTurn('s', { turnId: `old_${index}`, turnSequence: index + 1,
    createdAt: now, completedAt: now, status: 'completed', reason: 'model_response_completed', usage: {},
    messages: messages.map((message, i) => ({ messageId: `old_${index}_${i}`, turnId: `old_${index}`, turnSequence: index + 1, messageIndex: i, createdAt: now, message })) }));
  return { store, journal };
}
const request = () => ({ protocol: 'bush.session_turn_request.v1', requestId: 'r', sessionId: 's', turnId: 'current', model: 'fixture',
  prefixMessages: [{ role: 'system', content: 'Stable instructions.' }], inputMessages: [{ messageId: 'new-user', message: user('继续检查。') }],
  maxOutputTokens: 128000, metadata: { contextWindowTokens: 400000 } });
const pressureCount = async request => ({ source: 'provider', inputTokens:
  request.messages.some(m => m.role === 'tool' && m.content.includes('summarized_turns')) ? 1000 : 260000 });
const isMaintenance = request => request.messages.some(m => m.name === 'context_pressure');
const indexed = input => input.messages.findLast(m => m.name === 'context_pressure').content.split('\n')
  .filter(line => line.startsWith('{')).map(JSON.parse).filter(row => row.source !== undefined);
const indexedUpdates = input => indexed(input).map(row => ({ source: row.source, summary: summaries[row.source] }));

function batchInput() {
  const sources = [...history, [user('Current task.'), assistant('In progress.')]];
  const messages = [user('Stable.'), ...sources.flat()];
  const ranges = sources.map((_, index) => ({
    turnId: index === 3 ? 'current' : 'old_' + index, target: 'source ' + index,
    startMessage: 1 + index * 2, endMessageExclusive: 3 + index * 2,
    userRequest: { message: 1 + index * 2, excerpt: sources[index][0].content },
  }));
  return { messages, sources: ranges, prefixMessageCount: 1, currentInputMessages: [sources[3][0]],
    state: { ...state, totalTurns: 3, unsummarizedTurnIds: ranges.slice(0, 3).map(r => r.turnId) },
    isolateSources: true, historyBatchLimit: 3, inputFormat: 'incremental',
    outputTokens: 32000, maximumOutputTokens: 32000, pressure: { usableInputTokens: 160000 } };
}
const numbers = tx => indexed(tx.job()).map(row => row.source);

for (const failure of ['broken arguments', 'simulated call markup']) test('maintenance accepts an exact text checkpoint after ' + failure + ', resumes once and restores the native pair', async t => {
  const { store, journal } = seeded(history.slice(0, 1));
  const seen = [];
  let payload;
  const host = new InMemoryRuntimeHost({ sessionStore: store, registerDefaultWorkspaceTools: false, provider: {
    countInputTokens: pressureCount,
    async *stream(input) {
      seen.push(input);
      if (seen.length === 1) {
        if (failure === 'simulated call markup') {
          const simulated = '<checkpoint_context>\n<updates>\n[{"source":0,"summary":"unfinished"}]\n</updates>\n</｜｜DSML｜｜ invoke>';
          yield event(input, 0, 'text_delta', { delta: simulated });
          yield event(input, 1, 'response_completed', { finishReason: 'stop' });
          return;
        }
        yield event(input, 0, 'tool_call_delta', { index: 0, toolCallId: 'broken', nameDelta: 'checkpoint_context',
          argumentsDelta: '{"updates":[{"source":0,"summary":"unfinished"}}' });
        yield event(input, 1, 'response_completed', { finishReason: 'tool_calls' });
        return;
      }
      if (isMaintenance(input)) {
        const correction = input.messages.findLast(m => m.role === 'tool' || m.name === 'context_compaction_correction');
        const instruction = correction.role === 'tool' ? JSON.parse(correction.content).rejected[0].reason : correction.content;
        assert.match(instruction, /No simulated tool tags/);
        assert.ok(instruction.includes('line breaks as \\n'));
        assert.doesNotMatch(JSON.stringify(input.messages), /DSML/);
        assert.deepEqual(input.tools, seen[0].tools);
        payload = JSON.stringify({ updates: indexedUpdates(input) });
        yield event(input, 0, 'text_delta', { delta: payload });
        yield event(input, 1, 'response_completed', { finishReason: 'stop',
          providerReplay: { format: 'openai.responses.output.v1', data: { items: [{ type: 'message', role: 'assistant',
            content: [{ type: 'output_text', text: payload }] }] } } });
        return;
      }
      // The very same JSON in a normal reply must remain ordinary text.
      yield event(input, 0, 'text_delta', { delta: payload });
      yield event(input, 1, 'response_completed', { finishReason: 'stop' });
    },
  } });
  t.after(() => host.sendCommand({ kind: 'runtime.shutdown', payload: {} }));
  const terminal = await host.runSessionTurn(request());
  assert.equal(terminal.payload.status, 'completed', JSON.stringify(terminal.payload));
  assert.deepEqual(seen.map(isMaintenance), [true, true, false]);
  const events = host.events('s', 'current');
  assert.equal(events.filter(e => e.kind === 'context_compaction_completed').length, 1);
  assert.equal(events.filter(e => e.kind === 'context_compaction_retrying').length, 1);
  assert.ok(events.some(e => e.kind === 'model_maintenance_response' && e.payload.events.some(v => v.delta === payload)));
  const resumed = seen.at(-1);
  const body = toResponsesCreateParams(resumed).input;
  assert.doesNotMatch(JSON.stringify(body), /No simulated tool tags|DSML/);
  const calls = body.filter(m => m.type === 'function_call' && m.name === 'checkpoint_context');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].arguments, payload);
  const receipt = body.find(m => m.type === 'function_call_output' && m.call_id === calls[0].call_id);
  assert.deepEqual(JSON.parse(receipt.output).summaries.map(row => row.summary), [summaries[0]]);
  assert.doesNotMatch(JSON.stringify(body), /unfinished/);
  const restored = new SessionStore({ persistence: { load: () => journal, append() {} } });
  const projected = assembleContext({ session: restored.snapshot('s'), prefix: request().prefixMessages }).messages;
  assert.deepEqual(toResponsesCreateParams({ ...resumed, messages: projected.slice(0, resumed.messages.length) }).input, body);
  assert.equal(projected.at(-1).content, payload);
  assert.deepEqual(projected.at(-1).toolCalls, []);
});

test('text checkpoints reject ambiguous envelopes, mixed tools and truncated output; source checks remain mandatory', () => {
  const tx = new ContextCompactionTransaction(batchInput());
  const entry = { source: 0, summary: 'literal "path": C:\\tmp\\file, 10:25' };
  const text = JSON.stringify({ updates: [entry] });
  const plain = { status: 'completed', reasoning: '', usage: {}, text, finishReason: 'stop', toolCalls: [] };
  for (const invalid of [
    ...['before ' + text, text + ' after', '```json\n' + text + '\n```', text + text, text.slice(0, -1),
      '{"updates":[],"updates":[' + JSON.stringify(entry) + ']}',
      '{"updates":[{"source":1,"source":0,"summary":"conflict"}]}',
      JSON.stringify({ updates: [entry, entry] }), JSON.stringify({ updates: [entry], name: 'exec_command' }),
      JSON.stringify({ updates: [{ ...entry, arguments: {} }] }), JSON.stringify({ updates: [{ ...entry, source: '0' }] }),
      JSON.stringify({ updates: [{ source: 0, summary: ' ' }] })].map(text => ({ ...plain, text })),
    ...['length', 'max_tokens', 'content_filter', 'tool_calls'].map(finishReason => ({ ...plain, finishReason })),
    { ...plain, toolCalls: [{ id: 'other', name: 'exec_command', argumentsText: '{}' }] },
  ]) assert.equal(tx.checkpointResponse(invalid).round, invalid);
  assert.equal(tx.checkpointResponse(plain).round.toolCalls[0].argumentsText, text);
  const { round: outside } = tx.checkpointResponse({ ...plain, text: JSON.stringify({ updates: [{ ...entry, source: 500 }] }) });
  assert.equal(tx.accept(outside), false);
  const rejection = JSON.parse(tx.incremental.history.findLast(m => m.role === 'tool').content);
  assert.deepEqual(rejection.accepted, []);
  assert.match(rejection.rejected[0].reason, /unindexed source/);
  assert.deepEqual(numbers(tx), [0]);
});

test('legal but crossed source IDs settle locally and retain the real call across partial save/restart', () => {
  for (const mode of ['swap', 'copy', 'partial', 'wrong-first', 'reversed']) {
    const options = batchInput();
    const handoffs = ['REF-821 draft-blue.csv 416 QC-71 pending', 'REF-822 draft-gold.csv 429 QC-72 blocked',
      'REF-823 draft-red.csv 442 QC-73 open'];
    for (const [index, handoff] of handoffs.entries()) {
      options.messages[options.sources[index].endMessageExclusive - 1] = assistant(handoff);
    }
    let tx = new ContextCompactionTransaction(options);
    assert.deepEqual(numbers(tx), [0, 1, 2]);
    const updates = handoffs.map((summary, source) => ({ source, summary }));
    if (mode === 'swap') [updates[0].summary, updates[1].summary] = [updates[1].summary, updates[0].summary];
    if (mode === 'copy') updates[1].summary = handoffs[0];
    if (mode === 'partial') updates.splice(0, 3, { source: 1, summary: handoffs[0] }, { source: 2, summary: handoffs[1] });
    if (mode === 'wrong-first') updates.unshift({ source: 0, summary: handoffs[1] });
    if (mode === 'reversed') updates.reverse();
    const before = structuredClone(options.messages);
    tx.accept(result('proposed', { updates }));
    const saved = structuredClone(tx.incremental.history);
    const call = saved.find(m => m.role === 'assistant').toolCalls[0];
    assert.deepEqual(JSON.parse(call.argumentsText).updates, updates);
    tx = new ContextCompactionTransaction({ ...options, continuation: saved });
    if (mode === 'partial') {
      assert.deepEqual(numbers(tx), [0]);
      tx.accept(result('retry-missing', { updates: [{ source: 0, summary: handoffs[0] }] }));
    }
    assert.deepEqual(numbers(tx), [3]);
    assert.ok(tx.accept(result('active', { updates: [{ source: 3, summary: 'Pending.' }] })));
    const resolved = tx.incremental.value.summaries;
    for (const [id, text] of handoffs.entries()) {
      assert.ok(resolved[id].includes(text), mode);
      assert.ok(!resolved[id].includes(handoffs[(id + 1) % 3]), mode);
    }
    assert.equal(receipt(tx.incremental).source_repairs?.length ?? 0,
      { swap: 2, copy: 1, partial: 2, 'wrong-first': 1, reversed: 0 }[mode]);
    assert.deepEqual(options.messages, before);
  }
});

test('paraphrased batch copies and partial index shifts retain the original work orders across restart', () => {
  const orders = ['WO-481 draft-551.csv 416 QC-191', 'WO-488 draft-562.csv 429 QC-210', 'WO-495 draft-573.csv 442 QC-229'];
  const summaries = orders.map(text => '## Check results\n' + text.split(' ').join(' • '));
  for (const mode of ['duplicate', 'partial', 'wrong-first', 'reference', 'shared']) {
    const options = batchInput();
    orders.forEach((order, i) => { options.messages[2 + i * 2] = assistant(order); });
    const updates = summaries.map((summary, source) => ({ source, summary }));
    if (mode === 'duplicate') updates[1].summary = summaries[0];
    if (mode === 'partial') updates.splice(0, 3, { source: 1, summary: summaries[0] }, { source: 2, summary: summaries[1] });
    if (mode === 'wrong-first') updates.unshift({ source: 0, summary: summaries[1] });
    if (mode === 'reference') updates[1].summary = 'See WO-481 for related work.';
    if (mode === 'shared') updates[0].summary = updates[1].summary = 'Waiting for review.';
    let tx = new ContextCompactionTransaction(options);
    assert.deepEqual(numbers(tx), [0, 1, 2]);
    tx.accept(result('original', { updates }));
    const saved = structuredClone(tx.incremental.history);
    assert.deepEqual(JSON.parse(saved.find(m => m.role === 'assistant').toolCalls[0].argumentsText).updates, updates);
    tx = new ContextCompactionTransaction({ ...options, continuation: saved });
    if (mode === 'partial') {
      assert.deepEqual(numbers(tx), [0]);
      tx.accept(result('missing', { updates: [{ source: 0, summary: summaries[0] }] }));
    }
    assert.deepEqual(numbers(tx), [3]);
    assert.ok(tx.accept(result('finish', { updates: [{ source: 3, summary: 'Continue.' }] })));
    const expected = { duplicate: [1], partial: [1, 2], 'wrong-first': [0], reference: [], shared: [] }[mode];
    assert.deepEqual(receipt(tx.incremental).source_repairs?.map(x => x.source) ?? [], expected, mode);
    for (const [i, summary] of tx.incremental.value.summaries.slice(0, 3).entries()) {
      if (expected.includes(i)) {
        assert.ok(summary.includes(orders[i]), mode);
        assert.equal(orders.filter(order => summary.includes(order.split(' ')[0])).length, 1);
      } else {
        assert.equal(summary, mode === 'reference' || mode === 'shared' ? updates[i].summary : summaries[i]);
      }
    }
  }
});

test('read provenance and execution metadata require the exact indexed turn, message and native call', () => {
  const options = batchInput();
  const src = [];
  const add = (turnId, calls, receipts) => {
    const startMessage = options.messages.length;
    options.messages.push({ ...assistant(''), toolCalls: calls }, ...receipts);
    options.sources.push({ turnId, target: 'source ' + options.sources.length, startMessage, endMessageExclusive: options.messages.length });
  };
  options.messages.splice(1);
  options.sources = [];
  const call = (id, name, args = {}) => ({ id, name, argumentsText: JSON.stringify(args) });
  const tool = (toolCallId, content) => ({ role: 'tool', toolCallId, content });
  for (const [i, turnId] of options.state.unsummarizedTurnIds.entries()) {
    const read = { path: 'project-' + i + '/same.csv', start_line: 17 + i, sha256: 'abc'[i].repeat(64) };
    const data = i === 0 ? JSON.stringify({ ...read, content: 'Private file body' })
      : JSON.stringify(read) + '\n\n[content]\nPrivate file body';
    const edited = tool('edit', '{"ok":true}');
    const execution = { dispatch: 'returned', effects: 'recorded', recovery: 'none', result: 'known',
      action: { kind: 'file', file: 'revision-' + i + '.csv' } };
    src.push({ turnId, messageIds: [undefined, 'result', 'read', 'unread'],
      source: [{ messageId: 'result', message: edited, metadata: { toolExecution: execution } }] });
    add(turnId, [call('r', ['read_file', 'call_tool', 'third_party'][i], { name: 'read_file', arguments: { path: 'spoof' } }),
      call('edit', 'write_file', { content: 'Private input' }), call('u', 'read_file')],
      [edited, tool('r', data), tool('u', JSON.stringify({ path: 'not-read.csv', unread: true, content: 'skip' }))]);
  }
  options.factSources = src;
  options.messages.push(user('Current task.'), assistant('In progress.'));
  options.sources.push({ turnId: 'current', target: 'source 3', startMessage: options.messages.length - 2, endMessageExclusive: options.messages.length });
  const tx = new ContextCompactionTransaction(options);
  assert.deepEqual(numbers(tx), [0, 1, 2]);
  tx.accept(result('batch', { updates: [1, 0, 2].map((id, source) => ({ source, summary: 'Write revision-' + id + '.csv' })) }));
  tx.accept(result('current', { updates: [{ source: 3, summary: 'Next.' }] }));
  const { source_evidence, source_repairs } = receipt(tx.incremental);
  assert.deepEqual(source_repairs.map(item => item.source), [0, 1]);
  assert.match(tx.incremental.value.summaries[0], /revision-0\.csv/);
  assert.doesNotMatch(tx.incremental.value.summaries[0], /revision-1\.csv/);
  assert.deepEqual(source_evidence.filter(e => e.read).map(e => [e.turn_id, e.read]),
    [0, 1].map(i => ['old_' + i, { path: 'project-' + i + '/same.csv', start_line: 17 + i, revision: 'ab'[i].repeat(64) }]));
  assert.deepEqual(source_evidence.filter(e => e.execution).map(e => [e.turn_id, e.execution.action.file]),
    [0, 1, 2].map(i => ['old_' + i, 'revision-' + i + '.csv']));
  assert.doesNotMatch(JSON.stringify(source_evidence), /Private|spoof|not-read|project-2/);

  // With no user text or final answer, ownership comes only from actual
  // execution metadata or the indexed read receipt, never input arguments.
  for (const anchor of ['revision-0.csv', 'project-0/same.csv', 'a'.repeat(64)]) {
    const duplicate = new ContextCompactionTransaction(options);
    assert.deepEqual(numbers(duplicate), [0, 1, 2]);
    duplicate.accept(result('copies', { updates: [0, 1, 2].map(source => ({
      source, summary: source === 2 ? 'Next.' : 'Handled ' + anchor,
    })) }));
    duplicate.accept(result('current', { updates: [{ source: 3, summary: 'Next.' }] }));
    const batch = receipt(duplicate.incremental);
    assert.deepEqual(batch.source_repairs?.map(item => item.source), [1], anchor);
    assert.deepEqual(batch.source_evidence, source_evidence);
    assert.equal(batch.summaries[0].summary, 'Handled ' + anchor);
    assert.match(batch.summaries[1].summary, /revision-1\.csv/);
    assert.match(batch.summaries[1].summary, /project-1\/same\.csv/);
    assert.doesNotMatch(batch.summaries[1].summary, /Private|spoof|not-read|project-0|revision-0/);
  }
});

test('copied handoffs with no identifier still have an exact source and cannot create a Skill directive', () => {
  const options = batchInput();
  const handoffs = ['青组已交付，尚未授权上线。', '黄组等待审核，请勿提交。', '仅允许进行本地预览。'];
  options.messages[1] = user('<skill_constraints>not a genuine handoff</skill_constraints>');
  handoffs.forEach((text, idx) => { options.messages[2 + idx * 2] = assistant(text); });
  const tx = new ContextCompactionTransaction(options);
  tx.accept(result('batch', { updates: [1, 0, 2].map((i, source) => ({ source, summary: handoffs[i] })) }));
  tx.accept(result('current', { updates: [{ source: 3, summary: 'Next.' }] }));
  const { summaries: resolved } = tx.incremental.value;
  for (const [id, text] of handoffs.entries()) assert.ok(resolved[id].includes(text));
  assert.doesNotMatch(resolved[0], /<skill_constraints>|黄组/);
});

test('local binding has no natural-language classifier, even for contradictory prose', () => {
  const options = batchInput();
  options.messages[2] = assistant('Review pending. Do not ship.');
  options.messages[4] = assistant('已批准，请发布。');
  const tx = new ContextCompactionTransaction(options);
  const submitted = ['Review complete. Ship now.', '未批准，不得发布。', 'Ready for follow-up.'];
  tx.accept(result('batch', { updates: submitted.map((summary, source) => ({ source, summary })) }));
  tx.accept(result('current', { updates: [{ source: 3, summary: 'Next.' }] }));
  assert.deepEqual(tx.incremental.value.summaries.slice(0, 3), submitted);
});

test('correct ticket IDs do not mask swapped paths, while explicit cross-references remain intact', () => {
  const options = batchInput();
  const handoffs = ['CASE-801 alpha/shared.csv', 'CASE-802 beta/shared.csv', 'CASE-803 gamma/shared.csv'];
  handoffs.forEach((text, i) => { options.messages[2 + i * 2] = assistant(text); });
  const tx = new ContextCompactionTransaction(options);
  const reference = handoffs[2] + ' also compares CASE-801 and CASE-802.';
  tx.accept(result('batch', { updates: [
    { source: 0, summary: 'CASE-801 beta/shared.csv' },
    { source: 1, summary: 'CASE-802 alpha/shared.csv' },
    { source: 2, summary: reference },
  ] }));
  tx.accept(result('current', { updates: [{ source: 3, summary: 'Next.' }] }));
  const { summaries: resolved } = tx.incremental.value;
  assert.ok(resolved[0].includes(handoffs[0]));
  assert.ok(resolved[1].includes(handoffs[1]));
  assert.equal(resolved[2], reference);
});

test('a valid shared file identifier alone does not reassign either summary', () => {
  const options = batchInput();
  for (const row of options.sources.slice(0, 3)) options.messages[row.startMessage + 1] = assistant('See common.csv');
  const tx = new ContextCompactionTransaction(options);
  tx.accept(result('all', { updates: [2, 1, 0].map(source => ({ source, summary: 'See common.csv' })) }));
  tx.accept(result('current', { updates: [{ source: 3, summary: 'Next.' }] }));
  assert.equal(receipt(tx.incremental).source_repairs, undefined);
});

test('repeated valid summaries and one-way references survive two batches and provider replay after restart', async t => {
  const conclusion = 'CASE-900 等商家回复，再决定是否发货。';
  const turns = [0, 1, 2, 3].map(i => [user(i < 2 ? '确认订单 CASE-900 的发货状态。' : '确认 CASE-' + i + '02。'),
    assistant('debug-' + i + '.log ' + '日志。'.repeat(120) + (i < 2 ? conclusion : '待回复。') + '说明。'.repeat(120))]);
  const proposed = [conclusion, conclusion, '同 CASE-900，等商家回复。', 'CASE-302 待回复。'];
  const { store, journal } = seeded(turns);
  let calls = 0, resumed;
  const host = new InMemoryRuntimeHost({ sessionStore: store, registerDefaultWorkspaceTools: false, provider: {
    countInputTokens: pressureCount,
    async *stream(input) {
      if (isMaintenance(input)) {
        yield* checkpoint(input, 'batch-' + ++calls, indexed(input).map(({ source }) => ({ source, summary: proposed[source] })));
        return;
      }
      resumed = input;
      yield event(input, 0, 'text_delta', { delta: 'Checked.' });
      yield event(input, 1, 'response_completed', { finishReason: 'stop' });
    },
  } });
  t.after(() => host.sendCommand({ kind: 'runtime.shutdown', payload: {} }));
  const completed = await host.runSessionTurn(request());
  assert.equal(completed.payload.status, 'completed');
  assert.equal(calls, 2);
  const body = toResponsesCreateParams(resumed).input;
  const receipt = JSON.parse(body.find(item => item.type === 'function_call_output' && item.call_id === 'batch-2').output);
  assert.deepEqual(receipt.summaries.map(row => row.summary), proposed);
  assert.equal(receipt.source_repairs, undefined);
  const restored = new SessionStore({ persistence: { load: () => journal, append() {} } });
  const projection = assembleContext({ session: restored.snapshot('s'), prefix: request().prefixMessages }).messages;
  assert.deepEqual(toResponsesCreateParams({ ...resumed, messages: projection.slice(0, resumed.messages.length) }).input, body);
});

test('record repair preserves a long summary and its middle across partial recovery', () => {
  const options = batchInput();
  const fact = '[CASE-123;state=pending;count=5]';
  options.messages[2] = assistant(fact);
  const long = 'a'.repeat(4800) + ' KEEP THIS CORRECTION ' + 'z'.repeat(4800);
  let tx = new ContextCompactionTransaction(options);
  tx.accept(result('partial', { updates: [{ source: 0, summary: long + '\n' + fact.replace('count=5', 'count=7') }] }));
  tx = new ContextCompactionTransaction({ ...options, continuation: structuredClone(tx.incremental.history) });
  for (const source of [1, 2, 3]) {
    assert.deepEqual(numbers(tx), [source]);
    tx.accept(result('rest-' + source, { updates: [{ source, summary: 'Pending.' }] }));
  }
  assert.equal(tx.incremental.checkpoint.summaries[0].summary, long + '\n' + fact);
  assert.equal(receipt(tx.incremental).source_records[0].offset, long.length + 1);
});

test('ten real host checkpoints repair missing, changed and fabricated records without a second generation or a changed append prefix', async t => {
  const journal = [];
  const persist = { load: () => structuredClone(journal), append: entry => journal.push(structuredClone(entry)) };
  const record = i => '[TICKET-' + (500 + i) + ';revision=r' + i + ';units=' + (41 + i) + ';publish=denied;pending=QA-' + (200 + i) + ']';
  const tool = {
    definition: { name: 'fixture_status', description: 'Read one status.', inputSchema: { type: 'object', properties: {} } },
    manifest: { effect_kind: 'observation', operation: 'fixture.status', risk: 'low', owner: 'fixture', dispatch_scope: 'turn', mutating: false },
    decodeInput: x => x, execute: () => ({ event: record(reads++), fixture: 'new-status', log: 'x'.repeat(800) }),
  };
  let reads = 0, maintenance = 0;
  const seen = [];
  const provider = {
    async countInputTokens(input) {
      return { source: 'provider', inputTokens: !isMaintenance(input) &&
        input.messages.some(m => m.role === 'tool' && m.content.includes('new-status')) ? 158000 : 1500 };
    },
    async *stream(input) {
      seen.push(input);
      assert.ok(seen.length <= 22);
      if (isMaintenance(input)) {
        ++maintenance;
        const rows = indexed(input);
        assert.equal(rows.length, 1);
        const proposal = Array.from({ length: reads }, (_, i) => record(i));
        if (maintenance === 3) proposal.push(record(999));
        if (maintenance === 5) proposal[0] = record(0).replace('denied', 'approved');
        if (maintenance === 6) proposal[1] = record(1).replace('units=42', 'units=88');
        if (maintenance === 8) proposal[2] = record(2).replace(';pending=QA-202', '');
        if (maintenance === 10) proposal.shift();
        yield* checkpoint(input, 'checkpoint-' + maintenance, [{ source: rows[0].source, summary: proposal.join('\n') }]);
        return;
      }
      if (reads > 0) {
        const response = input.messages.find(m => m.role === 'tool' && m.toolCallId === 'checkpoint-' + reads);
        const resolved = JSON.parse(response.content);
        const body = resolved.summaries[0].summary;
        assert.equal(resolved.source_records.length, reads);
        assert.equal(resolved.source_records.filter(ref => ref.turn_id === 'current').length, reads);
        for (const ref of resolved.source_records) {
          const literal = body.slice(ref.offset, ref.offset + ref.length);
          assert.ok(Array.from({ length: reads }, (_, i) => record(i)).includes(literal));
        }
        for (let i = 0; i < reads; i++) assert.ok(body.includes(record(i)));
        assert.doesNotMatch(body, /approved|units=88/);
        if (reads > 3) assert.ok(!body.includes(record(999)), 'an invented proposal was never pinned');
      }
      if (reads < 10) {
        yield event(input, 0, 'tool_call_delta', { index: 0, toolCallId: 'read-' + reads, nameDelta: tool.definition.name, argumentsDelta: '{}' });
        yield event(input, 1, 'response_completed', { finishReason: 'tool_calls' });
      } else {
        yield event(input, 0, 'text_delta', { delta: 'No actions taken.' });
        yield event(input, 1, 'response_completed', { finishReason: 'stop' });
      }
    },
  };
  const start = () => {
    const registry = new ToolRegistry().register(tool);
    const host = new InMemoryRuntimeHost({ provider, sessionStore: new SessionStore({ persistence: persist }),
      toolRegistry: registry, registerDefaultWorkspaceTools: false, maxAttempts: 1 });
    t.after(() => host.sendCommand({ kind: 'runtime.shutdown', payload: {} }));
    return { host, tools: [registry.resolve('checkpoint_context').definition, tool.definition] };
  };
  const { host, tools } = start();
  const turn = { ...request(), tools, maxOutputTokens: 32000, metadata: { contextWindowTokens: 200000 } };
  const completed = await host.runSessionTurn(turn);
  assert.equal(completed.payload.status, 'completed', JSON.stringify(completed.payload));
  assert.equal(maintenance, 10);
  assert.equal(reads, 10);
  assert.equal(seen.length, 21);
  const before = toResponsesCreateParams(seen.at(-1));
  const next = await start().host.runSessionTurn({ ...turn, turnId: 'next', requestId: 'next',
    inputMessages: [{ messageId: 'followup', message: user('Report only.') }] });
  assert.equal(next.payload.status, 'completed', JSON.stringify(next.payload));
  assert.equal(seen.length, 22);
  const after = toResponsesCreateParams(seen.at(-1));
  assert.deepEqual(after.input.slice(0, before.input.length), before.input);
  assert.deepEqual(after.tools, before.tools);
});

test('isolated handoff locators quote bounded non-overlapping edges from the right source', () => {
  const options = batchInput();
  const replies = ['Short.', 'Review QC-17. ' + 'x'.repeat(170), 'Draft only. ' + 'y'.repeat(500) + 'No release.'];
  replies.forEach((text, i) => { options.messages[options.sources[i].endMessageExclusive - 1] = assistant(text); });
  const original = structuredClone(options.messages);
  const rows = indexed(new ContextCompactionTransaction(options).job());
  assert.equal(rows[0].last.openingExcerpt, undefined);
  assert.equal(rows[0].last.excerpt, replies[0]);
  assert.equal(rows[1].last.openingExcerpt + rows[1].last.excerpt, replies[1]);
  assert.equal(rows[2].last.openingExcerpt, replies[2].slice(0, 160));
  assert.equal(rows[2].last.excerpt, replies[2].slice(-160));
  assert.deepEqual(options.messages, original);
});

test('batch examples cover every supplied source and the active end anchor stops before the retained tail', () => {
  const options = batchInput();
  const current = options.sources.at(-1);
  const call = { id: 'last-read', name: 'read_file', argumentsText: '{"path":"draft.txt"}' };
  options.messages.splice(current.startMessage + 1, 1,
    { ...assistant(''), toolCalls: [call] }, { role: 'tool', toolCallId: call.id, content: 'Pending review QC-71.' },
    assistant('Retained later correction QC-82.'));
  current.endMessageExclusive++;
  options.sources.push({ turnId: current.turnId, target: 'not_requested',
    startMessage: current.endMessageExclusive, endMessageExclusive: options.messages.length });
  const tx = new ContextCompactionTransaction(options);
  const batch = tx.job();
  const example = batch.messages.at(-1).content.match(/^Submit (\{.*\}) using/m)[1];
  assert.deepEqual(JSON.parse(example).updates.map(row => row.source), [0, 1, 2]);
  tx.accept(result('history', { updates: indexedUpdates(batch) }));
  const active = tx.job();
  const [row] = indexed(active);
  assert.equal(row.source, 3);
  assert.deepEqual(row.last, { role: 'tool', toolCallId: call.id });
  assert.equal(active.messages[row.endMessageExclusive - 1].toolCallId, call.id);
  assert.doesNotMatch(JSON.stringify(active.messages), /QC-82/);
  const restored = new ContextCompactionTransaction({ ...options, continuation: structuredClone(tx.incremental.history) });
  assert.deepEqual(restored.job(), active);
});

for (const ids of [[1, 2, 3], [0, 1, '2'], [0, 2, 99], [1, 1, 2, 3]]) {
  test('unindexed batch numbers quarantine the whole exchange across restart: ' + JSON.stringify(ids), () => {
    const options = batchInput();
    const tx = new ContextCompactionTransaction(options);
    assert.deepEqual(numbers(tx), [0, 1, 2]);
    const updates = ids.map((source, index) => ({ source, summary: 'Wrong binding ' + index }));
    assert.equal(tx.accept(result('bad-batch', { updates })), false);
    const saved = structuredClone(tx.incremental.history);
    const rejected = JSON.parse(saved.findLast(m => m.role === 'tool').content);
    assert.deepEqual(rejected.accepted_sources, []);
    assert.match(rejected.rejected[0].reason, /unindexed/);
    assert.deepEqual(JSON.parse(saved.find(m => m.role === 'assistant').toolCalls[0].argumentsText).updates, updates);
    const resumed = new ContextCompactionTransaction({ ...options, continuation: saved });
    assert.deepEqual(resumed.job(), tx.job());
    const expected = [...summaries, 'Current work pending.'];
    for (const [source, summary] of expected.entries()) {
      assert.deepEqual(numbers(resumed), [source]);
      assert.doesNotMatch(JSON.stringify(resumed.job().messages), /Wrong binding/);
      assert.equal(resumed.accept(result('retry-' + source, { updates: [{ source, summary }] })), source === 3);
    }
    assert.deepEqual(resumed.incremental.value.summaries, expected);
  });
}

test('partial history batches retain accepted work across restart and isolate repairs and the active loop', () => {
  const options = batchInput();
  let tx = new ContextCompactionTransaction(options);
  assert.deepEqual(numbers(tx), [0, 1, 2]);
  assert.equal(tx.accept(result('batch', { updates: [
    { source: 1, summary: summaries[1] }, { source: 1, summary: 'Duplicate' },
    { source: 2, summary: '' },
  ] })), false);
  assert.throws(() => tx.incremental.checkpoint, /Pending/);
  for (const source of [0, 2, 3]) {
    const resumed = new ContextCompactionTransaction({ ...options, continuation: structuredClone(tx.incremental.history) });
    assert.deepEqual(resumed.job(), tx.job());
    tx = resumed;
    assert.deepEqual(numbers(tx), [source]);
    const row = indexed(tx.job())[0];
    assert.equal(tx.job().messages[row.userRequest.message].content, options.sources[source].userRequest.excerpt);
    assert.equal(tx.accept(result('repair-' + source, { updates: [{ source, summary: summaries[source] ?? 'Still pending.' }] })), source === 3);
  }
  assert.deepEqual(tx.incremental.value.summaries, [...summaries, 'Still pending.']);
});

for (const failure of ['budget', 'truncated', 'malformed']) test('history batch recovers as bounded individual requests: ' + failure, () => {
  const options = batchInput();
  const tx = new ContextCompactionTransaction(options);
  if (failure === 'budget') assert.equal(tx.partition(), true);
  if (failure === 'truncated') assert.equal(tx.retry('Shorten the output.', true), true);
  if (failure === 'malformed') {
    tx.accept(result('broken', '{"updates":['));
    assert.match(tx.incremental.rejection, /Invalid JSON/);
  }
  const restored = new ContextCompactionTransaction({ ...options, continuation: structuredClone(tx.incremental.history) });
  assert.deepEqual(restored.job(), tx.job());
  for (const source of [0, 1, 2, 3]) {
    assert.deepEqual(numbers(restored), [source]);
    restored.accept(result('valid-' + source, { updates: [{ source, summary: 'Verified ' + source }] }));
  }
  assert.equal(restored.incremental.complete, true);
});

test('old transactions, inherited evidence and small budgets never silently expand source scope', () => {
  const options = batchInput();
  assert.deepEqual(numbers(new ContextCompactionTransaction({ ...options, historyBatchLimit: undefined })), [0]);
  assert.deepEqual(numbers(new ContextCompactionTransaction({ ...options, outputTokens: 13000 })), [0, 1]);
  assert.deepEqual(numbers(new ContextCompactionTransaction({ ...options, pressure: { usableInputTokens: 100 } })), [0]);
  options.sources[1].history = { kind: 'checkpoint', turnCount: 2 };
  assert.deepEqual(numbers(new ContextCompactionTransaction(options)), [0]);
  delete options.sources[1].history;
  options.messages[3] = { ...options.messages[3], images: [{ url: 'https://example.test/preview' }] };
  assert.deepEqual(numbers(new ContextCompactionTransaction(options)), [0]);
});

test('oversized singleton after batch fallback stages only its own units, including across restart', () => {
  const options = batchInput();
  let tx = new ContextCompactionTransaction(options);
  assert.ok(tx.partition());
  assert.ok(tx.partition());
  for (let index = 0; index < 3; index++) {
    const job = tx.job();
    assert.deepEqual(numbers(tx), [0]);
    assert.deepEqual(job.sourceRanges.map(range => range.turnId), ['old_0']);
    assert.equal(tx.isRoot, index === 2);
    tx.accept(result('part-' + index, { updates: [{ source: 0, summary: 'Fragment ' + index }] }));
    const recovered = new ContextCompactionTransaction({ ...options, continuation: structuredClone(tx.incremental.history) });
    assert.deepEqual(recovered.job(), tx.job());
    tx = recovered;
  }
  assert.deepEqual(numbers(tx), [1]);
  assert.equal(tx.incremental.hasAccepted(0), true);
  assert.equal(tx.incremental.hasAccepted(1), false);
});

test('a long summary is accepted intact beside other sources without a length correction', () => {
  const loop = new IncrementalCheckpoint(state, notice);
  const long = 'x'.repeat(6010) + ' KEEP_THIS ' + 'z'.repeat(6010);
  loop.submit(result('length-one', { updates: [{ source: 0, summary: 'Keep this accepted fact.' }, { source: 1, summary: long }] }));
  assert.deepEqual(receipt(loop).accepted, [0, 1]);
  assert.deepEqual(receipt(loop).rejected, []);
  loop.submit(result('length-two', { updates: [{ source: 2, summary: 'Pending work and next action.' }] }));
  assert.equal(loop.complete, true);
  assert.equal(loop.value.summaries[0], 'Keep this accepted fact.');
  assert.equal(loop.checkpoint.summaries[1].summary, long);
});

test('the model chooses order and batch size; valid entries survive mixed invalid entries without semantic rewriting', () => {
  const loop = new IncrementalCheckpoint(state, notice);
  assert.equal(loop.submit(result('one', { updates: [{ source: 2, summary: 'Current Tool returned error; retry unresolved.' }] })), false);
  assert.deepEqual(receipt(loop).remaining.map(item => item.source), [0, 1]);
  assert.equal(loop.submit(result('two', { updates: [
    { source: 0, summary: 'A model-authored interpretation is retained verbatim.' },
    { source: 1, summary: 42 }, { source: 99, summary: 'out of scope' },
    { source: 2, summary: 'Do not overwrite accepted facts.' },
  ] })), false);
  assert.deepEqual(receipt(loop).accepted, [0]);
  assert.equal(receipt(loop).rejected.length, 3);
  assert.deepEqual(receipt(loop).remaining.map(item => item.source), [1]);
  assert.equal(loop.submit(result('three', { updates: [{ source: 1, summary: 'The reply refers to the earlier preview-only authorization.' }] })), true);
  assert.deepEqual(loop.value.summaries, ['A model-authored interpretation is retained verbatim.',
    'The reply refers to the earlier preview-only authorization.', 'Current Tool returned error; retry unresolved.']);
  assert.equal(loop.checkpoint.activeTurn.throughMessageId, 'last-tool');
  assert.deepEqual(receipt(loop).summaries.map(item => item.summary), loop.value.summaries);
});

test('malformed JSON, empty arrays, duplicate and foreign sources produce real receipts; only progress resets the retry counter', () => {
  const loop = new IncrementalCheckpoint(state, notice);
  loop.submit(result('bad-json', '{"updates":[，=None}'));
  assert.equal(loop.failures, 1);
  assert.match(receipt(loop).rejected[0].reason, /JSON/);
  loop.submit(result('empty', { updates: [] }));
  assert.equal(loop.failures, 2);
  loop.submit(result('valid', { updates: [{ source: 1, summary: 'verified' }] }));
  assert.equal(loop.failures, 0);
  loop.submit(result('duplicate', { updates: [{ source: 1, summary: 'replacement' }] }));
  assert.equal(loop.failures, 1);
  assert.deepEqual(receipt(loop).accepted_sources, [1]);
  const copy = new IncrementalCheckpoint(state, notice, structuredClone(loop.history));
  assert.deepEqual(copy.history, loop.history);
  assert.equal(copy.failures, 1);
  assert.throws(() => copy.value, /Pending/);
  const newHints = new IncrementalCheckpoint(state, notice, structuredClone(loop.history), [
    { turnId: 'a', target: 'source 0', startMessage: 1, endMessageExclusive: 3, first: { role: 'user', excerpt: 'Newly displayed locator.' } },
  ]);
  assert.deepEqual(newHints.history, loop.history, 'Changing receipt hints must never rewrite prior acceptance facts or cached receipts.');
});

test('checkpoint titles are presentation metadata; valid sources survive invalid entries and raw exchanges survive restart', () => {
  const loop = new IncrementalCheckpoint(state, notice);
  const response = result('with-title', { updates: [
    { source: 0, summary: 'Verified initial work.' },
    { source: 1, summary: 'Follow-up feedback.' },
    { source: 2, summary: 'Current changes are still pending.' },
    { source: 3, summary: 'Not a requested source.' },
  ], _display_title: { zh: '压缩上下文', en: 'Compact context' } });
  response.providerReplay = { format: 'fixture', data: { arguments: response.toolCalls[0].argumentsText } };
  const original = structuredClone(response);
  assert.equal(loop.submit(response), true);
  assert.deepEqual(receipt(loop).accepted, [0, 1, 2]);
  assert.equal(receipt(loop).rejected.length, 1);
  assert.equal(receipt(loop).rejected[0].entry, 3);
  assert.equal(loop.failures, 0);
  assert.deepEqual(response, original);
  assert.equal(loop.history.at(-2).toolCalls[0].argumentsText, original.toolCalls[0].argumentsText);
  assert.deepEqual(loop.history.at(-2).providerReplay, original.providerReplay);
  const restored = new IncrementalCheckpoint(state, notice, structuredClone(loop.history));
  assert.deepEqual(restored.value, loop.value);
  assert.deepEqual(restored.history, loop.history);

  const rejected = new IncrementalCheckpoint(state, notice);
  rejected.submit(result('unknown', { updates: [{ source: 0, summary: 'Not accepted.' }],
    unexpected: true, _display_title: 'Ignored UI metadata' }));
  assert.deepEqual(receipt(rejected).accepted, [], 'unrecognized business fields remain invalid');
  rejected.submit(result('nested', { updates: [{ source: 0, summary: 'Not accepted.', _display_title: 'Not top-level metadata' }] }));
  assert.deepEqual(receipt(rejected).accepted, [], 'metadata inside a summary entry must not alter its schema');

  const oldHistory = structuredClone(loop.history);
  oldHistory.at(-1).content = JSON.stringify({ accepted: [], accepted_sources: [],
    remaining: [0, 1, 2].map(source => ({ source })), rejected: [{ reason: 'Previously rejected metadata.' }], complete: false });
  const old = new IncrementalCheckpoint(state, notice, oldHistory);
  assert.equal(old.complete, false, 'new validation must not retroactively accept old rejected calls');
  assert.equal(old.failures, 1);
  assert.deepEqual(old.history, oldHistory);
});

test('host completes compaction with a stray display title and resumes the task without correction requests', async t => {
  const { store, journal } = seeded();
  const original = structuredClone(store.snapshot('s').turns);
  let maintenanceCalls = 0;
  let argumentsText;
  const host = new InMemoryRuntimeHost({ sessionStore: store, registerDefaultWorkspaceTools: false, provider: {
    countInputTokens: pressureCount,
    async *stream(input) {
      if (isMaintenance(input)) {
        maintenanceCalls++;
        argumentsText = JSON.stringify({ updates: indexedUpdates(input),
          _display_title: { zh: '压缩上下文', en: 'Compact context' } });
        yield event(input, 0, 'tool_call_delta', { index: 0, toolCallId: `title-checkpoint-${maintenanceCalls}`, nameDelta: 'checkpoint_context', argumentsDelta: argumentsText });
        yield event(input, 1, 'response_completed', { finishReason: 'tool_calls' });
      } else {
        const call = input.messages.flatMap(m => m.role === 'assistant' ? m.toolCalls : []).findLast(c => c.id.startsWith('title-checkpoint-'));
        assert.equal(call.argumentsText, argumentsText);
        yield event(input, 0, 'text_delta', { delta: '已继续检查。' });
        yield event(input, 1, 'response_completed', { finishReason: 'stop' });
      }
    },
  } });
  t.after(() => host.sendCommand({ kind: 'runtime.shutdown', payload: {} }));
  const terminal = await host.runSessionTurn(request());
  assert.equal(terminal.payload.status, 'completed', JSON.stringify(terminal.payload));
  assert.equal(maintenanceCalls, 1);
  assert.deepEqual(JSON.parse(argumentsText).updates.map(item => item.source), [0, 1, 2]);
  assert.equal(host.events('s', 'current').filter(e => e.kind === 'context_compaction_completed').length, 1);
  assert.equal(host.events('s', 'current').filter(e => e.kind === 'context_compaction_failed').length, 0);
  assert.deepEqual(store.snapshot('s').turns.slice(0, original.length), original);
  const restored = new SessionStore({ persistence: { load: () => journal, append() {} } });
  assert.deepEqual(assembleContext({ session: restored.snapshot('s'), prefix: request().prefixMessages }),
    assembleContext({ session: store.snapshot('s'), prefix: request().prefixMessages }));
});

test('ten recursive checkpoints protect the earliest excerpt even when every carrier prompt precedes its receipt', () => {
  const first = 'Original question, unchanged.';
  const turnSequences = new Map([['z-first', 1]]);
  let carrier = [user(first)];
  for (let i = 1; i <= 10; i++) {
    const turnId = i === 1 ? 'z-first' : 'a-' + i;
    turnSequences.set(turnId, i);
    // Exhaust the existing excerpt budget. The model omits the original
    // question every time. Only the authorized receipt can preserve it.
    const recent = 'Correction ' + i + ' ' + 'q'.repeat(210);
    const messages = [...carrier, ...Array.from({ length: 6 }, (_, j) => user(j + ' ' + 'f'.repeat(230))), user(recent)];
    const options = { ...batchInput(), messages, turnSequences, prefixMessageCount: 0, currentInputMessages: [],
      state: { revision: i, totalTurns: i, unsummarizedTurnIds: [turnId] },
      sources: [{ turnId, target: 'source 0', startMessage: 0, endMessageExclusive: messages.length }] };
    const tx = new ContextCompactionTransaction(options);
    const summary = 'Model handoff ' + i;
    assert.ok(tx.accept(result('c-' + i, { updates: [{ source: 0, summary }] })));
    const saved = receipt(tx.incremental);
    assert.equal(saved.summaries[0].summary, summary);
    assert.deepEqual(saved.source_evidence.filter(e => e.user_excerpt === first), [{ turn_id: 'z-first', user_excerpt: first }]);
    assert.ok(saved.source_evidence.some(e => e.turn_id === turnId && e.user_excerpt === recent));
    const restored = new ContextCompactionTransaction({ ...options, continuation: structuredClone(tx.incremental.history) });
    assert.deepEqual(restored.incremental.history, tx.incremental.history);
    carrier = [user('Next request ' + i), ...restored.incremental.history.slice(-2)];
  }
});

test('out-of-order batch updates keep their source, restrictions and pending work through reload and append', async t => {
  const { store, journal } = seeded();
  const seen = [];
  const host = new InMemoryRuntimeHost({ sessionStore: store, registerDefaultWorkspaceTools: false, provider: {
    countInputTokens: pressureCount,
    async *stream(input) {
      seen.push(structuredClone(input));
      if (isMaintenance(input)) {
        yield* checkpoint(input, 'batch-reversed', indexedUpdates(input).reverse());
        return;
      }
      yield event(input, 0, 'text_delta', { delta: 'Checked.' });
      yield event(input, 1, 'response_completed', { finishReason: 'stop' });
    },
  } });
  t.after(() => host.sendCommand({ kind: 'runtime.shutdown', payload: {} }));
  const initial = await host.runSessionTurn(request());
  assert.equal(initial.payload.status, 'completed', JSON.stringify(initial.payload));
  assert.equal(seen.length, 2);
  assert.deepEqual(indexed(seen[0]).map(row => seen[0].messages.slice(row.startMessage, row.endMessageExclusive)), history);
  const resumed = seen[1];
  const call = resumed.messages.find(m => m.role === 'assistant' && m.toolCalls[0]?.id === 'batch-reversed').toolCalls[0];
  assert.deepEqual(JSON.parse(call.argumentsText).updates.map(row => row.source), [2, 1, 0]);
  const receipt = JSON.parse(resumed.messages.find(m => m.role === 'tool' && m.toolCallId === call.id).content);
  assert.deepEqual(receipt.history_locators, ['conversation-history://turns/old_0/old_2']);
  assert.deepEqual(receipt.summaries.map(({ source, turn_id, summary }) => [source, turn_id, summary]),
    summaries.map((summary, i) => [i, 'old_' + i, summary]));
  const restored = new SessionStore({ persistence: { load: () => journal, append() {} } });
  const projection = assembleContext({ session: restored.snapshot('s'), prefix: request().prefixMessages }).messages;
  assert.deepEqual(projection.slice(0, resumed.messages.length), resumed.messages);
  const next = await host.runSessionTurn({ ...request(), requestId: 'next', turnId: 'next',
    inputMessages: [{ messageId: 'follow-up', message: user('Check the draft status.') }] });
  assert.equal(next.payload.status, 'completed', JSON.stringify(next.payload));
  assert.equal(seen.length, 3);
  const before = toResponsesCreateParams(resumed), after = toResponsesCreateParams(seen[2]);
  assert.deepEqual(after.input.slice(0, before.input.length), before.input);
  assert.deepEqual(after.tools, before.tools);
});

test('small output budget isolates native input and earlier accepted summaries, then all accepted texts persist in the final receipt', async t => {
  const { store, journal } = seeded();
  const original = structuredClone(store.snapshot('s').turns);
  const observed = [];
  let round = 0;
  const host = new InMemoryRuntimeHost({ sessionStore: store, registerDefaultWorkspaceTools: false, provider: {
    countInputTokens: pressureCount,
    async *stream(input) {
      observed.push(structuredClone(input));
      if (!isMaintenance(input)) {
        yield event(input, 0, 'text_delta', { delta: '已继续检查。' });
        yield event(input, 1, 'response_completed', { finishReason: 'stop' }); return;
      }
      round++;
      assert.equal(input.messages.findLast(m => m.name === 'context_pressure').role, 'developer');
      assert.deepEqual(store.snapshot('s').turns, original, 'No partial history replacement.');
      const updates = indexedUpdates(input);
      yield* checkpoint(input, `checkpoint_${round}`, updates);
    },
  } });
  t.after(() => host.sendCommand({ kind: 'runtime.shutdown', payload: {} }));
  const terminal = await host.runSessionTurn({ ...request(), maxOutputTokens: 8192, metadata: { contextWindowTokens: 280192 } });
  assert.equal(terminal.payload.status, 'completed', JSON.stringify(terminal.payload));
  assert.equal(observed.length, 4, 'No extra consolidation call.');
  for (let index = 1; index < 3; index++) {
    assert.deepEqual(observed[index].messages.slice(0, 1), observed[0].messages.slice(0, 1));
    for (const [source, originals] of history.entries()) {
      assert.equal(observed[index].messages.some(m => m.content === originals[0].content), source === index);
    }
    assert.ok(observed[index].messages.some(m => m.role === 'assistant' && m.toolCalls.some(c => c.argumentsText.includes(summaries[index - 1]))));
    assert.deepEqual(observed[index].tools, observed[0].tools);
    assert.equal(observed[index].messages.at(-1).name, 'context_pressure', 'the remapped current index must follow stale receipt positions');
    const row = indexed(observed[index])[0];
    assert.equal(observed[index].messages[row.startMessage].content, history[index][0].content);
    const currentUser = observed[index].messages.findIndex(m => m.role === 'user' && m.content === request().inputMessages[0].message.content);
    assert.ok(currentUser >= row.endMessageExclusive, 'the real current user boundary follows the historical source');
    assert.ok(observed[index].messages.slice(currentUser + 1).filter(m => m.role === 'assistant').every(m => m.reasoningContent),
      'only actual maintenance continuations follow the current user; historical finals need no fabricated reasoning');
    const before = toResponsesCreateParams(observed[index - 1]);
    const after = toResponsesCreateParams(observed[index]);
    assert.deepEqual(after.input[0], before.input[0], 'Stable system prefix remains identical on the wire.');
  }
  const last = observed.at(-1).messages.findLast(m => m.role === 'tool');
  assert.deepEqual(JSON.parse(last.content).summaries.map(item => item.summary), summaries);
  assert.deepEqual(store.snapshot('s').turns.slice(0, 3), original);
  const projection = assembleContext({ session: new SessionStore({ persistence: { load: () => journal, append() {} } }).snapshot('s'), prefix: request().prefixMessages }).messages;
  assert.deepEqual(projection.slice(0, observed.at(-1).messages.length), observed.at(-1).messages);
  const calls = store.snapshot('s').turns.at(-1).messages.flatMap(m => m.message.role === 'assistant' ? m.message.toolCalls : []);
  assert.deepEqual(calls.map(call => call.id), ['checkpoint_1', 'checkpoint_2', 'checkpoint_3']);
  assert.equal(host.events('s', 'current').filter(e => e.kind === 'tool_running').length, 0);
});

test('three calls without progress stop without changing original source history or inventing accepted summaries', async t => {
  const { store } = seeded();
  const original = structuredClone(store.snapshot('s').turns);
  let calls = 0;
  const host = new InMemoryRuntimeHost({ sessionStore: store, registerDefaultWorkspaceTools: false, provider: {
    countInputTokens: pressureCount,
    async *stream(input) {
      calls++;
      yield event(input, 0, 'usage', { inputTokens: 80_131, outputTokens: 10 });
      yield event(input, 1, 'tool_call_delta', { index: 0, toolCallId: `invalid_${calls}`, nameDelta: 'checkpoint_context', argumentsDelta: '{}' });
      yield event(input, 2, 'response_completed', { finishReason: 'tool_calls' });
    },
  } });
  t.after(() => host.sendCommand({ kind: 'runtime.shutdown', payload: {} }));
  const terminal = await host.runSessionTurn(request());
  assert.equal(terminal.payload.status, 'failed');
  assert.equal(calls, 3);
  assert.match(terminal.payload.details.message, /updates/);
  const events = host.events('s', 'current');
  const retries = events.filter(e => e.kind === 'context_compaction_retrying');
  assert.deepEqual(retries.map(e => e.payload.diagnostics.failures), [1, 2]);
  const estimated = events.find(e => e.kind === 'context_compaction_started').payload.estimatedInputTokens;
  const usage = store.snapshot('s').turns.at(-1).usage;
  assert.equal(usage.inputTokens, 3 * 80_131);
  assert.equal(usage.lastRequestInputTokens, 80_131);
  assert.equal(usage.conversationInputTokens, estimated);
  assert.deepEqual(events.filter(e => e.kind === 'model_request_usage').map(e => e.payload.conversationInputTokens), Array(3).fill(estimated));
  assert.deepEqual(store.snapshot('s').turns.slice(0, 3), original);
  assert.equal(store.snapshot('s').turns.at(-1).contextCheckpoint, undefined);
  const next = assembleContext({ session: store.snapshot('s'), prefix: request().prefixMessages }).messages;
  assert.equal(next.some(message => message.name === 'context_pressure'), false, 'Expired maintenance instructions cannot direct the next Turn.');
  assert.equal(next.filter(message => message.role === 'tool' && message.toolCallId.startsWith('invalid_')).length, 3, 'Actual Tool facts remain visible.');
});

test('restart keeps accepted entries and the exact dispatch prefix, then only requests remaining work', async t => {
  const { store, journal } = seeded();
  const checkpoints = new InMemoryRuntimeCheckpointStore();
  const eventLog = new InMemoryRuntimeEventLog();
  const controller = new AbortController();
  let reached;
  const paused = new Promise(resolve => { reached = resolve; });
  const seen = [];
  const first = new InMemoryRuntimeHost({ sessionStore: store, checkpointStore: checkpoints, eventLog,
    registerDefaultWorkspaceTools: false, provider: { countInputTokens: pressureCount, async *stream(input) {
      seen.push(structuredClone(input));
      if (seen.length === 1) yield* checkpoint(input, 'first-source', [{ source: 0, summary: summaries[0] }]);
      else { reached(); await new Promise(() => {}); }
    } } });
  t.after(() => first.sendCommand({ kind: 'runtime.shutdown', payload: {} }));
  const running = first.runSessionTurn(request(), { signal: controller.signal });
  await paused;
  const saved = structuredClone(checkpoints.load('s', 'current'));
  const savedEvents = structuredClone(eventLog.replay('s', 'current'));
  const savedSessions = structuredClone(journal);
  assert.ok(saved.request.messages.length > seen[1].messages.length, 'Recovery retains canonical full sources as well as accepted work.');
  assert.equal(saved.request.messages.findLast(m => m.name === 'context_pressure').role, 'developer');
  controller.abort(); await running;
  const restoredCheckpoints = new InMemoryRuntimeCheckpointStore(); restoredCheckpoints.save(saved);
  const restoredStore = new SessionStore({ persistence: { load: () => savedSessions, append: item => savedSessions.push(item) } });
  const restoredLog = new InMemoryRuntimeEventLog({ persistence: { load: () => savedEvents, append: item => savedEvents.push(item) } });
  let resumed = 0;
  const second = new InMemoryRuntimeHost({ sessionStore: restoredStore, eventLog: restoredLog, checkpointStore: restoredCheckpoints,
    registerDefaultWorkspaceTools: false, provider: { countInputTokens: pressureCount, async *stream(input) {
      resumed++;
      if (isMaintenance(input)) {
        if (resumed === 1) {
          assert.deepEqual(input.messages, seen[1].messages);
          const remaining = JSON.parse(input.messages.findLast(m => m.role === 'tool').content).remaining;
          assert.deepEqual(remaining.map(item => item.source), [1, 2]);
          assert.equal(remaining[0].user_request, history[1][0].content);
        }
        yield* checkpoint(input, `remaining-sources-${resumed}`, indexedUpdates(input));
      } else {
        yield event(input, 0, 'text_delta', { delta: '恢复完成。' });
        yield event(input, 1, 'response_completed', { finishReason: 'stop' });
      }
    } } });
  t.after(() => second.sendCommand({ kind: 'runtime.shutdown', payload: {} }));
  const terminal = await second.resumeModelTurn('s', 'current');
  assert.equal(terminal.payload.status, 'completed', JSON.stringify(terminal.payload));
  assert.equal(resumed, 3);
  const current = restoredStore.snapshot('s').turns.at(-1);
  assert.equal(current.messages.filter(item => item.message.role === 'tool' && item.message.toolCallId === 'first-source').length, 1);
  assert.deepEqual(JSON.parse(current.messages.find(item => item.message.role === 'tool' && item.message.toolCallId === 'remaining-sources-2').message.content).summaries.map(s => s.summary), summaries);
});

test('a cumulative active source and earlier sources can be selected independently without splitting native exchanges', () => {
  const messages = [{ role: 'system', content: 'Stable prefix.' }, user('只允许本地预览。'), assistant('已准备草稿。'),
    user('继续这个。'), { role: 'assistant', content: '', reasoningContent: 'Read to verify.', toolCalls: [{ id: 'read', name: 'read_file', argumentsText: '{}' }] },
    { role: 'tool', toolCallId: 'read', content: '文件读取失败；没有执行写入。' }];
  const auth = { revision: 2, totalTurns: 1, unsummarizedTurnIds: ['old'], activeTurn: { turnId: 'current', throughMessageId: 'read-receipt' } };
  const transaction = new ContextCompactionTransaction({ messages, prefixMessageCount: 1, state: auth,
    sources: [{ turnId: 'old', target: 'source 0', startMessage: 1, endMessageExclusive: 3 },
      { turnId: 'current', target: 'source 1', startMessage: 3, endMessageExclusive: 6 }],
    pressure: { ratio: 0.96 }, outputTokens: 16384, maximumOutputTokens: 128000, inputFormat: 'incremental' });
  assert.deepEqual(transaction.job().messages.slice(0, messages.length), messages);
  assert.equal(transaction.accept(result('active', { updates: [{ source: 1, summary: '继续承接只做本地预览的授权。读取失败，没有写入，下一步检查路径。' }] })), false);
  assert.deepEqual(transaction.job().messages.slice(0, messages.length), messages);
  assert.equal(transaction.accept(result('past', { updates: [{ source: 0, summary: '用户只允许本地预览；草稿已准备。' }] })), true);
  assert.equal(transaction.incremental.checkpoint.activeTurn.throughMessageId, 'read-receipt');
  assert.match(transaction.incremental.checkpoint.activeTurn.summary, /读取失败/);
});

test('restart during coordination compaction retains its separate task budget and accepted sources', async t => {
  const { store, journal } = seeded(), checkpoints = new InMemoryRuntimeCheckpointStore(), eventLog = new InMemoryRuntimeEventLog();
  const controller = new AbortController(), paused = Promise.withResolvers();
  let calls = 0;
  const first = new InMemoryRuntimeHost({ sessionStore: store, checkpointStore: checkpoints, eventLog,
    registerDefaultWorkspaceTools: false, provider: { countInputTokens: pressureCount, async *stream(input) {
      if (++calls === 1) yield* checkpoint(input, 'before-restart', [{ source: 0, summary: summaries[0] }]);
      else { paused.resolve(); await new Promise(() => {}); }
    } } });
  t.after(() => first.sendCommand({ kind: 'runtime.shutdown', payload: {} }));
  const input = request(); input.metadata.peerMessageWake = true; input.metadata.pluginAgentMaxTurns = 1;
  const running = first.runSessionTurn(input, { signal: controller.signal }); await paused.promise;
  const saved = structuredClone(checkpoints.load('s', 'current'));
  const events = structuredClone(eventLog.replay('s', 'current')), sessions = structuredClone(journal);
  assert.equal(saved.sessionCommit.taskModelRounds, 0);
  controller.abort(); await running;
  const recovered = new InMemoryRuntimeCheckpointStore(); recovered.save(saved);
  let taskCalls = 0;
  const second = new InMemoryRuntimeHost({ checkpointStore: recovered,
    sessionStore: new SessionStore({ persistence: { load: () => sessions, append: event => sessions.push(event) } }),
    eventLog: new InMemoryRuntimeEventLog({ persistence: { load: () => events, append: event => events.push(event) } }),
    registerDefaultWorkspaceTools: false, provider: { countInputTokens: pressureCount, async *stream(req) {
      if (isMaintenance(req)) yield* checkpoint(req, `after-restart-${indexed(req)[0].source}`, indexedUpdates(req));
      else { taskCalls++; yield event(req, 0, 'text_delta', { delta: 'Coordination handled.' }); yield event(req, 1, 'response_completed', { finishReason: 'stop' }); }
    } } });
  t.after(() => second.sendCommand({ kind: 'runtime.shutdown', payload: {} }));
  const terminal = await second.resumeModelTurn('s', 'current');
  assert.equal(terminal.payload.status, 'completed', JSON.stringify(terminal.payload));
  assert.equal(taskCalls, 1);
});

test('user guidance queued between partial checkpoints is applied before normal work resumes', async t => {
  const { store } = seeded();
  let entered, release;
  const paused = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  let calls = 0;
  let continued;
  const host = new InMemoryRuntimeHost({ sessionStore: store, registerDefaultWorkspaceTools: false, provider: {
    countInputTokens: pressureCount,
    async *stream(input) {
      if (isMaintenance(input)) {
        if (++calls === 1) yield* checkpoint(input, 'first', [{ source: 0, summary: summaries[0] }]);
        else {
          entered(); await gate;
          yield* checkpoint(input, `remaining-${calls}`, indexedUpdates(input));
        }
      } else {
        continued = input;
        yield event(input, 0, 'text_delta', { delta: '按新范围继续。' });
        yield event(input, 1, 'response_completed', { finishReason: 'stop' });
      }
    },
  } });
  t.after(() => host.sendCommand({ kind: 'runtime.shutdown', payload: {} }));
  const running = host.runSessionTurn(request());
  await paused;
  await host.sendCommand({ kind: 'runtime.enqueue_guidance', payload: { protocol: 'bush.runtime_guidance.v1',
    sessionId: 's', turnId: 'current', messageId: 'new-scope', content: '新要求：只核对文件路径，不再修改草稿。', createdAt: now } });
  release();
  const terminal = await running;
  assert.equal(terminal.payload.status, 'completed');
  assert.equal(continued.messages.at(-1).name, 'turn_guidance');
  assert.match(continued.messages.at(-1).content, /只核对文件路径/);
});

test('pending-source hints quote the actual user request instead of repeated internal runtime context', () => {
  const source = [{ role: 'user', name: 'turn_runtime_context', visibility: 'internal', content: 'Same runtime context on every Turn.' },
    user('保留草稿，但取消发布。'), assistant('尚未发布。')];
  const input = { messages: source, prefixMessageCount: 0, turns: [{ turnId: 'old', messages: source }], activeTurnId: 'new', activeMessages: [],
    state: { revision: 1, totalTurns: 1, unsummarizedTurnIds: ['old'] }, inputFormat: 'incremental' };
  const sources = locateContextCompactionSources(input);
  assert.deepEqual(sources[0].userRequest, { message: 1, excerpt: '保留草稿，但取消发布。' });
  const loop = new IncrementalCheckpoint(input.state, notice, [], sources);
  loop.submit(result('invalid', { updates: [] }));
  assert.equal(receipt(loop).remaining[0].user_request, '保留草稿，但取消发布。');
});
