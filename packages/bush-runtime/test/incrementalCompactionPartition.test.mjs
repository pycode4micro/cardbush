import assert from 'node:assert/strict';
import test from 'node:test';
import { ContextCompactionTransaction } from '../dist/contextCompactionTransaction.js';
import { validateConversation } from '../dist/sessionStore.js';
import { InMemoryRuntimeHost, SessionStore, assembleContext, InMemoryRuntimeCheckpointStore,
  InMemoryRuntimeEventLog } from '../dist/index.js';

const now = '2026-10-06T03:25:00Z';
const user = content => ({ role: 'user', content });
const assistant = content => ({ role: 'assistant', content, toolCalls: [] });
const result = (id, updates) => ({ status: 'completed', text: '', reasoning: 'Preserve verified facts.', usage: {}, finishReason: 'tool_calls',
  toolCalls: [{ protocol: 'bush.tool_call.v1', id, name: 'checkpoint_context', argumentsText: JSON.stringify({ updates }) }] });
const rows = messages => messages.findLast(m => m.name === 'context_pressure').content.split('\n')
  .filter(line => line.startsWith('{')).map(JSON.parse).filter(row => row.source !== undefined);
const updates = job => rows(job.messages).map(row => ({ source: row.source, summary: `Source ${row.source}: local draft only; publication not authorized.` }));
function fixture(history = [[user('Draft A.'), assistant('Draft prepared.')], [user('Check B.'), assistant('Verification pending.')]]) {
  const messages = [{ role: 'system', content: 'Stable rules.' }, ...history.flat()];
  let start = 1;
  const sources = history.map((messages, source) => {
    const range = { turnId: `old_${source}`, target: `source ${source}`, startMessage: start, endMessageExclusive: start + messages.length };
    start = range.endMessageExclusive; return range;
  });
  return { messages, sources, prefixMessageCount: 1, state: { revision: 2, totalTurns: history.length, unsummarizedTurnIds: sources.map(s => s.turnId) },
    pressure: { ratio: 0.96 }, outputTokens: 16384, maximumOutputTokens: 128000, inputFormat: 'incremental' };
}

test('partitioned incremental jobs retain global source numbers, reject unseen sources and commit only after consolidation', () => {
  const input = fixture(), tx = new ContextCompactionTransaction(input);
  assert.equal(tx.partition(), true);
  assert.deepEqual(rows(tx.job().messages).map(r => r.source), [0]);
  assert.equal(tx.accept(result('foreign', [{ source: 1, summary: 'Unseen source.' }])), false);
  assert.equal(JSON.parse(tx.canonicalMessages.at(-1).content).rejected.length, 1);
  assert.equal(tx.accept(result('a', updates(tx.job()))), false);
  assert.equal(tx.incremental.hasAccepted(0), false, 'fragment completion is not whole-source acceptance');
  assert.deepEqual(rows(tx.job().messages).map(r => r.source), [1]);
  assert.equal(tx.accept(result('b', updates(tx.job()))), false);
  assert.equal(tx.job().id, 'root');
  assert.equal(tx.incremental.complete, false);
  for (const row of rows(tx.job().messages)) {
    const locator = row.checkpointSummaries[0];
    const receipt = JSON.parse(tx.job().messages[locator.message].content);
    assert.equal(receipt.summaries.find(item => item.source === row.source).summary, updates(tx.job())[row.source].summary);
  }
  const consolidation = tx.job().messages;
  assert.equal(tx.accept(result('root-a', [{ source: 0, summary: 'Consolidated A.' }])), false);
  assert.deepEqual(tx.job().messages.slice(0, consolidation.length - 1), consolidation.slice(0, -1), 'staged source exchanges remain stable');
  assert.equal(tx.job().messages.at(-1).name, 'context_pressure', 'current positions follow earlier receipts');
  assert.equal(tx.accept(result('root-b', [{ source: 1, summary: 'Consolidated B.' }])), true);
  assert.deepEqual(tx.incremental.value.summaries, ['Consolidated A.', 'Consolidated B.']);
  assert.deepEqual(tx.canonicalMessages.slice(0, input.messages.length), input.messages);
  validateConversation(tx.canonicalMessages);
});

