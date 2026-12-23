import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { basename, join, resolve, sep } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { assistantProfileSchema, PERSONAL_ASSISTANT_SESSION } from '@cardbush/bush-protocol';
import { uiText } from '@cardbush/platform/i18n';
import { FileRuntimeEventPersistence, InMemoryRuntimeHost, ModelImageStore,
  ProcessResourceGovernor, configureProcessResourceClient } from '@cardbush/bush-runtime';
import { ConversationJournal } from '../../bush-runtime/dist/conversationJournal.js';
import { imageFixture, png, gif } from '../../bush-runtime/test/helpers/modelImages.mjs';
import { OpenAIResponsesProvider } from '../dist/index.js';

const sessionId = PERSONAL_ASSISTANT_SESSION;
function response(body, index) {
  const base = { id: 'resp_' + index, created_at: 1, object: 'response', model: body.model,
    store: Boolean(body.store), tools: body.tools, output: [], usage: null };
  const message = { type: 'message', id: 'msg_' + index, role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text: 'Done.', annotations: [] }] };
  const events = [
    { type: 'response.created', response: { ...base, status: 'in_progress' } },
    { type: 'response.completed', response: { ...base, status: 'completed', output: [message] } },
  ];
  return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''),
    { headers: { 'content-type': 'text/event-stream' } });
}

async function replay(t, root, urls = []) {
  const journal = new ConversationJournal(join(root, 'conversation-journal'));
  if (urls.length) journal.modelHistory(sessionId).append([
    { role: 'user', content: 'Earlier observation', images: urls.map(url => ({ url })) },
    { role: 'assistant', content: 'Inspected.', toolCalls: [] },
  ]);
  const events = [], bodies = [], admissions = [];
  const control = { low: true, fetch: undefined, onAdmission: undefined };
  const governor = new ProcessResourceGovernor({ availableMemory: () => (control.low ? 765 : 8192) * 1024 ** 2 });
  configureProcessResourceClient({ acquire(kind, signal, replace) {
    admissions.push(kind);
    control.onAdmission?.(admissions.length);
    return governor.acquireQueued(kind, signal, replace);
  } });
  t.after(() => configureProcessResourceClient());
  const provider = new OpenAIResponsesProvider({ apiKey: 'offline-fixture', baseURL: 'http://127.0.0.1:1/v1',
    fetch: async (_, init) => {
      const body = JSON.parse(init.body);
      bodies.push(body);
      return await control.fetch?.(body, bodies.length) ?? response(body, bodies.length);
    } });
  let host;
  const shutdown = () => host?.sendCommand({ kind: 'runtime.shutdown', payload: {} });
  async function restart() {
    await shutdown();
    const storage = new FileRuntimeEventPersistence({ root: join(root, 'events') });
    host = new InMemoryRuntimeHost({ dataRoot: root, registerDefaultWorkspaceTools: false, provider,
      eventLogOptions: { persistence: {
        load: (session, turn) => storage.load(session, turn),
        append(value) { storage.append(value); events.push(value); },
      } } });
    await host.sendCommand({ kind: 'runtime.create_session', payload: { sessionId } });
  }
  t.after(shutdown);
  await restart();
  const command = payload => host.sendCommand({ kind: 'runtime.assistant_conversation', payload: { sessionId, ...payload } });
  const read = language => command({ action: 'read', language });
  async function submit(id, { action = 'turn', file, files = file && [file], delivery, vision = true } = {}) {
    const parent = { protocol: 'bush.session_turn_request.v1', requestId: 'request-' + id, sessionId,
      turnId: 'turn-' + id, model: 'fixture', tools: [], prefixMessages: [],
      inputMessages: [{ messageId: id, message: { role: 'user', content: id } }],
      metadata: { contextWindowTokens: 400000 }, permissionMode: 'ask_for_approval', requestCapabilities: { vision } };
    const attachments = files?.map((path, i) => ({ id: 'image-' + id + '-' + i, name: basename(path), type: 'image', path }));
    await command({ action, parent, ...(delivery ? { delivery } : {}), profile: assistantProfileSchema.parse({}),
      ...(action === 'turn' ? { entry: { id, role: 'user', source: 'text', content: id, createdAt: new Date().toISOString(), attachments } } : {}) });
  }
  async function idle() {
    // The memory guard alone may spend five seconds waiting for admission.
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const state = await read('zh');
      if (!state.busy) return state;
      await delay(10);
    }
    assert.fail('Assistant did not settle');
  }
  async function send(id, options) {
    await submit(id, options);
    return idle();
  }
  return { events, bodies, admissions, read, send, submit, idle, control, restart };
}

