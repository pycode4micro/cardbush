import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { mkdtemp, mkdir, rm, readdir, writeFile, appendFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { FileSessionEventPersistence, SessionStore, InMemoryRuntimeHost, ToolExecutionStore } from '../dist/index.js';
import { sessionSummarySchema, sessionHistoryPageSchema, summarizeSession, finalReplySessionSnapshot } from '@cardbush/bush-protocol';

const turn = (i, content = `question ${i}`) => ({ turnId: `turn-${i}`, turnSequence: i,
  createdAt: new Date(1700000000000 + i * 1000).toISOString(), completedAt: new Date(1700000000500 + i * 1000).toISOString(),
  status: 'completed', reason: 'model_response_completed', usage: {},
  messages: [{ role: 'user', content }, { role: 'assistant', content: `answer ${i}`, toolCalls: [], reasoningContent: 'private reasoning' }].map((message, messageIndex) => ({
    messageId: `message-${i}-${messageIndex}`, turnId: `turn-${i}`, turnSequence: i, messageIndex,
    createdAt: new Date(1700000000000 + i * 1000).toISOString(), message })) });

async function fixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'cardbush-session-reads-'));
  const persistence = new FileSessionEventPersistence({ root });
  const store = new SessionStore({ persistence, ...options });
  t.after(async () => { persistence.close(); assert.equal(dirname(resolve(root)), resolve(tmpdir())); await rm(root, { recursive: true, force: true }); });
  return { root, persistence, store };
}

test('session previews retain the latest assistant text across empty tool output and saved indexes', async t => {
  const f = await fixture(t);
  const toolOnly = turn(2);
  toolOnly.messages[1].message.content = '';
  for (const store of [f.store, new SessionStore()]) {
    store.ensureSession('preview');
    store.commitTurn('preview', turn(1));
    store.commitTurn('preview', toolOnly);
    assert.equal((await store.listSummaries())[0].preview, 'answer 1');
    assert.equal(summarizeSession(store.snapshot('preview')).preview, 'answer 1');
  }
  f.persistence.close();
  const sidecar = join(f.root, (await readdir(f.root)).find(file => file.endsWith('.session-index')));
  const saved = JSON.parse(await readFile(sidecar, 'utf8'));
  saved.index.summary.preview = '';
  saved.checksum = createHash('sha256').update(JSON.stringify(saved.index)).digest('hex');
  await writeFile(sidecar, JSON.stringify(saved));
  const reopened = new FileSessionEventPersistence({root: f.root});
  try {
    const reader = new SessionStore({persistence: reopened});
    assert.equal((await reader.listSummaries())[0].preview, 'answer 1');
  } finally { reopened.close(); }
});

test('Stored source context stays out of memory and durable list indexes, but full reads restore it', async t => {
  const f = await fixture(t), memory = new SessionStore();
  const metadata = { title: 'Archived', temporary: true,
    sourceActiveTurn: { messages: ['private raw context'.repeat(1000)] },
    sourceModelMessages: [{ role: 'user', content: 'private compact context'.repeat(1000) }] };
  for (const store of [memory, f.store]) {
    store.ensureSession('archived', metadata);
    const [summary] = await store.listSummaries();
    assert.equal(summary.metadata.title, metadata.title);
    assert.equal(summary.metadata.sourceActiveTurn, undefined);
    assert.equal(summary.metadata.sourceModelMessages, undefined);
    assert.deepEqual(store.snapshot('archived').metadata, metadata);
  }
  const file = (await readdir(f.root)).find(file => file.endsWith('.session-index'));
  assert.doesNotMatch(await readFile(join(f.root, file), 'utf8'), /private raw context|private compact context/);
  f.persistence.close();
  const reopened = new FileSessionEventPersistence({ root: f.root }); t.after(() => reopened.close());
  assert.equal((await reopened.listSummaries())[0].metadata.sourceActiveTurn, undefined);
  assert.deepEqual(new SessionStore({ persistence: reopened }).snapshot('archived').metadata, metadata);
});