test('one oversized source splits only between complete parallel exchanges and keeps reasoning and replay intact', () => {
  const native = { role: 'assistant', content: '', reasoningContent: 'Signed reasoning.',
    providerReplay: { provider: 'fixture', format: 'opaque', payload: { signed: 'UNCHANGED' } },
    toolCalls: ['a', 'b'].map(id => ({ id, name: 'read', argumentsText: '{}' })) };
  const input = fixture([[user('Local preview only.'), native,
    { role: 'tool', toolCallId: 'b', content: 'Read B.' }, { role: 'tool', toolCallId: 'a', content: 'Read A.' }, assistant('Verify next.')]]);
  const tx = new ContextCompactionTransaction(input);
  assert.equal(tx.partition(), true);
  const staged = [];
  while (!tx.isRoot) {
    const job = tx.job(); validateConversation(job.messages);
    const originalAssistant = job.messages.find(m => m.role === 'assistant' && m.toolCalls.some(c => c.id === 'a'));
    if (originalAssistant) {
      assert.deepEqual(originalAssistant, native);
      assert.equal(job.messages.filter(m => m.role === 'tool' && ['a', 'b'].includes(m.toolCallId)).length, 2);
    }
    staged.push(job); tx.accept(result(`fragment-${staged.length}`, updates(job)));
  }
  assert.equal(staged.length, 2);
  assert.deepEqual(staged.map(job => rows(job.messages)[0].source), [0, 0]);
  assert.equal(rows(tx.job().messages)[0].checkpointSummaries.length, 2);
  assert.equal(tx.accept(result('consolidate', [{ source: 0, summary: 'Read A and B; local preview only. Verify next.' }])), true);
  assert.deepEqual(tx.canonicalMessages.slice(0, input.messages.length), input.messages);
});

test('a merged summary keeps each original tool receipt owner for archive locators', () => {
  const pair = id => [user('Inherited memory.'), { role: 'assistant', content: '', toolCalls: [{ id, name: 'checkpoint_context', argumentsText: '{}' }] },
    { role: 'tool', toolCallId: id, content: '{"summaries":[]}' }];
  const input = fixture([pair('first-cp'), pair('second-cp')]);
  const tx = new ContextCompactionTransaction({ ...input,
    originalSourceRanges: input.sources,
    state: { ...input.state, unsummarizedTurnIds: ['old_1'] },
    sources: [{ turnId: 'old_1', target: 'source 0', startMessage: 1, endMessageExclusive: input.messages.length,
      memberTurnIds: ['old_0', 'old_1'], history: { kind: 'merged_history', locator: 'conversation-history://turns/old_0/old_1', turnCount: 2 } }],
    isolateSources: true });
  assert.equal(tx.toolResultTurnIds.get('first-cp'), 'old_0');
  assert.equal(tx.toolResultTurnIds.get('second-cp'), 'old_1');
});

test('recovery restores nested partitions, accepted fragment receipts and the exact pending dispatch', () => {
  const input = fixture([[user('A.'), assistant('B.'), user('C.'), assistant('D.')], [user('E.'), assistant('F.')]]);
  const first = new ContextCompactionTransaction(input);
  first.partition(); first.partition();
  first.accept(result('first-fragment', updates(first.job())));
  first.retry('Keep the selected source distinct.', true);
  const before = first.job();
  const restored = new ContextCompactionTransaction({ ...input, continuation: structuredClone(first.incremental.history),
    restoredFailures: new Map([[before.id, { failures: before.failures, outputTokens: before.outputTokens }]]) });
  assert.deepEqual(restored.job(), before);
  assert.equal(restored.incremental.hasAccepted(0), false);
  let calls = 0;
  while (!restored.accept(result(`resumed-${++calls}`, updates(restored.job())))) assert.ok(calls < 8);
  assert.equal(restored.incremental.complete, true);
  assert.equal(restored.canonicalMessages.filter(m => m.role === 'tool' && m.toolCallId === 'first-fragment').length, 1);
});

