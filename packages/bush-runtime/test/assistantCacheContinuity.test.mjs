import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, appendFileSync, readdirSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { assistantProfileSchema, PERSONAL_ASSISTANT_SESSION as id } from '@cardbush/bush-protocol';
import { AssistantConversation } from '../dist/assistantConversation.js';
import { InMemoryRuntimeEventLog } from '../dist/runtimeEventLog.js';
import { RuntimeEnvironment } from '../dist/runtimeEnvironment.js';
import { ConversationJournal } from '../dist/conversationJournal.js';
import { modelReplayMatches } from '../dist/modelReplay.js';
import { validateConversation } from '../dist/sessionStore.js';
import { ToolRegistry } from '../dist/toolRegistry.js';
import { registerContextCompactionTool } from '../dist/contextCompaction.js';
import { toChatCompletionsParams } from '../../bush-provider-openai/dist/chatCompletions.js';
import { toResponsesCreateParams } from '../../bush-provider-openai/dist/responses.js';
import { toAnthropicMessagesParams } from '../../bush-provider-openai/dist/anthropicMessages.js';

const entry = (key, content = key) => ({ id: key, role: 'user', content, source: 'text', visibility: 'conversation', createdAt: new Date().toISOString() });
const parent = { protocol: 'bush.session_turn_request.v1', requestId: 'request', sessionId: id, turnId: 'turn', model: 'fixture',
  tools: [], prefixMessages: [], inputMessages: [{ messageId: 'input', message: { role: 'user', content: 'fixture' } }],
  metadata: { contextWindowTokens: 400000 }, permissionMode: 'ask_for_approval' };
const event = (request, sequence, kind, fields = {}) => ({ protocol: 'bush.model_event.v1', requestId: request.requestId,
  sequence, createdAt: new Date().toISOString(), kind, ...fields });
async function* reply(request, { calls = [], text = '', reasoning = '', replay, usage } = {}) {
  let sequence = 0;
  if (reasoning) yield event(request, sequence++, 'reasoning_delta', { delta: reasoning });
  if (text) yield event(request, sequence++, 'text_delta', { delta: text });
  for (const [index, call] of calls.entries()) yield event(request, sequence++, 'tool_call_delta', { index,
    toolCallId: call.id, nameDelta: call.name, argumentsDelta: JSON.stringify(call.args) });
  if (usage) yield event(request, sequence++, 'usage', usage);
  yield event(request, sequence, 'response_completed', { finishReason: calls.length ? 'tool_calls' : 'stop', ...(replay ? { providerReplay: replay } : {}) });
}
const until = async predicate => { for (let i = 0; i < 400; i++) { if (predicate()) return; await new Promise(r => setTimeout(r, 5)); } assert.fail('timed out'); };
function fixture(t, provider, delegate = async () => ({ status: 'accepted' }), checkpoint = () => ({}), environment, eventLog, preferences) {
  const root = mkdtempSync(join(tmpdir(), 'assistant-cache-')), instances = [];
  const create = () => {
    const journal = new ConversationJournal(root);
    const assistant = new AssistantConversation(journal, { provider, delegate, exists: () => true, tasks: () => [], checkpoint, environment, eventLog, ...preferences });
    instances.push(assistant);
    return { assistant, journal, send: (key, outputMode = 'text') => assistant.command({ action: 'turn', sessionId: id,
      entry: { ...entry(key), source: outputMode }, parent: { ...parent, turnId: 'turn-' + key,
        metadata: { ...parent.metadata, assistantOutputMode: outputMode } }, profile: assistantProfileSchema.parse({}) }),
      read: () => assistant.command({ action: 'read', sessionId: id }) };
  };
  t.after(() => { instances.forEach(a => a.close()); assert.equal(dirname(resolve(root)), resolve(tmpdir())); rmSync(root, { recursive: true, force: true }); });
  return { root, create };
}

test('Assistant records the structured provider failure without retaining provider prose in diagnostics', async t => {
  const diagnostics = [];
  const eventLog = new InMemoryRuntimeEventLog({ persistence: { load: () => [], append: value => diagnostics.push(value) } });
  const app = fixture(t, { async *stream(request) {
    yield event(request, 0, 'response_failed', { code: 'invalid_request_error', message: 'Gateway validation detail', status: 400, retryable: false });
  } }, undefined, undefined, undefined, eventLog).create();
  app.send('gateway-failure');
  await until(() => !app.read().busy);
  const diagnostic = diagnostics.find(value => value.kind === 'turn_terminal');
  assert.equal(diagnostic?.payload.status, 'failed');
  assert.deepEqual(diagnostic.payload.details, { providerFailure: { code: 'invalid_request_error', status: 400 } });
});