const dataUrl = 'data:image/png;base64,' + png.toString('base64');
const wireImages = body => body.input.flatMap(item => Array.isArray(item.content)
  ? item.content.filter(part => part.type === 'input_image').map(part => part.image_url) : []);

function assertPrefixes(events, rounds, dispatches) {
  for (const [kind, count] of [['cache_chain_observed', rounds], ['provider_input_observed', dispatches]]) {
    const observations = events.filter(event => event.kind === kind).map(event => event.payload);
    assert.equal(observations.length, count);
    assert.ok(observations[0].messageCount > 0);
    for (const [index, next] of observations.slice(1).entries()) {
      assert.equal(next.sharedPrefixMessages, observations[index].messageCount);
      assert.equal(next.frozenPrefixBreak, false);
      assert.equal(next.parametersChanged, false);
    }
  }
}

test('Assistant replays immutable history under memory pressure without altering either cache prefix', async t => {
  const { root } = await imageFixture(t);
  const path = await new ModelImageStore(root).snapshot(dataUrl);
  const app = await replay(t, root, [path, path]);
  for (const id of ['first', 'second']) assert.equal((await app.send(id)).error, '');
  assert.deepEqual(app.admissions, []);
  assert.equal(app.bodies.length, 2);
  assert.deepEqual(wireImages(app.bodies[0]), [dataUrl, dataUrl]);
  assertPrefixes(app.events, 2, 2);
  const saved = new ConversationJournal(join(root, 'conversation-journal')).modelHistory(sessionId).read();
  assert.deepEqual(saved.messages[0].images.map(i => i.url), [path, path]);
  assert.ok(!JSON.stringify(saved.messages).includes('data:image'));
});

test('external history keeps the memory guard and only retries the blocked read, with localized manual retry', async t => {
  const { root, source } = await imageFixture(t);
  const app = await replay(t, root, [source]);
  const state = await app.send('blocked');
  const code = 'resource_memory_pressure';
  assert.deepEqual(app.admissions, ['io', 'io', 'io']);
  assert.equal(app.bodies.length, 0);
  assert.equal(state.canRetry, true);
  assert.equal(state.retry, null);
  for (const language of ['zh', 'en']) {
    assert.equal((await app.read(language)).error, uiText(language)('assistantRuntime.inputMemoryPressure', { code }));
  }
  assert.ok(!app.events.some(e => e.kind === 'provider_input_observed'));
  assert.deepEqual(app.events.find(e => e.kind === 'turn_terminal').payload.details,
    { localFailure: { code, stage: 'model_input_preparation' } });
});

test('a corrupt snapshot cannot fall back to external access, and a manual retry keeps the user input once', async t => {
  const { root } = await imageFixture(t);
  const path = await new ModelImageStore(root).snapshot(dataUrl);
  const app = await replay(t, root, [path]);
  assert.equal((await app.send('original')).error, '');
  await writeFile(path, gif);
  assert.equal((await app.send('corrupt')).canRetry, true);
  assert.equal(app.bodies.length, 1);
  assert.deepEqual(app.events.find(e => e.kind === 'turn_terminal' && e.payload.status === 'failed').payload.details,
    { localFailure: { code: 'image_snapshot_corrupt', stage: 'model_input_preparation' } });
  await writeFile(path, png);
  const state = await app.send('recovered', { action: 'retry' });
  assert.equal(state.error, '');
  assert.deepEqual(state.entries.filter(entry => entry.role === 'user').map(entry => entry.id), ['original', 'corrupt']);
  assert.equal(app.bodies.length, 2);
  assertPrefixes(app.events, 3, 2);
  assert.deepEqual(app.admissions, []);
});

