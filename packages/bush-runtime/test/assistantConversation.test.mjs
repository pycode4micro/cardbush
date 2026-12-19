import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, appendFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { delegatedRequestContext } from '../dist/assistantDelegationOrigins.js';
import { ConversationJournal } from '../dist/conversationJournal.js';
import { validateConversation } from '../dist/sessionStore.js';
import { AssistantConversation } from '../dist/assistantConversation.js';
import { InMemoryRuntimeEventLog, InMemoryRuntimeHost, SessionStore, ToolRegistry, SubagentTaskStore } from '../dist/index.js';
import { assistantProfileSchema, conversationalSubagentTools, isAssistantPageMessage, PERSONAL_ASSISTANT_SESSION as id } from '@cardbush/bush-protocol';
import { renderPromptTemplate } from '@cardbush/platform/prompts';
import { withToolDisplayTitle } from '../dist/toolDisplay.js';

const temporary = () => mkdtempSync(join(tmpdir(), 'assistant-conversation-'));
test('badge counts only new visible replies and survives journal replay without recounting duplicates', () => {
  const root = temporary(), journal = new ConversationJournal(root), session = 'personal-assistant';
  const at = '2026-01-01T08:05:00.000Z';
  const reply = id => ({ id, role: 'assistant', source: 'text', visibility: 'conversation', content: id, createdAt: at });
  journal.append(session, reply('a'));
  const initial = journal.replyStatus(session);
  assert.deepEqual(initial, { unread: 0, latest: { id: 'a', at } }, 'do not badge history on first use');
  for (const item of [{ ...reply('user'), role: 'user' }, { ...reply('internal'), visibility: 'internal' },
    { ...reply('private-voice'), source: 'voice' }, reply('b'), reply('b'), reply('c')]) journal.append(session, item);
  for (const source of [journal, new ConversationJournal(root)]) {
    assert.equal(source.replyStatus(session, initial.latest).unread, 2);
    assert.equal(source.replyStatus(session, { id: 'b', at }).unread, 1);
    assert.equal(source.replyStatus(session, { id: 'c', at }).unread, 0);
  }
  journal.forget(session);
  assert.deepEqual(journal.replyStatus(session, initial.latest), { unread: 0 });
});
test('a running tool is shown only for a live child belonging to the personal Assistant', async t => {
  const log = new InMemoryRuntimeEventLog(), tasks = new SubagentTaskStore();
  const host = new InMemoryRuntimeHost({ dataRoot: temporary(), eventLog: log, subagentTaskStore: tasks,
    provider: { async *stream() { assert.fail('status polling should not run a model'); } } });
  t.after(() => host.sendCommand({ kind: 'runtime.shutdown', payload: {} }));
  const activity = () => host.sendCommand({ kind: 'runtime.assistant_conversation', payload: { sessionId: id, action: 'activity' } });
  function start(parent, name) {
    const task = tasks.start({ parentSessionId: parent, parentTurnId: 'p', taskId: name,
      childSessionId: name, childTurnId: 'c', prompt: 'fixture', inheritContext: false, inheritedMessageCount: 0 });
    const identity = { sessionId: task.childSessionId, turnId: task.childTurnId, requestId: 'r' };
    log.append(identity, { kind: 'tool_running', payload: { toolCallId: 'i', toolName: name, ordinal: 0 } });
    return identity;
  }
  start('other', 'edit_file'); assert.deepEqual(await activity(), { activity: 'idle' });
  const child = start(id, 'read_file');
  assert.deepEqual(await activity(), { activity: 'working', toolName: 'read_file' });
  log.append(child, { kind: 'turn_terminal', payload: { status: 'completed', reason: 'complete', details: {} } });
  assert.equal((await activity()).toolName, undefined);
});
test('stopped child with a surviving running receipt is idle in the toolbar and stopped in task history', async () => {
  const events = [];
  const persistence = { load: () => events, append: event => events.push(event) };
  const previous = new SubagentTaskStore({ persistence });
  const child = previous.start({ parentSessionId: id, parentTurnId: 'parent-turn', taskId: 'old-task',
    childSessionId: 'child', childTurnId: 'child-turn', prompt: 'fixture', inheritContext: false, inheritedMessageCount: 0 });
  const log = new InMemoryRuntimeEventLog();
  log.append({ sessionId: child.childSessionId, turnId: child.childTurnId, requestId: 'fixture' },
    { kind: 'turn_terminal', payload: { status: 'stopped', reason: 'user', details: {} } });
  const restored = new SubagentTaskStore({ persistence });
  const host = new InMemoryRuntimeHost({ dataRoot: temporary(), eventLog: log, subagentTaskStore: restored,
    provider: { async *stream() { assert.fail('checking activity must not run a model'); } } });
  try {
    assert.equal(restored.get(id, child.taskId).status, 'running');
    const activity = await host.sendCommand({ kind: 'runtime.assistant_conversation', payload: { sessionId: id, action: 'activity' } });
    assert.equal(activity.activity, 'idle');
    const receipt = await host.sendCommand({ kind: 'runtime.get_subagent_task', payload: { parentSessionId: id, taskId: child.taskId } });
    assert.equal(receipt.status, 'stopped');
    assert.equal(new SubagentTaskStore({ persistence }).get(id, child.taskId).status, 'stopped');
  } finally { await host.sendCommand({ kind:'runtime.shutdown', payload:{} }); }
});
test('the title bar observes only personal Assistant work without opening a conversation or reading its history', () => {
  let running = 0, waiting = false, event = false;
  const eventIdentity = { eventId: 'schedule', turnId: 'event-run', title: 'Schedule check' };
  const assistant = new AssistantConversation({ read: () => assert.fail('read the transcript') }, {
    exists: () => false, tasks: () => assert.fail('copied complete task records'),
    runningTaskCount: session => { assert.equal(session, id); return running; },
    eventNeedsResponse: () => waiting, activeEvent: () => event ? eventIdentity : undefined,
  });
  const activity = () => assistant.command({ action: 'activity', sessionId: id });
  assert.deepEqual(activity(), { activity: 'idle' });
  running = 1; assert.deepEqual(activity(), { activity: 'working' });
  waiting = true; assert.deepEqual(activity(), { activity: 'waiting' });
  running = 0; waiting = false; event = true;
  assert.deepEqual(activity(), { activity: 'working', activeEvent: { ...eventIdentity, status: 'running' } });
  waiting = true;
  assert.deepEqual(activity(), { activity: 'waiting', activeEvent: { ...eventIdentity, status: 'waiting_user' } });
  event = false; waiting = false; assert.deepEqual(activity(), { activity: 'idle' });
  assert.throws(() => assistant.command({ action:'activity', sessionId:'ordinary-chat' }));
});
const entry = (key, content = '请帮我检查文件', role = 'user', source = 'text') => ({ id: key, content, role, source, visibility: 'conversation', createdAt: new Date().toISOString() });
const gate = () => { let resolve; const promise = new Promise(r => resolve = r); return { promise, resolve }; };
const until = async fn => { for (let i = 0; i < 400; i++) { if (await fn()) return; await new Promise(r => setTimeout(r, 10)); } assert.fail('condition timed out'); };
async function* response(request, { text = '', calls = [] } = {}) {
  const base = { protocol: 'bush.model_event.v1', requestId: request.requestId, createdAt: new Date().toISOString() };
  let sequence = 0;
  yield { ...base, sequence: sequence++, kind: 'response_started' };
  if (text) yield { ...base, sequence: sequence++, kind: 'text_delta', delta: text };
  for (const [index, call] of calls.entries()) yield { ...base, sequence: sequence++, kind: 'tool_call_delta', index, toolCallId: call.id,
    nameDelta: call.name, argumentsDelta: JSON.stringify(call.args) };
  yield { ...base, sequence, kind: 'response_completed', finishReason: calls.length ? 'tool_calls' : 'stop' };
}
const parent = (registry, voice = false) => ({ protocol: 'bush.session_turn_request.v1', requestId: 'assistant-request', sessionId: id,
  turnId: 'assistant-turn', model: 'fixture', prefixMessages: [{ role: 'system', content: 'Execution instructions only.' }],
  inputMessages: [{ messageId: 'input', message: { role: 'user', content: 'Check the files' } }], tools: registry?.definitions() ?? [],
  metadata: { assistantOutputMode: voice ? 'voice' : 'text' }, permissionMode: 'ask_for_approval' });

test('delivery facts wake the current Assistant without changing its configuration, reopening stopped work or crossing a reset', async t => {
  const journal = new ConversationJournal(temporary()), requests = [];
  const assistant = new AssistantConversation(journal, { exists: () => true, tasks: () => [], checkpoint: () => ({}),
    delegate: async () => assert.fail('delivery notification must not force delegation'), provider: { async *stream(request) {
      requests.push(request); yield* response(request, { text: 'Observed.' });
    } } });
  t.after(() => assistant.close());
  const sourceRef = 'webhook:original';
  assistant.command({ action: 'turn', sessionId: id, parent: parent(), profile: assistantProfileSchema.parse({}),
    entry: { ...entry('original'), botSourceRef: sourceRef }, generation: 0 });
  await until(() => !assistant.command({ action: 'read', sessionId: id }).busy);
  const update = { action: 'delivery-update', sessionId: id, generation: 0, sourceRef,
    result: { deliveryId: '11111111-1111-4111-8111-111111111111', status: 'delivered', deliveryConfirmed: true, filesSent: 1, textPartsSent: 1 } };
  assistant.command(update); await until(() => requests.length === 2 && !assistant.command({ action: 'read', sessionId: id }).busy);
  assert.ok(requests[1].messages.some(m => m.content.includes('bridge_delivery_result')));
  const notice = journal.read(id).find(e => e.id === 'bridge-delivery-' + update.result.deliveryId);
  assert.deepEqual(notice.responseTo, ['original']); assert.equal(notice.visibility, 'internal');
  assistant.command(update); assert.equal(requests.length, 2, 'one terminal fact is consumed once');
  assistant.command({ action: 'stop', sessionId: id });
  assistant.command({ ...update, result: { ...update.result, deliveryId: '22222222-2222-4222-8222-222222222222' } });
  assert.equal(requests.length, 2, 'a transport notification does not revoke a user stop');
  assistant.command({ action: 'reset', sessionId: id });
  assert.throws(() => assistant.command(update), /reset/);
  assert.equal(journal.read(id).length, 0);
});

