import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { loadChatTranscript, transcriptDirectory, transcriptModules } from './helpers/load-chat-transcript.mjs';
import { testLoopTranscript } from './helpers/chat-loop-transcript.mjs';

// Keep a one-way dependency graph, not six files importing a shared mega-Hook.
const allowed = {
  assistantStreamBuffer: [],
  frameStreamBuffer: [],
  messageFacts: [],
  toolExecutionMerge: ['messageFacts'],
  loopHistory: ['messageFacts', 'toolExecutionMerge'],
  liveMessageUpdates: ['assistantStreamBuffer', 'messageFacts', 'loopHistory', 'toolExecutionMerge'],
  messageProjection: ['messageFacts', 'loopHistory', 'toolExecutionMerge'],
};
const adapters = new Set([
  '@cardbush/bush-protocol',
  '../assistantTurnTiming',
  '../../../shared/motionPreference',
  '../../../shared/windowVisibility',
  '../../../backend/toolExecutionProjection', '../../../backend/historyToolAssociation',
]);
const ownedFunctions = new Set();
for (const name of transcriptModules) {
  const source = ts.createSourceFile(name + '.ts', fs.readFileSync(path.join(transcriptDirectory, name + '.ts'), 'utf8'), 99, true);
  for (const statement of source.statements) {
    if (ts.isFunctionDeclaration(statement)) {
      assert.ok(!ownedFunctions.has(statement.name.text), 'Each transcript function must have one owner');
      ownedFunctions.add(statement.name.text);
    }
    if (!ts.isImportDeclaration(statement) || statement.importClause?.isTypeOnly) continue;
    if (statement.importClause?.namedBindings?.elements?.every(e => e.isTypeOnly)) continue;
    const target = statement.moduleSpecifier.text;
    assert.ok(adapters.has(target) || allowed[name].some(dep => target === './' + dep),
      `${name} must not import React, the Hook, Runtime clients or a higher-layer module: ${target}`);
  }
}
const hook = ts.createSourceFile('hook.ts', fs.readFileSync('src/hooks/useCardbushChat.ts', 'utf8'), 99, true);
for (const statement of hook.statements) {
  if (ts.isFunctionDeclaration(statement)) {
    assert.ok(!ownedFunctions.has(statement.name.text), 'The Hook must use the module, not retain a second implementation');
  }
}
for (const [file, importer] of [
  ['src/features/pre_test/LoopHistoryPreTest.tsx', '../../hooks/useCardbushChat'],
]) {
  assert.ok(!fs.readFileSync(file, 'utf8').includes(`from '${importer}'`), 'Read-only transcript consumers must not depend on the chat Hook');
}

const timers = new Map();
let nextTimer = 0;
const window = {
  setTimeout(fn) { const id = ++nextTimer; timers.set(id, fn); return id; },
  clearTimeout(id) { timers.delete(id); },
  matchMedia: () => ({ matches: false }),
};
const flush = () => {
  let count = 0;
  while (timers.size) {
    assert.ok(++count < 1000, 'Reveal must have a bounded commit count');
    const [id, fn] = timers.entries().next().value;
    timers.delete(id); fn();
  }
};
const api = await loadChatTranscript({ globals: { window, document: { visibilityState: 'visible' } } });
const plain = value => JSON.parse(JSON.stringify(value));
const freeze = value => {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freeze); Object.freeze(value);
  }
  return value;
};
const route = (messageId, assistantSegmentIndex, turnId = 'turn') => ({ messageId, assistantSegmentIndex, turnId });

// Two concurrent segment buffers retain their routes and do not release each other.
const emitted = [];
const buffers = api.createSegmentedAssistantStreamBuffers((delta, target, release) => {
  emitted.push({ delta, target, release });
}, { shouldAnimate: () => false });
const a = route('a', 1), b = route('b', 2);
buffers.push('第一段 🧪', a); buffers.push('第二段', b);
assert.equal(emitted.length, 0);
await buffers.completeSegment('第一段 🧪', { ...a, segmentId: 'segment-a' });
assert.equal(emitted.length, 1);
assert.equal(emitted[0].target.messageId, 'a');
await buffers.completeSegment('第一段 🧪', { ...a, segmentId: 'segment-a' });
assert.equal(emitted.length, 1, 'Repeated completion must not duplicate text');
const finalDrain = buffers.completeRoute('第二段，完成', b);
await buffers.releaseTerminal(); await finalDrain;
assert.equal(emitted[1].target.messageId, 'b');
assert.equal(emitted[1].delta, '第二段，完成');
buffers.dispose();

