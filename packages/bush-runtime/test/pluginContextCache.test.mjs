import { registerBuiltinToolDisclosure } from '../dist/builtinToolDisclosure.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { CacheChainTracker, FileSessionEventPersistence, InMemoryRuntimeHost, SessionStore, ToolRegistry, ToolExecutionCoordinator,
  InMemoryRuntimeEventLog, RuntimeToolLoop, ToolExecutionStore } from '../dist/index.js';
import { configurePluginSearch, modelPluginSearchResult } from '../dist/pluginSearch.js';
import { clearMcpDiscovery, modelToolDefinitions, pluginSearchPage, registerMcpDiscovery, synchronizeMcpDiscovery as synchronize } from '../dist/mcpToolDiscovery.js';

const synchronizeMcpDiscovery = (registry, request, messages) => {
  request.messages = messages;
  synchronize(registry, request, messages);
};

const manifest = { effect_kind: 'observation', operation: 'fixture.read', risk: 'low', owner: 'runtime', dispatch_scope: 'parent_session', mutating: false };
const toolName = 'mcp__docs__lookup';
const mcp = (overrides = {}) => ({ definition: { name: toolName, description: 'Search project documentation', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } }, manifest, decodeInput: input => input, execute: () => ({ found: true }),
  mcpHook: { server: 'docs', tool: 'lookup', call: async () => ({}) }, ...overrides });
const modelRequest = (registry, overrides = {}) => ({ protocol: 'bush.model_request.v1', requestId: 'r', sessionId: 's', turnId: 't', model: 'fixture', permissionMode: 'ask_for_approval', tools: registry.definitions(), messages: [], metadata: { mcpToolDiscovery: true }, ...overrides });
const sessionRequest = (registry, turnId, metadata = {}) => ({ protocol: 'bush.session_turn_request.v1', requestId: `r-${turnId}`, sessionId: 's', turnId, model: 'fixture', permissionMode: 'ask_for_approval', tools: registry.definitions(), prefixMessages: [{ role: 'developer', content: 'Stable instructions' }], inputMessages: [{ messageId: `user-${turnId}`, message: { role: 'user', content: 'Continue the task' } }], metadata });
const runner = registry => new ToolExecutionCoordinator({ registry, permissions: { request: async () => { throw Error('Unexpected permission request'); } } });
let serial = 0;
const call = (coordinator, request, name, args = {}) => coordinator.execute({ protocol: 'bush.tool_call.v1', id: `c-${++serial}`, name, argumentsText: JSON.stringify(args) }, { ...request, round: 1, ordinal: serial }, undefined, { request, contextMessages: request.messages });
const searchMessages = (result, id = `search-${++serial}`) => [{ role: 'assistant', content: '', toolCalls: [{ id, name: 'get_tool_schema', argumentsText: JSON.stringify({ name: toolName }) }] }, { role: 'tool', toolCallId: id, content: JSON.stringify(result) }];
async function temp(t) { const root = await mkdtemp(join(tmpdir(), 'cardbush-plugin-cache-')); t.after(async () => { assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep + 'cardbush-plugin-cache-')); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }); return root; }