test('a delivery fact accepted before Assistant configuration is consumed after restart restoration', async t => {
  const root = temporary(), journal = new ConversationJournal(root), sourceRef = 'webhook:restore';
  journal.append(id, { ...entry('original'), botSourceRef: sourceRef });
  journal.modelHistory(id).append([], ['original']);
  const dependencies = { exists: () => true, tasks: () => [], checkpoint: () => ({}), delegate: async () => ({}) };
  const first = new AssistantConversation(journal, dependencies);
  first.command({ action: 'delivery-update', sessionId: id, generation: 0, sourceRef,
    result: { deliveryId: '33333333-3333-4333-8333-333333333333', status: 'delivered', deliveryConfirmed: true, filesSent: 1, textPartsSent: 0 } });
  first.close();
  let calls = 0;
  const restored = new AssistantConversation(new ConversationJournal(root), { ...dependencies, provider: { async *stream(request) {
    calls++; assert.ok(request.messages.some(m => m.content.includes('bridge_delivery_result'))); yield* response(request, { text: 'Delivery observed.' });
  } } });
  t.after(() => restored.close());
  restored.restore(parent(), assistantProfileSchema.parse({}));
  await until(() => calls === 1 && !restored.command({ action: 'read', sessionId: id }).busy);
});

test('desktop corrections interrupt current reasoning and consume full input once before dispatch', async t => {
  const journal = new ConversationJournal(temporary()), held = gate(), requests = []; let actions = 0, firstSignal;
  const assistant = new AssistantConversation(journal, { exists: () => true, tasks: () => [], checkpoint: () => ({}),
    delegate: async () => { actions++; return { status: 'completed' }; }, provider: { async *stream(request, signal) {
      requests.push(request);
      if (requests.length === 1) { firstSignal = signal.signal; await held.promise; yield* response(request, { calls: [{ id: 'old', name: 'subagent', args: { prompt: 'Old action' } }] }); }
      else yield* response(request, { text: 'Canceled before dispatch.' });
    } } });
  t.after(() => { held.resolve(); assistant.close(); });
  const send = (input, delivery) => assistant.command({ action: 'turn', sessionId: id, entry: input, parent: parent(), profile: assistantProfileSchema.parse({}), ...(delivery ? { delivery } : {}) });
  send(entry('original', 'Run the old action')); await until(() => requests.length === 1);
  const correction = { ...entry('correction', 'Cancel the old action'), promptContext: [{ kind: 'preview-selection', content: 'Read only selection' }],
    attachments: [{ id: 'file', name: 'evidence.txt', path: 'C:/fixture/evidence.txt', type: 'document' }] };
  send(correction); send(correction);
  await until(() => requests.length === 2 && !assistant.command({ action: 'read', sessionId: id }).busy);
  held.resolve(); await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(firstSignal.aborted, true); assert.equal(actions, 0); assert.equal(requests.length, 2);
  assert.equal(requests[1].messages.filter(message => message.role === 'user' && message.content.includes('Cancel the old action')).length, 1);
  assert.match(JSON.stringify(requests[1].messages), /Read only selection/); assert.match(JSON.stringify(requests[1].messages), /evidence.txt/);
  assert.equal(journal.read(id).filter(item => item.role === 'assistant').length, 1);
  assert.deepEqual(journal.read(id).find(item => item.role === 'assistant').responseTo, ['original', 'correction']);
});

for (const delivery of ['insert', 'queue']) test(`desktop ${delivery} during a tool preserves execution and exposes pending delivery until consumed`, async t => {
  const journal = new ConversationJournal(temporary()), tool = gate(), requests = []; let actions = 0;
  const assistant = new AssistantConversation(journal, { exists: () => true, tasks: () => [], checkpoint: () => ({}),
    delegate: async (_, signal) => { actions++; await tool.promise; assert.equal(signal.aborted, false); return { status: 'completed' }; },
    provider: { async *stream(request) { requests.push(request); yield* response(request, requests.length === 1
      ? { calls: [{ id: 'work', name: 'subagent', args: { prompt: 'Read' } }] } : { text: `reply ${requests.length}` }); } } });
  t.after(() => { tool.resolve(); assistant.close(); });
  const send = (key, mode) => assistant.command({ action: 'turn', sessionId: id, entry: entry(key, key), parent: parent(), profile: assistantProfileSchema.parse({}), delivery: mode });
  send('first', 'insert'); await until(() => actions === 1); send('supplement', delivery);
  const pending = assistant.command({ action: 'read', sessionId: id }).pendingInputs;
  assert.deepEqual(pending.map(item => [item.id, item.delivery]), [['supplement', delivery]]);
  tool.resolve(); await until(() => requests.length === (delivery === 'insert' ? 2 : 3) && !assistant.command({ action: 'read', sessionId: id }).busy);
  assert.equal(actions, 1);
  assert.equal(requests[1].messages.some(message => message.content === 'supplement'), delivery === 'insert');
  assert.equal(journal.read(id).filter(item => item.role === 'assistant').length, delivery === 'insert' ? 1 : 2);
  assert.deepEqual(assistant.command({ action: 'read', sessionId: id }).pendingInputs, []);
});