test('sources accepted before a budget split are retained and never restaged or overwritten', () => {
  const input = fixture();
  const tx = new ContextCompactionTransaction(input);
  tx.accept(result('already', [{ source: 0, summary: 'Accepted A.' }]));
  assert.equal(tx.partition(), true);
  assert.deepEqual(rows(tx.job().messages).map(row => row.source), [1]);
  tx.accept(result('pending', updates(tx.job())));
  assert.equal(tx.job().id, 'root');
  assert.deepEqual(rows(tx.job().messages).map(row => row.source), [1]);
  assert.equal(tx.accept(result('done', [{ source: 1, summary: 'Consolidated B.' }])), true);
  assert.deepEqual(tx.incremental.value.summaries, ['Accepted A.', 'Consolidated B.']);
  const restored = new ContextCompactionTransaction({ ...input, continuation: tx.incremental.history });
  assert.deepEqual(restored.incremental.value, tx.incremental.value);
});

test('refinement rebuilds partition work and recovery never promotes an earlier oversized draft', () => {
  const input = fixture(), first = new ContextCompactionTransaction(input);
  first.partition();
  first.accept(result('old-a', updates(first.job())));
  first.accept(result('old-b', updates(first.job())));
  assert.equal(first.accept(result('oversized-draft', updates(first.job()))), true);
  const oldHistory = structuredClone(first.incremental.history);
  assert.equal(first.refine('The final input is too large. Submit shorter summaries for all sources.'), true);
  assert.equal(first.incremental.complete, false);
  assert.equal(first.partition(), true);
  first.accept(result('new-a', [{ source: 0, summary: 'Short fragment A.' }]));
  const pending = first.job();
  const restored = new ContextCompactionTransaction({ ...input, continuation: structuredClone(first.incremental.history) });
  assert.deepEqual(restored.job(), pending);
  assert.deepEqual(restored.incremental.history.slice(0, oldHistory.length), oldHistory);
  assert.equal(restored.incremental.hasAccepted(0), false, 'even revised fragments still require whole-source consolidation');
  restored.accept(result('new-b', [{ source: 1, summary: 'Short fragment B.' }]));
  assert.equal(restored.accept(result('admissible-draft', [{ source: 0, summary: 'Short A.' }, { source: 1, summary: 'Short B.' }])), true);
  assert.deepEqual(restored.incremental.value.summaries, ['Short A.', 'Short B.']);
  validateConversation(restored.canonicalMessages);
});

const event = (request, sequence, kind, payload = {}) => ({ protocol: 'bush.model_event.v1', requestId: request.requestId,
  sequence, kind, createdAt: now, ...payload });
function* checkpoint(request, id) {
  yield event(request, 0, 'tool_call_delta', { index: 0, toolCallId: id, nameDelta: 'checkpoint_context', argumentsDelta: JSON.stringify({ updates: updates(request) }) });
  yield event(request, 1, 'response_completed', { finishReason: 'tool_calls' });
}
const request = { protocol: 'bush.session_turn_request.v1', requestId: 'budget', sessionId: 's', turnId: 'current', model: 'fixture',
  prefixMessages: [{ role: 'system', content: 'Preserve user authorization.' }], inputMessages: [{ messageId: 'new-user', message: user('Continue checking.') }],
  maxOutputTokens: 128000, metadata: { contextWindowTokens: 400000 } };
const count = async request => ({ source: 'provider', inputTokens: JSON.stringify(request.messages).length > 60_000 ? 400000 : 1000 });
const maintenance = input => input.messages.some(m => m.name === 'context_pressure');

function rejectedDraft(id, source, trailingData = false) {
  // Long complete summaries now proceed to whole-request admission. Both
  // broken JSON and an interrupted envelope still require partition recovery.
  const draft = result(id, [{ source, summary: 'rejected-draft-' + 'x'.repeat(trailingData ? 13208 : 10794) }]);
  const call = draft.toolCalls[0];
  call.argumentsText = trailingData ? call.argumentsText + ']}' : call.argumentsText.slice(0, -5);
  return draft;
}

function* rejectedCheckpoint(input, n) {
  const call = rejectedDraft('bad-' + n, 0, n === 1).toolCalls[0];
  yield event(input, 0, 'tool_call_delta', { index: 0, toolCallId: call.id, nameDelta: call.name, argumentsDelta: call.argumentsText });
  yield event(input, 1, 'response_completed', { finishReason: 'tool_calls' });
}
const repairCount = async input => maintenance(input) ? { source: 'provider', inputTokens: 1000 } : count(input);