test('100-session lists contain bounded excerpts and never hydrate the SessionStore', async t => {
  const f = await fixture(t), large = 'input '.repeat(1800);
  for (let i = 0; i < 100; i++) f.store.commitTurn(`s-${i}`, turn(1, large));
  let fullReads = 0;
  f.persistence.load = () => { fullReads++; throw Error('List must not read a full session'); };
  const reader = new SessionStore({ persistence: f.persistence });
  const cold = await reader.listSummaries(), warm = await reader.listSummaries();
  assert.deepEqual(cold, warm); assert.equal(cold.length, 100); assert.equal(fullReads, 0);
  assert.ok(JSON.stringify(warm).length < 500_000);
  assert.ok(warm.every(value => sessionSummarySchema.safeParse(value).success && !('turns' in value) && value.firstUserText.length === 4000));
  assert.equal(JSON.stringify(warm).includes('private reasoning'), false);
});

test('turn addresses cover only navigable prompts before the tail, without transporting history', async t => {
  const f = await fixture(t);
  for (const store of [new SessionStore(), f.store]) {
    const sessionId = 'addresses';
    for (let i = 1; i <= 10; i++) {
      const row = turn(i, 'private prompt '.repeat(200));
      const user = row.messages[0];
      if (i === 2) user.message.name = 'turn_guidance';
      if (i === 3) user.message.visibility = 'internal';
      if (i === 4) user.metadata = { runtimeMaintenance: 'context_compaction' };
      if (i === 5) user.metadata = { turnGuidance: true };
      if (i === 6) user.message.name = 'subagent_result';
      store.commitTurn(sessionId, row);
    }
    store.supersedeMessages({ sessionId, messageIds: ['message-7-0'], reason: 'user_edit_regenerate', replacementTurnId: 'turn-8' });
    const request = { sessionId, limit: 2 };
    assert.equal((await store.historyPage(request)).turnIndex, undefined);
    const reader = store === f.store ? new SessionStore({ persistence: f.persistence }) : store;
    const page = await reader.historyPage({ ...request, includeTurnIndex: true });
    assert.deepEqual(page.snapshot.turns.map(row => row.turnSequence), [9, 10]);
    assert.deepEqual(page.turnIndex, [1, 8].map(i => ({ id: `message-${i}-0`, turnId: `turn-${i}`, turnSequence: i })));
    assert.deepEqual(sessionHistoryPageSchema.parse({ ...page, toolExecutions: [], contextCompactions: [] }).turnIndex, page.turnIndex);
    const cursor = { beforeTurnSequence: 2, historyRevision: page.historyRevision };
    const one = await reader.historyPage({ sessionId, cursor, limit: 1, includeTurnIndex: true });
    assert.equal(one.turnIndex, undefined);
    assert.equal(one.snapshot.turns[0].messages[0].messageId, page.turnIndex[0].id);
    assert.equal((await reader.historyPage({ ...request, includeTurnIndex: true, messageProjection: 'final_replies' })).turnIndex, undefined);
  }
});

test('paged history is contiguous across restart and append; a supersession invalidates old cursors', async t => {
  const f = await fixture(t);
  for (let i = 1; i <= 45; i++) f.store.commitTurn('s', turn(i));
  const first = await f.store.historyPage({ sessionId: 's', limit: 20 });
  assert.deepEqual(first.snapshot.turns.map(turn => turn.turnSequence), Array.from({ length: 20 }, (_, i) => 26 + i));
  assert.equal(first.nextCursor.beforeTurnSequence, 26);
  f.store.commitTurn('s', turn(46));
  f.persistence.close();
  const reopened = new FileSessionEventPersistence({ root: f.root }); t.after(() => reopened.close());
  reopened.load = () => { throw Error('Paging must read indexed ranges'); };
  const reader = new SessionStore({ persistence: reopened });
  const second = await reader.historyPage({ sessionId: 's', limit: 20, cursor: first.nextCursor });
  assert.equal(second.summary.turnCount, 46);
  assert.deepEqual(second.snapshot.turns.map(turn => turn.turnSequence), Array.from({ length: 20 }, (_, i) => 6 + i));
  assert.equal(second.beforeCreatedAt, turn(26).createdAt, 'journal entries between turns belong to exactly one page');
  const third = await reader.historyPage({ sessionId: 's', limit: 20, cursor: second.nextCursor });
  assert.deepEqual(third.snapshot.turns.map(turn => turn.turnSequence), [1,2,3,4,5]); assert.equal(third.nextCursor, null);
  f.store.supersedeMessages({ sessionId: 's', messageIds: ['message-1-0'], reason: 'user_edit_regenerate', replacementTurnId: 'turn-47' });
  await assert.rejects(reader.historyPage({ sessionId: 's', limit: 20, cursor: first.nextCursor }), { code: 'session_history_changed' });
  const summary = (await reader.listSummaries())[0];
  assert.deepEqual(summary, summarizeSession(f.store.snapshot('s')));
  assert.equal(summary.firstUserText, 'question 2');
});

