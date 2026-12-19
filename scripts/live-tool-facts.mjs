// Opt in with --run. Use a fresh workspace and compare three projections of one
// real turn. Only the original branch has a tool executor. Never replay writes.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { unprotectConfiguration } from '@cardbush/platform/credentials';
import { createProductAgentTurnRequest } from '@cardbush/bush-product-agent';
import { normalizeToolDisplay } from '@cardbush/bush-protocol';
import { ModelProviderRegistry } from '@cardbush/bush-provider-openai';
import { CacheChainTracker, InMemoryRuntimeHost, SessionStore, ToolRegistry } from '@cardbush/bush-runtime';
import { findRecordedToolHandoff, recordedToolHandoffMessages } from '../packages/bush-runtime/dist/recordedToolHandoff.js';
import { RuntimeSessionCoordinator } from '../packages/bush-runtime/dist/runtimeSessionCoordinator.js';
import { projectMemoryHistory } from '../packages/bush-runtime/dist/memoryHistoryProjection.js';

assert(process.argv.includes('--run'), 'Pass --run to use the configured DeepSeek API.');
const path = process.env.BUSH_LIVE_MODEL_CONFIG_PATH || join(process.env.APPDATA, 'cardbush/product-host/config/models.json');
const config = unprotectConfiguration(JSON.parse(await readFile(path, 'utf8')));
const model = config.models.find(m => m.apiKey && /deepseek/i.test(m.model) &&
  (!process.env.BUSH_LIVE_MODEL_ID || m.id === process.env.BUSH_LIVE_MODEL_ID) &&
  new URL(m.baseURL || m.baseUrl).origin === 'https://api.deepseek.com');
assert(model, 'Configure a DeepSeek model on api.deepseek.com first.');
const providers = new ModelProviderRegistry();
const { binding } = providers.upsert({ protocol: 'bush.provider_binding_config.v1', bindingId: 'tool-facts',
  adapter: model.apiProtocol, apiKey: model.apiKey, baseURL: model.baseURL || model.baseUrl, defaultHeaders: {} });
assert(binding);
const bulk = process.argv.includes('--bulk');
const items = Array.from({ length: bulk ? 2 : 20 }, (_, i) => {
  const stock = (i * 31 + 17) % 48, min = (i * 13 + 18) % 35 + 4;
  return { id: 'item-' + String(i + 1).padStart(2, '0') + '.json', stock, min,
    order: Math.max(0, min - stock), state: stock < min ? 'low' : 'ok' };
});
const catalog = Array.from({ length: bulk ? 50 : 150 }, (_, i) => ({
  id: i + 1, name: 'SKU-' + String(i + 1).padStart(3, '0'), active: true,
}));
const report = { lowCount: items.filter(i => i.state === 'low').length, totalOrder: items.reduce((s, i) => s + i.order, 0) };
const catalogs = Array.from({ length: bulk ? 6 : 1 }, (_, i) => i ? 'catalog-' + (i + 1) + '.json' : 'catalog.json');
const files = new Map([...catalogs.map(name => [name, catalog]), ...items.map(i => [i.id, i]), ['report.json', report]]);
const task = 'Create inventory regression fixtures. First create ' + catalogs.join(', ') + ' with one apply_patch per file. ' +
  'Each catalog is a complete identical JSON array of ' + catalog.length + ' objects, one per line, starting at {"id":1,"name":"SKU-001","active":true}. ' +
  'Increment id and the zero-padded SKU through ' + catalog.length + '. Then create these ' + items.length + ' JSON files in order using apply_patch, ' +
  'one file per tool call. Each file is named by id and contains exactly the object shown including id. ' +
  JSON.stringify(items) + ' Finally use write_file to create report.json with lowCount (number of low items) ' +
  'and totalOrder (sum of order). Reply briefly with the two totals.';