for (const protocol of ['chat', 'responses']) test(`${protocol}: settings and reply route change without replacing the Assistant's cached prefix`, async t => {
  const requests = [];
  let preferredName = 'Lin';
  const enabled = { recognition: { topic: 'useful updates' }, confirmedAt: '2026-12-01T08:00:00Z', beforeExecution: 'ask', report: 'important' };
  let preferences = enabled;
  const wire = request => protocol === 'chat' ? toChatCompletionsParams(request).messages : toResponsesCreateParams(request).input;
  const f = fixture(t, { async *stream(request) {
    requests.push(structuredClone(request));
    yield* reply(request, { text: 'Reply ' + requests.length });
  } }, undefined, undefined, undefined, undefined, { preferredName: async () => preferredName, eventPreferences: () => preferences });
  let app = f.create();
  const send = (key, profile, extra = {}) => app.assistant.command({ action: 'turn', sessionId: id,
    parent: { ...parent, turnId: key }, profile: assistantProfileSchema.parse(profile), entry: { ...entry(key), ...extra } });
  send('first', { persona: 'Original personality' });
  await until(() => requests.length === 1 && !app.read().busy);
  preferredName = '';
  preferences = { ...enabled, confirmedAt: undefined };
  send('bridge', { persona: '  Revised persona {{value:sample}}  ' }, { botSourceRef: 'webhook:fixture' });
  await until(() => requests.length === 2 && !app.read().busy);
  app.assistant.close();
  app = f.create();
  send('local', { persona: '  Revised persona {{value:sample}}  ' });
  await until(() => requests.length === 3 && !app.read().busy);
  assert.ok(requests.every(request => request.messages[0].content === requests[0].messages[0].content));
  for (let i = 1; i < requests.length; i++) {
    const previous = wire(requests[i - 1]);
    assert.deepEqual(wire(requests[i]).slice(0, previous.length), previous);
  }
  const latest = name => requests[2].messages.filter(message => message.name === name).map(message => JSON.parse(message.content));
  assert.deepEqual(latest('registered_user_profile'), [{ preferredName: 'Lin' }, { preferredName: '' }]);
  assert.deepEqual(latest('confirmed_preferences').map(item => item.proactive), [true, false]);
  assert.deepEqual(latest('assistant_profile').map(item => item.persona), ['Original personality', '  Revised persona {{value:sample}}  ']);
  assert.match(requests[1].messages.findLast(message => message.name === 'turn_runtime_context').content, /"structuredQuestions":false/);
  assert.doesNotMatch(requests[2].messages.findLast(message => message.name === 'turn_runtime_context').content, /"structuredQuestions":false/);
});

for (const protocol of ['chat', 'responses']) test(`${protocol}: assistant preserves actual provider prefix, reasoning and tool exchanges across turns and restart`, async t => {
  const requests = [], calls = [{ id: 'page', name: 'page_write', args: { content: '## Result\nA written result.' } },
    { id: 'dispatch', name: 'subagent', args: { prompt: 'Read the report' } }];
  const reasoning = 'Need to record a result and delegate the requested follow-up.';
  const replay = protocol === 'chat' ? { format: 'openai.chat_completions.v1', data: { reasoning_content: reasoning } }
    : { format: 'openai.responses.output.v1', data: { items: [
      { type: 'reasoning', id: 'reasoning-1', summary: [{ type: 'summary_text', text: reasoning }], encrypted_content: 'opaque-fixture' },
      ...calls.map(c => ({ type: 'function_call', id: `item-${c.id}`, call_id: c.id, name: c.name, arguments: JSON.stringify(c.args), status: 'completed' })),
    ] } };
  let delegated = 0;
  const wire = request => protocol === 'chat' ? toChatCompletionsParams(request, 'https://api.deepseek.com').messages : toResponsesCreateParams(request).input;
  const diagnostics = [];
  const eventLog = new InMemoryRuntimeEventLog({ persistence: { load: () => [], append: event => diagnostics.push(event) } });
  let observations = 0;
  eventLog.observe(() => observations++);
  const usage = { inputTokens: 3000, outputTokens: 40, cachedInputTokens: 2300, cacheWriteTokens: 500 };
  const f = fixture(t, { async *stream(request, options) {
    requests.push(structuredClone(request));
    options.onInputProjection({ format: protocol, transport: 'full', parameterDigests: {},
      inputDigests: wire(request).map(item => createHash('sha256').update(JSON.stringify(item)).digest('hex')) });
    yield* reply(request, requests.length === 1 ? { calls, reasoning, replay, usage } : { text: `Answer ${requests.length}`, usage });
  } }, async () => { delegated++; return { status: 'accepted' }; }, undefined, undefined, eventLog);
  const first = f.create(); first.send('first', 'voice'); await until(() => !first.read().busy);
  assert.equal(first.read().error, '');
  const previous = wire(requests[1]);
  const originalAssistant = requests[1].messages.find(m => m.role === 'assistant' && m.toolCalls.length);
  assert.equal(originalAssistant.reasoningContent, reasoning);
  assert.ok(modelReplayMatches(originalAssistant, requests[1]));
  if (protocol === 'chat') assert.ok(previous.some(m => m.reasoning_content === reasoning));
  else assert.ok(previous.some(m => m.type === 'reasoning' && m.encrypted_content === 'opaque-fixture'));
  first.send('second'); await until(() => !first.read().busy);
  assert.deepEqual(wire(requests[2]).slice(0, previous.length), previous);
  first.assistant.close();
  const restarted = f.create(); restarted.send('third'); await until(() => !restarted.read().busy);
  const journalTrace = restarted.journal.readCacheChain(id).recent;
  assert.equal(journalTrace.length, 4);
  assert.deepEqual(journalTrace.map(row => row.prefix), ['initial', 'preserved', 'preserved', 'preserved']);
  assert.ok(journalTrace.every(row => row.cachedInputTokens === usage.cachedInputTokens && row.inputTokens === usage.inputTokens));
  assert.equal(restarted.read().error, '');
  assert.equal(requests.length, 4, 'diagnostics reuse the four foreground calls');
  const projections = diagnostics.filter(event => event.kind === 'provider_input_observed');
  assert.deepEqual(projections.map(event => event.payload.requestOrdinal), [1, 2, 3, 4]);
  assert.deepEqual(projections.map(event => event.payload.previousProjectionAvailable), [false, true, true, true]);
  assert.ok(projections.every(event => !event.payload.frozenPrefixBreak));
  assert.equal(diagnostics.filter(event => event.kind === 'cache_chain_observed').length, 4);
  assert.equal(diagnostics.filter(event => event.kind === 'turn_terminal').length, 3);
  assert.equal(observations, 0, 'cache diagnostics must not trigger event predicates');
  const usageEvents = diagnostics.filter(event => event.kind === 'model_request_usage');
  assert.equal(usageEvents.length, requests.length);
  for (const [i, observation] of usageEvents.entries()) {
    assert.equal(observation.turnId, projections[i].turnId);
    assert.equal(observation.payload.providerInputSequence, projections[i].sequence);
    assert.equal(observation.payload.cachedInputTokens, usage.cachedInputTokens);
    assert.equal(observation.payload.cacheWriteTokens, usage.cacheWriteTokens);
  }
  const second = wire(requests[2]);
  assert.deepEqual(wire(requests[3]).slice(0, second.length), second);
  for (const request of requests) validateConversation(request.messages);
  assert.equal(delegated, 1, 'restoring model history does not redispatch a child');
  assert.equal(requests[3].messages.filter(m => m.role === 'tool').length, 2);
  assert.equal(requests[3].messages.filter(m => m.role === 'assistant' && m.content.startsWith('## Result')).length, 0, 'page_write is not reinserted as a new model message');
  assert.equal(restarted.journal.read(id).filter(m => m.source === 'page').length, 1);
  assert.ok(restarted.journal.read(id).every(m => !('reasoningContent' in m) && m.role !== 'tool'), 'UI journal excludes reasoning and tool receipts');
  restarted.assistant.command({ action: 'reset', sessionId: id });
  assert.deepEqual(new ConversationJournal(f.root).modelHistory(id).read().messages, []);
  assert.equal(new ConversationJournal(f.root).readCacheChain(id), undefined);
});