test('derived index corruption rebuilds; truncated tails and aborts never change the source', async t => {
  const f = await fixture(t); f.store.commitTurn('s', turn(1));
  await f.store.listSummaries(); f.persistence.close();
  const file = (await readdir(f.root)).find(file => file.endsWith('.jsonl')), path = join(f.root, file);
  await writeFile(path + '.session-index', '{broken index'); await appendFile(path, '{unfinished');
  const original = await readFile(path);
  const reopened = new FileSessionEventPersistence({ root: f.root }); t.after(() => reopened.close());
  assert.equal((await reopened.listSummaries())[0].turnCount, 1);
  assert.deepEqual(await readFile(path), original);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(reopened.historyPage({ sessionId: 's', limit: 20 }, controller.signal), { name: 'AbortError' });
  assert.equal(reopened.remove('s'), true);
  assert.equal(await reopened.historyPage({ sessionId: 's', limit: 20 }), undefined);
  assert.deepEqual(await readdir(f.root), []);
});

test('idle session cache evicts by count and bytes while protecting active work', async t => {
  const f = await fixture(t, { idleCacheLimit: 2, idleCacheBytes: 10_000 });
  f.store.commitTurn('active', turn(1)); f.store.protect('active', true);
  for (let i = 0; i < 8; i++) f.store.commitTurn(`s${i}`, turn(1));
  const load = f.persistence.load.bind(f.persistence), reads = [];
  f.persistence.load = id => { reads.push(id); return load(id); };
  f.store.snapshot('active'); assert.deepEqual(reads, []);
  assert.equal(f.store.snapshot('s0').turns.length, 1); assert.deepEqual(reads, ['s0']);
  f.store.commitTurn('huge', turn(1, 'x'.repeat(20_000))); reads.length = 0;
  assert.equal(f.store.snapshot('huge').turns[0].messages[0].message.content.length, 20_000);
  assert.deepEqual(reads, ['huge']);
  const volatile = new SessionStore({ idleCacheLimit: 0, idleCacheBytes: 0 });
  volatile.commitTurn('s', turn(1)); assert.equal(volatile.snapshot('s').turns.length, 1);
});

test('an unavailable derived cache never prevents reading canonical session history', async t => {
  const f = await fixture(t); f.store.commitTurn('s', turn(1));
  const file = (await readdir(f.root)).find(file => file.endsWith('.jsonl')), path = join(f.root, file);
  const original = await readFile(path);
  // A directory at the cache path makes both cache reads and replacement fail on Windows and Unix.
  await mkdir(path + '.session-index');
  assert.equal((await f.store.listSummaries())[0].turnCount, 1);
  assert.equal((await f.store.historyPage({ sessionId: 's', limit: 20 })).snapshot.turns[0].turnId, 'turn-1');
  assert.deepEqual(await readFile(path), original);
  assert.equal((await readdir(f.root)).some(file => file.endsWith('.tmp')), false);
  assert.equal(f.persistence.remove('s'), true);
  assert.equal(await f.store.historyPage({ sessionId: 's', limit: 20 }), undefined);
});

