import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { REPORT_DELIVERY_INSTRUCTIONS } from '@cardbush/bush-protocol';
import { CacheChainTracker, InMemoryRuntimeHost, SessionStore } from '@cardbush/bush-runtime';
import { toResponsesCreateParams } from '@cardbush/bush-provider-openai';
import { responsesInputFingerprint } from '../../bush-provider-openai/dist/responsesInputFingerprint.js';
import { createProductAgentTurnRequest } from '../dist/index.js';
import { orderedCheckpointTool } from '../../bush-runtime/test/helpers/orderedCheckpoint.mjs';

const now = '2026-09-18T08:00:00Z';
const preferences = messages => messages.filter(message => message.name === 'conversation_preferences');
const stableChannels = ['source_preference', 'individuation_preference', 'delivery_guidance'];
const factsOf = (messages, name) => messages.filter(message =>
  message.role === 'user' && message.visibility === 'internal' && message.name === name);
const event = (request, sequence, kind, payload = {}) => ({ protocol: 'bush.model_event.v1',
  requestId: request.requestId, createdAt: now, sequence, kind, ...payload });
const request = (id, options = {}) => createProductAgentTurnRequest({
  requestId: id, sessionId: 'preferences', turnId: id, messageId: `user_${id}`,
  createdAt: now,
  userText: `Continue ${id}.`, uiLanguage: 'zh', model: 'fixture', tools: [orderedCheckpointTool],
  permissionMode: 'ask_for_approval', planEnabled: false, maxOutputTokens: 1000, maxContextTokens: 100000,
  conversationStyle: { mode: 'natural', customTone: '' }, ...options,
});

function fixture(t, substantialHistory = false) {
  const facts = [], observed = [];
  // Serialize the journal across host restarts: deduplication cannot depend on
  // an in-memory "already sent" flag or on summaries mentioning the style.
  const persistence = { load: () => JSON.parse(JSON.stringify(facts)),
    append: fact => facts.push(JSON.parse(JSON.stringify(fact))) };
  let compact = false, compactions = 0;
  const provider = {
    async countInputTokens() { return { inputTokens: compact ? 96000 : 1000, source: 'provider' }; },
    async *stream(input) {
      observed.push(structuredClone(input));
      if (input.messages.some(message => message.name === 'context_pressure')) {
        compactions++;
        compact = false;
        const incremental = input.tools.find(tool => tool.name === 'checkpoint_context')?.inputSchema.required?.includes('updates');
        yield event(input, 0, 'tool_call_delta', { index: 0, toolCallId: `cp_${compactions}`,
          nameDelta: 'checkpoint_context', argumentsDelta: JSON.stringify(incremental
            ? { updates: [{ source: 0, summary: 'Previous task completed.' }] }
            : { summaries: ['Previous task completed.'] }) });
        yield event(input, 1, 'response_completed', { finishReason: 'tool_calls' });
      } else {
        // Pressure tests need reducible history: a one-line answer may fit
        // entirely in the retained suffix as the fixed system prompt changes.
        yield event(input, 0, 'text_delta', { delta: `${input.turnId} done.${substantialHistory ? ' Prior verified outcome.'.repeat(300) : ''}` });
        yield event(input, 1, 'response_completed', { finishReason: 'stop' });
      }
    },
  };
  const open = () => {
    const store = new SessionStore({ persistence });
    const host = new InMemoryRuntimeHost({ provider, sessionStore: store, registerDefaultWorkspaceTools: false });
    t.after(() => host.sendCommand({ kind: 'runtime.shutdown', payload: {} }));
    return { host, store };
  };
  return { open, observed, compact: () => { compact = true; } };
}

