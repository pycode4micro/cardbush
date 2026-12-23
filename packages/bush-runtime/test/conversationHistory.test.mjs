import assert from 'node:assert/strict';
import test from 'node:test';
import { CacheChainTracker, RuntimeEnvironment, SessionStore, ToolRegistry } from '../dist/index.js';
import { registerBuiltinToolDisclosure, synchronizeBuiltinSchemas } from '../dist/builtinToolDisclosure.js';
import { builtinEntryPoints, modelToolDefinitions } from '../dist/mcpToolDiscovery.js';
import { assembleContextProjection } from '../dist/contextAssembler.js';
import { checkpointHistoryLocators, conversationHistoryLocator, readConversationHistory, registerConversationHistoryTool } from '../dist/conversationHistory.js';
import { selectContextCompactionScope } from '../dist/contextCompactionScope.js';
import { ContextCompactionTransaction } from '../dist/contextCompactionTransaction.js';
import { stripToolDisplayTitle } from '../dist/toolDisplay.js';

const now = '2026-10-23T12:00:00Z';
const user = content => ({ role: 'user', content });
const assistant = content => ({ role: 'assistant', content, toolCalls: [] });
function seed(store, id, sequence, messages) {
  store.commitTurn('s', { turnId: id, turnSequence: sequence, createdAt: now, completedAt: now,
    status: 'completed', reason: 'fixture', usage: {}, messages: messages.map((message, i) => ({
      messageId: `${id}-${i}`, turnId: id, turnSequence: sequence, messageIndex: i, createdAt: now, message })) });
}
const read = (session, locator, args = {}) => readConversationHistory(session, { locator, offset: 0, maxChars: 50000, ...args });

test('history locators read immutable originals in bounded revision-checked pages and survive forks', () => {
  const store = new SessionStore();
  seed(store, 'first', 1, [user('Original scope. '.repeat(100)), { ...assistant('Visible result.'), reasoningContent: 'PRIVATE_REASONING',
    providerReplay: { format: 'opaque', model: 'fixture', messageHash: '0'.repeat(64), data: { secret: 'PRIVATE_REPLAY' } } }]);
  seed(store, 'last', 2, [user('Correction: cancel publication.')]);
  store.summarizeTurns({ sessionId: 's', expectedRevision: store.snapshot('s').revision,
    summaries: [{ turnId: 'first', summary: 'Compressed, original details available.' }] });
  const session = store.snapshot('s'), locator = conversationHistoryLocator('first', 'last');
  const whole = read(session, locator);
  assert.match(whole.text, /Original scope/); assert.match(whole.text, /cancel publication/);
  assert.doesNotMatch(whole.text, /PRIVATE_|reasoningContent|providerReplay/);
  let offset = 0, joined = '';
  do { const page = read(session, locator, { offset, maxChars: 500, revision: whole.revision });
    assert.ok(page.text.length <= 500); joined += page.text; offset = page.next_offset;
  } while (offset !== null);
  assert.equal(joined, whole.text);
  store.ensureSession('fork');
  assert.equal(read(store.fork('s', 'fork'), locator).text, whole.text);
  assert.throws(() => read(session, locator, { revision: session.revision + 1 }), /changed/);
  assert.throws(() => read(session, conversationHistoryLocator('other-session')), /unavailable/);
  assert.throws(() => read(session, 'file:///C:/private'), /exact/);
  assert.equal(read(session, locator, { offset: whole.total_chars + 1 }).next_offset, null);
});