for (const protocol of ['chat', 'responses']) test(`${protocol}: a late report appends its published reply and preserves the foreground cache prefix`, async t => {
  const requests = [];
  const eventLog = new InMemoryRuntimeEventLog();
  const params = request => protocol === 'chat' ? toChatCompletionsParams(request) : toResponsesCreateParams(request);
  const wire = request => protocol === 'chat' ? params(request).messages : params(request).input;
  const f = fixture(t, { async *stream(request, options) {
    requests.push(structuredClone(request));
    options.onInputProjection({ format: protocol, transport: 'full', parameterDigests: {},
      inputDigests: wire(request).map(item => createHash('sha256').update(JSON.stringify(item)).digest('hex')) });
    if (request.metadata.assistantReportId) {
      assert.equal(request.providerState, undefined);
      if (!request.messages.some(message => message.role === 'tool')) {
        yield* reply(request, { calls: [{ id: 'private-inspection', name: 'tasks', args: { action: 'inspect' } }] });
        return;
      }
      yield* reply(request, { text: 'Final update for the original request.' });
    } else {
      const text = request.messages.at(-1).content === 'Are the Werewolf seats using subagents?'
        ? 'The seats still use built-in bots.' : 'Foreground reply.';
      yield* reply(request, { text });
    }
  } }, undefined, undefined, undefined, eventLog);
  const app = f.create();
  app.assistant.command({ action: 'turn', sessionId: id,
    entry: entry('game-question', 'Are the Werewolf seats using subagents?'), profile: assistantProfileSchema.parse({}),
    parent: { ...parent, turnId: 'game-question-turn' } });
  await until(() => requests.length === 1 && !app.read().busy);
  app.assistant.command({ action: 'turn', sessionId: id, entry: entry('original', 'Connect the subagents.'), profile: assistantProfileSchema.parse({}),
    parent: { ...parent, turnId: 'original-turn',
      providerState: { strategy: 'response_chain', previousResponseId: 'old-response', inputMessageOffset: 1 } } });
  await until(() => requests.length === 2 && !app.read().busy);
  app.send('newer');
  await until(() => requests.length === 3 && !app.read().busy);
  const beforeReport = requests[2];
  const prefix = wire(beforeReport);
  const cacheBefore = app.journal.readCacheChain(id);
  assert.equal(cacheBefore.requestOrdinal, 3);
  const before = app.read().entries;

  const at = new Date().toISOString();
  app.assistant.notifyTeamResult({ id: 'completed-run', teamId: 'team', parentSessionId: id, parentTurnId: 'original-turn',
    originMessageIds: ['original'], status: 'completed', createdAt: at, updatedAt: at, workflow: { nodes: [] }, nodes: [] });
  await until(() => requests.length === 5 && !app.read().busy);
  const published = app.read().entries.at(-1);
  assert.equal(published.content, 'Final update for the original request.');
  assert.deepEqual(published.responseTo, ['original']);
  assert.deepEqual(app.read().entries.slice(0, before.length), before);
  assert.deepEqual(app.journal.readCacheChain(id), cacheBefore);
  const report = requests[3];
  assert.equal(params(report).previous_response_id, undefined);
  const assignment = JSON.parse(report.messages.find(message => message.name === 'delegated_user_request').content);
  assert.deepEqual(assignment.previousExchange.map(message => message.text),
    ['Are the Werewolf seats using subagents?', 'The seats still use built-in bots.']);

  app.assistant.close();
  const restarted = f.create();
  restarted.send('later-user-message');
  await until(() => requests.length === 6 && !restarted.read().busy);
  const latest = requests[5];
  assert.deepEqual(latest.messages.slice(0, beforeReport.messages.length), beforeReport.messages);
  assert.deepEqual(wire(latest).slice(0, prefix.length), prefix);
  assert.equal(params(latest).prompt_cache_key, params(beforeReport).prompt_cache_key);
  assert.equal(restarted.journal.readCacheChain(id).requestOrdinal, 4);
  const dialogue = latest.messages.filter(message => !message.name && (message.role === 'user' || message.role === 'assistant'));
  assert.deepEqual(dialogue.map(message => message.content), [
    'Are the Werewolf seats using subagents?', 'The seats still use built-in bots.',
    'Connect the subagents.', 'Foreground reply.', 'newer', 'Foreground reply.', 'later-user-message',
  ]);
  assert.deepEqual(latest.messages.slice(-5).map(message => message.name ?? message.content), [
    'Foreground reply.', 'published_report_reference', 'published_report_content', 'turn_runtime_context', 'later-user-message',
  ]);
  assert.deepEqual(latest.messages.at(-3), { role: 'user', name: 'published_report_content',
    visibility: 'internal', content: published.content });
  assert.ok(!latest.messages.some(message => message.name === 'delegated_user_request' || message.name === 'background_task_result' ||
    message.role === 'tool' && message.toolCallId === 'private-inspection'));
});