test('assistant journals keep authored text and selection identity while the model receives the full context', async () => {
  const directory = temporary(), journal = new ConversationJournal(directory), requests = [];
  const promptContext = [{ kind: 'preview-selection', requestId: 'selected-request', content: 'Selected file C:/work/slides.pptx, page 3, shape heading.' }];
  const input = { ...entry('selected', '修改这一处'), promptContext };
  const assistant = new AssistantConversation(journal, { exists: () => true, tasks: () => [], checkpoint: () => ({}),
    delegate: async () => { throw Error('No delegation expected'); }, provider: { async *stream(request) {
      requests.push(request); yield* response(request, { text: '已了解选区。' });
    } } });
  try {
    assistant.command({ action: 'turn', sessionId: id, entry: input, parent: parent(), profile: assistantProfileSchema.parse({}) });
    await until(() => !assistant.command({ action: 'read', sessionId: id }).busy);
    assert.equal(assistant.command({ action: 'read', sessionId: id }).error, '');
    assert.ok(requests[0].messages.some(message => message.role === 'user' && message.content.includes(promptContext[0].content)));
    const system = requests[0].messages.find(message => message.role === 'system').content;
    assert.match(system, /user's request, language and explicit preferences/);
    assert.doesNotMatch(system, /worker_connection|one concise action title/);
    const saved = new ConversationJournal(directory).read(id)[0];
    assert.equal(saved.content, '修改这一处'); assert.deepEqual(saved.promptContext, promptContext);
    assert.throws(() => journal.append(id, { ...input, promptContext: [{ ...promptContext[0], content: 'different target' }] }), /different content/);
  } finally { assistant.close(); }
});

test('assistant accepts provider display metadata on all four tools, including await without task_ids', async () => {
  const journal = new ConversationJournal(temporary()), tasks = [], delegated = [], receipts = [];
  const title = { zh: '核对后台任务', en: 'Check background tasks' };
  const batches = [
    [{ name: 'subagent', args: { prompt: 'Read only: inspect the plugin' } }],
    [{ name: 'tasks', args: {} }, { name: 'page_write', args: { content: '已派出任务。' } }],
    [{ name: 'subagent', args: { task_id: 'child', prompt: 'Include the supported parameters' } },
      { name: 'tasks', args: { action: 'conversation', task_ids: ['child'] } }],
  ];
  let round = 0;
  const assistant = new AssistantConversation(journal, { exists: () => true, tasks: () => tasks, checkpoint: () => ({}),
    delegate: async input => {
      assert.equal(assistant.command({ action: 'activity', sessionId: id }).activity, 'working');
      if (!delegated.length) assert.equal(assistant.command({ action: 'activity', sessionId: id }).toolName, 'subagent');
      delegated.push(input);
      if (input.action === 'subagent' && !input.taskId) tasks.push({ taskId: 'child', status: 'running', finalResponse: '' });
      return { taskId: 'child', status: 'running' };
    }, provider: { async *stream(request) {
      assert.equal(assistant.command({ action: 'activity', sessionId: id }).activity, 'thinking');
      const index = round++;
      receipts.push(...request.messages.filter(message => message.role === 'tool').map(message => JSON.parse(message.content)));
      for (const definition of request.tools) assert.ok(withToolDisplayTitle(definition).inputSchema.properties._display_title);
      yield* response(request, { calls: (batches[index] ?? []).map((call, i) => ({ ...call, id: `${index}-${i}`, args: { ...call.args, _display_title: title } })) });
    } } });
  try {
    assistant.command({ action: 'turn', sessionId: id, entry: entry('decorated', 'Inspect', 'user', 'voice'), parent: parent(undefined, true), profile: assistantProfileSchema.parse({}) });
    await until(() => !assistant.command({ action: 'read', sessionId: id }).busy);
    assert.equal(assistant.command({ action: 'read', sessionId: id }).error, '');
    assert.deepEqual(receipts.filter(receipt => receipt.status === 'failed'), []);
    assert.deepEqual(delegated.map(input => input.action), ['subagent', 'subagent', 'read_subagent_conversation']);
    assert.ok(delegated.every(input => !('_display_title' in input)));
    assert.ok(receipts.some(receipt => receipt.status === 'watching' && receipt.tasks[0].taskId === 'child'));
    assert.equal(journal.read(id).filter(item => item.source === 'page').length, 1);
  } finally { assistant.close(); }
});

test('assistant distinguishes malformed arguments, foreign tasks and disabled delegation', async () => {
  const journal = new ConversationJournal(temporary()), results = new Map(), delegated = [];
  const calls = [
    { id: 'all', name: 'tasks', args: {} },
    { id: 'wrong-type', name: 'tasks', args: { task_ids: 'child' } },
    { id: 'bad-id', name: 'tasks', args: { task_ids: [123] } },
    { id: 'foreign', name: 'tasks', args: { task_ids: ['foreign'] } },
    { id: 'unknown-field', name: 'subagent', args: { prompt: 'Inspect', approved: true } },
    { id: 'missing-prompt', name: 'subagent', args: {} },
    { id: 'missing-task', name: 'subagent', args: { prompt: 'Continue', task_id: '' } },
    { id: 'invalid-cursor', name: 'tasks', args: { action: 'conversation', task_ids: ['child'], cursor: 'broken' } },
    { id: 'disabled', name: 'subagent', args: { prompt: 'Inspect' } },
  ];
  let round = 0;
  const assistant = new AssistantConversation(journal, { exists: () => true, tasks: () => [], checkpoint: () => ({}),
    delegate: async input => { delegated.push(input); throw Object.assign(Error('Subagent delegation is disabled for this parent.'), { code: 'realtime_subagent_disabled' }); },
    provider: { async *stream(request) {
      for (const message of request.messages) if (message.role === 'tool') results.set(message.toolCallId, JSON.parse(message.content));
      yield* response(request, { calls: round++ ? [] : calls.map(call => ({ ...call, args: { ...call.args, _display_title: { zh: '查询任务', en: 'Inspect tasks' } } })) });
    } } });
  try {
    assistant.command({ action: 'turn', sessionId: id, entry: entry('validation'), parent: parent(), profile: assistantProfileSchema.parse({}) });
    await until(() => !assistant.command({ action: 'read', sessionId: id }).busy);
    assert.deepEqual(results.get('all'), { status: 'settled', tasks: [] });
    for (const key of ['wrong-type', 'bad-id', 'unknown-field', 'missing-prompt', 'missing-task', 'invalid-cursor'])
      assert.equal(results.get(key)?.code, 'invalid_tool_arguments', key);
    assert.match(results.get('wrong-type').error, /task_ids/);
    assert.equal(results.get('foreign').code, 'subagent_not_owned');
    assert.equal(results.get('disabled').code, 'realtime_subagent_disabled');
    assert.equal(delegated.length, 1, 'invalid calls never reach execution');
  } finally { assistant.close(); }
});

test('a delayed result gets later corrections only from its originating bridge account and chat', () => {
  const original = { ...entry('original'), botSourceRef: 'webhook:1', botRecipientKey: 'account-room-A' };
  const newer = { ...entry('correction', 'Cancel the check'), botSourceRef: 'webhook:2', botRecipientKey: 'account-room-A', replyTo: { messageId: original.id } };
  const other = { ...entry('foreign'), botSourceRef: 'webhook:3', botRecipientKey: 'account-room-B', replyTo: { messageId: original.id } };
  const journal = [original, other, entry('desktop'), newer];
  const brief = JSON.parse(delegatedRequestContext([original], journal).content);
  assert.deepEqual(brief.conversation.map(item => item.messageId), ['original', 'correction']);
  assert.deepEqual(JSON.parse(delegatedRequestContext([], journal).content).conversation, []);
});

test('a scoped report keeps quoted corrections in order and excludes shared and unrelated turns', () => {
  const original = { ...entry('original'), originTurnId: 'common-turn' };
  const unrelated = { ...entry('unrelated'), originTurnId: original.originTurnId, delivery: 'insert' };
  const shared = { ...entry('shared', 'Both tasks started', 'assistant'), responseTo: [original.id, unrelated.id] };
  const firstReply = { ...entry('progress', 'Checking your original request', 'assistant'), responseTo: [original.id] };
  const sharedQuote = { ...entry('mixed-quote'), replyTo: { messageId: shared.id } };
  const correction = { ...entry('correction'), replyTo: { messageId: firstReply.id } };
  const secondReply = { ...entry('progress-after-correction', 'Checking the corrected source', 'assistant'), responseTo: [correction.id] };
  const brief = JSON.parse(delegatedRequestContext([original],
    [original, unrelated, shared, firstReply, sharedQuote, correction, secondReply]).content);
  assert.deepEqual(brief.conversation.map(({ messageId, role }) => [messageId, role]),
    [['original', 'user'], ['progress', 'assistant'], ['correction', 'user'], ['progress-after-correction', 'assistant']]);
});

test('preceding dialogue in a report requires a single adjacent local exchange', () => {
  const previous = { ...entry('previous', 'Discuss the game'), attachments: [{ name: 'notes', path: '/previous/notes', type: 'file' }] };
  const reply = { ...entry('game-reply', 'The seats use built-in bots', 'assistant'), responseTo: [previous.id] };
  const followUp = entry('follow-up', 'Connect the subagents');
  const context = (origins, journal) => JSON.parse(delegatedRequestContext(origins, journal).content);
  const local = context([followUp], [previous, reply, { ...entry('notice'), source: 'task', visibility: 'internal' }, followUp]);
  assert.deepEqual(local.previousExchange.map(item => item.messageId), [previous.id, reply.id]);
  assert.ok(local.previousExchange.every(item => !('attachments' in item)));
  assert.deepEqual(local.conversation.map(item => item.messageId), [followUp.id]);

  const cases = [
    { origin: followUp, preceding: [{ ...previous, botSourceRef: 'webhook:foreign' }, reply] },
    { origin: followUp, preceding: [previous, { ...reply, responseTo: [previous.id, 'other'] }] },
    { origin: followUp, preceding: [previous, reply, entry('parallel-request')] },
    { origin: followUp, preceding: [previous] },
    { origin: { ...followUp, botRecipientKey: 'remote' }, preceding: [previous, reply] },
    { origin: { ...followUp, replyTo: { messageId: previous.id } }, preceding: [previous, reply] },
  ];
  for (const { origin, preceding } of cases)
    assert.equal(context([origin], [...preceding, origin]).previousExchange, undefined);
  const parallel = entry('parallel-request');
  assert.equal(context([followUp, parallel], [previous, reply, followUp, parallel]).previousExchange, undefined);
});

for (const native of [false, true]) for (const scenario of [
  ...['completed', 'failed', 'stopped', 'unavailable'].map(status => ({ status })),
  { status: 'running', asynchronous: true },
  { status: 'message_queued', asynchronous: true },
  { status: 'running', asynchronous: true, finishedBeforeReceipt: true },
  { status: 'running', asynchronous: true, finishesDuringFinal: true },
]) test(`assistant ${native ? 'native' : 'conversational'} delegation receipt ${scenario.status}${scenario.finishedBeforeReceipt ? ' with an already finished task' : scenario.finishesDuringFinal ? ' with a result during generation' : ''} only requests undelivered results`, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const journal = new ConversationJournal(temporary()), requests = [], delegated = [], tasks = [];
  const replyStarted = gate(), releaseReply = gate();
  const tool = conversationalSubagentTools.find(tool => tool.name === 'subagent');
  const task = { taskId: 'receipt-child', origin: 'subagent', parentTurnId: 'assistant-turn', originMessageIds: ['receipt-input'],
    status: scenario.asynchronous ? 'running' : scenario.status, finalResponse: '', errorMessage: '' };
  const finish = () => Object.assign(task, { status: scenario.asynchronous ? 'completed' : scenario.status,
    finalResponse: 'Verified probe result.', errorMessage: scenario.status === 'failed' ? 'credential_key_file_required' : '' });
  const assistant = new AssistantConversation(journal, { exists: () => true, tasks: () => tasks, checkpoint: () => ({}),
    ...(native ? { delegationTools: () => [tool] } : {}),
    delegate: async input => {
      delegated.push(input); tasks.push(task);
      if (!scenario.asynchronous || scenario.finishedBeforeReceipt) finish();
      return { taskId: task.taskId, status: scenario.status,
        ...(!scenario.asynchronous ? { finalResponse: task.finalResponse, errorMessage: task.errorMessage } : {}) };
    }, provider: { async *stream(request) {
      const index = requests.length; requests.push(request);
      if (index === 0) yield* response(request, { calls: [{ id: 'probe', name: 'subagent', args: { prompt: 'Read-only probe' } }] });
      else if (index === 1) {
        replyStarted.resolve(); await releaseReply.promise;
        const ready = request.messages.some(message => message.name === 'background_task_result');
        yield* response(request, { text: ready ? 'Background result reported.' : 'Initial receipt reported.' });
      } else yield* response(request, { text: 'Background result reported.' });
    } } });
  t.after(() => { releaseReply.resolve(); assistant.close(); });
  const settle = async () => {
    await new Promise(resolve => setImmediate(resolve));
    const state = assistant.command({ action: 'read', sessionId: id });
    assert.equal(state.error, ''); assert.equal(state.busy, false);
    return state;
  };
  assistant.command({ action: 'turn', sessionId: id, entry: entry('receipt-input'),
    parent: { ...parent(), tools: [tool] }, profile: assistantProfileSchema.parse({}) });
  await replyStarted.promise;
  assert.equal(requests.length, 2);
  assert.equal(delegated.length, 1);
  assert.equal(Boolean(delegated[0].nativeArguments), native);
  const receipt = JSON.parse(requests[1].messages.find(message => message.toolCallId === 'probe').content);
  assert.equal(receipt.status, scenario.status);
  if (scenario.status === 'running') {
    assert.equal(receipt.result_delivery, 'automatic');
    assert.match(receipt.instructions, /call await once.*Do not poll.*acknowledge dispatch in one sentence and end the turn/);
  }
  validateConversation(requests[1].messages);
  if (!scenario.asynchronous) assert.equal(receipt.finalResponse, task.finalResponse);
  // Let completion observation run while the initial reply is still in flight.
  if (scenario.finishesDuringFinal) finish();
  t.mock.timers.tick(1200);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests.length, 2, 'a completion must not start a competing local reply');
  releaseReply.resolve(); await settle();
  if (scenario.asynchronous && !scenario.finishedBeforeReceipt && !scenario.finishesDuringFinal) {
    assert.equal(requests.length, 2, 'a running task must not trigger a completion request');
    finish(); t.mock.timers.tick(1200); await settle();
  }
  t.mock.timers.tick(3600);
  const state = await settle(), laterWake = scenario.asynchronous && !scenario.finishedBeforeReceipt && !scenario.finishesDuringFinal;
  const expectedReplies = laterWake ? 2 : 1;
  assert.equal(requests.length, expectedReplies + 1 + Number(Boolean(scenario.finishesDuringFinal)),
    'dispatch, published replies and exactly one superseded draft account for all requests');
  if (scenario.finishesDuringFinal) {
    assert.equal(requests.at(-1).metadata.assistantReportId, undefined, 'the foreground loop consumes the result');
    assert.equal(requests.at(-1).turnId, requests[1].turnId);
  }
  assert.equal(new Set(requests.map(request => request.requestId)).size, requests.length);
  assert.equal(delegated.length, 1, 'completion notification must not dispatch the task again');
  assert.deepEqual(state.entries.filter(item => item.role === 'assistant').map(item => item.content),
    laterWake ? ['Initial receipt reported.', 'Background result reported.'] :
      [scenario.finishedBeforeReceipt || scenario.finishesDuringFinal ? 'Background result reported.' : 'Initial receipt reported.']);
  const notices = state.entries.filter(item => item.source === 'task');
  assert.equal(notices.length, scenario.asynchronous ? 1 : 0);
  if (scenario.asynchronous) {
    const payload = requests.at(-1).messages.find(message => message.name === 'background_task_result');
    const wakeMessages = requests.at(-1).messages;
    validateConversation(wakeMessages);
    assert.throws(() => validateConversation(wakeMessages.map(m => m === payload ?
      { role: 'tool', toolCallId: 'probe', content: m.content } : m)), /Tool result probe has no pending call/);
    assert.equal(payload.role, 'user');
    assert.equal(payload.visibility, 'internal');
    assert.equal(JSON.parse(payload.content).taskId, task.taskId);
    assert.equal(requests.at(-1).messages.filter(message => message.name === 'background_task_result').length, 1);
    if (laterWake) {
      const brief = requests.at(-1).messages.find(message => message.name === 'delegated_user_request');
      assert.deepEqual(JSON.parse(brief.content).conversation.filter(message => message.role === 'assistant').map(reply => reply.text), ['Initial receipt reported.']);
    }
    assert.equal(JSON.parse(notices[0].content).result, task.finalResponse);
    assert.deepEqual(state.entries.at(-1).responseTo, ['receipt-input']);
  }
});

