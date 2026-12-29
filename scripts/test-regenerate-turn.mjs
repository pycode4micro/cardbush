import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { readUserPrompt, promptContextMetadata } from '@cardbush/bush-protocol';
import { uiText } from '@cardbush/platform/i18n';
import { renderPromptTemplate } from '@cardbush/platform/prompts';
import { CacheChainTracker, InMemoryRuntimeHost, SessionStore, assembleContext } from '../packages/bush-runtime/dist/index.js';
import { loadChatTranscript, transcriptDirectory, transcriptModules } from './helpers/load-chat-transcript.mjs';
import path from 'node:path';

const transcript = await loadChatTranscript({
  source: [...transcriptModules.map(name => path.join(transcriptDirectory, name + '.ts')),
    path.resolve('src/backend/runtimeSessionMessageProjection.ts'), path.resolve('src/features/chatMessages/messageRenderProjection.ts')]
    .map(file => 'export * from ' + JSON.stringify(file) + ';').join('\n'),
  globals: { structuredClone, Intl, TextEncoder, TextDecoder, AbortController, performance },
});
const plain = value => JSON.parse(JSON.stringify(value));
const now = '2026-09-11T00:00:00.000Z';
const user = (id, turnId, content, extra = {}) => ({
  id, turnId, role: 'user', content, conversationId: 's', createdAt: now, ...extra,
});
const assistant = (id, turnId, extra = {}) => ({
  id, turnId, role: 'assistant', content: 'answer', conversationId: 's', createdAt: now, ...extra,
});
const first = user('message_first', 'first', 'first request');
const firstAnswer = assistant('msg_first', 'first');
const latest = user('user-pending', 'latest', 'latest request');
const latestAnswer = assistant('msg_latest', 'latest');
const find = transcript.findUserMessageForAssistantRegenerate;

assert.equal(find(latestAnswer, [first, firstAnswer, latest, latestAnswer]), undefined,
  'A latest user row with a temporary ID must trigger a history read, never select the first Turn');
const savedLatest = { ...latest, id: 'message_latest' };
assert.equal(find(latestAnswer, [first, firstAnswer, savedLatest, latestAnswer]), savedLatest);
assert.equal(find(assistant('unknown', 'missing'), [first, firstAnswer]), undefined);
assert.equal(find(assistant('unknown', ''), [first, firstAnswer]), undefined);
assert.equal(find(latestAnswer, [first, firstAnswer, latestAnswer]), undefined);
const guidance = user('message_guidance', 'latest', 'later guidance');
assert.equal(find(latestAnswer, [savedLatest, latestAnswer, guidance]), savedLatest,
  'Retrying an earlier assistant segment cannot select guidance submitted after it');
assert.equal(find(assistant('after-guidance', 'latest'), [savedLatest, latest, assistant('after-guidance', 'latest')]), undefined,
  'An unpersisted guidance row cannot be skipped in favor of an earlier input in the same Turn');
assert.equal(find(latestAnswer, [{ ...savedLatest, metadata: { __bush_superseded: true } }, latestAnswer]), undefined);
assert.equal(find(latestAnswer, [{ ...savedLatest, conversationId: 'other' }, latestAnswer]), undefined);
assert.equal(find(assistant('unlocated', 'latest'), [savedLatest, guidance]), undefined,
  'An unlocated assistant with multiple possible inputs must not guess');

function evaluate(source, bindings) {
  const context = vm.createContext({ crypto: globalThis.crypto, AbortController, ...bindings });
  vm.runInContext(ts.transpileModule(source, { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None,
  } }).outputText, context);
  return context.run;
}
const apiSource = ts.createSourceFile('api.ts', readFileSync('src/backend/api.ts', 'utf8'), 99, true);
const editSource = apiSource.statements.find(s => ts.isFunctionDeclaration(s) && s.name?.text === 'editMessage')
  .getText(apiSource).replace('export async function', 'async function');
const hookSource = ts.createSourceFile('hook.ts', readFileSync('src/hooks/useCardbushChat.ts', 'utf8'), 99, true);
const hook = hookSource.statements.find(s => ts.isFunctionDeclaration(s) && s.name?.text === 'useCardbushChat');
const retrySource = hook.body.statements.find(s => ts.isVariableStatement(s) &&
  s.declarationList.declarations.some(d => d.name.getText(hookSource) === 'regenerateAssistantMessage')).getText(hookSource);