test('discovery survives turns/restart without resending schemas, but not compaction or scope changes', async () => {
  const registry = new ToolRegistry(); registerMcpDiscovery(registry); registerBuiltinToolDisclosure(registry); registry.register(mcp());
  const initial = modelRequest(registry), coordinator = runner(registry);
  const searched = await call(coordinator, initial, 'get_tool_schema', { name: toolName });
  const history = searchMessages(searched.result), original = structuredClone(history);
  clearMcpDiscovery(registry, initial);
  const next = modelRequest(registry, { turnId: 'next', messages: history });
  synchronizeMcpDiscovery(registry, next, history);
  assert.equal((await call(coordinator, next, 'call_tool', { name: toolName, arguments: {} })).kind, 'returned');
  const repeated = await call(coordinator, next, 'search_plugins', { query: 'docs' });
  assert.equal(repeated.result.matches[0].loaded, true);
  assert.equal(repeated.result.matches[0].inputSchema, undefined);
  assert.equal((await call(coordinator, next, 'get_tool_schema', { name: toolName })).result.matches[0].inputSchema.type, 'object');
  assert.deepEqual(history, original);

  const restarted = new ToolRegistry(); registerMcpDiscovery(restarted); registerBuiltinToolDisclosure(restarted); restarted.register(mcp());
  const recovered = modelRequest(restarted, { turnId: 'recovered', messages: history });
  synchronizeMcpDiscovery(restarted, recovered, history);
  assert.equal((await call(runner(restarted), recovered, 'call_tool', { name: toolName, arguments: {} })).kind, 'returned');
  // A compact reference is insufficient when the original full schema was summarized away.
  const compacted = searchMessages(repeated.result);
  synchronizeMcpDiscovery(restarted, recovered, compacted);
  assert.equal((await call(runner(restarted), recovered, 'call_tool', { name: toolName, arguments: {} })).error.code, 'mcp_discovery_required');
  assert.ok((await call(runner(restarted), recovered, 'get_tool_schema', { name: toolName })).result.matches[0].inputSchema);
  const other = modelRequest(registry, { sessionId: 'other', messages: history });
  synchronizeMcpDiscovery(registry, other, history);
  assert.equal((await call(coordinator, other, 'call_tool', { name: toolName, arguments: {} })).kind, 'failed');
  const restricted = modelRequest(registry, { turnId: 'restricted', messages: history, tools: registry.definitions().filter(tool => tool.name !== toolName) });
  synchronizeMcpDiscovery(registry, restricted, history);
  assert.equal((await call(coordinator, restricted, 'call_tool', { name: toolName, arguments: {} })).kind, 'failed');
});

test('only paired, complete callable search schemas survive to invocation, with live grants and revisions', async () => {
  const registry = new ToolRegistry(); registerMcpDiscovery(registry); registerBuiltinToolDisclosure(registry);
  registry.replaceOwned('docs', [mcp()]);
  const request = modelRequest(registry), coordinator = runner(registry);
  const args = { mode: 'mcp', query: 'docs', include_schema: true };
  const raw = (await call(coordinator, request, 'search_plugins', args)).result;
  const render = (budget, scope = request, assistant) => JSON.parse(registry.projectModelPage('search_plugins',
    pluginSearchPage(registry, raw, scope, [], assistant), budget));
  const summary = JSON.parse(registry.projectModelPage('search_plugins', raw, 4000));
  assert.equal(summary.matches[0].loaded, false);
  const full = render(4000);
  assert.equal(full.matches[0].loaded, true);
  assert.deepEqual(full.matches[0].inputSchema, mcp().definition.inputSchema);
  assert.equal(full._schemas, undefined);
  const limited = render(JSON.stringify(summary).length);
  assert.equal(limited.matches[0].loaded, false);
  assert.equal(limited.matches[0].inputSchema, undefined);
  assert.equal(limited.protocol, undefined);
  const catalog = render(4000, request, { canInvoke: () => false, scope: () => request });
  assert.equal(catalog.matches[0].assistant_access, 'catalog_only');
  assert.equal(catalog.matches[0].inputSchema, undefined);
  for (const name of [toolName, 'get_tool_schema', 'call_tool']) {
    assert.equal(render(4000, { ...request, metadata: { ...request.metadata, disabledTools: [name] } }).matches[0].inputSchema, undefined);
  }
  const pair = page => {
    const messages = searchMessages(page);
    Object.assign(messages[0].toolCalls[0], { name: 'search_plugins', argumentsText: JSON.stringify(args) });
    return messages;
  };
  const invoke = async (messages, scope = request) => {
    synchronizeMcpDiscovery(registry, scope, messages);
    return call(coordinator, scope, 'call_tool', { name: toolName, arguments: {} });
  };
  assert.equal((await invoke(pair(full))).kind, 'returned');
  const again = (await call(coordinator, request, 'search_plugins', args)).result;
  assert.equal(again.matches[0].loaded, true);
  assert.equal(pluginSearchPage(registry, again, request, request.messages)._schemas, undefined);
  assert.equal((await invoke(pair(full), modelRequest(registry, { sessionId: 'other' }))).kind, 'failed');
  for (const messages of [pair(limited), pair(full).slice(1), pair(catalog)]) {
    assert.equal((await invoke(messages)).error.code, 'mcp_discovery_required');
  }
  for (const patch of [{ kind: 'mcp_event' }, { loaded: false }, { assistant_access: 'catalog_only' }]) {
    const altered = { ...full, matches: [{ ...full.matches[0], ...patch }] };
    assert.equal((await invoke(pair(altered))).error.code, 'mcp_discovery_required');
  }
  registry.replaceOwned('docs', [mcp({ authorize: () => ({ kind: 'deny', code: 'revoked', message: 'Revoked' }) })]);
  assert.equal((await invoke(pair(full))).error.code, 'revoked');
  registry.replaceOwned('docs', [mcp({ definition: { ...mcp().definition, description: 'Changed docs' } })]);
  assert.equal((await invoke(pair(full))).error.code, 'mcp_discovery_required');
});