function wakeSession(host, observed) {
  let conversations;
  host.installExtension(api => {
    conversations = api.conversations;
    return { id: 'preference-wake', features: [], commands: {} };
  }, { enabled: true });
  return async key => {
    const before = observed.length;
    assert.equal(conversations.notify('preferences', { key, content: key, wake: true }), true);
    const until = Date.now() + 5000;
    while ((observed.length === before || host.hasActiveSession('preferences')) && Date.now() < until) await sleep(10);
    assert.equal(host.hasActiveSession('preferences'), false);
    assert.equal(observed.length, before + 1);
    const input = observed.at(-1);
    assert.equal(input.metadata.peerMessageWake, true);
    assert.equal(factsOf(input.messages, 'agent_peer_context').filter(m => m.content.includes(key)).length, 1);
    return input;
  };
}

test('bound report policy stays in the same prefix through guidance-free turns and idle wakes', async t => {
  const { open, observed } = fixture(t);
  const { host, store } = open();
  const wake = wakeSession(host, observed);
  const first = request('old');
  first.prefixMessages[0].content = 'Previously bound product policy.';
  await host.runSessionTurn(first);
  const original = structuredClone(store.snapshot('preferences').turns[0]);
  const bare = request('bare');
  bare.inputMessages = bare.inputMessages.filter(i => i.message.name !== 'delivery_guidance');
  await host.runSessionTurn(bare);
  await wake('first-result');
  await host.runSessionTurn(request('continued'));
  await wake('second-result');
  await host.runSessionTurn(request('final'));
  assert.equal(observed.length, 6);
  const tracker = new CacheChainTracker();
  let previous;
  for (const input of observed) {
    assert.deepEqual(input.messages[0], first.prefixMessages[0]);
    assert.equal(input.messages[1].content, REPORT_DELIVERY_INSTRUCTIONS);
    assert.equal(input.messages.filter(m => m.content === REPORT_DELIVERY_INSTRUCTIONS).length, 1);
    assert.equal(tracker.observe(input).frozenPrefixBreak, false);
    const wire = toResponsesCreateParams(input, { disableProviderState: true });
    if (previous) {
      assert.deepEqual(wire.input.slice(0, previous.input.length), previous.input);
      assert.deepEqual(wire.tools, previous.tools);
    }
    previous = wire;
  }
  assert.deepEqual(store.snapshot('preferences').turns[0], original);
});

test('idle wake rehydrates settings whose sole carrier disappeared, then sends only new observations', async t => {
  const { open, observed } = fixture(t);
  const { host, store } = open();
  const wake = wakeSession(host, observed);
  const options = { sourceEnabled: false, individuation: { habits: true, predictions: false } };
  await host.runSessionTurn(request('removed', options));
  const latest = request('surviving', options);
  await host.runSessionTurn(latest);
  const prior = store.snapshot('preferences').turns;
  const settings = [...stableChannels, 'conversation_preferences'];
  assert.ok(!prior[1].messages.some(m => settings.includes(m.message.name)));
  await host.sendCommand({ kind: 'runtime.supersede_session_messages', payload: { sessionId: 'preferences',
    messageIds: prior[0].messages.map(m => m.messageId), reason: 'user_edit_regenerate' } });
  const a = await wake('ready-a');
  const b = await wake('ready-b');
  await host.runSessionTurn(request('next', options));
  assert.equal(observed.length, 5);
  for (const input of [a, b, observed.at(-1)]) {
    for (const name of settings) {
      const expected = latest.inputMessages.find(i => i.message.name === name).message;
      assert.deepEqual(factsOf(input.messages, name), [expected]);
    }
    assert.ok(!input.messages.some(m => m.content === 'Continue removed.'));
    assert.equal(input.messages.filter(m => m.content === 'Continue surviving.').length, 1);
  }
  const turns = store.snapshot('preferences').turns;
  assert.deepEqual(turns.slice(0, 2), prior);
  assert.equal(turns[2].messages.filter(m => settings.includes(m.message.name)).length, 4);
  assert.ok(!turns[3].messages.some(m => settings.includes(m.message.name)));
  const ids = turns.flatMap(turn => turn.messages.map(m => m.messageId));
  assert.equal(new Set(ids).size, ids.length);
});