function fixture() {
  const journal = [];
  const persistence = { load: () => structuredClone(journal), append: event => journal.push(structuredClone(event)) };
  const store = new SessionStore({ persistence, now: () => now });
  for (let n = 1; n <= 3; n++) {
    const messages = [
      { role: 'user', visibility: 'internal', name: 'runtime_context', content: `context ${n}` },
      { role: 'user', content: `request ${n}` },
      { role: 'assistant', content: `answer ${n}`, toolCalls: [] },
    ];
    store.commitTurn('s', {
      turnId: `turn_${n}`, turnSequence: n, createdAt: now, completedAt: now,
      status: 'completed', reason: 'done', usage: {},
      messages: messages.map((message, i) => ({
        messageId: `message_${n}_${i}`, turnId: `turn_${n}`, turnSequence: n,
        messageIndex: i, createdAt: now, message,
      })),
    });
  }
  const visible = store.snapshot('s').turns.flatMap(turn => turn.messages
    .filter(m => m.message.visibility !== 'internal').map(m => ({
      id: m.messageId, messageId: m.messageId, role: m.message.role, content: m.message.content,
      conversationId: 's', turnId: m.turnId, turnSequence: m.turnSequence,
      messageIndex: m.messageIndex, createdAt: now,
    })));
  const requests = [];
  const host = new InMemoryRuntimeHost({ sessionStore: store, provider: { async *stream(request) {
    requests.push(request);
    yield { protocol: 'bush.model_event.v1', requestId: request.requestId, sequence: 0, createdAt: now,
      kind: 'text_delta', delta: 'replacement answer' };
    yield { protocol: 'bush.model_event.v1', requestId: request.requestId, sequence: 1, createdAt: now,
      kind: 'response_completed', finishReason: 'stop' };
  } } });
  let dispatched;
  const edit = evaluate(`${editSource}\nglobalThis.run = editMessage;`, {
    uiText, readUserPrompt,
    isInternalRuntimeMessage: m => m.message.visibility === 'internal',
    conversationRuntime: () => ({
      client: { getSession: async () => store.snapshot('s') }, dispose() {},
    }),
    streamRuntimeChat: async (request, options) => {
      dispatched = { request, options };
      return host.runSessionTurn({
        protocol: 'bush.session_turn_request.v1', requestId: 'retry', sessionId: 's',
        turnId: options.turnId, model: 'test', tools: [], metadata: {},
        prefixMessages: [{ role: 'system', content: 'fixed prefix' }],
        inputMessages: [{ messageId: 'message_replacement', createdAt: now,
          message: { role: 'user', content: request.userInput } }],
        supersession: options.supersession,
      });
    },
  });
  return { host, store, persistence, visible, requests, edit, get dispatched() { return dispatched; } };
}

async function runRetry(f, { load = async () => f.visible, stale = false, busyAfterRead = false } = {}) {
  const current = f.visible.map(m => m.role === 'user' && m.turnId !== 'turn_1'
    ? { ...m, id: `user-optimistic-${m.turnId}`, messageId: undefined }
    : m);
  // A completed assistant still carries its old status/timing/identity. The
  // new streaming placeholder must not inherit any of those routing facts.
  const selected = { ...current.at(-1), status: current.at(-1).status ?? 'completed',
    metadata: { ...current.at(-1).metadata, cardbush_turn_completed_at: now, segment_complete: true } };
  current[current.length - 1] = selected;
  let reads = 0;
  let error;
  let optimistic;
  const no = () => {};
  const conversation = { id: 's', title: 'test' };
  const callback = evaluate(`${retrySource}\nglobalThis.run = regenerateAssistantMessage;`, {
    ...transcript, useCallback: callback => callback, backend: {}, streamChat: f.stream,
    uiText, readUserPrompt, promptContextMetadata,
    activeConversationId: 's', activeConversation: conversation, conversations: [conversation],
    activeMessages: current, messagesByConversation: { s: current },
    selectedModel: 'test', managedModelConfigs: [], requestContext: {}, skills: [],
    languageRef: { current: 'zh' }, referencePlanMode: 'off', permissionMode: 'ask_for_approval',
    subagentPermissionRouting: 'parent', reasoningLevel: 'medium',
    localize: (_, english) => english, setError: value => { error = value; }, errorMessage: e => e.message,
    isSessionSending: () => busyAfterRead && reads > 0,
    beginHistoryRead: () => ({}), isHistoryReadCurrent: () => !stale, applyHistoryRead: no,
    fetchMessages: async (id, options) => {
      assert.equal(id, 's'); assert.equal(options.includeSuperseded, false);
      reads++; return load();
    },
    selectedModelName: () => 'test', modelConfigFor: no,
    conversationProjectRequestDir: no, conversationWorkspaceRoot: no, teamModeContextPrompt: no,
    teamIdFromMessage: no, normalizeDisabledToolNames: () => [],
    streamAttachmentsFromChatAttachments: () => ({}), sendMessage: no,
    editMessage: f.edit,
    runControlAssistantStream: async input => {
      optimistic = input;
      await input.stream(new AbortController(), {});
    },
  });
  await callback(selected);
  return { reads, error, optimistic };
}