test('schema opt-in follows the search cursor without changing ordinary compact searches', async () => {
  const registry = new ToolRegistry(); registerMcpDiscovery(registry); registerBuiltinToolDisclosure(registry);
  registry.register(mcp());
  registry.register(mcp({ definition: { ...mcp().definition, name: 'mcp__docs__read' }, mcpHook: { ...mcp().mcpHook, tool: 'read' } }));
  const request = modelRequest(registry), coordinator = runner(registry);
  const search = async args => {
    const outcome = await call(coordinator, request, 'search_plugins', args);
    assert.equal(outcome.kind, 'returned');
    return JSON.parse(registry.projectModelPage('search_plugins', pluginSearchPage(registry, outcome.result, request, []), 5000));
  };
  const query = { query: '*', limit: 1, mode: 'mcp' };
  assert.equal((await search(query)).matches[0].inputSchema, undefined);
  const first = await search({ ...query, include_schema: true });
  assert.equal(first.matches[0].loaded, true);
  const cursor = first.next_cursor;
  const next = await search({ cursor });
  assert.equal(next.matches[0].loaded, true);
  assert.notEqual(first.matches[0].name, next.matches[0].name);
  assert.equal((await call(coordinator, request, 'search_plugins', { cursor, include_schema: false })).kind, 'failed');
});

test('schema updates reload only changed definitions while permissions and connections remain live', async () => {
  const registry = new ToolRegistry(); registerMcpDiscovery(registry); registerBuiltinToolDisclosure(registry); registry.replaceOwned('docs', [mcp()]);
  const request = modelRequest(registry), coordinator = runner(registry);
  const first = await call(coordinator, request, 'get_tool_schema', { name: toolName });
  const history = searchMessages(first.result), projection = modelToolDefinitions(registry, request);
  const tracker = new CacheChainTracker(); tracker.observe({ ...request, tools: projection, messages: history });
  const changed = mcp({ definition: { ...mcp().definition, description: 'Search updated documentation', inputSchema: { type: 'object', properties: { topic: { type: 'string' } }, required: ['topic'] } } });
  registry.replaceOwned('docs', [changed]);
  assert.equal((await call(coordinator, request, 'call_tool', { name: toolName, arguments: {} })).error.code, 'mcp_discovery_required');
  synchronizeMcpDiscovery(registry, request, history);
  const second = await call(coordinator, request, 'get_tool_schema', { name: toolName });
  assert.deepEqual(second.result.matches[0].inputSchema.required, ['topic']);
  assert.notEqual(first.result.matches[0].revision, second.result.matches[0].revision);
  const appended = [...history, ...searchMessages(second.result)];
  assert.equal(tracker.observe({ ...request, tools: modelToolDefinitions(registry, request), messages: appended }).frozenPrefixBreak, false);
  registry.replaceOwned('docs', [mcp({ ...changed, authorize: () => ({ kind: 'deny', code: 'revoked', message: 'Permission revoked' }) })]);
  synchronizeMcpDiscovery(registry, request, appended);
  assert.equal((await call(coordinator, request, 'call_tool', { name: toolName, arguments: { topic: 'a' } })).error.code, 'revoked');
  registry.removeOwned('docs');
  assert.equal((await call(coordinator, request, 'call_tool', { name: toolName, arguments: {} })).kind, 'failed');
  assert.deepEqual(modelToolDefinitions(registry, request), projection);
  const empty = modelRequest(registry, { turnId: 'empty' });
  assert.deepEqual(modelToolDefinitions(registry, empty), projection);
});