function startCorrection(input, source = 0, tx = new ContextCompactionTransaction(input)) {
  for (let n = 1; n <= 2; n++) {
    assert.equal(tx.beginAttempt(), true);
    assert.equal(tx.accept(rejectedDraft('invalid-' + n, source, n === 1)), false);
    assert.equal(tx.partitionForCorrection(), n === 2);
  }
  return tx;
}

test('one active source repairs at whole parallel exchanges, resumes exactly, and merges only genuine staged receipts', () => {
  const exchange = id => [
    { ...assistant(''), reasoningContent: 'reasoning-' + id, toolCalls: [1, 2].map(n => ({ id: id+n, name: 'read_file', argumentsText: '{}' })) },
    ...[2, 1].map(n => ({ role: 'tool', toolCallId: id+n, content: (id+n).repeat(3000) })),
  ];
  const input = fixture([[user('Current task'), ...exchange('a'), ...exchange('b')]]);
  input.isolateSources = true;
  input.state = { revision: 0, totalTurns: 0, unsummarizedTurnIds: [], activeTurn: { turnId: 'old_0', throughMessageId: 'b1' } };
  let tx = startCorrection(input);
  const restore = () => {
    const restored = new ContextCompactionTransaction({ ...input, continuation: structuredClone(tx.incremental.history) });
    assert.deepEqual(restored.job(), tx.job());
    assert.deepEqual(restored.canonicalMessages, tx.canonicalMessages);
    return restored;
  };
  const covered = [];
  for (const id of ['a', 'b']) {
    tx = restore();
    const job = tx.job();
    validateConversation(job.messages);
    assert.doesNotMatch(JSON.stringify(job.messages), /rejected-draft/);
    assert.deepEqual(job.messages.filter(m => m.role === 'tool' && /^[ab]\d$/.test(m.toolCallId)).map(m => m.toolCallId), [id+'2', id+'1']);
    assert.equal(job.messages.find(m => m.toolCalls?.[0]?.id === id+'1').reasoningContent, 'reasoning-' + id);
    covered.push(...job.sourceRanges);
    assert.ok(tx.beginAttempt());
    assert.equal(tx.accept(result('part-' + id, [{ source: 0, summary: 'fragment ' + id }])), false);
    assert.equal(tx.incremental.hasAccepted(0), false);
    assert.throws(() => tx.incremental.value, /Pending/);
  }
  assert.deepEqual(covered.map(r => [r.startMessage, r.endMessageExclusive]), [[1, 5], [5, 8]]);
  tx = restore();
  assert.equal(tx.isRoot, true);
  assert.equal(tx.job().failures, 0);
  const merge = tx.job();
  assert.doesNotMatch(JSON.stringify(merge.messages), /rejected-draft/);
  assert.deepEqual(rows(merge.messages)[0].checkpointSummaries.map(({ message }) =>
    JSON.parse(merge.messages[message].content).summaries[0].summary), ['fragment a', 'fragment b']);
  assert.ok(tx.beginAttempt());
  assert.equal(tx.accept(result('merge', [{ source: 0, summary: 'Model-authored final.' }])), true);
  assert.deepEqual(tx.incremental.value.summaries, ['Model-authored final.']);
  assert.deepEqual(tx.canonicalMessages.slice(0, input.messages.length), input.messages);
  assert.equal(tx.canonicalMessages.filter(m => m.role === 'tool' && m.toolCallId.startsWith('invalid-')).length, 2);
  validateConversation(tx.canonicalMessages);
});