// Terminal may arrive just before a final delta; dispose cancels visual work only.
const lateChunks = [];
const late = api.createAssistantStreamDeltaBuffer(delta => lateChunks.push(delta));
await late.releaseTerminal(); late.push('最后的回答');
flush(); await late.flushAllStreaming();
assert.equal(lateChunks.join(''), '最后的回答');
late.dispose();
const cancelledChunks = [];
const cancelled = api.createAssistantStreamDeltaBuffer(delta => cancelledChunks.push(delta));
cancelled.push('需要逐步展示的文本'.repeat(80));
const drain = cancelled.releaseTerminal();
assert.ok(timers.size > 0);
const beforeDispose = cancelledChunks.join('');
cancelled.dispose(); flush(); await drain;
assert.equal(cancelledChunks.join(''), beforeDispose);
assert.equal(timers.size, 0, 'Unmount must not leave timers or unresolved drain work');

// Reset affects only its own route, including when a reveal is in progress.
const resetChunks = [];
const reset = api.createSegmentedAssistantStreamBuffers((delta, target) => resetChunks.push([target.messageId, delta]));
reset.push('旧文本'.repeat(80), a); reset.push('独立段落', b);
const oldDrain = reset.completeSegment('旧文本'.repeat(80), { ...a, segmentId: 'reset-a' });
reset.reset(a); const afterReset = resetChunks.length;
flush(); await oldDrain;
assert.equal(resetChunks.length, afterReset);
await reset.completeSegment('独立段落', { ...b, segmentId: 'reset-b' });
assert.deepEqual(plain(resetChunks.at(-1)), ['b', '独立段落']);
reset.dispose();

// Live updates do not mutate caller-owned facts or cross session boundaries.
const initial = freeze({
  s: [{ id: 'a', role: 'assistant', content: '开始', turnId: 'turn', metadata: { assistant_segment_index: 1 } }],
  other: [{ id: 'other-user', role: 'user', content: '保持不变' }],
});
const updated = api.appendAssistantDelta(initial, 's', 'a', '继续', a);
assert.equal(initial.s[0].content, '开始');
assert.equal(updated.s[0].content, '开始继续');
assert.strictEqual(updated.other, initial.other);
assert.strictEqual(api.applyTaskPlanUpdate(updated, 's', 'a', { plan: { sessionId: 'other' } }), updated);

const execution = {
  id: 'tool-1', name: 'edit_file', state: 'completed', success: true,
  summary: 'edited', output: 'done', metadata: {}, durationMs: 25,
  contentOffset: 2, createdAt: '2026-09-01T00:00:00.000Z',
  artifacts: [{ id: 'image', name: 'result.png', path: 'C:/result.png', type: 'image' }],
};
const settled = api.mergeToolExecutionUpdate(freeze(execution), { ...execution, state: 'running', success: false, durationMs: 0, artifacts: [] });
assert.equal(settled.state, 'completed');
assert.equal(settled.success, true);
assert.equal(settled.durationMs, 25);
assert.equal(settled.artifacts.length, 1);

// Array-identity caching remains shared and does not mutate persisted messages.
const history = freeze([
  { id: 'message_user', role: 'user', content: '请求', turnId: 'turn', createdAt: '2026-09-01T00:00:00.000Z' },
  { id: 'message_assistant', role: 'assistant', content: '完成', turnId: 'turn', status: 'completed', createdAt: '2026-09-01T00:00:01.000Z' },
]);
const normalized = api.normalizeChatMessagesForDisplay(history);
assert.strictEqual(api.normalizeChatMessagesForDisplay(history), normalized);
assert.equal(history[1].metadata, undefined);
assert.deepEqual(plain(normalized.map(m => [m.id, m.content])), plain(history.map(m => [m.id, m.content])));
assert.strictEqual(api.normalizeActiveTurnTranscriptForDisplay(history, ''), history);

// The same text can be the initial question and a later guidance message.
// Each keeps its own DOM identity across both incremental and terminal history.
{
  const input = { role: 'user', content: '继续', turnId: 'shared-turn' };
  const local = freeze([
    { ...input, id: 'user-local', messageId: 'message_input', messageIndex: 0 },
    { ...input, id: 'guide-local', clientMessageId: 'guide-local', messageIndex: 2 },
  ]);
  const stored = freeze([
    { ...input, id: 'message_input', messageIndex: 0 },
    { ...input, id: 'message_guide', metadata: { client_message_id: 'guide-local' }, messageIndex: 2 },
    { ...input, id: 'message_other', messageIndex: 3 },
  ]);
  for (const merged of [
    api.mergeMessages({ s: local }, 's', stored).s,
    api.mergeFinalStreamMessages({ s: local }, 's', stored, { turnId: input.turnId }).s,
    api.mergeLoadedMessagesPreservingLocalState(local, stored),
    api.normalizeChatMessagesForDisplay(api.mergeLoadedMessagesPreservingLocalState(local, stored)),
  ]) {
    const refreshed = api.mergeLoadedMessagesPreservingLocalState(merged, stored);
    for (const rows of [merged, refreshed]) {
      assert.deepEqual(plain(rows.map(row => row.renderKey ?? row.id)), ['user-local', 'guide-local', 'message_other']);
    }
    assert.deepEqual(plain(refreshed.map(row => row.id)), stored.map(row => row.id));
  }
}