test('replacing an MCP connection during approval prevents executing the captured old connection', async () => {
  const registry = new ToolRegistry(); registerMcpDiscovery(registry); registerBuiltinToolDisclosure(registry);
  let executed = 0;
  registry.replaceOwned('docs', [mcp({ execute: () => { executed++; return {}; }, authorize: () => ({ kind: 'ask', request: { reason: 'Read docs', actions: ['read'], targets: [], capabilityIds: [] } }) })]);
  const request = modelRequest(registry);
  const coordinator = new ToolExecutionCoordinator({ registry, permissions: { request: async () => { registry.replaceOwned('docs', [mcp()]); return { decision: 'allow', grantedCapabilityIds: [] }; } } });
  const searched = await call(coordinator, request, 'get_tool_schema', { name: toolName });
  synchronizeMcpDiscovery(registry, request, searchMessages(searched.result));
  assert.equal((await call(coordinator, request, 'call_tool', { name: toolName, arguments: {} })).error.code, 'tool_definition_changed');
  assert.equal(executed, 0);
});

test('archived/rewritten tool output cannot count as a visible schema', async () => {
  const registry = new ToolRegistry(); registerMcpDiscovery(registry); registerBuiltinToolDisclosure(registry); registry.register(mcp());
  const request = modelRequest(registry), coordinator = runner(registry);
  const searched = await call(coordinator, request, 'get_tool_schema', { name: toolName });
  const messages = searchMessages(searched.result);
  messages[1].content = JSON.stringify({ archived: true, preview: JSON.stringify(searched.result) });
  synchronizeMcpDiscovery(registry, request, messages);
  assert.equal((await call(coordinator, request, 'call_tool', { name: toolName, arguments: {} })).kind, 'failed');
  messages[1].content = JSON.stringify({ ...searched.result, matches: searched.result.matches.map(match => ({ ...match, inputSchema: { type: 'object' } })) });
  synchronizeMcpDiscovery(registry, request, messages);
  assert.equal((await call(coordinator, request, 'call_tool', { name: toolName, arguments: {} })).kind, 'failed');
});

test('a large archived schema becomes reusable only after all exact chunks are visible', async () => {
  const registry = new ToolRegistry(); registerMcpDiscovery(registry); registerBuiltinToolDisclosure(registry);
  registry.register(mcp({ definition: { ...mcp().definition, description: 'Docs '.repeat(5000) } }));
  const request = modelRequest(registry), coordinator = runner(registry);
  const searched = await call(coordinator, request, 'get_tool_schema', { name: toolName });
  const text = JSON.stringify(searched.result), locator = 'tool-result://s/t/search-large';
  const messages = searchMessages(searched.result, 'search-large');
  messages[1].content = JSON.stringify({ archived: true, locator, originalChars: text.length, preview: text.slice(0, 400) });
  for (let offset = 0; offset < text.length; offset += 8000) {
    const id = `page-${offset}`, part = text.slice(offset, offset + 8000);
    messages.push({ role: 'assistant', content: '', toolCalls: [{ id, name: 'read_archived_tool_result', argumentsText: JSON.stringify({ locator, offset }) }] },
      { role: 'tool', toolCallId: id, content: JSON.stringify({ locator, offset, next_offset: offset + part.length, complete: offset + part.length === text.length }) + '\n\n[text]\n' + part });
    synchronizeMcpDiscovery(registry, request, messages);
    assert.equal((await call(coordinator, request, 'call_tool', { name: toolName, arguments: {} })).kind, offset + part.length === text.length ? 'returned' : 'failed');
  }
  const changed = structuredClone(messages);
  changed.splice(2, 2); // Compaction removes one of the chunks; a background receipt is insufficient.
  synchronizeMcpDiscovery(registry, request, changed);
  assert.equal((await call(coordinator, request, 'call_tool', { name: toolName, arguments: {} })).kind, 'failed');
});