test('an indivisible exchange never splits and the repair request limit survives reopening', () => {
  const single = new ContextCompactionTransaction(fixture([[user('only unit')]]));
  for (let i = 0; i < 2; i++) single.accept(rejectedDraft('invalid-' + i, 0));
  assert.equal(single.partitionForCorrection(), false);
  assert.equal(single.job().failures, 2);
  const input = fixture([[user('first'), assistant('second')]]);
  const tx = startCorrection(input);
  for (let i = 3; i <= 8; i++) {
    assert.equal(tx.beginAttempt(), true);
    const valid = i === 5 || i === 8;
    tx.accept(valid ? result('part-' + i, updates(tx.job())) : rejectedDraft('failed-' + i, 0));
    assert.equal(tx.partitionForCorrection(), false);
  }
  assert.equal(tx.job().id, 'root');
  const continuation = structuredClone(tx.incremental.history);
  const restarted = new ContextCompactionTransaction({ ...input, continuation });
  assert.equal(restarted.beginAttempt(), true);
  assert.equal(restarted.accept(rejectedDraft('final', 0)), false);
  assert.equal(restarted.beginAttempt(), false);
  assert.equal(restarted.incremental.complete, false);
  const interrupted = new ContextCompactionTransaction({ ...input, continuation, restoredAttempts: 9 });
  assert.equal(interrupted.beginAttempt(), false, 'an interrupted request also consumes its allowance');
  const last = new ContextCompactionTransaction({ ...input, continuation });
  assert.ok(last.beginAttempt());
  assert.ok(last.accept(result('ninth', updates(last.job()))));
  assert.ok(last.refine('Must compress further.'));
  assert.equal(last.beginAttempt(), false);
  assert.equal(new ContextCompactionTransaction({ ...input, continuation: last.incremental.history }).beginAttempt(), false);
});

test('a correction cannot drop or repeat an intact exchange, or replace a previously accepted source', () => {
  const input = fixture([[user('Already complete')], [user('part one'), assistant('part two'), user('part three')]]);
  const tx = new ContextCompactionTransaction(input);
  assert.ok(tx.beginAttempt());
  assert.equal(tx.accept(result('saved', [{ source: 0, summary: 'Keep me.' }])), false);
  startCorrection(input, 1, tx);
  const continuation = structuredClone(tx.incremental.history);
  const progress = JSON.parse(continuation.at(-1).content);
  assert.deepEqual(progress.parts.flat().map(part => part.turnId), ['old_1', 'old_1']);
  progress.parts[1] = progress.parts[0];
  continuation.at(-1).content = JSON.stringify(progress);
  assert.throws(() => new ContextCompactionTransaction({ ...input, continuation }), /cover its indexed sources/);
  for (const id of ['left', 'right', 'merge']) {
    assert.deepEqual(rows(tx.job().messages).map(r => r.source), [1]);
    assert.ok(tx.beginAttempt());
    tx.accept(result(id, [{ source: 1, summary: id }]));
  }
  assert.deepEqual(tx.incremental.value.summaries, ['Keep me.', 'merge']);
});

test('budget splits must still cover every pending unit when nested inside a correction', () => {
  const input = fixture([Array.from({ length: 12 }, (_, index) => user('message-' + index))]);
  const tx = startCorrection(input);
  assert.ok(tx.partition());
  const restore = continuation => new ContextCompactionTransaction({ ...input, continuation });
  assert.deepEqual(restore(tx.incremental.history).job(), tx.job());
  for (const shift of [-1, 1]) {
    const history = structuredClone(tx.incremental.history);
    const plan = JSON.parse(history.at(-1).content);
    plan.parts[1][0].startMessage += shift;
    history.at(-1).content = JSON.stringify(plan);
    assert.throws(() => restore(history), /cover its indexed sources/);
  }
  const history = structuredClone(tx.incremental.history);
  const plan = JSON.parse(history.at(-1).content);
  const first = plan.parts[0][0];
  plan.parts[0] = [{ ...first, endMessageExclusive: first.startMessage + 1 }, { ...first, startMessage: first.startMessage + 1 }];
  history.at(-1).content = JSON.stringify(plan);
  assert.throws(() => restore(history), /Invalid saved context partition/);
});