test('a refused image parks the queue, logs one local terminal and resumes each queued turn in order', async t => {
  const { root, source } = await imageFixture(t);
  const app = await replay(t, root);
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  app.control.fetch = async (_, n) => {
    if (n === 1) { started.resolve(); await release.promise; }
  };
  try {
    await app.submit('first');
    await started.promise;
    await app.submit('photo', { delivery: 'queue', file: source });
    await app.submit('next', { delivery: 'queue' });
  } finally { release.resolve(); }
  const blocked = await app.idle();
  assert.equal(blocked.canRetry, true);
  assert.deepEqual(blocked.pendingInputs.map(e => e.id), ['photo', 'next']);
  assert.deepEqual(app.admissions, ['io']);
  assert.equal(app.bodies.length, 1);
  const terminals = app.events.filter(e => e.kind === 'turn_terminal');
  assert.deepEqual(terminals.map(e => e.payload.status), ['completed', 'failed']);
  assert.deepEqual(terminals[1].payload.details, {
    localFailure: { code: 'resource_memory_pressure', stage: 'model_input_preparation' },
  });
  assertPrefixes(app.events, 1, 1);
  app.control.low = false;
  const recovered = await app.send('resume', { action: 'retry' });
  assert.equal(recovered.error, '');
  assert.deepEqual(recovered.pendingInputs, []);
  assert.deepEqual(recovered.entries.filter(e => e.role === 'assistant').map(e => e.responseTo), [['first'], ['photo'], ['next']]);
  assert.deepEqual(app.admissions, ['io', 'io']);
  assert.deepEqual(app.bodies.map(wireImages), [[], [dataUrl], [dataUrl]]);
  assertPrefixes(app.events, 3, 3);
});

for (const restart of [false, true]) {
  test('manual retry uses the committed image after provider failure' + (restart ? ' and restart' : ''), async t => {
    const { root, source } = await imageFixture(t);
    const app = await replay(t, root);
    app.control.low = false;
    app.control.fetch = (_, n) => n === 1 ? new Response(JSON.stringify({ error: { code: 'test_error', message: 'test failure' } }),
      { status: 400, headers: { 'content-type': 'application/json' } }) : undefined;
    const failed = await app.send('original', { file: source });
    assert.equal(failed.canRetry, true);
    assert.deepEqual(app.admissions, ['io']);
    if (restart) await app.restart();
    app.control.low = true;
    const recovered = await app.send('resume', { action: 'retry' });
    assert.equal(recovered.error, '');
    assert.deepEqual(recovered.entries.filter(e => e.role === 'assistant').map(e => e.responseTo), [['original']]);
    assert.equal((await app.send('next')).error, '');
    assert.deepEqual(app.admissions, ['io']);
    assert.deepEqual(app.bodies.map(wireImages), [[dataUrl], [dataUrl], [dataUrl]]);
    assertPrefixes(app.events, 3, 3);
  });
}