test('only first, changed and restored preferences append; attachments and user requests remain per-turn', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cardbush-attachment-preferences-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { open, observed } = fixture(t);
  let { host, store } = open();
  const modes = ['natural', 'natural', 'concise', 'natural', 'natural'];
  for (const [index, mode] of modes.entries()) {
    if (index === 4) {
      await host.sendCommand({ kind: 'runtime.shutdown', payload: {} });
      ({ host, store } = open());
    }
    const before = structuredClone(store.snapshot('preferences')?.turns ?? []);
    const file = join(root, `file_${index}.txt`);
    await writeFile(file, `file ${index}`);
    const candidate = request(`turn_${index}`, { workspaceDir: root, files: [file],
      conversationStyle: { mode, customTone: `Inactive draft ${index}` } });
    assert.equal((await host.runSessionTurn(candidate)).payload.status, 'completed');
    assert.deepEqual(store.snapshot('preferences').turns.slice(0, before.length), before);
    const messages = observed.at(-1).messages;
    assert.equal(preferences(messages).length, [1, 1, 2, 3, 3][index]);
    const inputs = store.snapshot('preferences').turns.at(-1).messages.map(item => item.message);
    assert.equal(preferences(inputs).length, [1, 0, 1, 1, 0][index]);
    const attachments = inputs.find(message => message.name === 'turn_runtime_context');
    assert.match(attachments.content, new RegExp(`file_${index}\\.txt`));
    assert.doesNotMatch(attachments.content, /Mode:|ui_language_fallback|Inactive draft/);
    assert.ok(inputs.some(message => message.role === 'user' && message.content === candidate.inputMessages.at(-1).message.content));
    if (index > 0) assert.deepEqual(messages.slice(0, observed[index - 1].messages.length), observed[index - 1].messages);
  }
  assert.equal((await host.runSessionTurn(request('language_change', { uiLanguage: 'en' }))).payload.status, 'completed');
  assert.equal(preferences(observed.at(-1).messages).length, 4);
  assert.match(preferences(observed.at(-1).messages).at(-1).content, /ui_language_fallback: en/);
  const changes = host.events('preferences', 'turn_4').filter(item => item.kind === 'cache_chain_observed');
  assert.ok(changes.every(item => !item.payload.frozenPrefixBreak));
});

test('resuming across midnight appends a clock snapshot while preserving legacy history and its cache prefix', async t => {
  const { open, observed } = fixture(t);
  let { host, store } = open();
  const recordedAt = '2026-09-17T15:59:59Z';
  const legacy = request('legacy_date', { createdAt: recordedAt, timeZone: 'Asia/Shanghai' });
  const clockFact = { role: 'user', name: 'session_environment', visibility: 'internal',
    content: JSON.stringify({ protocol: 'bush.session_environment.v1', kind: 'snapshot', localDate: '2026-09-17', effectiveAt: recordedAt }) };
  legacy.inputMessages.unshift({ messageId: 'legacy_date_fact', createdAt: recordedAt, message: clockFact });
  assert.equal((await host.runSessionTurn(legacy)).payload.status, 'completed');
  const original = structuredClone(store.snapshot('preferences').turns[0]);
  await host.sendCommand({ kind: 'runtime.shutdown', payload: {} });
  ({ host, store } = open());

  const next = request('after_midnight', { createdAt: '2026-09-17T16:00:01Z', timeZone: 'Asia/Shanghai', userText: '昨晚的任务是什么时候完成的？' });
  assert.equal((await host.runSessionTurn(next)).payload.status, 'completed');
  const snapshot = store.snapshot('preferences');
  assert.deepEqual(snapshot.turns[0], original);
  assert.equal(snapshot.turns[0].messages.find(item => item.messageId === 'legacy_date_fact').createdAt, recordedAt);
  assert.equal(snapshot.turns.at(-1).messages.find(item => item.messageId === 'user_after_midnight').createdAt, '2026-09-17T16:00:01Z');
  assert.deepEqual(observed.at(-1).messages.filter(message => message.name?.startsWith('session_environment')), [clockFact]);
  assert.deepEqual(observed.at(-1).messages.slice(0, observed[0].messages.length), observed[0].messages);
  assert.equal(snapshot.turns.at(-1).messages.some(item => item.message.name?.startsWith('session_environment')), false);
  const times = observed.at(-1).messages.filter(message => message.name === 'turn_runtime_context');
  assert.equal(times.length, 2);
  assert.match(times[0].content, /Current date: 2026-09-17/);
  assert.match(times[1].content, /Current date: 2026-09-18/);
  for (const toolSearchMode of ['native', 'function']) {
    let tracker = new CacheChainTracker(), previous;
    for (const modelRequest of observed) {
      assert.equal(tracker.observe(modelRequest).frozenPrefixBreak, false);
      const wire = toResponsesCreateParams(modelRequest, { toolSearchMode, disableProviderState: true });
      assert.equal(tracker.observeProviderInput(responsesInputFingerprint(wire, wire, modelRequest.providerBinding)).frozenPrefixBreak, false);
      if (previous) {
        assert.deepEqual(wire.input.slice(0, previous.input.length), previous.input);
        assert.deepEqual(wire.tools, previous.tools);
      }
      previous = wire;
      tracker = new CacheChainTracker(JSON.parse(JSON.stringify(tracker.snapshot())));
    }
  }
});