test('legacy published report pairs replay as internal facts at their original indices', t => {
  const f = fixture(t, { async *stream() { assert.fail('no inference required'); } });
  const { journal } = f.create();
  const reference = { role: 'user', name: 'published_report_reference', visibility: 'internal', content: '{"responseTo":["original"]}' };
  const reply = { role: 'assistant', content: 'Previously sent report.', toolCalls: [] };
  journal.modelHistory(id).append([reference, reply], ['old-report']);
  const replay = new ConversationJournal(f.root).modelHistory(id).read();
  assert.equal(replay.messages.length, 2);
  assert.deepEqual(replay.messages, [reference, { role: 'user', name: 'published_report_content', visibility: 'internal', content: reply.content }]);
  assert.ok(replay.entryIds.has('old-report'));
});

test('a same-task result received during a foreground tool travels with its receipt into the next request', async t => {
  const requests = [];
  const tool = Promise.withResolvers();
  let executing = false;
  t.after(tool.resolve);
  const f = fixture(t, { async *stream(request) {
    requests.push(structuredClone(request));
    if (requests.length === 1) yield* reply(request, { calls: [{ id: 'dispatch', name: 'subagent', args: { prompt: 'Check A' } }] });
    else yield* reply(request, { text: 'The tool and background result are ready.' });
  } }, async () => {
    executing = true;
    await tool.promise;
    return { status: 'accepted' };
  });
  const app = f.create();
  app.send('original');
  await until(() => executing);
  const at = new Date().toISOString();
  app.assistant.notifyTeamResult({ id: 'completed-during-tool', teamId: 'team', parentSessionId: id, parentTurnId: 'turn-original',
    originMessageIds: ['original'], status: 'completed', createdAt: at, updatedAt: at, workflow: { nodes: [] }, nodes: [] });
  assert.equal(requests.length, 1);
  tool.resolve();
  await until(() => requests.length === 2 && !app.read().busy);
  const wire = request => toChatCompletionsParams(request).messages;
  assert.deepEqual(wire(requests[1]).slice(0, wire(requests[0]).length), wire(requests[0]));
  const messages = requests[1].messages;
  const receipt = messages.findIndex(message => message.role === 'tool' && message.toolCallId === 'dispatch');
  assert.ok(receipt > 0 && messages[receipt - 1].toolCalls.some(call => call.id === 'dispatch'));
  assert.ok(messages.findIndex(message => message.name === 'background_task_result') > receipt);
  assert.equal(requests[1].metadata.assistantReportId, undefined);
  assert.deepEqual(app.read().entries.filter(message => message.role === 'assistant').map(message => message.responseTo), [['original']]);
});

test('new input arriving during a tool preserves the cache prefix and enters the current response once', async t => {
  const gate = Promise.withResolvers(), requests = [];
  const f = fixture(t, { async *stream(request) {
    requests.push(structuredClone(request));
    yield* reply(request, requests.length === 1 ? { calls: [{ id: 'dispatch', name: 'subagent', args: { prompt: 'Read' } }] } : { text: 'Done' });
  } }, async () => { await gate.promise; return { status: 'accepted' }; });
  t.after(gate.resolve);
  const app = f.create(); app.send('first'); await until(() => requests.length === 1);
  app.send('correction'); gate.resolve(); await until(() => !app.read().busy);
  assert.equal(app.read().error, ''); assert.equal(requests.length, 2);
  assert.deepEqual(requests[1].messages.slice(0, requests[0].messages.length), requests[0].messages);
  assert.equal(requests[1].messages.filter(m => m.content === 'correction').length, 1);
  assert.equal(requests[1].messages.filter(m => m.toolCallId === 'dispatch').length, 1);
  assert.equal(requests[1].messages.at(-1).content, 'correction');
  validateConversation(requests[1].messages);
});

test('Assistant timestamps each input and task result once, preserving clocks across retries and restart', async t => {
  const requests = [];
  const f = fixture(t, { async *stream(request) {
    requests.push(structuredClone(request)); yield* reply(request, { text: 'Ready.' });
  } });
  const send = async (app, key, createdAt) => {
    app.assistant.command({ action: 'turn', sessionId: id, entry: { ...entry(key), createdAt }, parent, profile: assistantProfileSchema.parse({}) });
    await until(() => !app.read().busy); assert.equal(app.read().error, '');
  };
  const clocks = request => request.messages.filter(m => m.name === 'turn_runtime_context');
  const first = f.create();
  await send(first, 'old day', '2026-11-02T07:58:00.000Z');
  const oldPrefix = requests.at(-1).messages;
  first.assistant.close();
  const restarted = f.create();
  await send(restarted, 'today', '2026-11-04T04:47:39.000Z');
  assert.deepEqual(requests.at(-1).messages.slice(0, oldPrefix.length), oldPrefix);
  assert.equal(clocks(requests.at(-1)).length, 2);
  assert.match(clocks(requests.at(-1)).at(-1).content, /Snapshot at message submission \(UTC\): 2026-11-04T04:47:39.000Z/);
  assert.equal(requests.at(-1).messages.at(-2).name, 'turn_runtime_context');
  assert.equal(requests.at(-1).messages.at(-1).content, 'today');
  const retry = async () => {
    restarted.assistant.command({ action: 'retry', sessionId: id, parent, profile: assistantProfileSchema.parse({}) });
    await until(() => !restarted.read().busy); assert.equal(restarted.read().error, '');
  };
  await retry();
  assert.equal(clocks(requests.at(-1)).length, 2, 'retry must not replace a submitted timestamp or duplicate context');
  restarted.journal.append(id, { ...entry('task-result', 'Task finished.'), source: 'task', createdAt: '2026-11-04T04:51:01.000Z' });
  await retry();
  assert.equal(clocks(requests.at(-1)).length, 1, 'a report carries only its own submission clock');
  assert.match(clocks(requests.at(-1)).at(-1).content, /2026-11-04T04:51:01.000Z/);
  assert.equal(requests.at(-1).messages.at(-1).name, 'background_task_result');
  assert.ok(clocks(requests.at(-1)).every(m => m.visibility === 'internal'));
  assert.ok(!restarted.read().entries.some(e => e.content.includes('<time_context>')), 'clock metadata stays outside visible chat text');
  requests.forEach(request => validateConversation(request.messages));
});