test('recovery binds every staged receipt to the pending job, original boundaries and accepted text', () => {
  const input = fixture([[user('one'), assistant('two'), user('three'), assistant('four')], [user('later')]]);
  input.isolateSources = true;
  const tx = startCorrection(input);
  assert.ok(tx.beginAttempt());
  assert.equal(tx.accept(result('stage-1', [{ source: 0, summary: 'first part' }])), false);
  const restore = continuation => new ContextCompactionTransaction({ ...input, continuation });
  const saved = structuredClone(tx.incremental.history);
  for (const [label, alter] of Object.entries({
    moveBoundary: p => { p.parts[0][0].endMessageExclusive--; p.parts[1][0].startMessage--; },
    wrongJob: (p, r) => { r.job = 'root/repair/1'; },
    unknownJob: (p, r) => { r.job = 'unknown'; },
    foreignRange: (p, r) => { r.sourceRanges[0].turnId = 'old_1'; },
    changedSummary: (p, r) => { r.summaries[0].summary = 'substituted'; },
    missingFlag: (p, r) => { delete r.staged; },
    prematureCommit: (p, r) => { r.applied = true; },
    falseCompletion: (p, r) => { r.complete = false; },
    masqueradeAsRoot: (p, r) => { delete r.staged; delete r.job; delete r.sourceRanges; delete r.applied; },
  })) {
    const history = structuredClone(saved);
    const marker = history.find(m => m.name === 'context_compaction_progress');
    const plan = JSON.parse(marker.content), receipt = JSON.parse(history.at(-1).content);
    alter(plan, receipt);
    marker.content = JSON.stringify(plan);
    history.at(-1).content = JSON.stringify(receipt);
    assert.throws(() => restore(history), /Saved fragment receipt/, label);
  }
  const reloaded = restore(saved);
  assert.deepEqual(reloaded.job(), tx.job());
  assert.throws(() => reloaded.accept(result('stage-1', updates(reloaded.job()))), /unique identity/);
  assert.deepEqual(reloaded.canonicalMessages, tx.canonicalMessages);
  assert.equal(reloaded.incremental.hasAccepted(0), false);
  assert.ok(tx.beginAttempt());
  tx.accept(result('stage-2', [{ source: 0, summary: 'second part' }]));
  const reversed = [...saved.slice(0, -2), ...tx.incremental.history.slice(-2), ...saved.slice(-2)];
  assert.throws(() => restore(reversed), /Saved fragment receipt/);
});

function seeded() {
  const journal = [], store = new SessionStore({ persistence: { load: () => structuredClone(journal), append: value => journal.push(structuredClone(value)) } });
  for (let i = 0; i < 2; i++) {
    const messages = [user(`Local draft ${i}; do not publish. ` + 'x'.repeat(40_000)), assistant('Draft prepared.')];
    store.commitTurn('s', { turnId: `old_${i}`, turnSequence: i + 1, createdAt: now, completedAt: now, status: 'completed',
      reason: 'model_response_completed', usage: {}, messages: messages.map((message, j) => ({ messageId: `${i}_${j}`, messageIndex: j,
        turnId: `old_${i}`, turnSequence: i + 1, createdAt: now, message })) });
  }
  return { journal, store };
}

for (const format of ['tool', 'text']) test(`Runtime splits only the failing isolated source after malformed and truncated ${format} JSON, then continues the original turn`, async t => {
  const { store } = seeded(), original = structuredClone(store.snapshot('s').turns), observed = [];
  const host = new InMemoryRuntimeHost({ sessionStore: store, registerDefaultWorkspaceTools: false, provider: {
    countInputTokens: repairCount,
    async *stream(input) {
      validateConversation(input.messages);
      const n = observed.push(structuredClone(input));
      if (maintenance(input)) {
        assert.deepEqual(store.snapshot('s').turns, original);
        assert.deepEqual(rows(input.messages).map(row => row.source), [n < 6 ? 0 : 1]);
        if (n < 6) assert.equal(input.messages.some(m => m.content.includes('Local draft 1')), false,
          'unexpected source in request ' + n + ': ' + input.messages.filter(m => m.content.includes('Local draft 1')).map(m => m.role));
        if (n <= 2) {
          if (format === 'tool') return yield* rejectedCheckpoint(input, n);
          const invalid = rejectedDraft('broken-' + n, 0, n === 2).toolCalls[0];
          yield event(input, 0, 'text_delta', { delta: invalid.argumentsText });
          yield event(input, 1, 'response_completed', { finishReason: 'stop' });
          return;
        }
        assert.doesNotMatch(JSON.stringify(input.messages), /rejected-draft/);
        if (n === 5) assert.equal(rows(input.messages)[0].checkpointSummaries.length, 2);
        if (n === 6) assert.equal(input.messages.some(m => m.role === 'tool' && JSON.parse(m.content).staged), false);
        yield* checkpoint(input, 'ok-' + n);
      } else {
        assert.doesNotMatch(JSON.stringify(input.messages), /rejected-draft/);
        yield event(input, 0, 'text_delta', { delta: 'Continued.' });
        yield event(input, 1, 'response_completed', { finishReason: 'stop' });
      }
    },
  } });
  t.after(() => host.sendCommand({ kind: 'runtime.shutdown', payload: {} }));
  const terminal = await host.runSessionTurn({ ...request, maxOutputTokens: 8192 });
  assert.equal(terminal.payload.status, 'completed', JSON.stringify(terminal.payload.details));
  assert.equal(observed.length, 7);
  assert.deepEqual(observed[1].messages.slice(0, observed[0].messages.length - 1), observed[0].messages.slice(0, -1));
  for (const input of observed) assert.deepEqual(input.tools, observed[0].tools);
  const events = host.events('s', 'current');
  const retries = events.filter(e => e.kind === 'context_compaction_retrying');
  assert.deepEqual(retries.map(e => e.payload.diagnostics.failures), [1, 2]);
  assert.equal(retries[1].payload.diagnostics.correctionPartition, true);
  assert.equal(events.filter(e => e.kind === 'context_compaction_completed').length, 1);
  assert.deepEqual(store.snapshot('s').turns.slice(0, 2), original);
  assert.ok(store.snapshot('s').turns.at(-1).contextCheckpoint);
});