test('research then file verification retains the assignment and its published replies across a restart', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const root = temporary(), requests = [], tasks = [], profile = assistantProfileSchema.parse({});
  const tool = conversationalSubagentTools.find(tool => tool.name === 'subagent');
  const configured = { ...parent(), tools: [tool] };
  const finding = '已找到可玩的 Game Jam 作品。报告链接待核验。';
  const link = '[核查报告](./verification/game-jam.md)';
  const start = () => {
    const journal = new ConversationJournal(root);
    const assistant = new AssistantConversation(journal, {
      exists: () => true, checkpoint: () => ({}), tasks: () => tasks,
      delegate: async () => {
        const taskId = ['research', 'verify'][tasks.length];
        assert.ok(taskId, 'verification must not dispatch another researcher');
        tasks.push({ taskId, parentSessionId: id, parentTurnId: configured.turnId, originMessageIds: ['ue'],
          childSessionId: taskId, childTurnId: taskId + '-turn', createdAt: new Date().toISOString(),
          status: 'running', resultWatched: true });
        return { taskId, status: 'running' };
      },
      provider: { async *stream(request) {
        requests.push(request);
        const round = requests.length;
        if (round === 1 || round === 3) yield* response(request, { calls: [{ id: 'call-' + round,
          name: 'subagent', args: { prompt: round === 1 ? 'Research playable examples' : 'Verify the report file' } }] });
        else yield* response(request, { text: round === 2 ? '正在核查。' : round === 4 ? finding : link });
      } },
    });
    t.after(() => assistant.close());
    return { journal, assistant };
  };
  const tick = async () => { t.mock.timers.tick(1200); await new Promise(resolve => setImmediate(resolve)); };
  let app = start();
  app.assistant.command({ action: 'turn', sessionId: id, parent: configured, profile, entry: entry('ue', '核查 UE 游戏并给我报告') });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests.length, 2);
  Object.assign(tasks[0], { status: 'completed', finalResponse: 'Found a playable Game Jam game.' });
  await tick();
  assert.equal(requests.length, 4);
  assert.equal(app.journal.read(id).at(-1).content, finding);
  app.assistant.close();
  Object.assign(tasks[1], { status: 'completed', finalResponse: 'File verified. ' + link });
  app = start();
  app.assistant.restore(configured, profile);
  await tick();
  const messages = requests[4].messages;
  const facts = messages.filter(m => m.name === 'background_task_result');
  assert.deepEqual(facts.map(m => JSON.parse(m.content).taskId), ['verify']);
  assert.ok(facts.every(m => m.role === 'user' && m.visibility === 'internal'));
  const brief = messages.find(m => m.name === 'delegated_user_request');
  assert.deepEqual(JSON.parse(brief.content).conversation.map(({ role, text }) => [role, text]), [
    ['user', '核查 UE 游戏并给我报告'], ['assistant', '正在核查。'], ['assistant', finding],
  ]);
  assert.ok(messages.indexOf(brief) < messages.indexOf(facts[0]));
  assert.ok(facts[0].content.includes(link));
  assert.ok(!messages.some(m => m.role === 'tool'));
  assert.deepEqual(app.journal.read(id).filter(isAssistantPageMessage).map(e => e.content),
    ['核查 UE 游戏并给我报告', '正在核查。', finding, link]);
  assert.equal(app.journal.modelHistory(id).read().taskResults.length, 2);
  app.assistant.close();
  app = start();
  app.assistant.restore(configured, profile);
  await tick();
  assert.equal(requests.length, 5);
  assert.equal(tasks.length, 2);
  const history = app.journal.modelHistory(id).read().messages;
  assert.deepEqual(history.filter(m => m.role === 'assistant' && !m.toolCalls.length).map(m => m.content), ['正在核查。']);
  assert.deepEqual(history.filter(m => m.name === 'published_report_content').map(({ role, visibility, content }) =>
    [role, visibility, content]), [['user', 'internal', finding], ['user', 'internal', link]]);
});

for (const native of [false, true]) for (const summaryIndex of [0, 2, 3])
test(`assistant ${native ? 'native' : 'conversational'} summary at ${summaryIndex} executes after all other tools`, async t => {
  const journal = new ConversationJournal(temporary()), requests = [], events = [], memoryCalls = [];
  const delegated = gate(), checked = gate(), releaseDelegate = gate(), releaseMemory = gate();
  const tool = conversationalSubagentTools.find(tool => tool.name === 'subagent');
  const calls = [{ id: 'check', name: 'check_habit', args: {} },
    { id: 'probe', name: 'subagent', args: { prompt: 'Read-only probe' } },
    { id: 'revise', name: 'revise_memory', args: {} }];
  calls.splice(summaryIndex, 0, { id: 'summary', name: 'summary_for_user', args: {} });
  const assistant = new AssistantConversation(journal, { exists: () => true, tasks: () => [], checkpoint: () => ({}),
    ...(native ? { delegationTools: () => [tool] } : {}),
    delegate: async () => {
      events.push('delegate-start'); delegated.resolve(); await releaseDelegate.promise;
      events.push('delegate-end');
      if (summaryIndex === 2) throw Error('probe failed');
      return { taskId: 'probe-child', status: 'completed', finalResponse: 'Verified.' };
    },
    memory: { definitions: () => ['check_habit', 'revise_memory', 'summary_for_user'].map(name => ({ name, inputSchema: { type: 'object' } })),
      recall: async () => undefined, changes: async () => undefined, schedule: () => {},
      execute: async (call, _request, _user, _round, ordinal) => {
        memoryCalls.push({ name: call.name, ordinal });
        if (call.name === 'check_habit') { checked.resolve(); await releaseMemory.promise; }
        events.push(call.name);
        return { status: 'ok', ...(call.name === 'summary_for_user' ? { final_response: true } : {}) };
      } },
    provider: { async *stream(request) {
      requests.push(request);
      yield* response(request, requests.length === 1 ? { calls } : { text: 'Final reply.' });
    } } });
  t.after(() => { releaseDelegate.resolve(); releaseMemory.resolve(); assistant.close(); });
  assistant.command({ action: 'turn', sessionId: id, entry: entry('ordered-input'),
    parent: { ...parent(), tools: [tool] }, profile: assistantProfileSchema.parse({}) });
  await Promise.all([delegated.promise, checked.promise]);
  assert.ok(!events.includes('summary_for_user'), 'summary must wait for running tools even when emitted first');
  releaseMemory.resolve(); await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events, ['delegate-start', 'check_habit', 'revise_memory']);
  assert.equal(requests.length, 1, 'do not request a reply while work is pending');
  releaseDelegate.resolve();
  await until(() => !assistant.command({ action: 'read', sessionId: id }).busy);
  const state = assistant.command({ action: 'read', sessionId: id });
  assert.equal(state.error, '');
  assert.deepEqual(events, ['delegate-start', 'check_habit', 'revise_memory', 'delegate-end', 'summary_for_user']);
  assert.equal(requests.length, 2);
  const receipts = requests[1].messages.filter(message => message.role === 'tool');
  assert.deepEqual(receipts.map(message => message.toolCallId), calls.map(call => call.id), 'retain model tool-call order in history');
  assert.equal(JSON.parse(receipts.find(message => message.toolCallId === 'probe').content).status, summaryIndex === 2 ? 'failed' : 'completed');
  assert.deepEqual(memoryCalls, ['check_habit', 'revise_memory', 'summary_for_user'].map(name => ({ name, ordinal: calls.findIndex(call => call.name === name) })));
  assert.equal(JSON.parse(receipts.find(message => message.toolCallId === 'summary').content).final_response, true);
  assert.deepEqual(state.entries.filter(item => item.role === 'assistant').map(item => item.content), ['Final reply.']);
});

test('text assistant dispatch reaches the actual child loop and reports completion asynchronously', async () => {
  const sessions = new SessionStore(), registry = new ToolRegistry(), tasks = new SubagentTaskStore(), childGate = gate(), childRequests = [];
  sessions.ensureSession(id);
  let rounds = 0;
  const host = new InMemoryRuntimeHost({ dataRoot: temporary(), sessionStore: sessions, toolRegistry: registry, subagentTaskStore: tasks,
    provider: { async *stream(request) {
      if (request.metadata.agentRole === 'child') {
        childRequests.push(request); await childGate.promise;
        yield* response(request, { text: 'Verified plugin parameters.' }); return;
      }
      const index = rounds++;
      if (index === 0) yield* response(request, { calls: [{ id: 'real-dispatch', name: 'subagent', args: {
        prompt: 'Read only: inspect the plugin parameters', _display_title: { zh: '检查插件参数', en: 'Inspect plugin parameters' } } }] });
      else if (index === 1) yield* response(request, { text: '已交给后台处理。' });
      else if (!request.messages.some(message => message.name === 'background_task_result')) {
        yield* response(request, { text: '已了解新话题。' });
      } else {
        const original = request.messages.findLast(message => message.name === 'delegated_user_request');
        assert.equal(original.role, 'user'); assert.equal(original.visibility, 'internal');
        assert.deepEqual(JSON.parse(original.content).conversation.map(({ role, text }) => [role, text]),
          [['user', '请帮我检查文件'], ['assistant', '已交给后台处理。']]);
        assert.equal(JSON.parse(original.content).conversation[0].messageId, 'actual-child');
        assert.ok(!JSON.stringify(request.messages).includes('已了解新话题。'));
        assert.ok(!JSON.stringify(request.messages).includes('换一个话题'));
        assert.equal(request.metadata.fixtureSource, 'first');
        assert.equal(request.permissionMode, 'ask_for_approval');
        assert.deepEqual(request.metadata.assistantEventEvidence.map(item => item.id), ['actual-child']);
        assert.equal(request.metadata.assistantUserRequest, false);
        yield* response(request, { text: '后台已核实插件参数。' });
      }
    } } });
  const command = payload => host.sendCommand({ kind: 'runtime.assistant_conversation', payload: { sessionId: id, ...payload } });
  try {
    const originalParent = parent(registry);
    await command({ action: 'turn', entry: entry('actual-child'), parent: { ...originalParent,
      metadata: { ...originalParent.metadata, fixtureSource: 'first' } }, profile: assistantProfileSchema.parse({}) });
    await until(() => childRequests.length > 0);
    await until(async () => !(await command({ action: 'read' })).busy);
    assert.equal(tasks.list(id).length, 1);
    assert.equal(tasks.list(id)[0].status, 'running', 'the assistant can reply while the child works');
    assert.equal(childRequests[0].model, 'fixture');
    assert.equal(childRequests[0].permissionMode, 'ask_for_approval');
    assert.ok(childRequests[0].messages.some(message => message.content.includes('Read only: inspect')));
    await command({ action: 'turn', entry: entry('new-topic', '换一个话题'), parent: { ...parent(registry), turnId: 'second-turn', permissionMode: 'all_free',
      metadata: { ...originalParent.metadata, fixtureSource: 'second' } }, profile: assistantProfileSchema.parse({}) });
    await until(async () => (await command({ action: 'read' })).entries.some(item => item.content === '已了解新话题。'));
    childGate.resolve();
    await until(async () => (await command({ action: 'read' })).entries.some(item => item.content === '后台已核实插件参数。'));
    const result = (await command({ action: 'read' })).entries.find(item => item.content === '后台已核实插件参数。');
    assert.deepEqual(result.responseTo, ['actual-child']);
    assert.equal(tasks.list(id)[0].status, 'completed');
    assert.equal((await command({ action: 'read' })).error, '');
  } finally { childGate.resolve(); await host.sendCommand({ kind: 'runtime.shutdown', payload: {} }); }
});