for (const format of ['ordered', 'incremental']) for (const changed of [false, true]) test(`${format} compaction restores the current preference only when absent (${changed ? 'changed' : 'unchanged'} style), with stable restart replay`, async t => {
  const { open, observed, compact } = fixture(t, true);
  let { host, store } = open();
  assert.equal((await host.runSessionTurn(request('first', format === 'incremental' ? { tools: [] } : {}))).payload.status, 'completed');
  const original = structuredClone(store.snapshot('preferences').turns[0]);
  const settings = { conversationStyle: { mode: changed ? 'concise' : 'natural', customTone: '' },
    ...(format === 'incremental' ? { tools: [] } : {}) };
  for (const id of ['second', 'third']) {
    compact();
    const result = await host.runSessionTurn(request(id, settings));
    assert.equal(result.payload.status, 'completed', JSON.stringify(result));
    const visible = preferences(observed.at(-1).messages);
    assert.equal(visible.length, 1);
    for (const name of stableChannels) {
      assert.deepEqual(factsOf(observed.at(-1).messages, name), factsOf(observed[0].messages, name), name);
      assert.equal(factsOf(observed[0].messages, name).length, 1);
    }
    assert.equal(visible[0].role, 'user');
    assert.equal(visible[0].visibility, 'internal');
    assert.match(visible[0].content, new RegExp(`Mode: ${settings.conversationStyle.mode}`));
    assert.equal(host.events('preferences', id).filter(item => item.kind === 'context_compaction_completed').length, 1);
    assert.deepEqual(store.snapshot('preferences').turns[0], original);
  }
  const beforeRestart = structuredClone(observed.at(-1).messages);
  await host.sendCommand({ kind: 'runtime.shutdown', payload: {} });
  ({ host, store } = open());
  assert.equal((await host.runSessionTurn(request('fourth', settings))).payload.status, 'completed');
  assert.deepEqual(observed.at(-1).messages.slice(0, beforeRestart.length), beforeRestart);
  assert.equal(preferences(observed.at(-1).messages).length, 1);
  assert.equal(preferences(store.snapshot('preferences').turns.at(-1).messages.map(item => item.message)).length, 0);
  for (const name of stableChannels) assert.equal(factsOf(observed.at(-1).messages, name).length, 1);
  assert.equal(observed.length, 6, 'four normal requests and exactly two maintenance requests');
});