test('repeated output truncation enters bounded repair and a failing fragment cannot commit or recursively split', async t => {
  const { store } = seeded(), original = structuredClone(store.snapshot('s').turns);
  let calls = 0;
  const host = new InMemoryRuntimeHost({ sessionStore: store, registerDefaultWorkspaceTools: false, provider: {
    countInputTokens: repairCount,
    async *stream(input) {
      assert.ok(maintenance(input));
      assert.doesNotMatch(JSON.stringify(input.messages), /INCOMPLETE_CHECKPOINT/);
      const n = ++calls;
      if (n <= 2) {
        yield event(input, 0, 'text_delta', { delta: 'INCOMPLETE_CHECKPOINT' });
        yield event(input, 1, 'response_completed', { finishReason: 'length' });
      } else if (n === 3) yield* checkpoint(input, 'accepted-fragment');
      else yield* rejectedCheckpoint(input, n);
    },
  } });
  t.after(() => host.sendCommand({ kind: 'runtime.shutdown', payload: {} }));
  const terminal = await host.runSessionTurn(request);
  assert.equal(terminal.payload.reason, 'context_compaction_failed');
  assert.equal(calls, 6);
  const session = store.snapshot('s');
  assert.deepEqual(session.turns.slice(0, 2), original);
  assert.equal(session.turns.at(-1).contextCheckpoint, undefined);
  const events = host.events('s', 'current');
  assert.equal(events.filter(e => e.kind === 'context_compaction_retrying' && e.payload.diagnostics.correctionPartition).length, 1);
  assert.equal(events.filter(e => e.kind === 'context_compaction_completed').length, 0);
  assert.equal(events.filter(e => e.kind === 'context_compaction_failed').length, 1);
});

for (const [failure, ssh] of [[false,false], [true,false], [false,true]]) test(`Runtime token pressure stages incremental sources and preserves history (failure=${failure}, ssh=${ssh})`, async t => {
  const { store } = seeded(), original = structuredClone(store.snapshot('s').turns), observed = [];
  const host = new InMemoryRuntimeHost({ sessionStore: store, registerDefaultWorkspaceTools: false, provider: { countInputTokens: count,
    async *stream(input) {
      validateConversation(input.messages); observed.push(structuredClone(input));
      assert.ok(JSON.stringify(input.messages).length <= 60_000, 'no oversized model dispatch');
      if (maintenance(input)) {
        if (ssh) assert.deepEqual(input.tools.map(tool=>tool.name), ['checkpoint_context'], 'SSH maintenance exposes only its authorized checkpoint schema');
        assert.deepEqual(store.snapshot('s').turns, original, 'no partial source replacement');
        if (failure && observed.length === 2) {
          yield event(input, 0, 'response_failed', { code: 'fixture_unavailable', message: 'Interrupted source.', retryable: false }); return;
        }
        yield* checkpoint(input, `stage-${observed.length}`);
      } else {
        if (ssh) assert.deepEqual(input.tools, [], 'ordinary SSH rounds never inherit maintenance or local tool schemas');
        yield event(input, 0, 'text_delta', { delta: 'Checked.' }); yield event(input, 1, 'response_completed', { finishReason: 'stop' });
      }
    } } });
  t.after(() => host.sendCommand({ kind: 'runtime.shutdown', payload: {} }));
  const terminal = await host.runSessionTurn(ssh ? {...request,metadata:{...request.metadata,workspaceDir:'ssh://fixture/work'}} : request);
  assert.equal(terminal.payload.status, failure ? 'failed' : 'completed', JSON.stringify(terminal.payload));
  assert.equal(observed.length, failure ? 2 : 3, 'Fitting individual sources need no extra consolidation call.');
  const session = store.snapshot('s');
  assert.deepEqual(session.turns.slice(0, 2), original);
  assert.equal(Boolean(session.turns.at(-1).contextCheckpoint), !failure);
  if (failure) assert.equal(assembleContext({ session, prefix: [] }).messages.some(m => m.name === 'context_compaction_progress'), false);
});