test('search directories use visible revisions, preserve native results and keep paging independent', async () => {
  const registry = new ToolRegistry(), store = new ToolExecutionStore();
  const servers = [{ server: 'docs', description: 'Docs' }], request = modelRequest(registry, { metadata: { desktopConversation: true } });
  let standby = servers, loaded = false, catalogScope, unavailable, fail = false;
  configurePluginSearch(registry, { mcp: async () => {
    if (fail) throw Error('Discovery offline');
    return { standby, catalogScope, unavailable, matches: ['first', 'second'].map(tool => ({ score: 1, card: {
      name: 'mcp__docs__' + tool, kind: 'mcp', server: 'docs', tool, description: tool, loaded } })) };
  } });
  request.tools = [...registry.definitions(), { name: 'subagent' }];
  const history = [];
  let sequence = 0;
  const search = async (args, contextMessages = history, scope = request) => {
    const id = 'lookup-' + ++sequence;
    const invocation = { protocol: 'bush.tool_call.v1', id, name: 'search_plugins', argumentsText: JSON.stringify(args) };
    const { sessionId, turnId } = scope;
    const loop = new RuntimeToolLoop({ registry, executionStore: store, eventLog: new InMemoryRuntimeEventLog(),
      identity: { requestId: 'r', sessionId, turnId } });
    const before = structuredClone(contextMessages);
    const { messages } = await loop.execute([invocation], { round: sequence, assistantMessageId: 'a-' + id, request: scope, contextMessages });
    assert.deepEqual(contextMessages, before);
    const page = JSON.parse(messages[0].content);
    assert.ok(Array.isArray(page.matches), JSON.stringify(page));
    const raw = store.get(sessionId, turnId, id).result;
    assert.equal(raw.directory_revisions, undefined);
    assert.equal(raw.unchanged_from, undefined);
    if (standby.length && !args.server && !fail) assert.deepEqual(raw.available_servers, standby);
    contextMessages.push({ role: 'assistant', content: '', toolCalls: [invocation] }, ...messages);
    return page;
  };
  const start = { mode: 'mcp', query: '*', limit: 1 };
  const first = await search(start);
  assert.deepEqual(first.available_servers, servers);
  assert.ok(first.builtin_agents.length && first.next_cursor);
  assert.equal(first.matches[0].loaded, false);
  const raw = store.get(request.sessionId, request.turnId, 'lookup-1').result;
  const priorPage = registry.projectModelPage('search_plugins', raw, 16000);
  const atLimit = registry.projectModelPage('search_plugins', modelPluginSearchResult(raw, request, []), priorPage.length);
  assert.equal(atLimit, priorPage, 'metadata cannot displace any result or cursor at the budget boundary');
  const unstamped = [history[0], { ...history[1], content: atLimit }];
  assert.deepEqual((await search(start, unstamped)).available_servers, servers);
  loaded = true;
  const next = await search({ cursor: first.next_cursor });
  assert.deepEqual(next.unchanged_from, { available_servers: 'lookup-1', builtin_agents: 'lookup-1' });
  assert.equal(next.available_servers, undefined);
  assert.equal(next.builtin_agents, undefined);
  assert.deepEqual(next.matches.map(item => [item.name, item.loaded]), [['mcp__docs__second', true]]);
  assert.equal(next.more, false);
  const prefix = structuredClone(history);
  for (const missing of [prefix.slice(2), prefix.slice(1), [{ role: 'user', content: prefix[1].content }],
    [{ ...prefix[0], toolCalls: [{ ...prefix[0].toolCalls[0], name: 'another_tool' }] }, prefix[1]]]) {
    const refill = await search(start, missing);
    assert.deepEqual(refill.available_servers, servers);
    assert.deepEqual(refill.builtin_agents, first.builtin_agents);
  }
  const changed = structuredClone(prefix);
  changed[1].content = JSON.stringify({ ...first, available_servers: [{ server: 'different' }] });
  assert.deepEqual((await search(start, changed)).available_servers, servers);
  assert.deepEqual((await search(start, structuredClone(prefix), { ...request, sessionId: 'fork' })).available_servers, servers);
  assert.deepEqual((await search(start, structuredClone(prefix), { ...request, turnId: 'later' })).unchanged_from, next.unchanged_from);
  assert.deepEqual((await search({ ...start, server: 'docs' })).matches, first.matches.map(item => ({ ...item, loaded: true })));
  fail = true;
  assert.deepEqual((await search({ query: '*', mode: 'all' })).unavailable_modes, ['mcp']);
  fail = false;
  unavailable = [{ server: 'other', code: 'offline' }];
  const partial = await search(start);
  assert.deepEqual(partial.unavailable_servers, unavailable);
  assert.deepEqual(partial.unchanged_from, next.unchanged_from);
  standby = [];
  const removed = await search(start);
  assert.deepEqual(removed.available_servers, []);
  assert.deepEqual(removed.unchanged_from, { builtin_agents: 'lookup-1' });
  standby = servers;
  assert.deepEqual((await search(start)).available_servers, servers);
  const restoredId = history.at(-1).toolCallId;
  const reduced = await search(start, history, { ...request, tools: registry.definitions() });
  assert.deepEqual(reduced.builtin_agents, []);
  assert.deepEqual(reduced.unchanged_from, { available_servers: restoredId });
  assert.deepEqual((await search(start)).builtin_agents, first.builtin_agents);
  catalogScope = 'current_turn';
  assert.deepEqual((await search(start)).available_servers, servers);
  const scopedId = history.at(-1).toolCallId;
  assert.deepEqual((await search(start)).unchanged_from, { available_servers: scopedId, builtin_agents: scopedId });
  assert.deepEqual((await search(start, history, { ...request, turnId: 'later' })).available_servers, servers);
});