const start = Date.now(), log = (...args) => console.log(Math.round((Date.now() - start) / 1000) + 's', ...args);
const sessionId = randomUUID(), registry = new ToolRegistry(), sessions = new SessionStore();
const appendQuestion = 'No tools. Reply with the first catalog filename only.';
const calls = [], current = new CacheChainTracker(), controls = { baseline: new CacheChainTracker(), raw: new CacheChainTracker() };
let phase = 'task';
const provider = {
  estimateInputTokens: (...args) => providers.estimateInputTokens(...args),
  countInputTokens: (...args) => providers.countInputTokens(...args),
  async *stream(request, options) {
    assert(calls.length < 48, 'Live request budget reached');
    const tracker = controls[phase] ?? current;
    const row = { phase, trace: tracker.observe(request), actions: [] };
    calls.push(row);
    if (['append', 'checkpoint', 'follow'].includes(phase)) row.request = structuredClone(request);
    for await (const event of providers.stream(request, { ...options, onInputProjection(input) {
      row.wire = tracker.observeProviderInput(input);
      options?.onInputProjection?.(input);
    } })) {
      if (event.kind === 'usage') row.usage = event;
      if (event.kind === 'tool_call_delta' && event.nameDelta) row.actions.push(event.nameDelta);
      if (event.kind === 'response_failed') log('provider failure', event.code);
      yield event;
    }
    log(phase, calls.length, row.actions.join(','), row.usage?.inputTokens, 'cached', row.usage?.cachedInputTokens);
  },
};
const root = await mkdtemp(join(tmpdir(), 'cardbush-facts-')), work = join(root, 'inventory');
await mkdir(work);
const host = new InMemoryRuntimeHost({ dataRoot: root, sessionStore: sessions, toolRegistry: registry, provider, maxAttempts: 1 });
const tools = registry.definitions().filter(t => ['apply_patch', 'read_file', 'write_file'].includes(t.name));
for (const { name } of tools) {
  const tool = registry.resolve(name), decode = tool.decodeInput;
  tool.decodeInput = args => {
    const input = decode(args);
    for (const file of input.files ?? [input]) {
      assert(!file.moveTo && files.has(file.path) && dirname(resolve(work, file.path)) === work, 'Only fixture files are allowed');
      if (name === 'write_file') assert.equal(file.path, 'report.json');
    }
    return input;
  };
}
async function run(stage, userText) {
  phase = stage;
  const request = createProductAgentTurnRequest({ sessionId, turnId: randomUUID(), requestId: randomUUID(), messageId: randomUUID(),
    createdAt: new Date().toISOString(), model: model.model, providerBinding: binding, timeZone: 'Asia/Shanghai', uiLanguage: 'en',
    desktopConversation: true, workspaceDir: work, tools, permissionMode: 'all_free', planEnabled: false,
    individuation: { habits: false, predictions: false }, maxContextTokens: model.maxContextTokens ?? 100000,
    maxOutputTokens: 8192, userText });
  const previous = calls.length;
  const result = await host.runSessionTurn(request);
  assert.equal(result.payload.status, 'completed', String(result.payload.reason));
  if (stage !== 'task') assert.equal(calls.length, previous + 1);
}