const f = fixture();
const before = f.store.snapshot('s');
const result = await runRetry(f);
assert.equal(result.error, undefined);
assert.equal(result.reads, 1);
assert.equal(f.dispatched.request.expectedTurnId, 'turn_3');
assert.equal(f.dispatched.request.userInput, 'request 3');
assert.deepEqual(plain(f.dispatched.options.supersession.messageIds),
  before.turns[2].messages.map(m => m.messageId), 'Only the selected last Turn is superseded');
assert.deepEqual(plain(result.optimistic.initialMessages.slice(0, 4).map(m => m.id)),
  f.visible.slice(0, 4).map(m => m.id), 'Refreshing durable IDs retains both preceding exchanges');
assert.deepEqual(plain(result.optimistic.initialMessages.filter(m => m.role === 'user').map(m => m.content)),
  ['request 1', 'request 2', 'request 3'], 'The replayed user input appears exactly once');
for (const placeholder of result.optimistic.initialMessages.slice(-2)) {
  for (const key of ['turnId', 'messageId', 'messageIndex', 'turnSequence', 'metadata', 'status']) {
    assert.equal(placeholder[key], undefined, `Replacement placeholders cannot inherit ${key}`);
  }
}
assert.equal(f.requests.length, 1, 'One regeneration starts one model request, not every Session Turn');
assert.deepEqual(f.requests[0].messages.map(m => m.content), [
  'fixed prefix', 'context 1', 'request 1', 'answer 1', 'context 2', 'request 2', 'answer 2', 'request 3',
]);
const after = f.store.snapshot('s');
assert.deepEqual(after.turns.slice(0, 3), before.turns, 'Original journal facts remain immutable');
assert.deepEqual(assembleContext({ session: after }).messages.map(m => m.content), [
  'context 1', 'request 1', 'answer 1', 'context 2', 'request 2', 'answer 2', 'request 3', 'replacement answer',
]);
assert.deepEqual(new SessionStore({ persistence: f.persistence }).snapshot('s'), after,
  'Restarting from the journal retains the same history and regeneration boundary');

for (const options of [
  { load: async () => [] },
  { load: async () => { throw new Error('history unavailable'); } },
  { stale: true },
  { busyAfterRead: true },
]) {
  const failed = fixture();
  const original = failed.store.snapshot('s');
  await runRetry(failed, options);
  assert.equal(failed.requests.length, 0);
  assert.deepEqual(failed.store.snapshot('s'), original);
}
for (const [messageId, expectedTurnId] of [
  ['message_1_1', 'turn_3'], ['message_3_2', 'turn_3'], ['message_3_0', 'turn_3'],
  ['unknown', 'turn_3'], ['message_3_1', ''],
]) {
  const rejected = fixture();
  const original = rejected.store.snapshot('s');
  await assert.rejects(rejected.edit({ sessionId: 's', messageId, expectedTurnId, content: 'retry' }));
  assert.equal(rejected.requests.length, 0, 'Invalid targets must never reach the provider');
  assert.deepEqual(rejected.store.snapshot('s'), original);
}
// Exercise the desktop preparation function with isolated configuration and a
// deterministic product envelope. No filesystem, live session or provider access.
const runtimeSource = ts.createSourceFile('runtimeChat.ts', readFileSync('src/backend/runtimeChat.ts', 'utf8'), 99, true);
const prepareSource = runtimeSource.statements.find(s => ts.isFunctionDeclaration(s) && s.name?.text === 'prepareRuntimeAgentRequest')
  .getText(runtimeSource).replace('export async function', 'async function');