test('Source toggles append user facts without changing frozen prefixes, tools or previous Turns', async t => {
  const { open, observed } = fixture(t);
  const { host, store } = open();
  const tracker = new CacheChainTracker();
  let previous, prefix, tools;
  for (const [index, enabled] of [undefined, false, false, true].entries()) {
    const input = request(`source_${index}`, { sourceEnabled: enabled });
    if (prefix) { assert.deepEqual(input.prefixMessages, prefix); assert.deepEqual(input.tools, tools); }
    prefix = input.prefixMessages; tools = input.tools;
    assert.equal(input.inputMessages.at(-1).metadata.sourceEnabled, enabled !== false);
    const before = structuredClone(store.snapshot('preferences')?.turns ?? []);
    assert.equal((await host.runSessionTurn(input)).payload.status, 'completed');
    assert.deepEqual(store.snapshot('preferences').turns.slice(0, before.length), before);
    const model = observed.at(-1);
    const latest = model.messages.filter(message => message.name === 'source_preference').at(-1);
    assert.equal(factsOf(model.messages, 'source_preference').length, [1, 2, 2, 3][index]);
    assert.match(latest.content, /until changed/);
    assert.equal(latest.role, 'user'); assert.equal(latest.visibility, 'internal');
    assert.match(latest.content, enabled === false ? /Source is disabled/ : /Source is enabled/);
    if (enabled === false) {
      assert.match(latest.content, /Skip supplemental Source footnotes/);
      assert.match(latest.content, /Ordinary citations, file links and media references remain available/);
    } else {
      assert.match(latest.content, /Place Markdown footnotes.*short rationale or evidence adds useful detail/);
      assert.match(latest.content, /Define each footnote in the same reply.*skip footnotes that repeat it/);
    }
    assert.equal(tracker.observe(model).frozenPrefixBreak, false);
    const wire = toResponsesCreateParams(model, { toolSearchMode: 'native', disableProviderState: true });
    assert.equal(tracker.observeProviderInput(responsesInputFingerprint(wire, wire, model.providerBinding)).frozenPrefixBreak, false);
    if (previous) { assert.deepEqual(wire.input.slice(0, previous.input.length), previous.input); assert.deepEqual(wire.tools, previous.tools); }
    previous = wire;
  }
});

test('preference deltas survive toggles and restart without suppressing fresh inputs or matching lookalikes', async t => {
  const { open, observed } = fixture(t);
  let { host, store } = open();
  const tracker = new CacheChainTracker();
  const states = [false, false, true, true, false, false];
  for (const [i, habits] of states.entries()) {
    if (i === 3) {
      await host.sendCommand({ kind: 'runtime.shutdown', payload: {} });
      ({ host, store } = open());
    }
    const input = request('delta_' + i, { individuation: { habits, predictions: false } });
    const source = input.inputMessages.find(entry => entry.message.name === 'source_preference').message;
    const delivery = input.inputMessages.find(entry => entry.message.name === 'delivery_guidance').message;
    input.inputMessages.push(
      { messageId: 'human_' + i, message: { role: 'user', name: source.name, content: source.content } },
      { messageId: 'same_' + i, message: { role: 'user', content: delivery.content } },
      { messageId: 'other_' + i, message: { ...source, name: 'custom_task_guidance' } },
    );
    const result = await host.runSessionTurn(input);
    assert.equal(result.payload.status, 'completed', JSON.stringify(result.payload));
    const model = observed.at(-1);
    assert.equal(tracker.observe(model).frozenPrefixBreak, false);
    assert.equal(factsOf(model.messages, 'source_preference').length, 1);
    assert.equal(factsOf(model.messages, 'delivery_guidance').length, 1);
    const gates = factsOf(model.messages, 'individuation_preference');
    assert.equal(gates.length, [1, 1, 2, 2, 3, 3][i]);
    assert.ok(gates.at(-1).content.includes('habits ' + (habits ? 'enabled' : 'disabled')));
    const committed = store.snapshot('preferences').turns.at(-1).messages;
    for (const expected of input.inputMessages.slice(-4)) {
      assert.deepEqual(committed.find(row => row.messageId === expected.messageId)?.message, expected.message);
    }
    assert.equal(factsOf(model.messages, 'turn_runtime_context').length, i + 1);
  }
  assert.equal(observed.length, states.length);
});