test('vision activation appends a single immutable observation and keeps the text-only prefix across restart', async t => {
  const { root, source } = await imageFixture(t);
  const app = await replay(t, root);
  const first = await app.send('photo', { file: source, vision: false });
  assert.equal(first.error, '');
  assert.deepEqual(app.admissions, []);
  const retained = first.entries[0].attachments[0].path;
  assert.ok(resolve(retained).startsWith(resolve(root) + sep));
  await app.restart();
  assert.equal((await app.send('enable')).canRetry, true);
  assert.equal(app.bodies.length, 1);
  assert.deepEqual(app.admissions, ['io']);
  app.control.low = false;
  assert.equal((await app.send('resume', { action: 'retry' })).error, '');
  await writeFile(retained, gif);
  await app.restart();
  app.control.low = true;
  const final = await app.send('again');
  assert.equal(final.error, '');
  assert.deepEqual(final.entries.filter(e => e.role === 'assistant').map(e => e.responseTo), [['photo'], ['enable'], ['again']]);
  assert.deepEqual(app.admissions, ['io', 'io']);
  assert.deepEqual(app.bodies.map(wireImages), [[], [dataUrl], [dataUrl]]);
  assertPrefixes(app.events, 3, 3);
  assert.equal((await app.send('off', { vision: false })).error, '');
  assert.deepEqual(wireImages(app.bodies.at(-1)), []);
});

test('a first-turn refusal stops at the failed image, persists diagnostics only, and permits a clean restart', async t => {
  const { root, source } = await imageFixture(t);
  const app = await replay(t, root);
  const other = join(root, 'second.gif'), third = join(root, 'third.png');
  await writeFile(other, gif);
  await writeFile(third, png);
  app.control.low = false;
  app.control.onAdmission = n => { if (n === 2) app.control.low = true; };
  const refused = await app.send('photos', { files: [source, other, third] });
  assert.equal(refused.canRetry, true);
  assert.deepEqual(app.admissions, ['io', 'io']);
  assert.equal(app.bodies.length, 0);
  assert.deepEqual(app.events.filter(e => e.kind === 'turn_terminal').map(e => e.payload.details),
    [{ localFailure: { code: 'resource_memory_pressure', stage: 'model_input_preparation' } }]);
  assert.ok(!app.events.some(e => ['provider_input_observed', 'cache_chain_observed'].includes(e.kind)));
  const journal = new ConversationJournal(join(root, 'conversation-journal'));
  assert.equal(journal.readCacheChain(sessionId), undefined);
  assert.equal(journal.modelHistory(sessionId).read().entryIds.has('photos'), false);
  await app.restart();
  const stored = new FileRuntimeEventPersistence({ root: join(root, 'events') });
  const terminal = app.events.find(e => e.kind === 'turn_terminal');
  assert.deepEqual(stored.load(sessionId, terminal.turnId), [terminal]);
  app.control.low = false;
  const recovered = await app.send('resume', { action: 'retry' });
  assert.equal(recovered.error, '');
  assert.deepEqual(app.bodies.map(wireImages), [[dataUrl, 'data:image/gif;base64,' + gif.toString('base64'), dataUrl]]);
  assertPrefixes(app.events, 1, 1);
});

test('a blocked inserted image rejoins its unfinished reply after restart without absorbing the next queued turn', async t => {
  const { root, source } = await imageFixture(t);
  const app = await replay(t, root);
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  app.control.fetch = async (_, n) => {
    if (n === 1) { started.resolve(); await release.promise; }
  };
  try {
    await app.submit('question');
    await started.promise;
    await app.submit('correction', { file: source });
    await app.submit('next', { delivery: 'queue' });
  } finally { release.resolve(); }
  assert.equal((await app.idle()).canRetry, true);
  assert.deepEqual(app.admissions, ['io']);
  assert.deepEqual(app.events.filter(e => e.kind === 'turn_terminal').map(e => e.payload.status), ['failed']);
  await app.restart();
  app.control.low = false;
  const resumed = await app.send('resume', { action: 'retry' });
  assert.equal(resumed.error, '');
  assert.deepEqual(resumed.entries.filter(e => e.role === 'assistant').map(e => e.responseTo), [['question', 'correction'], ['next']]);
  assert.deepEqual(app.bodies.map(wireImages), [[], [dataUrl], [dataUrl]]);
  assertPrefixes(app.events, 3, 3);
});