const prepare = evaluate(prepareSource + '\nglobalThis.run = prepareRuntimeAgentRequest;', {
  window: {}, uiText, renderPromptTemplate, selectedTeamReference: () => undefined, realtimeConversationRecord: () => '',
  resolveProductModel: model => ({ model, maxContextTokens: 32768, maxOutputTokens: 2048 }),
  readProductSubagentConfig: () => ({ model: { mode: 'inherit' } }), readFilesystemLocations: () => [],
  positiveInteger: n => n, optionalString: value => value, prepareRuntimePluginTurn: () => {},
  selectRuntimeToolDefinitions: () => [], readAgentInstructions: () => [], readIndividuation: () => ({}),
  resolveConversationStyle: () => '', resolveModelReasoningEffort: () => undefined,
  createProductAgentTurnRequest: input => ({
    protocol: 'bush.session_turn_request.v1', requestId: input.requestId, sessionId: input.sessionId,
    turnId: input.turnId, model: input.model, tools: input.tools, metadata: {},
    prefixMessages: [{ role: 'system', content: 'fixed prefix' }],
    inputMessages: [{ messageId: input.messageId, createdAt: now, message: { role: 'user', content: input.userText } }],
  }),
});
const continuation = fixture();
const sealed = assistant('segment', 'guided', { metadata: { segment_boundary: 'turn_guidance' } });
const liveInput = { s: [sealed, user('guidance-1', 'guided', 'correction', { metadata: { turn_guidance: true } })] };
const terminal = { turnId: 'guided', status: 'failed', stopped: false, stopReason: 'context_compaction_failed', completedAt: now };
const liveFailed = transcript.applyTurnTerminalSnapshot(liveInput, 's', sealed.id, terminal);
const repeated = transcript.applyTurnTerminalSnapshot(liveFailed, 's', sealed.id, terminal);
assert.deepEqual(plain(repeated.s.map(item => item.id)), ['segment', 'guidance-1', 'assistant-terminal-guided']);
assert.equal(repeated.s.at(-1).status, 'failed');
const failure = {
  turnId: 'turn_4', turnSequence: 4, createdAt: now, completedAt: now, status: 'failed',
  reason: 'context_compaction_failed', usage: {},
  messages: [
    { role: 'user', content: 'original task' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'done', name: 'write_file', argumentsText: '{}' }] },
    { role: 'tool', content: 'already written', toolCallId: 'done' },
    { role: 'user', name: 'turn_guidance', content: 'first correction' },
    { role: 'user', name: 'turn_guidance', content: 'later correction' },
    { role: 'assistant', content: 'progress', toolCalls: [] },
  ].map((message, i) => ({
    messageId: message.name ? 'guidance-' + i : 'message_4_' + i, turnId: 'turn_4', turnSequence: 4,
    messageIndex: i, createdAt: now, message,
  })),
};
const display = turn => transcript.stabilizeAssistantTranscriptRows(transcript.projectRenderableChatMessages(
  transcript.normalizeChatMessagesForDisplay(transcript.projectRuntimeTurnMessages(turn, 's'))));