for (const repair of [false, true]) test(`Runtime restart resumes the pending staged job without redoing completed sources or rewriting canonical history (repair=${repair})`, async t => {
  const countInputTokens = repair ? repairCount : count;
  const { store, journal } = seeded(), original = structuredClone(store.snapshot('s').turns);
  const eventLog = new InMemoryRuntimeEventLog(), checkpoints = new InMemoryRuntimeCheckpointStore(), controller = new AbortController();
  let reached; const ready = new Promise(resolve => { reached = resolve; });
  const seen = [];
  const first = new InMemoryRuntimeHost({ sessionStore: store, eventLog, checkpointStore: checkpoints,
    registerDefaultWorkspaceTools: false, provider: { countInputTokens, async *stream(input) {
      seen.push(structuredClone(input));
      if (repair && seen.length <= 2) return yield* rejectedCheckpoint(input, seen.length);
      if (seen.length === (repair ? 3 : 1)) yield* checkpoint(input, 'completed-stage');
      else { reached(); await new Promise(() => {}); }
    } } });
  t.after(() => first.sendCommand({ kind: 'runtime.shutdown', payload: {} }));
  const running = first.runSessionTurn(request, { signal: controller.signal });
  await ready;
  const saved = structuredClone(checkpoints.load('s', 'current')), savedJournal = structuredClone(journal), savedEvents = structuredClone(eventLog.replay('s', 'current'));
  assert.ok(JSON.stringify(saved.request.messages).length > 80_000, 'recovery journals the canonical full sources, not the smaller dispatch');
  controller.abort(); await running;
  const restoredCheckpoints = new InMemoryRuntimeCheckpointStore(); restoredCheckpoints.save(saved);
  const restoredStore = new SessionStore({ persistence: { load: () => savedJournal, append: value => savedJournal.push(value) } });
  const restoredLog = new InMemoryRuntimeEventLog({ persistence: { load: () => savedEvents, append: value => savedEvents.push(value) } });
  const resumed = [];
  const second = new InMemoryRuntimeHost({ sessionStore: restoredStore, eventLog: restoredLog, checkpointStore: restoredCheckpoints,
    registerDefaultWorkspaceTools: false, provider: { countInputTokens, async *stream(input) {
      resumed.push(structuredClone(input));
      if (resumed.length === 1) assert.deepEqual(input.messages, seen.at(-1).messages);
      if (maintenance(input)) yield* checkpoint(input, `resumed-stage-${resumed.length}`);
      else { yield event(input, 0, 'text_delta', { delta: 'Restored.' }); yield event(input, 1, 'response_completed', { finishReason: 'stop' }); }
    } } });
  t.after(() => second.sendCommand({ kind: 'runtime.shutdown', payload: {} }));
  const terminal = await second.resumeModelTurn('s', 'current');
  assert.equal(terminal.payload.status, 'completed', JSON.stringify(terminal.payload));
  assert.equal(resumed.length, repair ? 4 : 2, 'repair adds one pending fragment and consolidation, never reruns the first fragment');
  const session = restoredStore.snapshot('s');
  assert.deepEqual(session.turns.slice(0, 2), original);
  assert.equal(session.turns.at(-1).messages.filter(m => m.message.role === 'tool' && m.message.toolCallId === 'completed-stage').length, 1);
});