test('verification reuses its assignment brief and retains new corrections or a compacted assignment', async t => {
  const requests = [];
  const f = fixture(t, { async *stream(request) {
    requests.push(request); yield* reply(request, { text: 'Acknowledged.' });
  } });
  const app = f.create();
  app.send('assignment'); await until(() => !app.read().busy);
  const finish = async taskId => {
    app.journal.append(id, { ...entry(taskId), source: 'task', visibility: 'internal', responseTo: ['assignment'] });
    app.assistant.command({ action: 'retry', sessionId: id, parent, profile: assistantProfileSchema.parse({}) });
    await until(() => !app.read().busy);
    assert.equal(app.read().error, '');
    const messages = requests.at(-1).messages;
    assert.equal(messages.at(-1).content, taskId);
    return messages.filter(m => m.name === 'delegated_user_request').map(m => JSON.parse(m.content));
  };
  const original = await finish('result');
  assert.equal(original.length, 1);
  assert.deepEqual(original[0].conversation.map(({role, text}) => [role, text]), [['user', 'assignment'], ['assistant', 'Acknowledged.']]);
  assert.equal(requests.at(-1).messages.filter(m => m.role === 'user' && !m.name && m.content === 'assignment').length, 0);
  const request = requests.at(-1), wake = request.messages.at(-2), fact = request.messages.at(-1);
  assert.equal(wake.name, 'async_task_delivery');
  assert.match(wake.content, /shown to the user = true/);
  assert.equal(wake.role, 'developer');
  assert.equal(fact.role, 'user');
  assert.equal(fact.visibility, 'internal');
  for (const [wire, noticeRole] of [[toResponsesCreateParams(request).input, 'developer'],
    [toChatCompletionsParams(request).messages, 'user']]) {
    assert.deepEqual(wire.slice(-2).map(m => m.role), [noticeRole, 'user']);
    const content = wire.at(-2).content;
    const blocks = typeof content === 'string' ? [content] : content.map(block => block.text);
    assert.ok(blocks.some(text => text?.includes(wake.content)), 'the wire carries the complete notice with its original line breaks');
    assert.ok(JSON.stringify(wire.at(-1).content).includes('background_task_result'));
  }
  const anthropic = toAnthropicMessagesParams(request);
  assert.ok(!JSON.stringify(anthropic.system).includes(wake.content));
  const last = anthropic.messages.at(-1);
  assert.equal(last.role, 'user');
  const parts = last.content.map(part => part.text);
  assert.ok(parts.findIndex(text => text.includes(wake.content)) >= 0);
  assert.ok(parts.findIndex(text => text.includes(wake.content)) < parts.findIndex(text => text.includes('background_task_result')));
  const verification = await finish('verification');
  assert.equal(verification.length, 1);
  assert.deepEqual(verification[0].conversation.slice(0, 2), original[0].conversation);
  assert.deepEqual(verification[0].conversation.slice(2).map(({role, text}) => [role, text]), [['assistant', 'Acknowledged.']]);
  app.send('separate-task'); await until(() => !app.read().busy);
  app.assistant.command({ action: 'turn', sessionId: id, entry: { ...entry('correction'), replyTo: { messageId: 'assignment' } },
    parent: { ...parent, turnId: 'correction-turn' }, profile: assistantProfileSchema.parse({}) });
  await until(() => !app.read().busy);
  const corrected = await finish('revised-result');
  assert.equal(corrected.length, 1);
  assert.deepEqual(corrected[0].conversation.filter(message => message.role === 'user').map(message => message.messageId), ['assignment', 'correction']);
  assert.deepEqual(corrected[0].conversation.slice(0, 3), verification[0].conversation);
  assert.equal(corrected[0].conversation.at(-2).messageId, 'correction');
  assert.equal(corrected[0].conversation.at(-1).role, 'assistant');
  assert.ok(!corrected[0].conversation.some(message => message.text === 'separate-task' ||
    message.messageId === app.read().entries.find(reply => reply.responseTo?.includes('separate-task')).id));
  const history = app.journal.modelHistory(id);
  history.checkpoint(history.read().messages.length, 'Prior work');
  const compacted = await finish('post-checkpoint');
  assert.equal(compacted.length, 1);
  assert.deepEqual(compacted[0].conversation.filter(message => message.role === 'user'), corrected[0].conversation.filter(message => message.role === 'user'));
  assert.ok(!requests.at(-1).messages.some(m => m.name === 'conversation_memory'));
});