for (const first of ['algs', 'riemann']) test(`same-turn ALGS and Riemann dispatches retain separate context when ${first} completes first`, async () => {
  const root = temporary(), sessions = new SessionStore(), registry = new ToolRegistry(), tasks = new SubagentTaskStore();
  const firstDraft = gate(), algs = gate(), riemann = gate(), review = gate();
  const reports = [];
  let firstStarted = false;
  const questions = { algs: '帮我查 ALGS 赛程', riemann: '然后帮我看看黎曼猜想的近况' };
  const outputs = { algs: 'Fixture ALGS result', riemann: 'Fixture Riemann finding', review: 'Fixture verification result' };
  const spoken = { algs: 'ALGS 赛程查到了。', riemann: '我再请原代理核一下验证范围。', review: '刚才说的验证范围已经核清了。' };
  sessions.ensureSession(id);
  const host = new InMemoryRuntimeHost({ dataRoot: root, sessionStore: sessions, toolRegistry: registry, subagentTaskStore: tasks,
    provider: { async *stream(request) {
      if (request.metadata.agentRole === 'child') {
        const check = Boolean(tasks.get(id, request.metadata.subagentTaskId)?.resumedFromTaskId);
        const job = check ? 'review' : request.metadata.subagentName === 'ALGS' ? 'algs' : 'riemann';
        await { algs, riemann, review }[job].promise;
        yield* response(request, { text: outputs[job] });
        return;
      }
      if (request.metadata.assistantReportId) {
        const fact = JSON.parse(request.messages.find(message => message.name === 'background_task_result').content);
        const job = Object.keys(outputs).find(key => outputs[key] === fact.result);
        assert.ok(job);
        const source = job === 'algs' ? 'algs' : 'riemann';
        const brief = JSON.parse(request.messages.find(message => message.name === 'delegated_user_request').content).conversation;
        assert.deepEqual(brief.map(({ role, text }) => [role, text]), [
          ['user', questions[source]], ...(job === 'review' ? [['assistant', spoken.riemann]] : []),
        ]);
        const receipts = request.messages.filter(message => message.role === 'tool');
        if (!receipts.length) reports.push(job);
        if (job === 'riemann' && !receipts.length) {
          const separate = tasks.list(id).find(task => task.agentName === 'ALGS');
          yield* response(request, { calls: [
            { id: 'wrong-followup', name: 'subagent', args: { task_id: separate.taskId, prompt: 'Cross-assignment follow-up' } },
            { id: 'own-followup', name: 'subagent', args: { task_id: fact.taskId, prompt: 'Verify the original Riemann finding' } },
          ] });
        } else {
          if (job === 'riemann') {
            const getReceipt = id => JSON.parse(receipts.find(message => message.toolCallId === id).content);
            assert.equal(getReceipt('wrong-followup').code, 'assistant_origin_mismatch');
            assert.equal(getReceipt('own-followup').status, 'running');
          }
          yield* response(request, { text: spoken[job] });
        }
        return;
      }
      if (request.messages.some(message => message.role === 'tool')) {
        const getReceipt = id => JSON.parse(request.messages.find(message => message.role === 'tool' && message.toolCallId === id).content);
        assert.equal(getReceipt('missing-origin').code, 'assistant_origin_required');
        assert.equal(getReceipt('foreign-origin').code, 'assistant_origin_invalid');
        assert.equal(getReceipt('dispatch-a').status, 'running');
        assert.equal(getReceipt('dispatch-b').status, 'running');
        yield* response(request, { text: '两项都在后台查。' });
      } else if (request.messages.some(message => message.content === questions.riemann)) {
        const references = request.messages.filter(message => message.name === 'turn_runtime_context')
          .flatMap(message => message.content.split('\n').filter(line => line.startsWith('Origin message reference: ')))
          .map(line => JSON.parse(line.slice('Origin message reference: '.length)).origin_message_id);
        assert.deepEqual(references, ['algs', 'riemann']);
        yield* response(request, { calls: [
          { id: 'missing-origin', name: 'subagent', args: { name: 'Missing', prompt: 'No binding' } },
          { id: 'foreign-origin', name: 'subagent', args: { name: 'Foreign', prompt: 'Unknown binding', origin_message_ids: ['not-in-turn'] } },
          { id: 'dispatch-a', name: 'subagent', args: { name: 'ALGS', prompt: 'Check ALGS fixtures', origin_message_ids: ['algs'] } },
          { id: 'dispatch-b', name: 'subagent', args: { name: 'Riemann', prompt: 'Check Riemann fixtures', origin_message_ids: ['riemann'] } },
        ] });
      } else {
        firstStarted = true;
        await firstDraft.promise;
        yield* response(request, { text: 'Interrupted first draft' });
      }
    } } });
  const command = payload => host.sendCommand({ kind: 'runtime.assistant_conversation', payload: { ...payload, sessionId: id } });
  const send = key => command({ action: 'turn', delivery: 'insert', entry: entry(key, questions[key]),
    parent: { ...parent(registry), turnId: 'turn-' + key }, profile: assistantProfileSchema.parse({}) });
  const waitForReply = text => until(async () => (await command({ action: 'read' })).entries.some(message => message.content === text));
  try {
    await send('algs');
    await until(() => firstStarted);
    await send('riemann');
    await waitForReply('两项都在后台查。');
    assert.deepEqual(tasks.list(id).map(task => [task.agentName, task.status, task.originMessageIds]), [
      ['ALGS', 'running', ['algs']], ['Riemann', 'running', ['riemann']],
    ]);
    const order = [first, first === 'algs' ? 'riemann' : 'algs'];
    for (const job of order) {
      ({ algs, riemann })[job].resolve();
      await waitForReply(spoken[job]);
    }
    const followup = tasks.list(id).find(task => task.resumedFromTaskId);
    assert.equal(tasks.list(id).length, 3);
    assert.equal(followup.agentName, 'Riemann');
    assert.deepEqual(followup.originMessageIds, ['riemann']);
    review.resolve();
    await waitForReply(spoken.review);
    assert.deepEqual(reports, [...order, 'review']);
    const { entries, reportIssues } = await command({ action: 'read' });
    assert.deepEqual(entries.filter(message => message.role === 'assistant').slice(1).map(message => [message.content, message.responseTo]),
      [...order, 'review'].map(job => [spoken[job], [job === 'review' ? 'riemann' : job]]));
    assert.deepEqual(reportIssues, []);
  } finally {
    firstDraft.resolve(); algs.resolve(); riemann.resolve(); review.resolve();
    await host.sendCommand({ kind: 'runtime.shutdown', payload: {} });
    rmSync(root, { recursive: true, force: true });
  }
});

for (const voice of [false, true]) test(`assistant ${voice ? 'conversational' : 'native'} tool queues a later turn and interrupts only child reasoning`, async () => {
  const sessions = new SessionStore(), registry = new ToolRegistry(), tasks = new SubagentTaskStore();
  sessions.ensureSession(id);
  const oldStream = gate(), releaseTool = gate(), requests = [], parentRequests = [];
  let oldSignal, toolSignal, toolRuns = 0, nextCall;
  registry.register({
    definition: { name: 'check_inventory', description: 'Check inventory', inputSchema: { type: 'object', properties: {} } },
    manifest: { effect_kind: 'observation', operation: 'fixture.inventory', risk: 'low', owner: 'test', dispatch_scope: 'turn', mutating: false },
    visibleToChild: true, decodeInput: value => value,
    async execute(context) { toolRuns++; toolSignal = context.signal; await releaseTool.promise; return { count: 17 }; },
  });
  const host = new InMemoryRuntimeHost({ dataRoot: temporary(), sessionStore: sessions, toolRegistry: registry, subagentTaskStore: tasks,
    provider: { async *stream(request, { signal }) {
      if (request.metadata.agentRole !== 'child') {
        parentRequests.push(request);
        const call = nextCall; nextCall = undefined;
        yield* response(request, call ? { calls: [call] } : { text: 'Acknowledged.' }); return;
      }
      requests.push(request);
      if (requests.length === 1) {
        oldSignal = signal;
        yield { protocol: 'bush.model_event.v1', requestId: request.requestId, createdAt: new Date().toISOString(),
          sequence: 0, kind: 'reasoning_delta', delta: 'Checking the original scope.' };
        await oldStream.promise;
        yield { protocol: 'bush.model_event.v1', requestId: request.requestId, createdAt: new Date().toISOString(),
          sequence: 1, kind: 'text_delta', delta: 'Obsolete answer.' };
      } else if (requests.length === 2) {
        yield* response(request, { calls: [{ id: 'inventory', name: 'check_inventory', args: {} }] });
      } else {
        yield* response(request, { text: 'Finished.' });
      }
    } } });
  const command = payload => host.sendCommand({ kind: 'runtime.assistant_conversation', payload: { sessionId: id, ...payload } });
  async function ask(callId, args) {
    nextCall = { id: callId, name: 'subagent', args };
    await command({ action: 'turn', entry: entry(callId), parent: { ...parent(registry, voice), turnId: callId, requestId: callId },
      profile: assistantProfileSchema.parse({}) });
    await until(async () => !(await command({ action: 'read' })).busy);
    assert.equal((await command({ action: 'read' })).error, '');
  }
  try {
    await ask('dispatch', { prompt: 'Check stock.' });
    await until(() => oldSignal);
    const [child] = tasks.list(id);
    const events = () => host.events(child.childSessionId, child.childTurnId);
    await ask('later', { task_id: child.taskId, delivery: 'queue', prompt: 'Review the final inventory.' });
    const queued = tasks.list(id).find(task => task.queuedAfterTaskId === child.taskId);
    assert.ok(queued); assert.equal(queued.childSessionId, child.childSessionId);
    assert.equal(oldSignal.aborted, false); assert.equal(requests.length, 1);
    const receipt = parentRequests.flatMap(request => request.messages).filter(message => message.role === 'tool')
      .map(message => { try { return JSON.parse(message.content); } catch { return {}; } }).find(result => result.taskId === queued.taskId);
    assert.equal(receipt.status, 'queued'); assert.equal(receipt.executionStarted, false);
    assert.equal(receipt.queuedAfterTaskId, child.taskId);
    assert.doesNotMatch(receipt.instructions ?? '', /started|continues in the background/);

    await ask('now', { task_id: child.taskId, prompt: 'Only count available items.' });
    await until(() => toolRuns === 1);
    assert.equal(oldSignal.aborted, true);
    assert.equal(requests[1].turnId, child.childTurnId);
    assert.equal(requests[1].messages.at(-1).role, 'user');
    assert.equal(requests[1].messages.at(-1).content, 'Only count available items.');
    assert.equal(tasks.list(id).length, 2, 'default guidance does not create another child task or turn');

    await ask('during-tool', { task_id: child.taskId, delivery: 'insert', prompt: 'Include the count in your reply.' });
    const pending = events().find(e => e.kind === 'guidance_queued' && e.payload.content === 'Include the count in your reply.');
    assert.equal(pending?.payload.metadata.subagentAuthor, 'parent', 'show the parent message while the tool is running');
    assert.equal(events().some(e => e.kind === 'guidance_applied' && e.payload.messageId === pending.payload.messageId), false);
    assert.equal(toolSignal.aborted, false); assert.equal(requests.length, 2);
    releaseTool.resolve();
    await until(() => tasks.list(id).every(task => task.status === 'completed'));
    assert.equal(toolRuns, 1); assert.equal(requests.length, 4);
    assert.equal(requests[2].turnId, child.childTurnId);
    assert.deepEqual(requests[2].messages.filter(m => m.name === 'turn_guidance').map(m => m.content),
      ['Only count available items.', 'Include the count in your reply.']);
    assert.match(requests[2].messages.find(m => m.role === 'tool' && m.toolCallId === 'inventory').content, /17/);
    assert.equal(requests[2].messages.some(m => m.content.includes('Review the final inventory.')), false);
    assert.equal(requests[3].turnId, queued.childTurnId); assert.notEqual(queued.childTurnId, child.childTurnId);
    assert.ok(requests[3].messages.some(m => m.role === 'user' && m.content.includes('Review the final inventory.')));
  } finally {
    oldStream.resolve(); releaseTool.resolve(); await host.sendCommand({ kind: 'runtime.shutdown', payload: {} });
  }
});

