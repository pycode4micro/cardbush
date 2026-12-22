import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { modelRequestSchema, withWebCitations, PERSONAL_ASSISTANT_SESSION, assistantProfileSchema } from '@cardbush/bush-protocol';
import { executeModelRound, InMemoryRuntimeHost, registerMcpDiscovery, SessionStore, ToolRegistry } from '@cardbush/bush-runtime';
import { registerBuiltinToolDisclosure } from '../../bush-runtime/dist/builtinToolDisclosure.js';
import { buildChildTurnRequest, resolveChildTurn } from '../../bush-runtime/dist/childTurn.js';
import { roundCapabilities } from '../../bush-runtime/dist/hostAgentContext.js';
import { InMemoryProviderCapabilityStore, OpenAIResponsesProvider, toResponsesCreateParams } from '../dist/index.js';
import { legacySearchCatalog } from './legacySearchCatalog.mjs';

const registry = new ToolRegistry();
registerMcpDiscovery(registry);
registerBuiltinToolDisclosure(registry);
const scope = 'web-fixture', model = 'test-model';
const capability = { scope, model, capability: 'web_search' };
const request = overrides => modelRequestSchema.parse({
  protocol: 'bush.model_request.v1', requestId: 'web', sessionId: 'session', turnId: 'turn', model,
  tools: registry.definitions(), messages: [{ role: 'user', content: 'Look up the project.' }],
  requestCapabilities: { webSearch: true }, ...overrides,
});
const hosted = body => body.tools?.some(tool => tool.type === 'web_search') ?? false;
const web = (type = 'search') => ({ type: 'web_search_call', id: 'ws_' + type, status: 'completed',
  action: type === 'search' ? { type, query: 'project' } : { type, url: 'https://example.org/', ...(type === 'find_in_page' ? { pattern: 'docs' } : {}) } });
const source = { type: 'url_citation', start_index: 0, end_index: 2, url: 'https://example.org/docs', title: 'Docs' };
const message = (text = '内容', annotations = [source]) => ({ type: 'message', id: 'msg', status: 'completed', role: 'assistant',
  content: [{ type: 'output_text', text, annotations }] });