test('a reopened report for an unquoted desktop follow-up keeps the preceding exchange separate from its assignment', async t => {
  const requests = [];
  const f = fixture(t, { async *stream(request) {
    requests.push(request);
    const texts = ['Five seats still use built-in bots.', 'Checking the connection.', 'New topic acknowledged.', 'The connection probe finished.'];
    yield* reply(request, { text: texts[requests.length - 1] });
  } });
  let app = f.create();
  for (const [key, text] of [
    ['game-question', 'Are the five Werewolf seats connected to real subagents?'],
    ['connect-seats', 'Connect the subagents.'],
    ['other-topic', 'Open an unrelated workspace.'],
  ]) {
    app.assistant.command({ action: 'turn', sessionId: id, entry: entry(key, text),
      parent: { ...parent, turnId: key }, profile: assistantProfileSchema.parse({}) });
    await until(() => !app.read().busy);
  }
  const foreground = requests[1];
  assert.ok(foreground.messages.some(m => m.content === 'Are the five Werewolf seats connected to real subagents?'));
  assert.ok(foreground.messages.some(m => m.content === 'Five seats still use built-in bots.'));
  const history = app.journal.modelHistory(id);
  history.checkpoint(history.read().messages.length, 'Prior work archived.');
  app.assistant.close();
  app = f.create();
  app.journal.append(id, { ...entry('probe-result'), source: 'task', visibility: 'internal', responseTo: ['connect-seats'] });
  app.assistant.command({ action: 'retry', sessionId: id, parent, profile: assistantProfileSchema.parse({}) });
  await until(() => !app.read().busy);
  assert.equal(app.read().error, '');
  const report = requests.at(-1);
  const brief = JSON.parse(report.messages.find(m => m.name === 'delegated_user_request').content);
  assert.deepEqual(brief.previousExchange.map(({ role, text }) => [role, text]),
    [['user', 'Are the five Werewolf seats connected to real subagents?'], ['assistant', 'Five seats still use built-in bots.']]);
  assert.deepEqual(brief.conversation.map(({ role, text }) => [role, text]),
    [['user', 'Connect the subagents.'], ['assistant', 'Checking the connection.']]);
  assert.doesNotMatch(JSON.stringify(report.messages), /unrelated workspace|New topic acknowledged|Prior work archived/);
  assert.deepEqual(report.metadata.assistantEventEvidence.map(item => item.id), ['connect-seats']);
  assert.equal(report.messages.at(-1).content, 'probe-result');
  assert.deepEqual(app.read().entries.find(item => item.content === 'The connection probe finished.').responseTo, ['connect-seats']);
});

test('an identical user prompt in a later assignment cannot claim an earlier file verification', async t => {
  const requests = [];
  const f = fixture(t, { async *stream(request) {
    requests.push(request); yield* reply(request, { text: 'Acknowledged.' });
  } });
  let app = f.create();
  for (const key of ['first-file', 'second-file']) {
    app.assistant.command({ action: 'turn', sessionId: id, entry: entry(key, 'Verify the file'),
      parent: { ...parent, turnId: key }, profile: assistantProfileSchema.parse({}) });
    await until(() => !app.read().busy);
  }
  app.assistant.close();
  app = f.create();
  app.journal.append(id, { ...entry('first-file-result'), source: 'task', visibility: 'internal', responseTo: ['first-file'] });
  app.assistant.command({ action: 'retry', sessionId: id, parent, profile: assistantProfileSchema.parse({}) });
  await until(() => !app.read().busy);
  assert.equal(app.read().error, '');
  const messages = requests.at(-1).messages;
  assert.equal(messages.filter(m => m.role === 'user' && !m.name && m.content === 'Verify the file').length, 0);
  const brief = JSON.parse(messages.findLast(m => m.name === 'delegated_user_request').content);
  assert.deepEqual(brief.conversation.filter(message => message.role === 'user').map(message => message.messageId), ['first-file']);
  assert.equal(messages.at(-1).content, 'first-file-result');
});

test('restart consumes a journaled result even after its worker has been removed', async t => {
  const requests = [];
  const f = fixture(t, { async *stream(request) {
    requests.push(request); yield* reply(request, { text: requests.length === 1 ? 'I will check.' : 'File verified.' });
  } });
  let app = f.create();
  app.send('assignment'); await until(() => !app.read().busy);
  const receipt = { ...entry('journaled-result'), source: 'task', visibility: 'internal', responseTo: ['assignment'],
    content: JSON.stringify({ taskId: 'verify', status: 'completed', result: 'File verified.' }) };
  const ref = { sessionId: id, taskId: 'verify', attempt: 'original-attempt' };
  app.journal.append(id, receipt, undefined, ref);
  app.assistant.close();
  for (let restart = 0; restart < 2; restart++) {
    app = f.create(); app.assistant.restore(parent, assistantProfileSchema.parse({}));
    await until(() => !app.read().busy);
    assert.deepEqual(app.journal.modelHistory(id).read().taskResults, [ref]);
    assert.equal(app.read().entries.filter(e => e.role === 'assistant' && e.content === 'File verified.').length, 1);
    app.assistant.close();
  }
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1].messages.filter(m => m.name === 'background_task_result').map(m => m.content), [receipt.content]);
});

test('interrupted persisted tools receive an explicit unknown receipt without replaying side effects', async t => {
  const requests = [];
  const f = fixture(t, { async *stream(request) { requests.push(request); yield* reply(request, { text: 'Check current state first.' }); } }, () => assert.fail('must not redispatch'));
  const journal = new ConversationJournal(f.root);
  journal.append(id, entry('old'));
  journal.modelHistory(id).append([{ role: 'user', content: 'old' }, { role: 'assistant', content: '', toolCalls: [
    { id: 'first-call', name: 'subagent', argumentsText: '{}' }, { id: 'second-call', name: 'page_write', argumentsText: '{}' },
  ] }, { role: 'tool', toolCallId: 'first-call', content: '{"status":"accepted"}' }], ['old']);
  const modelFile = readdirSync(f.root).find(name => name.endsWith('.model.jsonl'));
  appendFileSync(join(f.root, modelFile), '{"type":"append",');
  const app = f.create(); app.send('new'); await until(() => !app.read().busy);
  assert.equal(app.read().error, ''); validateConversation(requests[0].messages);
  const receipts = requests[0].messages.filter(m => m.role === 'tool');
  assert.equal(receipts.length, 2); assert.equal(receipts[0].content, '{"status":"accepted"}');
  assert.equal(JSON.parse(receipts[1].content).code, 'interrupted_tool_execution');
  assert.equal(requests[0].messages.at(-1).content, 'new');
});