test('ten checkpoints keep one current copy, including after a mid-sequence restart and a switch back', async t => {
  const { open, observed, compact } = fixture(t, true);
  let { host } = open();
  for (let i = 0; i <= 10; i++) {
    if (i === 5) {
      await host.sendCommand({ kind: 'runtime.shutdown', payload: {} });
      ({ host } = open());
    }
    const enabled = i < 3 || i >= 7;
    const input = request('repeat_' + i, { tools: [], sourceEnabled: enabled,
      individuation: { habits: !enabled, predictions: enabled } });
    if (i) compact();
    const result = await host.runSessionTurn(input);
    assert.equal(result.payload.status, 'completed', JSON.stringify(result.payload));
    for (const name of stableChannels) {
      const expected = input.inputMessages.find(item => item.message.name === name).message;
      assert.deepEqual(factsOf(observed.at(-1).messages, name), [expected]);
    }
    assert.equal(observed.length, 1 + 2 * i, 'no extra generation or checkpoint retry');
  }
});

test('editing away the only preference source restores it from the new input without changing old facts', async t => {
  const { open, observed } = fixture(t);
  const { host, store } = open();
  await host.runSessionTurn(request('before_edit'));
  const before = store.snapshot('preferences');
  const input = request('after_edit');
  input.supersession = { expectedRevision: before.revision, reason: 'user_edit_regenerate',
    messageIds: before.turns[0].messages.map(m => m.messageId) };
  const result = await host.runSessionTurn(input);
  assert.equal(result.payload.status, 'completed', JSON.stringify(result.payload));
  assert.equal(observed.length, 2);
  for (const name of stableChannels) assert.equal(factsOf(observed[1].messages, name).length, 1);
  assert.deepEqual(store.snapshot('preferences').turns[0].messages, before.turns[0].messages);
});

for (const format of ['ordered', 'incremental']) test(`Source off survives ${format} compaction and restart`, async t => {
  const { open, compact, observed } = fixture(t, true);
  let { host } = open();
  await host.runSessionTurn(request('source_initial'));
  compact();
  const result = await host.runSessionTurn(request('source_compact', { sourceEnabled: false, ...(format === 'incremental' ? { tools: [] } : {}) }));
  assert.equal(result.payload.status, 'completed', JSON.stringify(result));
  assert.ok(host.events('preferences', 'source_compact').some(event => event.kind === 'context_compaction_completed'));
  assert.match(observed.at(-1).messages.filter(message => message.name === 'source_preference').at(-1).content, /Source is disabled/);
  await host.sendCommand({ kind: 'runtime.shutdown', payload: {} });
  ({ host } = open());
  await host.runSessionTurn(request('source_restart', { sourceEnabled: false, ...(format === 'incremental' ? { tools: [] } : {}) }));
  assert.match(observed.at(-1).messages.filter(message => message.name === 'source_preference').at(-1).content, /Source is disabled/);
});

for (const format of ['ordered', 'incremental']) test(`individuation gates survive ${format} compaction and restart`, async t => {
  const { open, compact, observed } = fixture(t, true);
  let { host } = open();
  await host.runSessionTurn(request('individuation_initial', { individuation: { habits: true, predictions: true } }));
  compact();
  const settings = { individuation: { habits: false, predictions: true, eventTokenThreshold: 7000, habitTokenThreshold: 10000, recallMode: 'context' }, ...(format === 'incremental' ? { tools: [] } : {}) };
  const result = await host.runSessionTurn(request('individuation_compact', settings));
  assert.equal(result.payload.status, 'completed', JSON.stringify(result));
  assert.ok(host.events('preferences', 'individuation_compact').some(event => event.kind === 'context_compaction_completed'));
  const latest = () => observed.at(-1).messages.filter(message => message.name === 'individuation_preference').at(-1);
  assert.match(latest().content, /habits disabled; user message prediction enabled/);
  assert.deepEqual(observed.at(-1).metadata.individuation, settings.individuation);
  await host.sendCommand({ kind: 'runtime.shutdown', payload: {} });
  ({ host } = open());
  await host.runSessionTurn(request('individuation_restart', settings));
  assert.match(latest().content, /habits disabled; user message prediction enabled/);
  assert.deepEqual(observed.at(-1).metadata.individuation, settings.individuation);
});