for (const [foregroundRead, followUp] of [[false, false], [true, false], [true, true]]) test(`text assistant reads Team results once with ${foregroundRead ? 'foreground read' : 'asynchronous completion'}${followUp ? ' and new user input' : ''}`, async () => {
  const sessions = new SessionStore(), registry = new ToolRegistry(), childGate = gate(), children = [], receipts = [];
  sessions.ensureSession(id);
  const batches = [
    { name: 'subagent', args: { action: 'save', expected_revision: 0, agent: { id: 'clerk', name: 'Clerk', system_prompt: 'Check verified inventory only.' } } },
    { name: 'team', args: { action: 'save', expected_revision: 0, definition: { id: 'inventory', name: 'Inventory', nodes: [{ id: 'check', agent_id: 'clerk', prompt: 'Check inventory' }] } } },
    { name: 'team', args: { action: 'run', team_id: 'inventory', input: 'Order 42' } },
  ];
  let round = 0;
  const host = new InMemoryRuntimeHost({ dataRoot: temporary(), sessionStore: sessions, toolRegistry: registry, provider: { async *stream(request) {
    if (request.metadata.agentRole === 'child') {
      children.push(request); await childGate.promise;
      if (!request.messages.some(message => message.role === 'tool' && message.content.includes('bush.team_submission.v1'))) {
        yield* response(request, { calls: [{ id: 'submit-inventory', name: 'team_submit', args: { status: 'submitted', summary: 'Inventory verified for order 42.' } }] }); return;
      }
      yield* response(request, { text: 'Inventory verified for order 42.' }); return;
    }
    receipts.push(...request.messages.filter(message => message.role === 'tool').map(message => JSON.parse(message.content)));
    assert.ok(request.tools.some(tool => tool.name === 'team'));
    assert.ok(request.tools.some(tool => tool.name === 'list_subagent_options'));
    const index = round++;
    if (followUp && index === 5) {
      assert.ok(request.messages.some(message => message.role === 'user' && message.content === '同时到达的补充要求'));
      yield* response(request, { text: '已处理补充要求。' }); return;
    }
    if (index < batches.length) {
      yield* response(request, { calls: [{ ...batches[index], id: `native-${index}` }] }); return;
    }
    if (index === batches.length && !foregroundRead) {
      yield* response(request, { text: '团队正在后台执行。' }); return;
    }
    const notices = request.messages.filter(message => message.name === 'background_task_result').map(message => JSON.parse(message.content));
    const result = receipts.flatMap(receipt => (receipt.tasks ?? []).map(task => task.result)).find(result => result?.output_node_ids) ?? notices.find(notice => notice.type === 'team_result');
    if (!result) {
      const run = receipts.find(receipt => receipt.run_id);
      // Simulate a foreground reply arriving as the background result settles.
      // The conversational assistant only reads; it never exposes a wait tool.
      await childGate.promise;
      const reader = registry.resolve('tasks');
      await until(async () => (await reader.execute({ sessionId: id, turnId: request.turnId,
        input: reader.decodeInput({ action: 'inspect', task_ids: [run.run_id] }) })).tasks[0]?.status === 'completed');
      yield* response(request, { calls: [{ id: 'read-team-result', name: 'tasks', args: { action: 'inspect', task_ids: [run.run_id] } }] }); return;
    }
    assert.equal(result.nodes[0].delivery.submission.summary, 'Inventory verified for order 42.');
    if (foregroundRead) {
      assert.equal(result.detail, 'summary');
      assert.equal(result.nodes[0].output, undefined);
    } else {
      assert.equal(result.nodes[0].output, 'Inventory verified for order 42.');
    }
    assert.equal(request.messages.filter(message => message.content.includes('Inventory verified for order 42.')).length, 1);
    yield* response(request, { text: '团队已确认库存。' });
  } } });
  const command = payload => host.sendCommand({ kind: 'runtime.assistant_conversation', payload: { sessionId: id, ...payload } });
  try {
    await command({ action: 'turn', entry: entry('native-team'), parent: parent(registry), profile: assistantProfileSchema.parse({}) });
    if (!foregroundRead) await until(async () => (await command({ action: 'read' })).entries.some(item => item.content === '团队正在后台执行。'));
    await until(() => children.length === 1);
    assert.equal(children[0].metadata.registeredAgentId, 'clerk');
    assert.doesNotMatch(JSON.stringify(children[0].messages), /Execution instructions only/);
    assert.deepEqual(receipts.filter(receipt => receipt.status === 'failed'), []);
    if (followUp) await command({ action: 'turn', entry: entry('follow-up', '同时到达的补充要求'), delivery: 'queue', parent: parent(registry), profile: assistantProfileSchema.parse({}) });
    childGate.resolve();
    await until(async () => (await command({ action: 'read' })).entries.some(item => item.content === '团队已确认库存。'));
    await until(async () => !(await command({ action: 'read' })).busy);
    assert.equal(round, followUp ? 6 : 5, 'async delivery needs no extra fetch, and deduplication must preserve new user input');
    if (followUp) assert.equal((await command({ action: 'read' })).entries.filter(item => item.content === '已处理补充要求。').length, 1);
    assert.equal((await command({ action: 'read' })).entries.filter(item => item.content === '团队已确认库存。').length, 1);
    assert.equal((await command({ action: 'read' })).error, '');
  } finally { childGate.resolve(); await host.sendCommand({ kind: 'runtime.shutdown', payload: {} }); }
});

test('text assistant new and resumed children use its current model and publish the same execution model to the UI', async () => {
  const sessions = new SessionStore(), tasks = new SubagentTaskStore(), childRequests = [];
  sessions.ensureSession(id);
  let dispatch = true, resumeId;
  const host = new InMemoryRuntimeHost({ dataRoot: temporary(), sessionStore: sessions, subagentTaskStore: tasks,
    provider: { async *stream(request) {
      if (request.metadata.agentRole === 'child') {
        childRequests.push(request); yield* response(request, { text: `Verified with ${request.model}` }); return;
      }
      if (dispatch) {
        dispatch = false;
        yield* response(request, { calls: [{ id: `delegate-${request.requestId}`, name: 'subagent', args: {
          prompt: 'Read only: inspect the current page', ...(resumeId ? { task_id: resumeId } : {}),
        } }] });
      } else yield* response(request, { text: '后台执行中。' });
    } } });
  const command = payload => host.sendCommand({ kind: 'runtime.assistant_conversation', payload: { sessionId: id, ...payload } });
  try {
    for (const [index, model] of ['first-model', 'second-model'].entries()) {
      dispatch = true;
      const request = { ...parent(), requestId: `assistant-${index}`, turnId: `assistant-turn-${index}`, model,
        tools: await host.sendCommand({ kind: 'runtime.get_tool_catalog', payload: {} }),
        providerBinding: { bindingId: `config-${index}`, revision: `revision-${index}` },
        maxOutputTokens: 8192 + index * 1024, reasoningEffort: index ? 'high' : 'low',
        permissionMode: index ? 'ask_for_approval' : 'all_free',
        metadata: { assistantOutputMode: 'text', contextWindowTokens: 64000 + index * 16000,
          subagentPermissionRouting: 'user', childAgentPolicy: { permissionRouting: 'user', childPermissionMode: 'ask_for_approval' } } };
      await command({ action: 'turn', entry: entry(`switch-${index}`), parent: request, profile: assistantProfileSchema.parse({}) });
      await until(async () => childRequests.length === index + 1 && tasks.list(id).every(task => task.status === 'completed') && !(await command({ action: 'read' })).busy);
      assert.equal((await command({ action: 'read' })).error, '');
      const child = childRequests[index];
      assert.equal(child.model, model);
      assert.deepEqual(child.providerBinding, request.providerBinding);
      assert.equal(child.reasoningEffort, request.reasoningEffort);
      assert.equal(child.maxOutputTokens, request.maxOutputTokens);
      assert.equal(child.metadata.contextWindowTokens, request.metadata.contextWindowTokens);
      const projection = await host.sendCommand({ kind: 'runtime.get_session', payload: { sessionId: child.sessionId } });
      assert.deepEqual(projection.metadata.executionModel, { model, modelConfigId: `config-${index}`, turnId: child.turnId });
      assert.equal(child.permissionMode, request.permissionMode);
      assert.deepEqual(projection.metadata.executionPermissions,
        { permissionMode: child.permissionMode, subagentPermissionRouting: 'user' },
        'the child composer sees the resolved unified permission, including a stricter resumed turn');
      resumeId = tasks.list(id).at(-1).taskId;
    }
    assert.equal(childRequests[0].sessionId, childRequests[1].sessionId, 'model changes do not create a duplicate child');
    assert.ok(childRequests[1].messages.some(message => message.content.includes('Verified with first-model')), 'child history is retained');
  } finally { await host.sendCommand({ kind: 'runtime.shutdown', payload: {} }); }
});

test('conversation journal survives restart, deduplicates retries and repairs only an incomplete final append', () => {
  const root = temporary(), journal = new ConversationJournal(root), message = entry('speech', '中文语音');
  journal.append('chat-a', message);
  journal.append('chat-a', { ...message, createdAt: new Date(Date.now() + 1000).toISOString() });
  assert.equal(journal.read('chat-a').length, 1);
  assert.throws(() => journal.append('chat-a', { ...message, content: 'different' }), /reused/);
  appendFileSync(join(root, readdirSync(root)[0]), '{"id":"incomplete');
  const restored = new ConversationJournal(root);
  assert.equal(restored.read('chat-a')[0].content, message.content);
  restored.append('chat-a', entry('next'));
  assert.equal(new ConversationJournal(root).read('chat-a').length, 2);
  assert.deepEqual(restored.read('chat-b'), []);
  restored.forget('chat-a'); assert.deepEqual(new ConversationJournal(root).read('chat-a'), []);
});