// Both explicit live segments and older unlabelled snapshots retain the first
// row key without replacing the latest segment's actual identity.
for (const metadata of [undefined, { transcript_kind: 'assistant_segment' }]) {
  const input = freeze([
    { id: 'first-live', role: 'assistant', content: 'First paragraph', turnId: 'live', metadata },
    { id: 'next-live', role: 'assistant', content: 'Second paragraph', turnId: 'live', metadata },
  ]);
  const projected = api.normalizeActiveTurnTranscriptForDisplay(api.normalizeChatMessagesForDisplay(input), 'live');
  assert.equal(projected.length, 1);
  assert.equal(projected[0].renderKey, 'first-live');
  assert.equal(projected[0].id, 'next-live');
  const segmentIds = [...projected[0].loopHistory.map(message => message.id), projected[0].id];
  assert.equal(new Set(segmentIds).size, segmentIds.length);
  assert.equal(input[1].renderKey, undefined);
}

// A final reply that is already on screen must keep the same row through
// terminal delivery and replacement of optimistic history by durable IDs.
{
  const turnId = 'preview-turn';
  const sealed = { id: 'sealed', turnId, role: 'assistant', content: 'Before guidance', metadata: { segment_boundary: 'turn_guidance' } };
  const final = { id: 'message_final', turnId, role: 'assistant', content: '![Chart](cardbush-memo:1)', metadata: { transcript_kind: 'assistant_final' } };
  const running = freeze([sealed, { ...final, renderKey: 'optimistic-row' }]);
  const terminal = api.applyTurnTerminalSnapshot({ s: running }, 's', 'optimistic-row', { turnId, status: 'completed', stopped: false });
  const hydrated = api.mergeLoadedMessagesPreservingLocalState(terminal.s, [sealed, final]);
  const stages = [running, terminal.s, hydrated].map(messages => api.stabilizeAssistantTranscriptRows(messages));
  const keys = stage => plain(stage.map(message => message.renderKey ?? message.id));
  const first = api.stabilizeAssistantTranscriptRows([{ ...sealed, metadata: {} }]);
  assert.deepEqual(keys(first), ['assistant-turn:preview-turn']);
  assert.deepEqual(keys(stages[0]), [...keys(first), 'assistant-followup:1:preview-turn']);
  for (const settled of stages.slice(1)) assert.deepEqual(keys(settled), keys(stages[0]));
  assert.equal(stages[0].at(-1).id, final.id);
  assert.equal(api.stabilizeAssistantTranscriptRows([...running]).at(-1), stages[0].at(-1));
  assert.equal(running.at(-1).renderKey, 'optimistic-row');

  const pending = { id: 'guide', turnId, role: 'user', content: 'More', metadata: { turn_guidance: true, guidance_delivery: 'queued' } };
  const next = { ...final, id: 'next' };
  const twice = freeze([sealed, { ...final, metadata: { sealedByClientMessageId: 'guide' } }, pending, next]);
  const appended = api.stabilizeAssistantTranscriptRows(twice);
  assert.deepEqual(keys(appended).slice(0, 2), keys(stages[0]), 'second handoff retains the preceding rows');
  assert.equal(new Set(keys(appended)).size, twice.length);
  assert.deepEqual(keys(api.stabilizeAssistantTranscriptRows([final, pending])), [...keys(first), 'guide'],
    'pending guidance alone does not change the active key, even for a cached row');
  assert.deepEqual(keys(api.stabilizeAssistantTranscriptRows([sealed, final])), keys(stages[0]),
    'restoring a missing earlier boundary must not reuse a stale cached key');
}