test('ordinary session reuses the directory across restart and sends exactly one request per planned step', async t => {
  const root = await temp(t), requests = [], events = [];
  const standby = [{ server: 'standby', description: 'Read a document' }];
  for (const turn of ['first', 'next']) {
    const persistence = new FileSessionEventPersistence({ root: join(root, 'sessions') });
    const registry = new ToolRegistry(); registry.register(mcp());
    let round = 0;
    const host = new InMemoryRuntimeHost({ dataRoot: root, sessionStore: new SessionStore({ persistence }), toolRegistry: registry,
      registerDefaultWorkspaceTools: false, preparePluginSearch: async () => standby, provider: { async *stream(request) {
        requests.push(structuredClone(request));
        const base = { protocol: 'bush.model_event.v1', requestId: request.requestId, createdAt: new Date().toISOString() };
        const search = ++round === 1;
        if (search) yield { ...base, sequence: 0, kind: 'tool_call_delta', index: 0, toolCallId: turn, nameDelta: 'search_plugins',
          argumentsDelta: JSON.stringify({ mode: 'mcp', query: turn === 'first' ? 'docs' : 'lookup' }) };
        else yield { ...base, sequence: 0, kind: 'text_delta', delta: 'done' };
        yield { ...base, sequence: 1, kind: 'response_completed', finishReason: search ? 'tool_calls' : 'stop' };
      } } });
    try {
      const req = sessionRequest(registry, turn, { mcpCatalogUpdates: 'additions', mcpToolDiscovery: true, environmentContext: true });
      assert.equal((await host.runSessionTurn(req)).payload.status, 'completed');
      assert.equal(round, 2);
      events.push(...host.events('s', turn).filter(event => event.kind === 'cache_chain_observed'));
    } finally { await host.sendCommand({ kind: 'runtime.shutdown', payload: {} }); persistence.close(); }
  }
  assert.equal(requests.length, 4);
  assert.equal(events.length, 4);
  assert.ok(events.every(event => !event.payload.frozenPrefixBreak && !event.payload.parametersChanged));
  assert.ok(events[2].payload.prefixComparisonAvailable);
  const pages = requests[3].messages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content));
  assert.deepEqual(pages[0].available_servers, standby);
  assert.deepEqual(pages[1].unchanged_from, { available_servers: 'first' });
  assert.equal(pages[1].available_servers, undefined);
  assert.equal(pages[1].matches[0].name, toolName);
});