test('text assistant reports a child deliverable in one final reply even if the provider attempts a page write', async () => {
  const journal = new ConversationJournal(temporary()), tasks = [], seen = [], modelGate = gate();
  let round = 0;
  const assistant = new AssistantConversation(journal, { exists: () => true, tasks: () => tasks,
    checkpoint: () => ({}), delegate: async input => {
      assert.equal(input.targetAgent, undefined, 'legacy direct-host settings migrate to local parent dispatch; remote workers use registered roles');
      tasks.push({ taskId: 'child-task', status: 'running', finalResponse: '', errorMessage: '' });
      return { taskId: 'child-task', status: 'running' };
    }, provider: { async *stream(request) {
      seen.push(request); const index = round++;
      if (index === 0) { await modelGate.promise; yield* response(request, { text: '我会检查文件。', calls: [{ id: 'dispatch', name: 'subagent', args: { prompt: 'Read only: inspect files' } }] }); }
      else if (index === 1) yield* response(request, { calls: [{ id: 'watch', name: 'tasks', args: { task_ids: ['child-task'] } }] });
      else if (index === 2) yield* response(request, { text: '已经交给后台处理，我们可以继续聊。' });
      else if (index === 3) yield* response(request, { calls: [{ id: 'page', name: 'page_write', args: { content: '# Full report\n\n| A | B |\n|---|---|\n| 1 | 2 |' } }] });
      else yield* response(request, { text: '已核对：[报告](C:/work/report.html)' });
    } } });
  const command = { action: 'turn', sessionId: id, entry: entry('first'), parent: parent(), profile: assistantProfileSchema.parse({ targetAgent: 'saved-ssh-agent' }) };
  try {
    assert.equal(assistant.command(command).status, 'accepted');
    assert.equal(assistant.command({ action: 'read', sessionId: id }).busy, true);
    modelGate.resolve(); await until(() => !assistant.command({ action: 'read', sessionId: id }).busy);
    assert.equal(tasks[0].status, 'running', 'main response finishes while child still executes');
    assert.equal(round, 3); assistant.command(command); await new Promise(r => setTimeout(r, 20)); assert.equal(round, 3, 'retry does not re-execute');
    assert.deepEqual(seen[0].tools.map(tool => tool.name).sort(), ['subagent', 'tasks']);
    assert.ok(seen[0].messages.some(m => m.role === 'system' && m.content.includes(renderPromptTemplate('report-file-delivery'))));
    assert.ok(!journal.read(id).some(item => item.content === '我会检查文件。'), 'loop commentary is not a page message');
    tasks[0].status = 'completed'; tasks[0].finalResponse = 'Verified C:/work/report.html';
    await until(() => journal.read(id).some(item => item.source === 'text' && item.content.includes('report.html')));
    assert.equal(JSON.parse(seen.at(-1).messages.find(message => message.toolCallId === 'page').content).code, 'tool_unavailable');
    const visible = journal.read(id).filter(item => item.visibility !== 'internal');
    assert.deepEqual(visible.map(item => item.role), ['user', 'assistant', 'assistant']);
    assert.equal(visible.at(-1).content, '已核对：[报告](C:/work/report.html)');
    assert.ok(!visible.some(item => item.source === 'page' || item.content.includes('Full report')));
    assert.equal(journal.read(id).filter(item => item.source === 'task').length, 1);
  } finally { modelGate.resolve(); assistant.close(); }
});

test('chained speech and additional written material share the Assistant conversation', async () => {
  const journal = new ConversationJournal(temporary()); let calls = 0;
  const assistant = new AssistantConversation(journal, { exists: () => true, tasks: () => [], checkpoint: () => ({}), delegate: async () => ({}),
    provider: { async *stream(request) { const index = calls++; yield* response(request, index % 2 ? { text: '我把重点写在页面上了。' } : { calls: [{ id: 'written', name: 'page_write', args: { content: `## 重点\n这里是第 ${index / 2 + 1} 份资料。` } }] }); } } });
  try {
    assistant.command({ action: 'turn', sessionId: id, entry: { ...entry('spoken', '需要一份资料', 'user', 'voice'), voiceMode: 'chained' }, parent: parent(undefined, true), profile: assistantProfileSchema.parse({}) });
    await until(() => !assistant.command({ action: 'read', sessionId: id }).busy);
    assert.deepEqual(journal.read(id).map(item => [item.role, item.source, item.voiceMode, item.visibility]), [['user', 'voice', 'chained', 'conversation'], ['assistant', 'page', undefined, 'conversation'], ['assistant', 'voice', 'chained', 'conversation']]);
    assistant.command({ action: 'turn', sessionId: id, entry: entry('spoken-again', '再整理另一份资料', 'user', 'voice'), parent: parent(undefined, true), profile: assistantProfileSchema.parse({}) });
    await until(() => !assistant.command({ action: 'read', sessionId: id }).busy);
    assert.equal(assistant.command({ action: 'read', sessionId: id }).error, '');
    assert.equal(journal.read(id).filter(item => item.source === 'page').length, 2, 'reused provider call IDs in later turns do not collide');
  } finally { assistant.close(); }
});

test('a typed follow-up sees both speakers from the preceding realtime call exactly once', async () => {
  const journal = new ConversationJournal(temporary()), turns = [];
  const assistant = new AssistantConversation(journal, { exists: () => true, tasks: () => [], checkpoint: () => ({}), delegate: async () => ({}),
    provider: { async *stream(request) { turns.push(request); yield* response(request,{text:'Saved.'}); } } });
  try {
    for (const [key,role,content] of [['u','user','Use the fern cover'],['a','assistant','The fern cover is ready']]) {
      const message = { ...entry(key,content,role,'voice'),voiceMode:'realtime' };
      for (let attempt = 0; attempt < 2; attempt++) assistant.command({ action:'append',sessionId:id,entry:message });
    }
    assert.equal(turns.length,0);
    assistant.command({ action:'turn',sessionId:id,entry:entry('follow','Send that cover tomorrow'),parent:parent(),profile:assistantProfileSchema.parse({}) });
    await until(() => !assistant.command({action:'read',sessionId:id}).busy);
    assert.equal(turns.length,1);
    assert.deepEqual(turns[0].messages.filter(m => ['Use the fern cover','The fern cover is ready','Send that cover tomorrow'].includes(m.content))
      .map(m=>[m.role,m.content]), [['user','Use the fern cover'],['assistant','The fern cover is ready'],['user','Send that cover tomorrow']]);
  } finally {assistant.close();}
});

test('long assistant history checkpoints through the text model, retaining original messages and loading no maintenance tools normally', async () => {
  const root = temporary(), journal = new ConversationJournal(root), seen = [];
  for (let i = 0; i < 12; i++) journal.append(id, entry(`old-${i}`, `Record ${i}: 保留项目的关键约束。`.repeat(220), i % 2 ? 'assistant' : 'user'));
  const registry = new ToolRegistry();
  const host = new InMemoryRuntimeHost({ dataRoot: temporary(), toolRegistry: registry, provider: { async *stream() {} } });
  const assistant = new AssistantConversation(journal, { exists: () => true, tasks: () => [], checkpoint: () => registry.definitions().find(tool => tool.name === 'checkpoint_context'), delegate: async () => ({}),
    provider: { async *stream(request) { seen.push(request); yield* response(request, request.tools.length === 1 && request.tools[0].name === 'checkpoint_context'
      ? { calls: [{ id: `memory-${seen.length}`, name: 'checkpoint_context', args: { updates: [{ source: 0, summary: '记录了项目约束，尚无执行结果。' }] } }] }
      : { text: '已记住约束。' }); } } });
  try {
    assistant.command({ action: 'turn', sessionId: id, entry: entry('recent', '请记住'), parent: { ...parent(), maxOutputTokens: 1000, metadata: { contextWindowTokens: 8000 } }, profile: assistantProfileSchema.parse({}) });
    await until(() => !assistant.command({ action: 'read', sessionId: id }).busy);
    assert.equal(assistant.command({ action: 'read', sessionId: id }).error, '');
    assert.ok(seen.some(request => request.tools[0]?.name === 'checkpoint_context'));
    assert.ok(seen.every(request => request.maxOutputTokens === 1000), 'assistant compaction inherits the same explicit output allowance');
    assert.ok(seen.at(-1).messages.some(message => message.name === 'conversation_memory'));
    assert.ok(!seen.at(-1).tools.some(tool => tool.name === 'checkpoint_context'));
    assert.equal(new ConversationJournal(root).read(id).filter(item => item.id.startsWith('old-')).length, 12);
  } finally { assistant.close(); await host.sendCommand({ kind: 'runtime.shutdown', payload: {} }); }
});

test('voice journal append during a foreground turn neither changes its revision nor breaks its commit; session deletion clears it', async () => {
  const sessions = new SessionStore(), registry = new ToolRegistry(), started = gate(), finish = gate();
  const host = new InMemoryRuntimeHost({ dataRoot: temporary(), sessionStore: sessions, toolRegistry: registry,
    provider: { async *stream(request) { started.resolve(); await finish.promise; yield* response(request, { text: 'Done' }); } } });
  const run = host.runSessionTurn(parent(registry));
  try {
    await started.promise;
    const revision = sessions.snapshot(id).revision;
    await host.sendCommand({ kind: 'runtime.assistant_conversation', payload: { action: 'append', sessionId: id, entry: entry('parallel-voice', '通话中的补充', 'user', 'voice') } });
    assert.equal(sessions.snapshot(id).revision, revision);
    finish.resolve(); await run;
    assert.equal(sessions.snapshot(id).turns.length, 1);
    assert.equal((await host.sendCommand({ kind: 'runtime.assistant_conversation', payload: { action: 'read', sessionId: id } })).entries.length, 1);
    await host.sendCommand({ kind: 'runtime.delete_session', payload: { sessionId: id } });
    await assert.rejects(host.sendCommand({ kind: 'runtime.assistant_conversation', payload: { action: 'append', sessionId: id, entry: entry('late') } }), /no longer exists/);
  } finally { finish.resolve(); await run; await host.sendCommand({ kind: 'runtime.shutdown', payload: {} }); }
});