test('large configured assistant context is not compacted at the old 20k-character threshold', async t => {
  const requests = [];
  const f = fixture(t, { async *stream(request) { requests.push(request); yield* reply(request, { text: 'Done' }); } });
  const app = f.create();
  for (let i = 0; i < 8; i++) app.journal.append(id, entry(`old-${i}`, `Important context ${i}. `.repeat(400)));
  app.send('latest'); await until(() => !app.read().busy);
  assert.equal(app.read().error, ''); assert.equal(requests.length, 1);
  assert.equal(requests[0].messages.filter(m => m.role === 'user' && !m.name).length, 9);
  assert.equal(requests[0].messages.filter(m => m.name === 'turn_runtime_context').length, 9);
  assert.ok(!requests[0].tools.some(tool => tool.name === 'checkpoint_context'));
});

test('pressure checkpoints complete tool exchanges, retains source, and restores the compact prefix after restart', async t => {
  const requests = [], registry = new ToolRegistry();
  const environment = new RuntimeEnvironment();
  registerContextCompactionTool(registry, () => assert.fail('only the maintenance transaction accepts a checkpoint'));
  const f = fixture(t, { async *stream(request) {
    requests.push(structuredClone(request));
    yield* reply(request, request.tools[0]?.name === 'checkpoint_context'
      ? { calls: [{ id: `checkpoint-${requests.length}`, name: 'checkpoint_context', args: { updates: [{ source: 0, summary: 'The report was inspected. Keep its constraints and wait for the user.' }] } }] }
      : { text: 'Ready.' });
  } }, undefined, () => registry.definitions().find(tool => tool.name === 'checkpoint_context'), environment);
  const app = f.create(); app.journal.append(id, entry('old'));
  const originalEnvironment = await environment.message(parent, []);
  app.journal.modelHistory(id).append([{ role: 'user', content: 'old' },
    originalEnvironment,
    { role: 'assistant', content: '', toolCalls: [{ id: 'old-call', name: 'subagent', argumentsText: '{"prompt":"Inspect"}' }] },
    { role: 'tool', toolCallId: 'old-call', content: 'receipt-marker: Important report constraints. '.repeat(4000) },
    { role: 'assistant', content: 'Report received.', toolCalls: [] }], ['old']);
  app.assistant.command({ action: 'turn', sessionId: id, entry: entry('new'), parent: { ...parent, maxOutputTokens: 1000, metadata: { contextWindowTokens: 8000 } }, profile: assistantProfileSchema.parse({}) });
  await until(() => !app.read().busy); assert.equal(app.read().error, '');
  const maintenance = requests.filter(r => r.tools[0]?.name === 'checkpoint_context');
  assert.ok(maintenance.some(r => JSON.stringify(r.messages).includes('old-call') && JSON.stringify(r.messages).includes('receipt-marker')));
  const before = requests.at(-1); validateConversation(before.messages);
  for (const name of ['assistant_profile', 'confirmed_preferences', 'registered_user_profile']) {
    assert.equal(before.messages.filter(m => m.name === name).length, 1, name);
  }
  assert.ok(before.messages.some(m => m.name === 'conversation_memory'));
  assert.ok(!before.messages.some(m => m.role === 'tool'));
  const observations = request => request.messages.filter(m => m.name === 'runtime_environment').map(m => JSON.parse(m.content));
  const guide = JSON.parse(originalEnvironment.content).observation;
  assert.ok(guide);
  assert.deepEqual(observations(before).map(fact => [fact.kind, fact.observation]),
    [['update', undefined], ['snapshot', guide]], 'the surviving delta is followed by a complete baseline');
  const source = readFileSync(join(f.root, readdirSync(f.root).find(n => n.endsWith('.model.jsonl'))), 'utf8');
  assert.ok(source.includes('receipt-marker') && source.includes('old-call'), 'original exchanges remain available in the append-only log');
  app.assistant.close(); const restarted = f.create(); restarted.send('follow-up'); await until(() => !restarted.read().busy);
  assert.equal(restarted.read().error, '');
  assert.deepEqual(requests.at(-1).messages.slice(0, before.messages.length), before.messages);
  assert.deepEqual(observations(requests.at(-1)).filter(fact => fact.observation).map(fact => fact.observation), [guide]);
  const beforeWire = toResponsesCreateParams(before).input;
  assert.deepEqual(toResponsesCreateParams(requests.at(-1)).input.slice(0, beforeWire.length), beforeWire);
});

test('foreground pressure retains exact correction and compact receipts without waiting for a summary', async t => {
  const requests = [];
  const f = fixture(t, { async *stream(request) {
    requests.push(request);
    yield* reply(request, { text: 'Acknowledged.' });
  } });
  const app = f.create(), history = app.journal.modelHistory(id);
  const correction = 'Correction: cancel AC-19. Do not publish AC-91.';
  history.append([{ role: 'user', content: 'Publish AC-19.' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'task-check', name: 'tasks', argumentsText: '{}' }] },
    { role: 'tool', toolCallId: 'task-check', content: JSON.stringify({ job: 'AC-19', status: 'running', log: 'progress '.repeat(7000) }) },
    { role: 'user', content: correction }, { role: 'assistant', content: 'Confirmed.', toolCalls: [] }]);
  app.assistant.command({ action: 'turn', sessionId: id, entry: entry('new'), parent: { ...parent,
    maxOutputTokens: 1500, metadata: { contextWindowTokens: 12000 } }, profile: assistantProfileSchema.parse({}) });
  await until(() => !app.read().busy);
  assert.equal(app.read().error, '');
  assert.equal(requests.length, 1);
  const messages = requests[0].messages;
  validateConversation(messages);
  assert.ok(messages.some(m => m.role === 'user' && m.content === correction));
  const receipt = JSON.parse(messages.find(m => m.toolCallId === 'task-check').content);
  assert.equal(receipt.job, 'AC-19'); assert.equal(receipt.status, 'running');
  assert.match(receipt._assistant_history.locator, /^conversation-history:/);
});