for (const discovery of ['get_tool_schema', 'search_plugins']) test('real host preserves cache chain and discovered tools across a durable session restart via ' + discovery, async t => {
  const root = await temp(t), journal = join(root, 'sessions'), observed = [];
  const createHost = (persistence, turn) => {
    const registry = new ToolRegistry(); registry.register(mcp());
    // A catalog change does not change the compact model-facing tool definitions.
    if (turn === 'second') registry.register(mcp({ definition: { ...mcp().definition, name: 'mcp__other__lookup' }, mcpHook: { server: 'other', tool: 'lookup', call: async () => ({}) } }));
    let round = 0;
    const host = new InMemoryRuntimeHost({ dataRoot: root, sessionStore: new SessionStore({ persistence }), toolRegistry: registry, registerDefaultWorkspaceTools: false,
      provider: { async *stream(request) {
        observed.push(structuredClone(request)); round++;
        const base = { protocol: 'bush.model_event.v1', requestId: request.requestId, createdAt: new Date().toISOString() };
        yield { ...base, sequence: 0, kind: 'response_started' };
        const name = turn === 'first' && round === 1 ? discovery : 'call_tool';
        if (round <= (turn === 'first' ? 2 : 1)) {
          yield { ...base, sequence: 1, kind: 'tool_call_delta', index: 0, toolCallId: `${turn}-${round}`, nameDelta: name, argumentsDelta: JSON.stringify(
            name === 'search_plugins' ? { query: 'docs', include_schema: true } :
              name === 'get_tool_schema' ? { name: toolName } : { name: toolName, arguments: {} }) };
          yield { ...base, sequence: 2, kind: 'response_completed', finishReason: 'tool_calls' };
        } else { yield { ...base, sequence: 1, kind: 'text_delta', delta: 'done' }; yield { ...base, sequence: 2, kind: 'response_completed', finishReason: 'stop' }; }
      } } });
    return { host, registry };
  };
  const firstPersistence = new FileSessionEventPersistence({ root: journal });
  const first = createHost(firstPersistence, 'first');
  assert.equal((await first.host.runSessionTurn(sessionRequest(first.registry, 'first'))).payload.status, 'completed');
  await first.host.sendCommand({ kind: 'runtime.shutdown', payload: {} }); firstPersistence.close();
  const secondPersistence = new FileSessionEventPersistence({ root: journal });
  const second = createHost(secondPersistence, 'second');
  t.after(async () => { await second.host.sendCommand({ kind: 'runtime.shutdown', payload: {} }); secondPersistence.close(); });
  assert.equal((await second.host.runSessionTurn(sessionRequest(second.registry, 'second'))).payload.status, 'completed');
  const last = observed.at(-1).messages.filter(message => message.role === 'tool').at(-1);
  assert.deepEqual(JSON.parse(last.content), { found: true });
  assert.ok(observed.every(request => !request.tools.some(tool => tool.name.startsWith('mcp__'))));
  const cache = [...first.host.events('s', 'first'), ...second.host.events('s', 'second')].filter(event => event.kind === 'cache_chain_observed');
  assert.equal(cache.length, 5); assert.ok(cache.every(event => event.payload.frozenPrefixBreak === false), JSON.stringify(cache));
  assert.equal(observed.flatMap(request => request.messages).filter(message => message.role === 'assistant' && message.toolCalls.some(call => call.name === discovery)).at(-1).toolCalls[0].id, 'first-1');
});