test('remote voice children retain host identity for guidance, reads and resumption', async () => {
  const tasks = new SubagentTaskStore(), registry = new ToolRegistry(), finish = gate(), guided = [];
  const host = new InMemoryRuntimeHost({ dataRoot: temporary(), subagentTaskStore: tasks, toolRegistry: registry,
    provider: { async *stream() {} }, remoteAgents: {
      list: async () => [{ id: 'remote-1', name: 'SSH', agentId: 'server-1' }],
      run: async (input, _signal, onAccepted) => { onAccepted(); assert.equal(input.connectionId, 'remote-1'); await finish.promise; return { status: 'completed', finalResponse: 'Remote result', errorMessage: '', usage: {} }; },
      guide: async input => { guided.push(input); return { accepted: true }; },
      read: async () => undefined,
    } });
  const invoke = payload => host.sendCommand({ kind: 'runtime.realtime_agent_tool', payload: { sessionId: id, ...payload } });
  try {
    const first = await invoke({ callId: 'dispatch-remote', action: 'subagent', prompt: 'Inspect remote files', targetAgent: 'remote-1', parent: parent(registry) });
    assert.equal(first.status, 'running');
    await invoke({ callId: 'guide-remote', action: 'subagent', taskId: first.taskId, prompt: 'Read only', targetAgent: 'another-host', parent: parent(registry) });
    assert.equal(guided[0].connectionId, 'remote-1'); assert.equal(guided[0].parentSessionId, id);
    assert.equal((await invoke({ callId: 'read-remote', action: 'read_subagent_conversation', taskId: first.taskId })).status, 'starting');
    finish.resolve(); await until(() => tasks.get(id, first.taskId).status === 'completed');
    const resumed = await invoke({ callId: 'resume-remote', action: 'subagent', taskId: first.taskId, prompt: 'Explain', targetAgent: 'another-host', parent: parent(registry) });
    assert.equal(resumed.childSessionId, first.childSessionId);
  } finally { finish.resolve(); await host.sendCommand({ kind: 'runtime.shutdown', payload: {} }); }
});

test('assistant attachments survive history and enter model and child context with vision gated by settings', async () => {
  const root = temporary(), journal = new ConversationJournal(root), requests = [], dispatched = [];
  const attachments = [{ id: 'doc', name: '笔记.txt', path: 'C:/local/笔记.txt', type: 'document', execution: { connectionId: 'ssh', path: '/remote/笔记.txt' } },
    { id: 'image', name: 'screen.png', path: 'C:/local/screen.png', type: 'image' }];
  let round = 0;
  const assistant = new AssistantConversation(journal, { exists: () => true, tasks: () => [], checkpoint: () => ({}),
    delegate: async input => { dispatched.push(input); return { status: 'accepted' }; },
    provider: { async *stream(request) { requests.push(request); yield* response(request, round++ === 0
      ? { calls: [{ id:'read-file', name:'subagent', args:{ prompt:'读取附件并归纳' } }] } : { text:'已安排读取。' }); } } });
  try {
    const config = { ...parent(), requestCapabilities: { vision: true, interactiveRequests: false } };
    config.prefixMessages.push({ role:'developer', content:'Attached files:\n/remote/笔记.txt' });
    assistant.command({ action:'turn', sessionId:id, entry:{ ...entry('attached'), attachments }, parent:config, profile:assistantProfileSchema.parse({ targetAgent:'ssh' }) });
    await until(() => !assistant.command({ action:'read', sessionId:id }).busy);
    assert.match(requests[0].messages.at(-1).content, /remote\/笔记.txt/);
    assert.equal(requests[0].messages.at(-1).images[0].url, 'C:/local/screen.png');
    assert.equal(dispatched[0].targetAgent, undefined, 'a legacy profile cannot redirect the assistant to an SSH host');
    assert.ok(dispatched[0].parent.prefixMessages.some(item => item.content.includes('/remote/笔记.txt')));
    assert.deepEqual(new ConversationJournal(root).read(id)[0].attachments, attachments);
    assistant.command({ action:'turn', sessionId:id, entry:entry('followup'), parent:parent(), profile:assistantProfileSchema.parse({}) });
    await until(() => !assistant.command({ action:'read', sessionId:id }).busy);
    assert.ok(!requests.at(-1).messages.some(item => item.images?.length), 'vision-off never sends history images');
    assert.ok(requests.at(-1).messages.some(item => item.content.includes('screen.png')), 'file references remain usable');
  } finally { assistant.close(); }
});


test('reset forgets memory and isolates late replies and transcripts without deleting other chats',async()=>{
  const journal=new ConversationJournal(temporary()),old=gate(),fresh=gate(),requests=[];
  const assistant=new AssistantConversation(journal,{exists:()=>true,tasks:()=>[],checkpoint:()=>({}),delegate:async()=>({}),
    provider:{async *stream(request){requests.push(request);await (requests.length===1?old:fresh).promise;yield* response(request,{text:requests.length===1?'old reply':'new reply'});}}});
  const profile=assistantProfileSchema.parse({name:'Lumi',persona:'reliable',targetAgent:'ssh-fixture',microphoneMuted:true,outputMuted:true});
  journal.append('other-chat',entry('other','keep this'));
  try {
    assistant.command({action:'turn',sessionId:id,entry:entry('old-input','old private context'),parent:parent(),profile,generation:0});
    await until(()=>requests.length===1);
    const result=assistant.command({action:'reset',sessionId:id});assert.equal(result.generation,1);
    assert.equal(assistant.command({action:'read',sessionId:id}).busy,false);assert.deepEqual(journal.read(id),[]);
    assert.equal(journal.read('other-chat').length,1);
    assert.throws(()=>assistant.command({action:'append',sessionId:id,entry:entry('late-voice'),generation:0}),/reset/);
    assert.throws(()=>assistant.command({action:'turn',sessionId:id,entry:entry('late-input'),parent:parent(),profile,generation:0}),/reset/);
    assistant.command({action:'turn',sessionId:id,entry:entry('new-input','fresh start'),parent:parent(),profile,generation:1});
    await until(()=>requests.length===2);
    assert.ok(!requests[1].messages.some(message=>message.content?.includes('old private context')));
    assert.equal(JSON.parse(requests[1].messages.find(message => message.name === 'assistant_profile').content).name, 'Lumi');
    old.resolve();await new Promise(resolve=>setTimeout(resolve,30));
    assert.equal(assistant.command({action:'read',sessionId:id}).busy,true,'old cleanup cannot clear the new response');
    assert.equal(assistant.command({action:'read',sessionId:id}).error,'');
    fresh.resolve();await until(()=>!assistant.command({action:'read',sessionId:id}).busy);
    assert.equal(journal.read(id).filter(message=>message.role==='assistant').length,1);
  }finally{old.resolve();fresh.resolve();assistant.close();}
});

test('ordinary chat follows the current initiative setting even when a saved profile still has it enabled', async () => {
  const requests = [], settings = { recognition: { boundaries: '晚上十点后免打扰' }, beforeExecution: 'within-scope', report: 'important', notificationSourceRef: 'test-route' };
  const confirmed = { ...settings, confirmedAt: '2026-11-07T00:00:00.000Z' };
  const saved = assistantProfileSchema.parse({ proactive: confirmed });
  let current;
  const assistant = new AssistantConversation(new ConversationJournal(temporary()), {
    exists: () => true, tasks: () => [], checkpoint: () => ({}), eventPreferences: () => current,
    delegate: async () => { throw Error('Unexpected delegation'); },
    provider: { async *stream(request) { requests.push(request); yield* response(request, { text: '收到。' }); } },
  });
  try {
    const cases = [
      { preference: undefined, profile: assistantProfileSchema.parse({}), enabled: false },
      { preference: confirmed, profile: saved, enabled: true },
      { preference: settings, profile: saved, enabled: false },
    ];
    for (const [index, { preference, profile, enabled }] of cases.entries()) {
      current = preference;
      assistant.command({ action: 'turn', sessionId: id, entry: entry('preference-' + index, '样衣已寄出，买手还没确认收到。'), parent: parent(), profile });
      await until(() => !assistant.command({ action: 'read', sessionId: id }).busy);
      assert.equal(requests.length, index + 1, 'initiative is part of the ordinary model request');
      const messages = requests[index].messages, system = messages.find(m => m.role === 'system').content;
      assert.equal(system, requests[0].messages[0].content);
      assert.ok(!system.includes(settings.recognition.boundaries));
      const supplied = messages.findLast(m => m.name === 'confirmed_preferences');
      assert.equal(supplied.role, 'user'); assert.equal(supplied.visibility, 'internal');
      assert.deepEqual(JSON.parse(supplied.content), enabled ? { ...confirmed, proactive: true }
        : { proactive: false, ...(preference && { report: settings.report, notificationSourceRef: settings.notificationSourceRef }) });
    }
  } finally { assistant.close(); }
});

test('assistant defaults are English model instructions and custom personas remain unmodified', async () => {
  for (const persona of ['', '温和、可靠、自然地交流。尊重用户的停顿和思考时间。', '  自定义角色 {{value:host}}  ']) {
    const journal = new ConversationJournal(temporary()), requests = [];
    const assistant = new AssistantConversation(journal, { exists: () => true, tasks: () => [], checkpoint: () => ({}),
      delegate: async () => { throw Error('No delegation expected'); }, provider: { async *stream(request) {
        requests.push(request); yield* response(request, { text: '已完成。' });
      } } });
    try {
      assistant.command({ action: 'turn', sessionId: id, entry: entry('language'), parent: parent(), profile: assistantProfileSchema.parse({ persona }) });
      await until(() => !assistant.command({ action: 'read', sessionId: id }).busy);
      assert.equal(assistant.command({ action: 'read', sessionId: id }).error, '');
      const system = requests[0].messages.find(message => message.role === 'system').content;
      assert.equal(JSON.parse(requests[0].messages.find(message => message.name === 'assistant_profile').content).persona, persona);
      assert.doesNotMatch(system, /\p{Script=Han}/u);
      assert.match(system, /Describe the state established by the receipt/);
      assert.match(system, /requested documents as files in the requested format/);
      assert.doesNotMatch(system, /After file verification|eight short lines|for short tasks|match\(stableKey/);
      assert.ok(requests[0].messages.some(message => message.role === 'user' && message.content.includes('请帮我检查文件')));
    } finally { assistant.close(); }
  }
});

test('Assistant reads the current registered profile even with proactive events disabled', async () => {
  const requests=[], journal=new ConversationJournal(temporary());
  const registered={preferredName:'Lin',habits:'Keep updates short.'};
  const assistant=new AssistantConversation(journal,{exists:()=>true,tasks:()=>[],delegate:async()=>({}),
    checkpoint:()=>({name:'checkpoint_context',description:'',parameters:{}}),preferredName:async()=>registered.preferredName,
    provider:{async *stream(request){requests.push(request);yield* response(request,{text:'Done'});}}});
  try {
    for(const key of ['first','second']){
      assistant.command({action:'turn',sessionId:id,entry:entry(key),parent:parent(new ToolRegistry()),profile:{name:'Fixture'}});
      await until(()=>requests.length===(key==='first'?1:2)&&!assistant.command({action:'read',sessionId:id}).busy);
      const input=requests.at(-1).messages.findLast(m=>m.name==='registered_user_profile');
      assert.equal(input.role,'user');assert.deepEqual(JSON.parse(input.content),{preferredName:registered.preferredName});
      registered.preferredName='Lee';
    }
  } finally {assistant.close();}
});