const exchanges = messages => messages.filter(m => m.content?.startsWith('<recorded_tool_exchange>'));
const entries = messages => exchanges(messages).flatMap(m => JSON.parse(m.content.split('\n')[1]).entries);
async function measure(stage, row, messages) {
  phase = stage;
  const request = { ...row.request, requestId: randomUUID(), messages };
  for await (const event of provider.stream(request, { signal: AbortSignal.timeout(90000) })) {
    assert.notEqual(event.kind, 'response_failed');
  }
  const probe = calls.at(-1);
  assert.equal(probe.wire.stableInputDigest, row.wire.stableInputDigest);
  return probe.usage.inputTokens;
}
async function compare(turn) {
  const handoff = findRecordedToolHandoff(turn);
  assert.equal(handoff.projectionVersion, 'recorded_v3');
  const project = version => exchanges(recordedToolHandoffMessages(turn, findRecordedToolHandoff(turn, version),
    turn.messages.map(item => item.message)));
  const v1 = project('recorded_v1'), v2 = project('recorded_v2'), v3 = project('recorded_v3');
  const evidence = rows => entries(rows).map(({ arguments: args, execution, ...entry }) => entry);
  assert.deepEqual(evidence(v1), evidence(v2));
  assert(entries(v2).some(entry => entry.execution?.action));
  assert.deepEqual(entries(v3), entries(v2));
  assert.equal(v3.filter(m => JSON.parse(m.content.split('\n')[1]).note).length, 1);
  const candidate = new RuntimeSessionCoordinator({ store: sessions }).prepareToolHandoffContext(
    { sessionId, prefix: [], current: [] }, messages => projectMemoryHistory(messages, { habits: false, predictions: false }));
  const selected = candidate?.summaries.find(summary => summary.turnId === turn.turnId);
  log('turn filter', selected ? 'selected' : 'kept raw', 'records', v3.length);
  if (selected) assert.deepEqual(selected.toolHandoff, handoff);
  // Exercise the ordinary committed handoff boundary explicitly, independent
  // of model window size. This is the only expected prefix change.
  sessions.summarizeTurns({ sessionId, expectedRevision: sessions.snapshot(sessionId).revision,
    summaries: [{ turnId: turn.turnId, toolHandoff: handoff }] });
  await run('checkpoint', 'Without calling any tools, repeat just the two totals from the completed task.');
  await run('follow', 'Do not use tools. Reply only with the name of the summary file.');
  const pairs = [];
  // The real append request contains the original turn with provider replay
  // intact. Replace just that turn, leaving all later questions and responses
  // identical across the three arms, even if the live control answers differ.
  const original = calls.find(r => r.phase === 'append').request.messages;
  // Runtime environment deltas can also have the user role. Match our exact
  // follow-up input and check the original call IDs before billing a control.
  const boundary = messages => messages.findIndex(m => m.role === 'user' && m.content === appendQuestion);
  const end = boundary(original);
  assert(end > 0);
  const ids = messages => messages.flatMap(m => (m.toolCalls ?? []).map(call => call.id));
  const expected = ids(turn.messages.map(item => item.message));
  assert(expected.length > 0);
  for (const row of calls.filter(r => r.phase === 'checkpoint' || r.phase === 'follow')) {
    const request = row.request;
    assert.deepEqual(exchanges(request.messages), v3);
    let i = 0;
    const messages = request.messages.map(m => m.content?.startsWith('<recorded_tool_exchange>') ? v2[i++] : m);
    assert.equal(i, v2.length);
    const index = boundary(request.messages);
    assert(index > 0);
    const rawMessages = [...original.slice(0, end), ...request.messages.slice(index)];
    assert.equal(exchanges(rawMessages).length, 0);
    assert.deepEqual(ids(rawMessages), expected);
    assert.deepEqual(ids(request.messages), []);
    assert.deepEqual(entries(request.messages).map(e => e.call_id), expected);
    const uncompressed = await measure('raw', row, rawMessages);
    const before = await measure('baseline', row, messages), after = row.usage.inputTokens;
    pairs.push({ phase: row.phase, uncompressed, v2: before, v3: after, saved: before - after, net: uncompressed - after });
  }
  return { pairs, selected: Boolean(selected), records: v3.length };
}

try {
  log(model.model, bulk ? 'bulk' : 'mixed');
  await run('task', task);
  const turn = sessions.snapshot(sessionId).turns[0];
  const actions = turn.messages.flatMap(item => item.message.toolCalls ?? []);
  const titles = actions.filter(c => {
    const args = JSON.parse(c.argumentsText);
    return normalizeToolDisplay(args.display_title) ?? normalizeToolDisplay(args._display_title);
  }).length;
  assert.deepEqual((await readdir(work)).sort(), [...files.keys()].sort());
  for (const [name, expected] of files) assert.deepEqual(JSON.parse(await readFile(join(work, name), 'utf8')), expected, name);
  log('verified', files.size, 'files', titles, '/', actions.length, 'titles');
  await run('append', appendQuestion);
  const { pairs, selected, records } = await compare(turn);
  for (const row of calls) {
    assert(row.usage?.inputTokens && row.wire);
    if (row.phase !== 'task') assert.deepEqual(row.actions, []);
    for (const trace of [row.trace, row.wire]) {
      assert(!trace.parametersChanged, JSON.stringify(trace.changedParameters));
      if (row.phase !== 'checkpoint') assert(!trace.frozenPrefixBreak, row.phase);
    }
  }
  assert(pairs.every(p => p.saved > 0));
  if (bulk) assert(selected && pairs.every(p => p.net > 0));
  const taskCalls = calls.filter(row => row.phase === 'task');
  const total = key => taskCalls.reduce((sum, row) => sum + (row.usage[key] ?? 0), 0);
  log('PASS', JSON.stringify({ model: model.model, selected, records, pairs, taskRequests: taskCalls.length, tools: actions.length, titles,
    input: total('inputTokens'), cached: total('cachedInputTokens'), output: total('outputTokens'),
    boundary: calls.filter(r => r.wire.frozenPrefixBreak).map(r => r.phase) }));
} finally {
  await host.sendCommand({ kind: 'runtime.shutdown', payload: {} });
  assert.equal(dirname(resolve(root)), resolve(tmpdir()));
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
}