for (const messages of [failure.messages, failure.messages.slice(0, -1), failure.messages.slice(0, 1)]) {
  const rows = display({ ...failure, messages });
  const failures = rows.filter(row => row.status === 'failed' && !transcript.isGuidanceSealedAssistantSegment(row));
  assert.equal(failures.length, 1);
  assert.equal(failures[0], rows.at(-1));
  assert.equal(transcript.failedTurnRetry(failures[0], rows).original.content, 'original task');
  const next = transcript.stabilizeAssistantTranscriptRows([...rows, user('message_next', 'next', 'new input')]);
  assert.equal(next.at(-2).metadata.historical_failure, true);
  assert.equal(transcript.failedTurnRetry(failures[0], next), undefined);
  assert.equal(transcript.failedTurnRetry({ ...failures[0], conversationId: 'elsewhere' }, rows), undefined);
}
continuation.store.commitTurn('s', failure);
const failedSnapshot = continuation.store.snapshot('s');
const client = { getSession: async () => continuation.store.snapshot('s'), getToolCatalogDetails: async () => [] };
const prepareRetry = request => prepare(request, { client }, { journalEntries: [] });
continuation.visible = Array.from(transcript.projectRuntimeTurnMessages(failure, 's'));
let retryRequest;
continuation.stream = async request => {
  assert.equal(request.retryFailedTurnId, failure.turnId);
  assert.equal(request.userInput, '');
  await assert.rejects(prepareRetry({ ...request, userInput: 'unrelated text' }));
  await assert.rejects(prepareRetry({ ...request, retryFailedTurnId: 'turn_3' }));
  const { runtimeRequest } = await prepareRetry(request);
  retryRequest = plain(runtimeRequest);
  assert.equal(retryRequest.supersession, undefined);
  assert.equal(retryRequest.inputMessages[0].message.visibility, 'internal');
  const race = await Promise.allSettled([retryRequest, { ...retryRequest, turnId: 'duplicate' }]
    .map(input => continuation.host.runSessionTurn(input)));
  assert.equal(race.filter(r => r.status === 'fulfilled').length, 1);
};
const retried = await runRetry(continuation);
assert.equal(retried.error, undefined);
assert.equal(retried.reads, 0);
assert.equal(retried.optimistic.initialMessages.length, failure.messages.length + 1);
const projectRows = (source, activeTurnId = '') => {
  const normalized = transcript.normalizeChatMessagesForDisplay(source);
  const visible = transcript.normalizeActiveTurnTranscriptForDisplay(normalized, activeTurnId);
  return transcript.stabilizeAssistantTranscriptRows(transcript.projectRenderableChatMessages(visible), source);
};
const preview = projectRows(retried.optimistic.initialMessages);
assert.equal(preview.at(-2).metadata.retried_failure, true);
assert.equal(preview.at(-2).content, 'progress');
assert.equal(projectRows(retried.optimistic.rollbackMessages).at(-1).metadata.retried_failure, undefined);

// A provider rejection may leave no assistant output, only a synthetic failed row.
const rejectedTurn = { ...failure, reason: 'AccountOverdueError', messages: failure.messages.slice(0, 1) };
const failedRows = transcript.projectRuntimeTurnMessages(rejectedTurn, 's');
const original = { ...failedRows[0], attachments: [{ id: 'original-file', name: 'input.md', path: 'input.md' }] };
const emptyFailure = failedRows.at(-1);
const beforeRetry = [original, emptyFailure];
const liveRetry = await runRetry({ visible: beforeRetry, stream: async () => {} });
const pending = liveRetry.optimistic.initialMessages.at(-1);
const optimistic = projectRows(liveRetry.optimistic.initialMessages);
assert.deepEqual(plain(optimistic.map(row => row.id)), [liveRetry.optimistic.rollbackMessages[0].id, pending.id]);
assert.deepEqual(plain(optimistic[0].attachments), original.attachments);
assert.equal(projectRows(liveRetry.optimistic.rollbackMessages).at(-1).status, 'failed');
const started = transcript.applyAssistantStreamRoute(pending, { messageId: 'first-retry', turnId: 'retry', assistantSegmentIndex: 1 });
const receipt = { id: 'previous-output', name: 'view_image', state: 'completed', artifacts: [{ path: 'frame.png' }] };
for (const progress of [
  { toolExecutions: [receipt] },
  { loopHistory: [assistant('earlier-tool', failure.turnId, { content: '', toolExecutions: [receipt] })] },
  { attachments: [{ name: 'frame.png', path: 'frame.png' }] },
]) {
  const previous = { ...emptyFailure, ...progress };
  const rows = projectRows([original, previous, started]);
  assert.equal(rows[1].metadata.retried_failure, true);
  for (const [key, value] of Object.entries(progress)) assert.deepEqual(plain(rows[1][key]), value);
  assert.equal(previous.metadata.retried_failure, undefined);
}
const active = [...beforeRetry, { ...started, content: 'starting' }, assistant('second-retry', 'retry', { content: 'continuing' })];
assert.equal(projectRows(active, 'retry').some(row => row.id === emptyFailure.id), false,
  'grouping the first live segment into history must not bring back the old notice');