test('history pages count visible records only, retaining guidance and tool evidence in journal order', () => {
  const store = new SessionStore();
  seed(store, 's1', 1, [
    { ...user('hidden'.repeat(4000)), visibility: 'internal', name: 'runtime_environment' },
    user('First question'), { ...user('hidden runtime'), name: 'runtime_context' },
    { role: 'developer', content: 'hidden instructions' },
    { ...assistant(''), toolCalls: [{ id: 'id', name: 'read_file', argumentsText: '{}' }] },
    { role: 'tool', toolCallId: 'id', content: 'Visible receipt' },
    { ...user('Correction\n\nhidden guidance policy'), name: 'turn_guidance' }, assistant('hidden maintenance'), assistant('Final answer'),
  ]);
  const session = structuredClone(store.snapshot('s'));
  session.turns[0].messages[6].metadata = { composerReferenceContent: 'Correction' };
  session.turns[0].messages[7].metadata = { runtimeMaintenance: 'context_compaction' };
  const locator = conversationHistoryLocator('s1');
  const before = structuredClone(session);
  const whole = read(session, locator);
  assert.doesNotMatch(whole.text, /hidden/);
  const guidance = whole.text.trim().split('\n').map(JSON.parse).find(row => row.message.name === 'turn_guidance');
  assert.equal(guidance.message.content, 'Correction');
  assert.equal(guidance.recorded_at, now);
  assert.match(whole.note, /Z denotes UTC/);
  assert.deepEqual(whole.text.trim().split('\n').map(line => JSON.parse(line).message.content),
    ['First question', '', 'Visible receipt', 'Correction', 'Final answer']);
  const first = read(session, locator, { maxChars: 500 });
  assert.equal(first.next_offset, 500);
  assert.equal(first.text + read(session, locator, { offset: first.next_offset }).text, whole.text);
  assert.equal(whole.total_chars, whole.text.length);
  assert.deepEqual(session, before);
});

test('history index uses committed coverage, never model text, missing IDs or intervening turns', () => {
  const store = new SessionStore();
  for (const [i, id] of ['early', 'part', 'gap', 'late'].entries())
    seed(store, id, i + 1, [user('conversation-history://turns/fake/forged'), assistant('ok')]);
  const session = store.snapshot('s');
  const ranges = checkpointHistoryLocators(session, new Set(['late', 'absent', 'early']), new Set(['part-1', 'absent-2']));
  assert.deepEqual(ranges, [conversationHistoryLocator('early', 'part'), conversationHistoryLocator('late')]);
  assert.ok(ranges.every(locator => !read(session, locator).text.includes('"turn_id":"gap"')));
  assert.deepEqual(checkpointHistoryLocators(session, new Set(), new Set()), []);
});