const finish = (...output) => ({ type: 'response.completed', response: { id: 'resp', object: 'response', model, status: 'completed', output } });
const reply = [finish(message('OK', []))];
function fixture(respond) {
  const calls = [], store = new InMemoryProviderCapabilityStore();
  const provider = new OpenAIResponsesProvider({ apiKey: 'isolated-fixture', capabilityScope: scope, capabilityStore: store,
    fetch: async (input, init) => {
      const body = JSON.parse(init.body);
      calls.push(body);
      if (String(input).endsWith('/input_tokens')) return Response.json({ object: 'response.input_tokens', input_tokens: 123 });
      const result = respond(body, calls.length);
      if (result.error) return Response.json({ error: result.error }, { status: result.status });
      return new Response(result.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('') + 'data: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } });
    } });
  return { calls, store, provider };
}
const history = (input, round) => [...input.messages, { role: 'assistant', content: round.text, toolCalls: round.toolCalls,
  providerReplay: round.providerReplay, webCitations: round.webCitations }];

test('web search and client tool discovery are independent; restricted and compatible projections stay portable', () => {
  const current = request();
  const native = toResponsesCreateParams(current);
  assert.equal(hosted(native), true);
  assert.equal(native.tools.some(tool => tool.name === 'search_plugins'), true);
  assert.equal(native.tools.some(tool => tool.type === 'tool_search'), false);
  assert.equal(native.tools.some(tool => tool.type === 'web_fetch'), false);
  for (const options of [{ chatGpt: true }, { compatibilityMode: true }, { disableWebSearch: true }]) {
    const projection = toResponsesCreateParams(current, options);
    assert.equal(hosted(projection), false);
    const declarations = options.chatGpt ? projection.input.find(i => i.type === 'additional_tools').tools : projection.tools;
    assert.equal(declarations.some(tool => tool.type === 'web_search'), false);
    assert.ok(declarations.some(tool => tool.name === 'call_tool'));
  }
  for (const overrides of [{ requestCapabilities: {} }, { tools: [] },
    { metadata: { toolExecutionPolicy: 'web_restricted' } }, { metadata: { toolExecutionPolicy: 'none' } }])
    assert.equal(hosted(toResponsesCreateParams(request(overrides))), false);
});

test('web search never grants tools to restricted, stale, voice or maintenance rounds', () => {
  const base = request({ requestCapabilities: { vision: true } });
  const allowed = (metadata = {}, projected = base.tools, extra = {}, maintenance = false) =>
    roundCapabilities({ ...base, metadata, ...extra }, projected, maintenance);
  assert.equal(allowed().webSearch, true);
  assert.equal(allowed({ agentRole: 'child', inheritedPluginDiscovery: true }).webSearch, true);
  for (const metadata of [{ agentRole: 'child' }, { agentRole: 'child', inheritedPluginDiscovery: true, childToolCatalog: 'fixed' },
    { childToolAllowlist: ['call_tool'] }, { assistantOutputMode: 'voice' }, { botSourceRef: 'external' },
    { toolExecutionPolicy: 'none' }, { toolExecutionPolicy: 'web_restricted' }, { pluginAgentId: 'preset' },
    { pluginCommandDisallowedTools: ['WebFetch'] }, { disabledTools: ['WebSearch'] }, { mcpPluginDiscovery: false },
    { pluginSearchModes: ['skills'] }, { pluginHookEvaluation: true }, { automationRunId: 'job' }, { remoteDelegation: true }]) {
    assert.equal(allowed(metadata).webSearch, undefined, JSON.stringify(metadata));
    assert.equal(allowed(metadata).vision, true);
  }
  assert.equal(allowed({}, []).webSearch, undefined);
  assert.equal(allowed({}, base.tools, { tools: [] }).webSearch, undefined);
  assert.equal(allowed({}, base.tools, { requestCapabilities: { webSearch: false } }).webSearch, false);
  assert.equal(allowed({}, base.tools, {}, true).webSearch, undefined);
});

test('hosted search streams once, no local tool or follow-up; citations attach to the correct part, raw replay is unchanged', async () => {
  const prefix = { ...message('结果', []), id: 'intro' };
  const f = fixture(() => [
    { type: 'response.output_item.added', output_index: 0, item: { ...web(), status: 'in_progress' } },
    { type: 'response.web_search_call.searching', output_index: 0, item_id: web().id },
    { type: 'response.web_search_call.completed', output_index: 0, item_id: web().id },
    { type: 'response.output_item.done', output_index: 0, item: web() },
    { type: 'response.output_item.done', output_index: 1, item: prefix },
    { type: 'response.output_text.delta', output_index: 2, item_id: 'msg', content_index: 0, delta: '内容' },
    { type: 'response.output_text.annotation.added', output_index: 2, item_id: 'msg', content_index: 0, annotation_index: 0, annotation: source },
    finish(web(), prefix, message()),
  ]);
  const input = request(), events = [], projections = [];
  await f.provider.estimateInputTokens(input, { onInputProjection: value => projections.push(value) });
  assert.equal(f.calls.length, 0);
  const result = await executeModelRound(f.provider, input, { onEvent: event => events.push(event), onInputProjection: value => projections.push(value) });
  assert.equal(result.status, 'completed');
  assert.equal(f.calls.length, 1);
  assert.equal(f.store.read(capability).status, 'supported');
  assert.equal(projections.length, 2);
  assert.deepEqual(projections[0], projections[1]);
  assert.deepEqual(events.filter(e => e.kind === 'hosted_tool').map(e => e.status), ['running', 'completed']);
  assert.deepEqual(result.toolCalls, []);
  assert.equal(result.text, '结果内容');
  assert.deepEqual(result.webCitations, [{ start: 2, end: 4, url: source.url }]);
  assert.equal(withWebCitations(result.text, result.webCitations), '结果内容 [example.org](<https://example.org/docs>)');
  const next = request({ messages: history(input, result) });
  assert.deepEqual(toResponsesCreateParams(next).input.slice(1), [web(), prefix, message()]);
  const closing = { ...next, tools: [], requestCapabilities: {}, metadata: { replayWebSearch: true } };
  const readOnly = toResponsesCreateParams(closing);
  assert.deepEqual(readOnly.input, toResponsesCreateParams(next).input);
  assert.equal(hosted(readOnly), false);
  assert.equal(toResponsesCreateParams({ ...closing, metadata: {} }).input.some(item => item.type === 'web_search_call'), false);
  assert.equal(hosted(toResponsesCreateParams({ ...closing, tools: next.tools })), false);
  for (const options of [{ compatibilityMode: true }, { chatGpt: true }, { disableWebSearch: true }])
    assert.equal(toResponsesCreateParams(closing, options).input.some(item => item.type === 'web_search_call'), false);
  assert.equal(toResponsesCreateParams({ ...closing, requestCapabilities: { webSearch: false } }).input
    .some(item => item.type === 'web_search_call'), false);
  assert.equal(toResponsesCreateParams(next, { compatibilityMode: true }).input.some(item => item.type === 'web_search_call'), false);
  await f.provider.countInputTokens(input);
  assert.deepEqual(f.calls.at(-1).tools, f.calls[0].tools);
});

test('search, open and find share a batch with a local function and replay without orphaning the receipt', async () => {
  const local = { type: 'function_call', id: 'fc_1', name: 'search_plugins', call_id: 'fn', arguments: '{}', status: 'completed' };
  const items = [web(), web('open_page'), web('find_in_page'), local];
  const f = fixture(() => [finish(...items)]);
  const input = request(), round = await executeModelRound(f.provider, input);
  assert.equal(round.status, 'completed');
  assert.deepEqual(round.toolCalls.map(call => call.name), ['search_plugins']);
  const next = request({ messages: [...history(input, round), { role: 'tool', toolCallId: 'fn', content: 'ok' }] });
  const replay = toResponsesCreateParams(next).input;
  assert.deepEqual(replay.slice(1, -1), items);
  assert.equal(replay.at(-1).call_id, 'fn');
});

test('one explicit hosted rejection retries only without web_search, pinned per binding without disabling native tool discovery', async () => {
  const f = fixture((body, n) => n === 1 ? { status: 400, error: { code: 'unsupported_value',
    param: 'tools[' + body.tools.findIndex(tool => tool.type === 'web_search') + '].type', message: 'Unsupported tool type' } } : reply);
  const input = request({ tools: legacySearchCatalog(registry), metadata: { mcpToolDiscovery: true } });
  const round = await executeModelRound(f.provider, input);
  assert.equal(round.status, 'completed');
  assert.deepEqual(f.calls.map(hosted), [true, false]);
  assert.ok(f.calls.every(body => body.tools.some(t => t.type === 'tool_search')));
  assert.deepEqual(f.calls[1].tools, f.calls[0].tools.filter(t => t.type !== 'web_search'));
  assert.deepEqual(f.calls[0].input, f.calls[1].input);
  assert.equal(f.store.read(capability).status, 'unsupported');
  assert.equal(hosted(toResponsesCreateParams(request({ messages: history(input, round) }))), false);
  await executeModelRound(f.provider, request({ sessionId: 'another' }));
  await executeModelRound(f.provider, request({ model: 'another' }));
  assert.deepEqual(f.calls.map(hosted), [true, false, false, true]);
});

test('typed stream rejection honors the shared one-recovery budget without an extra negotiation', async () => {
  const f = fixture((body, n) => n === 1 ? [{ type: 'response.failed', response: { id: 'rejected', status: 'failed', output: [],
    error: { code: 'invalid_value', message: 'Invalid tool value', param: 'tools.' + body.tools.findIndex(t => t.type === 'web_search') + '.type' } } }]
    : { status: 400, error: { code: 'unsupported_value', message: 'tool_search not supported', param: 'tools' } });
  const input = request({ tools: legacySearchCatalog(registry), metadata: { mcpToolDiscovery: true } });
  const round = await executeModelRound(f.provider, input);
  assert.equal(round.status, 'failed');
  assert.deepEqual(f.calls.map(hosted), [true, false]);
  assert.ok(f.calls.every(body => body.tools.some(t => t.type === 'tool_search')));
});

test('no downgrade on auth, rate limits, network errors or unrelated tools, no retries after visible output', async () => {
  for (const status of [401, 429, 503, 400]) {
    const f = fixture(() => ({ status, error: { code: 'unsupported_value', message: 'web_search unsupported',
      param: status === 400 ? 'tools[0].type' : 'tools' } }));
    const round = await executeModelRound(f.provider, request());
    assert.equal(round.status, 'failed', String(status));
    assert.equal(f.calls.length, 1, String(status));
    assert.notEqual(f.store.read(capability)?.status, 'unsupported');
  }
  const f = fixture(() => [{ type: 'response.output_text.delta', output_index: 0, item_id: 'msg', content_index: 0, delta: 'visible' },
    { type: 'error', code: 'unsupported_tool_type', message: 'web_search not supported' }]);
  const result = await executeModelRound(f.provider, request());
  assert.equal(result.status, 'failed');
  assert.equal(f.calls.length, 1);
});

test('citation annotations stay bounded, safe, deduplicated and do not double-link existing Markdown', () => {
  const text = '[docs](https://example.org/docs)';
  const range = { start: 0, end: text.length, url: source.url };
  assert.equal(withWebCitations(text, [range]), text);
  const cite = { start: 0, end: 1, url: source.url };
  const invalid = ['javascript:alert(1)', 'file:///etc', 'https://user:pass@example.org/docs'].map(url => ({ ...cite, url }));
  assert.equal(withWebCitations('a', [...invalid, { ...cite, end: 2 }, cite, cite]), 'a [example.org](<https://example.org/docs>)');
});

const turn = (sessionId, metadata = {}) => ({ protocol: 'bush.session_turn_request.v1', sessionId, requestId: 'lookup',
  turnId: 'turn', model, tools: registry.definitions(), prefixMessages: [], permissionMode: 'ask_for_approval',
  metadata: { ...metadata, contextWindowTokens: 400000, mcpCatalogUpdates: 'additions' },
  inputMessages: [{ messageId: 'input', message: { role: 'user', content: 'Find the site' } }] });

for (const child of [false, true]) test((child ? 'inherited child' : 'desktop') + ' runs hosted search in one generation with balanced remote activity', async t => {
  const root = await mkdtemp(join(tmpdir(), 'web-host-'));
  const f = fixture(() => [finish(web(), message())]);
  const sessions = new SessionStore();
  const host = new InMemoryRuntimeHost({ dataRoot: root, sessionStore: sessions, provider: f.provider, registerDefaultWorkspaceTools: false });
  t.after(async () => {
    await host.sendCommand({ kind: 'runtime.shutdown', payload: {} });
    await rm(root, { recursive: true, force: true });
  });
  const parent = turn('normal', { desktopConversation: true, environmentContext: true });
  const input = child ? buildChildTurnRequest({
    context: { sessionId: parent.sessionId, turnId: parent.turnId, turn: { request: parent } },
    registry, ids: { sessionId: 'child', turnId: 'child-turn', requestId: 'child-request', messageId: 'q' },
    prompt: 'Find the site', inherited: [], metadata: {},
  }) : parent;
  const stream = Array.fromAsync(host.openEventStream({ sessionId: input.sessionId, turnId: input.turnId }));
  const terminal = await host.runSessionTurn(input);
  assert.equal(terminal.payload.status, 'completed', JSON.stringify(terminal.payload.error));
  const events = await stream;
  assert.deepEqual(f.calls.filter(body => body.stream).map(hosted), [true]);
  const body = f.calls.find(body => body.stream);
  assert.ok(JSON.stringify(body.input).includes('Browser Use'));
  const session = sessions.snapshot(input.sessionId);
  const final = session.turns.at(-1).messages.find(m => m.messageId === terminal.payload.finalMessageId).message;
  assert.equal(final.content, '内容');
  assert.deepEqual(final.webCitations, [{ start: 0, end: 2, url: source.url }]);
  if (child) assert.equal(resolveChildTurn({ terminal, session }, input.turnId).finalResponse, '内容 [example.org](<https://example.org/docs>)');
  const progress = events.filter(event => event.payload.hosted);
  assert.deepEqual(progress.map(e => e.kind), ['tool_running', 'tool_returned']);
  assert.equal(progress[0].payload.toolCallId, progress[1].payload.toolCallId);
  assert.equal(progress[0].payload.toolName, 'web_search');
  assert.equal(events.find(e => e.kind === 'assistant_segment_completed').payload.content, '内容 [example.org](<https://example.org/docs>)');
  assert.equal(events.filter(e => e.kind === 'assistant_segment_delta').map(e => e.payload.delta).join(''), '内容');
});

test('interrupted and failed hosted activities terminate once without a local call or a second generation', async t => {
  for (const failed of [false, true]) {
    const root = await mkdtemp(join(tmpdir(), 'web-interrupt-'));
    const f = fixture(() => [
      { type: 'response.web_search_call.in_progress', item_id: web().id, output_index: 0 },
      failed ? finish({ ...web(), status: 'failed' }, message('No result', []))
        : { type: 'response.failed', response: { id: 'resp', status: 'failed', error: { code: 'invalid_request_error', message: 'Request interrupted' } } },
    ]);
    const host = new InMemoryRuntimeHost({ dataRoot: root, provider: f.provider, registerDefaultWorkspaceTools: false });
    t.after(async () => {
      await host.sendCommand({ kind: 'runtime.shutdown', payload: {} });
      await rm(root, { recursive: true, force: true });
    });
    const input = turn('session');
    const stream = Array.fromAsync(host.openEventStream({ sessionId: input.sessionId, turnId: input.turnId }));
    const terminal = await host.runSessionTurn(input);
    assert.equal(terminal.payload.status, failed ? 'completed' : 'failed');
    assert.deepEqual((await stream).filter(e => e.payload.hosted).map(e => e.kind), ['tool_running', failed ? 'tool_failed' : 'tool_cancelled']);
    assert.deepEqual(f.calls.filter(b => b.stream).map(hosted), [true]);
  }
});

async function assistantFixture(t, respond, botMessaging) {
  const sessionId = PERSONAL_ASSISTANT_SESSION;
  const root = await mkdtemp(join(tmpdir(), 'web-assistant-'));
  const f = fixture(respond);
  let host, tools;
  const restart = async () => {
    if (host) await host.sendCommand({ kind: 'runtime.shutdown', payload: {} });
    const sessions = new SessionStore();
    tools = new ToolRegistry();
    sessions.ensureSession(sessionId);
    host = new InMemoryRuntimeHost({ dataRoot: root, sessionStore: sessions, toolRegistry: tools, provider: f.provider, botMessaging });
  };
  await restart();
  t.after(async () => {
    await host.sendCommand({ kind: 'runtime.shutdown', payload: {} });
    await rm(root, { recursive: true, force: true });
  });
  const command = payload => host.sendCommand({ kind: 'runtime.assistant_conversation', payload: { sessionId, ...payload } });
  const send = async (id, botSourceRef) => {
    await command({ action: 'turn', parent: { ...turn(sessionId, { botSourceRef }), turnId: id, tools: tools.definitions() },
      entry: { id, role: 'user', source: 'text', content: id, visibility: 'conversation', createdAt: new Date().toISOString(),
        ...(botSourceRef && { botSourceRef, originTurnId: id, botRecipientKey: 'a'.repeat(64) }) },
      profile: assistantProfileSchema.parse({}) });
    let snapshot = await command({ action: 'read' });
    for (let i = 0; i < 400 && snapshot.busy; i++) {
      await new Promise(resolve => setTimeout(resolve, 5));
      snapshot = await command({ action: 'read' });
    }
    assert.equal(snapshot.busy, false);
    assert.equal(snapshot.error, '');
    return snapshot.entries.at(-1).content;
  };
  return { ...f, send, restart };
}

test('Assistant management catalog enables native search, links displayed results and preserves the provider transcript', async t => {
  const f = await assistantFixture(t, () => [finish(web(), message())]);
  for (const id of ['lookup', 'next']) assert.equal(await f.send(id), '内容 [example.org](<https://example.org/docs>)');
  assert.deepEqual(f.calls.map(hosted), [true, true]);
  assert.ok(f.calls[1].input.some(item => item.type === 'web_search_call'));
  assert.ok(!JSON.stringify(f.calls[1].input).includes('[example.org]'));
});

const bridgeContext = sourceRef => ({
  discovery: 'search_plugins', available: true, targets: [],
  source: { sourceRef, connectionId: 'bound', available: true, botName: 'Fixture' },
  connections: [{ connectionId: 'bound', status: 'connected' }],
});

test('a connected Assistant bridge gets hosted search without inheriting local discovery, even across identical observations', async t => {
  let online = true;
  const f = await assistantFixture(t, (_, n) => {
    if (n === 1) return [finish({ type: 'function_call', id: 'fc', call_id: 'call', name: 'get_tool_schema',
      arguments: JSON.stringify({ names: ['web_search', 'browser_use'], _display_title: 'Inspect available tools' }), status: 'completed' })];
    return n === 2 ? [finish(web(), message())] : reply;
  }, { catalog: async () => [], context: async (_, ref) => online ? bridgeContext(ref) : { available: false, targets: [] } });
  assert.equal(await f.send('webhook-first', 'webhook:first'), '内容 [example.org](<https://example.org/docs>)');
  online = false;
  await f.restart();
  await f.send('webhook-next', 'webhook:next');
  assert.deepEqual(f.calls.map(hosted), [true, true, false]);
  const lookup = f.calls[1].input.find(item => item.type === 'function_call_output' && item.call_id === 'call');
  assert.match(lookup.output, /provider-hosted/);
  assert.doesNotMatch(lookup.output, /search_plugins/);
  for (const body of f.calls) {
    assert.equal(body.tools.some(tool => tool.name === 'search_plugins'), false);
    for (const item of body.input) if (typeof item.content === 'string') assert.doesNotMatch(item.content, /"discovery":"search_plugins"/);
  }
  assert.ok(!f.calls[2].input.some(item => item.type === 'web_search_call'));
});

test('hosted bridge search requires a single live authored source, never a cached or inherited capability', () => {
  const botSourceRef = 'webhook:receipt', context = bridgeContext(botSourceRef);
  const base = request({ sessionId: PERSONAL_ASSISTANT_SESSION, metadata: {
    botSourceRef, botSourceRefs: [botSourceRef], assistantUserRequest: true, userQuestionDelivery: 'final_reply',
  } });
  const tools = base.tools.filter(tool => tool.name !== 'search_plugins');
  const canSearch = (patch, observed = context, projected = tools) =>
    roundCapabilities({ ...base, tools, metadata: { ...base.metadata, ...patch } }, projected, false, observed).webSearch === true;
  assert.ok(canSearch({}));
  for (const patch of [{ agentRole: 'child', inheritedPluginDiscovery: true }, { botSourceRef: 'webhook:other' },
    { botSourceRefs: [botSourceRef, 'webhook:other'] }, { botSourceRefs: [] }, { assistantUserRequest: false },
    { assistantReportId: 'report' }, { assistantOutputMode: 'voice' }, { toolExecutionPolicy: 'web_restricted' },
    { mcpCatalogUpdates: 'restricted' }, { mcpPluginDiscovery: false }, { disabledTools: ['WebSearch'] },
    { pluginCommandDisallowedTools: ['WebFetch'] }, { remoteDelegation: true }, { automationRunId: 'job' }])
    assert.equal(canSearch(patch), false, JSON.stringify(patch));
  for (const live of [{}, { ...context, available: false }, { ...context, source: { ...context.source, available: false } },
    { ...context, connections: [{ connectionId: 'other', status: 'connected' }] },
    { ...context, source: { sourceRef: botSourceRef, available: true }, connections: [{ status: 'connected' }] },
    { ...context, connections: [...context.connections, { connectionId: 'bound', status: 'offline' }] },
    { ...context, connections: {} },
    { ...context, connections: [{ connectionId: 'bound', status: 'disabled' }] }]) assert.equal(canSearch({}, live), false);
  assert.ok(canSearch({}, { ...context, connections: [...context.connections, { connectionId: 'another', status: 'offline' }] }));
  assert.equal(canSearch({}, context, []), false);
  assert.equal(roundCapabilities(base, tools, true, context).webSearch, undefined);
  assert.equal(roundCapabilities({ ...base, requestCapabilities: { webSearch: false } }, tools, false, context).webSearch, false);
});

test('Assistant extends the exact hosted-search input through read-only closeout, restart and the next turn', async t => {
  const f = await assistantFixture(t, (_, n) => {
    if (n === 1) return [finish(web(), message())];
    if (n <= 11) return [finish({ type: 'function_call', id: 'fc' + n, call_id: 'call' + n,
      name: 'team', arguments: JSON.stringify({ action: 'list', offset: n, _display_title: 'Inspect teams' }), status: 'completed' })];
    return reply;
  });
  await f.send('lookup');
  assert.equal(await f.send('manage'), 'OK');
  await f.restart();
  assert.equal(await f.send('next'), 'OK');
  assert.equal(f.calls.length, 13);
  const closing = f.calls[11], next = f.calls[12];
  assert.equal(hosted(closing), false);
  assert.equal(closing.tool_choice, 'none');
  assert.equal(hosted(next), true);
  assert.equal(closing.input.filter(i => i.type === 'function_call_output').length, 10);
  assert.equal(closing.input.filter(i => i.type === 'web_search_call').length, 1);
  assert.match(closing.input.at(-1).content, /assistant_round_limit/);
  assert.equal(next.input.filter(i => i.content === closing.input.at(-1).content).length, 1);
  for (const [index, previous] of f.calls.slice(0, -1).entries())
    assert.deepEqual(f.calls[index + 1].input.slice(0, previous.input.length), previous.input, 'request ' + (index + 2));
});