for (const protocol of ['chat', 'responses']) test(`${protocol}: a budgeted environment stays frozen across tools, appends, restart and live deltas`, async t => {
  const environment = new RuntimeEnvironment();
  t.after(() => environment.close());
  environment.register('operating', () => ({ state: 'x'.repeat(18000) }));
  let revision = 1;
  environment.register('progress', () => ({ revision }));
  const registry = new ToolRegistry(), requests = [];
  registerContextCompactionTool(registry, () => assert.fail('maintenance only'));
  const wire = request => protocol === 'chat' ? toChatCompletionsParams(request).messages : toResponsesCreateParams(request).input;
  let maintenance = 0;
  const f = fixture(t, { async *stream(request, options) {
    if (request.metadata.runtimeMaintenance === 'assistant_context_compaction') {
      yield* reply(request, { calls: [{ id: 'cp-' + ++maintenance, name: 'checkpoint_context',
        args: { updates: [{ source: 0, summary: 'Earlier request complete.' }] } }] });
      return;
    }
    requests.push(structuredClone(request));
    options.onInputProjection({ format: protocol, transport: 'full', parameterDigests: {},
      inputDigests: wire(request).map(item => createHash('sha256').update(JSON.stringify(item)).digest('hex')) });
    yield* reply(request, requests.length === 1
      ? { calls: [{ id: 'page', name: 'page_write', args: { content: 'A short result.' } }] }
      : { text: 'Done.' });
  } }, undefined, () => registry.definitions().find(tool => tool.name === 'checkpoint_context'), environment, new InMemoryRuntimeEventLog());
  let app = f.create();
  app.journal.modelHistory(id).append([{ role: 'user', content: 'Prior input.' },
    { role: 'assistant', content: 'old '.repeat(4200), toolCalls: [] }]);
  const send = async key => {
    app.assistant.command({ action: 'turn', sessionId: id, entry: entry(key), profile: assistantProfileSchema.parse({}),
      parent: { ...parent, turnId: key, maxOutputTokens: 8000, metadata: { contextWindowTokens: 24000 } } });
    await until(() => !app.read().busy);
    assert.equal(app.read().error, '');
  };
  await send('current');
  await send('next');
  app.assistant.close();
  app = f.create();
  await send('restart');
  revision++;
  await send('delta');
  assert.equal(maintenance, 1);
  assert.equal(requests.length, 5);
  assert.deepEqual(app.journal.readCacheChain(id).recent.map(r => r.prefix), ['initial', ...Array(4).fill('preserved')]);
  for (const [i, request] of requests.entries()) {
    const observations = request.messages.filter(m => m.name === 'runtime_environment').map(m => JSON.parse(m.content));
    assert.deepEqual(observations[0], { omitted: 'context_budget', incomplete: true });
    assert.equal(observations.length, i === 4 ? 2 : 1);
    if (i === 4) assert.deepEqual(observations[1].sections, { progress: { revision } });
    if (!i) continue;
    const previous = wire(requests[i - 1]);
    assert.deepEqual(wire(request).slice(0, previous.length), previous);
    assert.deepEqual(request.tools, requests[0].tools);
  }
  const original = app.journal.modelHistory(id).read().messages.find(m => m.name === 'runtime_environment');
  assert.equal(JSON.parse(original.content).sections.operating.state.length, 18000);
});

test('foreground compaction preserves the active user input when runtime metadata keeps the request under pressure', async t => {
  const requests = [], registry = new ToolRegistry();
  registerContextCompactionTool(registry, () => assert.fail('only the maintenance transaction accepts a checkpoint'));
  const checkpoint = () => registry.definitions().find(tool => tool.name === 'checkpoint_context');
  const correction = 'Use the new account. Cancel the previous action.';
  let snapshots = 0;
  const f = fixture(t, { async *stream(request) {
    requests.push(request);
    assert.ok(requests.length <= 3, 'Maintenance must finish even when an oversized runtime message is refreshed.');
    const summary = { updates: [{ source: 0, summary: 'Old account discussed.' }] };
    yield* reply(request, request.metadata.runtimeMaintenance === 'assistant_context_compaction'
      ? { calls: [{ id: 'checkpoint-' + requests.length, name: 'checkpoint_context', args: summary }] } : { text: 'Ready.' });
  } }, undefined, checkpoint, { modelObservation: () => ({ snapshot: { sections: {} },
    message: { role: 'user', name: 'runtime_environment', visibility: 'internal',
      content: 'runtime snapshot ' + (++snapshots) + ' ' + 'resource '.repeat(4000) } }) });
  const app = f.create();
  app.journal.modelHistory(id).append([{ role: 'user', content: 'Use the old account.' },
    { role: 'assistant', content: 'Old history is still around. '.repeat(600), toolCalls: [] }]);
  app.assistant.command({ action: 'turn', sessionId: id, entry: entry('current', correction), parent: { ...parent,
    maxOutputTokens: 1024, metadata: { contextWindowTokens: 8000 } }, profile: assistantProfileSchema.parse({}) });
  await until(() => !app.read().busy);
  assert.equal(app.read().error, '');
  assert.ok(requests.some(request => request.metadata.runtimeMaintenance === 'assistant_context_compaction'));
  assert.ok(requests.at(-1).messages.some(message => message.role === 'user' && !message.name && message.content === correction));
  const snapshot = requests.at(-1).messages.findLast(message => message.name === 'runtime_environment');
  assert.deepEqual(JSON.parse(snapshot.content), { omitted: 'context_budget', incomplete: true });
  assert.match(app.journal.modelHistory(id).read().messages.findLast(m => m.name === 'runtime_environment').content, /runtime snapshot/);
  assert.equal(requests.filter(r => r.metadata.runtimeMaintenance === 'assistant_context_compaction').length, 1);
});