assert.equal(api.persistedChatMessageId({ id: 'optimistic', metadata: { message_id: 'message_durable' } }), 'message_durable');
for (const id of ['message_1234', 'message-1234-abcd']) {
  const user = { id: 'user-optimistic', messageId: id, role: 'user', content: '图片问题', turnId: 'remote-turn' };
  assert.equal(api.persistedChatMessageId(user), id);
  assert.equal(api.findPersistedEditableUserMessage(user, [user]).id, id, 'both local and remote durable IDs support editing');
}
assert.equal(api.persistedChatMessageId({ id: 'user-optimistic' }), '', 'temporary rows remain non-editable until acknowledged');

// Runtime content-block ordinals restart at 1 in every model/tool round.
// Different durable message IDs must never append to the same optimistic row.
for (const withLegacySegmentIndex of [true, false]) {
  let state = { s: [{ id: 'optimistic', role: 'assistant', content: '', turnId: 'loop-turn' }] };
  const chunks = api.createSegmentedAssistantStreamBuffers((delta, target, release) => {
    state = api.appendAssistantDelta(state, 's', 'optimistic', delta, target, release);
  }, { shouldAnimate: () => false });
  const routes = Array.from({ length: 11 }, (_, index) => ({
    messageId: `round-${index}`, turnId: 'loop-turn',
    ...(withLegacySegmentIndex ? { assistantSegmentIndex: 1 } : {}),
    segmentOrdinal: 1, segmentId: `block-${index}`,
  }));
  for (let index = 0; index < routes.length; index++) {
    const content = index === 10 ? '最终答复' : `过程说明 ${index}。`;
    chunks.push(content, routes[index]);
    await chunks.completeSegment(content, routes[index]);
  }
  await chunks.completeRoute('最终答复', routes[10]);
  await chunks.releaseTerminal();
  state = api.markLocalAssistantTurnCompleted(state, 's', 'optimistic', '2026-09-05T13:14:58.342Z', routes[10], '最终答复');
  state = api.applyTurnTerminalSnapshot(state, 's', 'optimistic', {
    turnId: 'loop-turn', status: 'completed', stopped: false,
    completedAt: '2026-09-05T13:14:58.342Z',
  });
  assert.equal(state.s.length, 11, 'Every model round retains its own message identity');
  const visible = api.normalizeChatMessagesForDisplay(state.s);
  assert.equal(visible.length, 1);
  assert.equal(visible[0].content, '最终答复', 'Final body must not include loop narration');
  assert.equal(visible[0].loopHistory.length, 10, 'Process messages remain available as history');
  assert.equal(visible[0].metadata.transcript_kind, 'assistant_final');
  chunks.dispose();

  // Late delivery from an earlier round cannot contaminate the final reply.
  const lateState = api.appendAssistantDelta(state, 's', 'optimistic', '迟到的过程文本', routes[0]);
  assert.equal(api.normalizeChatMessagesForDisplay(lateState.s)[0].content, '最终答复');
}

for (const status of ['completed', 'stopped', 'failed']) {
  const original = freeze({ s: [{ id: 'final', messageId: 'final', role: 'assistant', content: 'Result', turnId: 'late-turn',
    loopHistory: [{ id: 'archived', role: 'assistant', turnId: 'late-turn', content: 'Prior step' }] }] });
  const settled = api.applyTurnTerminalSnapshot(original, 's', 'final', {
    turnId: 'late-turn', status, stopped: status === 'stopped', completedAt: '2026-09-16T00:00:00Z',
  });
  assert.equal(settled.s[0].loopHistory[0].status, status, 'archived copies settle with their turn');
  assert.notEqual(settled.s[0].loopHistory[0].metadata?.cardbush_terminal_snapshot, true, 'history settlement does not create another summary');
  const late = api.appendToolExecution(settled, 's', 'final', {
    id: 'late-tool', name: 'terminal_exec', state: 'completed', success: true, output: '',
    assistantMessageId: 'late-owner', turnId: 'late-turn', metadata: {}, contentOffset: 0,
  });
  assert.equal(late.s.find(message => message.id === 'late-owner').status, status,
    'late tool-only owners must not reopen a terminal turn');
}
const corrected = api.replaceAssistantStreamContent({ s: [{ id: 'correct', role: 'assistant', turnId: 'correct-turn',
  content: 'Long previous text', toolExecutions: [{ id: 'edit', contentOffset: 18 }] }] },
  's', 'correct', 'New', { messageId: 'correct', turnId: 'correct-turn' });
assert.equal(corrected.s[0].content, 'New');
assert.equal(corrected.s[0].toolExecutions[0].contentOffset, 3);
assert.equal(corrected.s[0].loopHistory, undefined, 'snapshot correction is not another loop');
testLoopTranscript(api);
console.log('Chat transcript module boundaries, buffering, mutation and identity tests passed.');