for (const unrelated of [
  { ...started, conversationId: 'other' },
  { ...started, metadata: { __bush_superseded: true } },
  { ...started, retryOf: { turnId: 'other' } },
  { ...started, retryOf: { turnSequence: 3 } },
  { ...started, retryOf: undefined, content: 'failed_turn_retry' },
]) {
  assert.ok(projectRows([...beforeRetry, unrelated]).some(row => row.id === emptyFailure.id));
}
assert.equal(emptyFailure.metadata.retried_failure, undefined);
assert.equal(continuation.requests.length, 1);
const resumed = continuation.requests[0];
assert.equal(resumed.retryFailedTurnId, undefined);
assert.equal(resumed.messages.filter(m => m.content === 'original task').length, 1);
assert.equal(resumed.messages.filter(m => m.toolCallId === 'done').length, 1);
assert.deepEqual(resumed.messages.filter(m => m.name === 'turn_guidance').map(m => m.content), ['first correction', 'later correction']);
assert.equal(resumed.messages.filter(m => m.name === 'failed_turn_retry').length, 1);
const tracker = new CacheChainTracker();
const baseline = assembleContext({ session: failedSnapshot, prefix: retryRequest.prefixMessages });
tracker.observe({ ...resumed, messages: baseline.messages });
const comparison = tracker.observe(resumed);
assert.equal(comparison.frozenPrefixBreak, false);
assert.equal(comparison.sharedPrefixMessages, baseline.messages.length);
assert.equal(comparison.appendedMessages, 1);
const resumedSnapshot = continuation.store.snapshot('s');
assert.deepEqual(resumedSnapshot.turns.slice(0, -1), failedSnapshot.turns);
assert.deepEqual(resumedSnapshot.supersededMessageIds, []);
assert.ok(!transcript.projectRuntimeTurnMessages(resumedSnapshot.turns.at(-1), 's').some(m => m.role === 'user'));
const replay = turn => transcript.projectRuntimeTurnMessages(turn, 's');
const persisted = resumedSnapshot.turns.at(-1);
const replayed = projectRows([...replay(failure), ...replay(persisted)]);
assert.equal(replayed.find(row => row.content === 'progress').metadata.retried_failure, true);
assert.deepEqual(plain(replayed.filter(row => row.role === 'user').map(row => row.content)),
  ['original task', 'first correction', 'later correction']);
const afterReload = projectRows([...beforeRetry, ...replay(persisted)]);
assert.equal(afterReload.some(row => row.turnId === failure.turnId && row.role === 'assistant'), false);
assert.deepEqual(plain(afterReload[0].attachments), original.attachments);
const marker = persisted.messages.find(entry => entry.message.name === 'failed_turn_retry');
const publicInput = replay({ ...persisted, messages: [{ ...marker, message: { ...marker.message, visibility: undefined } },
  ...persisted.messages.filter(entry => entry.message.role === 'assistant')] });
assert.ok(projectRows([...beforeRetry, ...publicInput]).some(row => row.id === emptyFailure.id),
  'a visible user message must never be interpreted as a retry');
const secondRejection = replay({ ...persisted, status: 'failed', reason: 'failed-again', messages: [marker] });
const twice = projectRows([...beforeRetry, ...secondRejection]);
assert.equal(twice.length, 2);
assert.equal(twice.at(-1).metadata.stop_reason, 'failed-again');
assert.equal(transcript.failedTurnRetry(twice.at(-1), twice).turnId, persisted.turnId);
const third = replay({ ...persisted, turnId: 'third', turnSequence: 6,
  messages: persisted.messages.map(entry => ({ ...entry, turnId: 'third', turnSequence: 6 })) });
assert.equal(projectRows([...beforeRetry, ...secondRejection, ...third]).some(row => row.status === 'failed'), false);
await assert.rejects(continuation.host.runSessionTurn({ ...retryRequest, turnId: 'late-duplicate' }));
assert.equal(continuation.requests.length, 1);
console.log('Regeneration and failed-turn continuation passed: exact Turn, guidance, one failure, one request, unchanged receipts, cache prefix, duplicate and stale retry guards.');