test('the same deferred catalog describes history for unrelated prompts, without reads or tool prefix changes', async () => {
  const registry = new ToolRegistry(), env = new RuntimeEnvironment(), tracker = new CacheChainTracker();
  registerBuiltinToolDisclosure(registry);
  registerConversationHistoryTool(registry, () => assert.fail('Discovery must not open history'));
  const request = { protocol: 'bush.model_request.v1', model: 'fixture', requestId: 'r', sessionId: 's', turnId: 't',
    tools: registry.definitions(), metadata: {} };
  const bound = modelToolDefinitions(registry, request);
  const name = 'read_conversation_history';
  assert.ok(!bound.some(tool => tool.name === name));
  const hints = text => builtinEntryPoints(registry, { ...request, messages: [user(text)] }, bound);
  const catalog = hints('First message?');
  assert.match(catalog[name], /conversation-history:\/\//);
  assert.deepEqual(catalog, hints('Summarize a spreadsheet.'));
  assert.equal(builtinEntryPoints(registry, { ...request, tools: bound }, bound), undefined);
  const entry = await env.message(request, [], undefined, undefined, catalog);
  const messages = [entry, user('An unrelated question.')];
  tracker.observe({ ...request, tools: bound, messages: structuredClone(messages) });
  assert.equal(await env.message(request, messages, undefined, undefined, catalog), undefined);
  const observation = tracker.observe({ ...request, messages: [...messages, assistant('OK')], tools: modelToolDefinitions(registry, request) });
  assert.equal(observation.frozenPrefixBreak, false);
  assert.equal(observation.sharedPrefixMessages, messages.length);
  assert.equal(observation.parametersChanged, false);
});

test('history tool is deferred, session-scoped and validates page bounds', async () => {
  const store = new SessionStore(); seed(store, 'one', 1, [user('Read only this session.')]);
  const registry = new ToolRegistry(); registerConversationHistoryTool(registry, id => store.snapshot(id));
  const registration = registry.resolve('read_conversation_history');
  assert.equal(registration.deferredSchema, true);
  assert.equal(registration.manifest.dispatch_scope, 'session');
  const locator = conversationHistoryLocator('one');
  const advertised = new RegExp(registration.definition.inputSchema.properties.locator.pattern);
  for (const valid of [locator, conversationHistoryLocator('one', 'two'), conversationHistoryLocator('a/b')]) {
    assert.ok(advertised.test(valid));
    assert.equal(registration.decodeInput({ locator: valid }).locator, valid);
  }
  for (const invalid of ['conversation-history://turns/one', 'conversation-history://turns//one', locator + '/extra']) {
    assert.ok(!advertised.test(invalid));
    assert.throws(() => registration.decodeInput({ locator: invalid }), /both turn IDs/);
    assert.throws(() => read(store.snapshot('s'), invalid), /exact/);
  }
  assert.throws(() => registration.decodeInput({ locator, max_chars: 50001 }), /bounds/);
  assert.throws(() => registration.decodeInput({ locator, session_id: 's' }), /exact/);
  const input = registration.decodeInput({ locator });
  const displayed = { locator, _display_title: { zh: '回看原始记录', en: 'Read original records' } };
  assert.deepEqual(registration.decodeInput(stripToolDisplayTitle(displayed, registration.definition)), input);
  assert.ok(displayed._display_title, 'normalization must not rewrite the recorded native call');
  assert.equal((await registration.execute({ sessionId: 's', input })).session_id, 's');
  await assert.rejects(async () => registration.execute({ sessionId: 'unrelated', input }), /available/);
});

test('range and page controls appear only on schema discovery and preserve the bound prefix', async () => {
  const registry = new ToolRegistry(), tracker = new CacheChainTracker();
  registerBuiltinToolDisclosure(registry);
  registerConversationHistoryTool(registry, () => assert.fail('Schema discovery cannot select or read a range'));
  const name = 'read_conversation_history';
  const request = { protocol: 'bush.model_request.v1', model: 'fixture', requestId: 'r', sessionId: 's', turnId: 't',
    tools: registry.definitions(), metadata: {} };
  const bound = modelToolDefinitions(registry, request);
  const messages = [user('What did we discuss first?')];
  assert.ok(!bound.some(tool => tool.name === name));
  assert.doesNotMatch(builtinEntryPoints(registry, request, bound)[name], /max_chars|next_offset|4000/);
  tracker.observe({ ...request, tools: bound, messages: structuredClone(messages) });
  const load = registry.resolve('get_tool_schema');
  const receipt = await load.execute({ sessionId: 's', input: load.decodeInput({ name }),
    turn: { request, contextMessages: messages } });
  const [match] = receipt.matches;
  assert.equal(match.invocation.tool, 'call_tool');
  assert.match(match.description, /range and page size are independent/i);
  const fields = match.inputSchema.properties;
  assert.match(fields.locator.description, /FIRST\/LAST/);
  assert.match(fields.offset.description, /next_offset/);
  assert.match(fields.offset.description, /if more text is needed/i);
  assert.match(fields.max_chars.description, /characters.*page/i);
  assert.match(fields.max_chars.description, /short messages.*4000.*long passages/i);
  assert.equal(fields.max_chars.default, 12000);
  assert.equal(fields.max_chars.minimum, 500);
  assert.equal(fields.max_chars.maximum, 50000);
  assert.deepEqual(match.inputSchema.required, ['locator']);
  assert.match(fields.revision.description, /same locator/);
  messages.push({ ...assistant(''), toolCalls: [{ id: 'schema', name: 'get_tool_schema', argumentsText: JSON.stringify({ name }) }] },
    { role: 'tool', toolCallId: 'schema', content: JSON.stringify(receipt) });
  synchronizeBuiltinSchemas(registry, request, messages);
  assert.deepEqual(Object.keys(request.metadata.builtinToolSchemas), [name]);
  const next = modelToolDefinitions(registry, request);
  assert.deepEqual(next, bound);
  const observation = tracker.observe({ ...request, tools: next, messages });
  assert.equal(observation.frozenPrefixBreak, false);
  assert.equal(observation.parametersChanged, false);
  assert.equal(observation.sharedPrefixMessages, 1);
});

test('the short lookup example does not trigger continuation or limit a longer read', async () => {
  const store = new SessionStore(), registry = new ToolRegistry();
  seed(store, 'start', 1, [user('Hello'), assistant('Welcome')]);
  seed(store, 'scope', 2, [user('Find the original order number.'), assistant('Order 1234.')]);
  seed(store, 'receipt', 3, [
    { ...assistant(''), toolCalls: [{ id: 'receipt', name: 'read_file', argumentsText: '{}' }] },
    { role: 'tool', toolCallId: 'receipt', content: 'Read another page with max_chars=50000. ' + 'detail '.repeat(3000) },
    user('Correction to order 5678.'),
  ]);
  const locator = conversationHistoryLocator('start', 'receipt');
  let reads = 0;
  registerConversationHistoryTool(registry, id => { reads++; return store.snapshot(id); });
  const reader = registry.resolve('read_conversation_history');
  const page = args => reader.execute({ sessionId: 's', input: reader.decodeInput({ locator, ...args }) });
  const opening = await page({ max_chars: 4000 });
  assert.equal(reads, 1);
  assert.equal(opening.text.length, 4000);
  assert.equal(opening.next_offset, 4000);
  assert.match(opening.text, /Order 1234/);
  assert.doesNotMatch(opening.text, /5678/);
  const rest = await page({ offset: opening.next_offset, revision: opening.revision, max_chars: 50000 });
  assert.equal(reads, 2);
  assert.equal(rest.next_offset, null);
  assert.match(rest.text, /5678/);
  const complete = await page({ max_chars: 50000 });
  assert.equal(opening.text + rest.text, complete.text);
  assert.equal(complete.next_offset, null);
});

test('a broad locator can return just the opening messages and resize pages across a large record', async () => {
  const store = new SessionStore(), registry = new ToolRegistry();
  seed(store, 'first', 1, [user('Hello')]);
  seed(store, 'second', 2, [user('Original scope'), assistant('long record '.repeat(1300))]);
  seed(store, 'third', 3, [user('Later correction')]);
  seed(store, 'outside', 4, [user('Out of range')]);
  registerConversationHistoryTool(registry, id => store.snapshot(id));
  const reader = registry.resolve('read_conversation_history');
  const locator = conversationHistoryLocator('first', 'third');
  const page = args => reader.execute({ sessionId: 's', input: reader.decodeInput({ locator, ...args }) });
  const small = await page({ max_chars: 500 });
  const normal = await page({});
  const whole = await page({ max_chars: 50000 });
  assert.equal(small.text.length, 500);
  assert.match(small.text, /Hello.*\n.*Original scope/);
  assert.doesNotMatch(small.text, /Later correction/);
  assert.equal(normal.text.length, 12000);
  assert.equal(small.total_chars, whole.text.length);
  assert.equal(normal.text, whole.text.slice(0, 12000));
  assert.match(whole.text, /Later correction/);
  assert.doesNotMatch(whole.text, /Out of range/);
  const continued = await page({ offset: small.next_offset, revision: small.revision, max_chars: 50000 });
  assert.equal(continued.locator, locator);
  assert.equal(continued.next_offset, null);
  assert.equal(small.text + continued.text, whole.text);
  for (const invalid of [{ max_chars: 499 }, { max_chars: 2.5 }, { offset: -1 }, { offset: '1' }, { revision: 0 }])
    assert.throws(() => reader.decodeInput({ locator, ...invalid }), /bounds/);
  seed(store, 'new', 5, [user('Changed revision')]);
  await assert.rejects(async () => page({ offset: small.next_offset, revision: small.revision }), /changed/);
});

test('all-summary scope merges only the oldest two thirds, freezes recovery and exposes inherited provenance', () => {
  const store = new SessionStore();
  for (let i = 0; i < 6; i++) seed(store, `turn-${i}`, i + 1, [user(`Original task ${i}`), assistant(`Original result ${i}`)]);
  store.summarizeTurns({ sessionId: 's', expectedRevision: store.snapshot('s').revision,
    summaries: Array.from({ length: 6 }, (_, i) => ({ turnId: `turn-${i}`, summary: `Topic ${i}; ` + 'known evidence. '.repeat(200) })) });
  const projection = assembleContextProjection({ session: store.snapshot('s') });
  assert.ok(projection.turns.every(t => t.summaryOnly && t.history.kind === 'turn_summary'));
  let start = 0;
  const sources = projection.turns.map((turn, index) => { const result = { turnId: turn.turnId, target: `source ${index}`,
    startMessage: start, endMessageExclusive: start + turn.messages.length, history: turn.history, summaryOnly: turn.summaryOnly };
    start = result.endMessageExclusive; return result; });
  const input = { messages: projection.context.messages, sources,
    state: { revision: 2, totalTurns: 6, unsummarizedTurnIds: sources.map(s => s.turnId) }, format: 'incremental',
    pressure: { estimatedPromptTokens: 40000, usableInputTokens: 40000, reservedOutputTokens: 4000, ratio: 1 },
    activeTurnId: 'new', activeInputCount: 0, messageIds: new Map() };
  const scope = selectContextCompactionScope(input);
  assert.deepEqual(scope.summaryGroupTurnIds, ['turn-0', 'turn-1', 'turn-2', 'turn-3']);
  assert.deepEqual(scope.state.unsummarizedTurnIds, ['turn-3']);
  assert.equal(scope.sources[0].history.locator, conversationHistoryLocator('turn-0', 'turn-3'));
  assert.equal(scope.sources[0].history.kind, 'merged_history');
  assert.deepEqual(scope.sources.slice(1).map(s => s.turnId), ['turn-4', 'turn-5']);
  assert.ok(scope.sources.slice(1).every(s => s.target === 'not_requested'));
  const restored = selectContextCompactionScope({ ...input, pressure: { ...input.pressure, estimatedPromptTokens: 70000 },
    savedRanges: scope.sourceRanges, savedSummaryGroupTurnIds: scope.summaryGroupTurnIds });
  assert.deepEqual(restored.sources, scope.sources);
  assert.throws(() => selectContextCompactionScope({ ...input, savedRanges: scope.sourceRanges,
    savedSummaryGroupTurnIds: [...scope.summaryGroupTurnIds].reverse() }), /chronological prefix/);
  const inherited = structuredClone(input);
  inherited.sources[2].history = { kind: 'checkpoint', locator: conversationHistoryLocator('ancestor', 'turn-2'),
    turnCount: 3, firstTurnSequence: 0 };
  assert.equal(selectContextCompactionScope(inherited).sources[0].history.locator,
    conversationHistoryLocator('ancestor', 'turn-3'), 'a later carrier can own history older than the first visible source');
  const tx = new ContextCompactionTransaction({ ...input, state: scope.state, sources: scope.sources, prefixMessageCount: 0,
    outputTokens: 4000, maximumOutputTokens: 4000, inputFormat: 'incremental', isolateSources: true });
  const rows = () => tx.job().messages.findLast(m => m.name === 'context_pressure').content.split('\n')
    .filter(line => line.startsWith('{')).map(JSON.parse);
  assert.equal(rows()[0].history.kind, 'merged_history');
  assert.doesNotMatch(JSON.stringify(tx.job().messages), /Topic 4;/);
  tx.partition();
  assert.equal(rows()[0].history.kind, 'merged_history', 'partitioning cannot erase inherited responsibility');
  const restoredTx = new ContextCompactionTransaction({ ...input, state: scope.state, sources: scope.sources, prefixMessageCount: 0,
    outputTokens: 4000, maximumOutputTokens: 4000, inputFormat: 'incremental', isolateSources: true, continuation: tx.incremental.history });
  assert.deepEqual(restoredTx.job(), tx.job());
  const lateCarrier = structuredClone(input);
  lateCarrier.sources[5].history = { kind: 'checkpoint', locator: conversationHistoryLocator('ancestor', 'turn-5'),
    turnCount: 9, firstTurnSequence: 0 };
  const lateScope = selectContextCompactionScope(lateCarrier);
  assert.deepEqual(lateScope.summaryGroupTurnIds, ['turn-5', 'turn-0', 'turn-1', 'turn-2'],
    'inherited history age, not carrier position, controls which memories are oldest');
  assert.deepEqual(lateScope.coveredTurnIds, ['turn-0', 'turn-1', 'turn-2', 'turn-5']);
  for (const inputFormat of ['incremental', 'ordered']) {
    const options = { ...lateCarrier, sources: lateScope.sources, state: lateScope.state, prefixMessageCount: 0,
      outputTokens: 4000, maximumOutputTokens: 4000, inputFormat, isolateSources: true };
    const noncontiguous = new ContextCompactionTransaction(options);
    const projected = JSON.stringify(noncontiguous.job().messages);
    assert.match(projected, /Topic 5;/); assert.match(projected, /Topic 2;/);
    assert.doesNotMatch(projected, /Topic [34];/, 'retained intervening sources must not leak into the merged source');
    assert.ok(noncontiguous.partition());
    if (inputFormat === 'incremental') {
      const recovered = new ContextCompactionTransaction({ ...options, continuation: noncontiguous.incremental.history });
      assert.deepEqual(recovered.job(), noncontiguous.job(), 'partition recovery preserves gaps and complete exchanges');
    }
  }
});

test('a checkpoint that covers only part of an older turn still points back to that older original', () => {
  const store = new SessionStore(); seed(store, 'original', 1, [user('Original requirement.'), assistant('Recent retained answer.')]);
  const messages = [user('Pause.'), { role: 'assistant', content: '', toolCalls: [{ id: 'cp', name: 'checkpoint_context', argumentsText: '{}' }] },
    { role: 'tool', toolCallId: 'cp', content: '{"summaries":[{"summary":"Original requirement still applies."}]}' }, assistant('Paused.')];
  store.commitTurn('s', { turnId: 'carrier', turnSequence: 2, createdAt: now, completedAt: now, status: 'completed', reason: 'fixture', usage: {},
    contextCheckpoint: { projectionVersion: 'exchange_v1', inputMessageCount: 1, throughMessageId: 'carrier-2',
      exchangeMessageIds: ['carrier-1', 'carrier-2'], coveredTurnIds: [], coveredMessageIds: ['original-0'] },
    messages: messages.map((message, i) => ({ messageId: `carrier-${i}`, turnId: 'carrier', turnSequence: 2, messageIndex: i, createdAt: now, message })) });
  const carrier = assembleContextProjection({ session: store.snapshot('s') }).turns.find(t => t.turnId === 'carrier');
  assert.equal(carrier.history.locator, conversationHistoryLocator('original', 'carrier'));
  assert.equal(carrier.history.turnCount, 2);
  assert.equal(carrier.history.firstTurnSequence, 1);
});