test('history command batches only selected tool summaries and omits model-only bodies', async t => {
  const sessions = new SessionStore(), executions = new ToolExecutionStore();
  for (let i = 1; i <= 3; i++) {
    sessions.commitTurn('s', turn(i));
    executions.record({ protocol: 'bush.tool_call.v1', id: `call-${i}`, name: 'read_file', argumentsText: '{}' },
      { requestId: 'r', sessionId: 's', turnId: `turn-${i}`, round: 1, ordinal: 0 }, { kind: 'returned', result: { text: 'file data' } });
  }
  const host = new InMemoryRuntimeHost({ sessionStore: sessions, toolExecutionStore: executions });
  t.after(() => host.sendCommand({ kind: 'runtime.shutdown', payload: {} }));
  const page = sessionHistoryPageSchema.parse(await host.sendCommand({ kind: 'runtime.get_session_history', payload: { sessionId: 's', limit: 1, includeTurnIndex: true } }));
  assert.deepEqual(page.turnIndex.map(mark => mark.id), ['message-1-0', 'message-2-0']);
  const preview = sessionHistoryPageSchema.parse(await host.sendCommand({ kind: 'runtime.get_session_history', payload: {
    sessionId: 's', limit: 1, messageProjection: 'final_replies',
    cursor: { beforeTurnSequence: page.turnIndex[0].turnSequence + 1, historyRevision: page.historyRevision } } }));
  assert.deepEqual(preview.snapshot.turns[0].messages.map(entry => entry.message.content), ['question 1', 'answer 1']);
  assert.equal(preview.snapshot.turns[0].messages[0].messageId, page.turnIndex[0].id);
  assert.deepEqual(preview.toolExecutions, []);
  assert.equal(preview.turnIndex, undefined);
  assert.equal(page.snapshot.turns.length, 1); assert.equal(page.snapshot.turns[0].turnId, 'turn-3');
  assert.equal(page.toolExecutions.length, 1); assert.equal(page.toolExecutions[0].turnId, 'turn-3');
  assert.equal(JSON.stringify(page).includes('private reasoning'), false);
  const replies = sessionHistoryPageSchema.parse(await host.sendCommand({ kind: 'runtime.get_session_history', payload: {
    sessionId: 's', limit: 1, messageProjection: 'final_replies' } }));
  assert.deepEqual(replies.toolExecutions, []); assert.deepEqual(replies.contextCompactions, []);
  assert.equal(replies.nextCursor.beforeTurnSequence, 3);
  assert.deepEqual(replies.snapshot.turns[0].messages.map(entry => entry.message.content), ['question 3', 'answer 3']);
});

test('final reply projection preserves failed and stopped turns without leaking tool work or hidden inputs', () => {
  const base = turn(1), messages = [
    { message: { role: 'user', content: 'User question' } },
    { message: { role: 'user', visibility: 'internal', content: 'INTERNAL_CONTEXT' } },
    { message: { role: 'assistant', content: 'PROGRESS_TEXT', toolCalls: [{ id: 'c', name: 'read_file', argumentsText: 'TOOL_ARGUMENTS' }] } },
    { message: { role: 'tool', toolCallId: 'c', content: 'TOOL_RESULT' } },
    { message: { role: 'assistant', content: 'Final answer', toolCalls: [], reasoningContent: 'PRIVATE_REASONING', providerReplay: { data: 'PRIVATE_REPLAY' } } },
    { metadata: { runtimeMaintenance: 'context_compaction' }, message: { role: 'assistant', content: 'COMPACTION_TEXT', toolCalls: [] } },
  ].map((entry, i) => ({ ...base.messages[0], ...entry, messageId: 'm' + i, messageIndex: i }));
  const snapshot = { protocol: 'bush.session_snapshot.v1', sessionId: 's', revision: 1,
    createdAt: base.createdAt, updatedAt: base.completedAt, supersededMessageIds: [], turns: [{ ...base, messages, contextSummary: 'SUMMARY_TEXT' }] };
  const projected = finalReplySessionSnapshot(snapshot);
  assert.deepEqual(projected.turns[0].messages.map(entry => entry.message.content), ['User question', 'Final answer']);
  assert.doesNotMatch(JSON.stringify(projected), /INTERNAL_|PROGRESS_|TOOL_|PRIVATE_|COMPACTION_|SUMMARY_/);
  assert.equal(snapshot.turns[0].messages.length, 6, 'the append-only source stays intact');
  for (const status of ['failed', 'stopped', 'awaiting_user_action']) {
    const incomplete = finalReplySessionSnapshot({ ...snapshot, turns: [{ ...base, status, messages: messages.slice(0, 4) }] });
    assert.equal(incomplete.turns[0].status, status);
    assert.deepEqual(incomplete.turns[0].messages.map(entry => entry.message.content), ['User question']);
  }
  assert.deepEqual(finalReplySessionSnapshot({ ...snapshot, supersededMessageIds: ['m4'] }).turns[0].messages.map(entry => entry.message.content), ['User question']);
});
