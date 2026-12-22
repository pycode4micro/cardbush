import { registerBuiltinToolDisclosure } from '../dist/builtinToolDisclosure.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { InMemoryRuntimeHost, RuntimeEnvironment, ToolRegistry, registerMcpDiscovery } from '../dist/index.js';
import { synchronizeMcpCatalog, modelToolDefinitions, mcpToolWasDiscovered, projectMcpDiscoveryResult, synchronizeMcpDiscovery, mcpEntryPoints } from '../dist/mcpToolDiscovery.js';

const manifest = { effect_kind: 'observation', operation: 'test', risk: 'low', owner: 'fixture', dispatch_scope: 'parent_session', mutating: false };
const tool = (name, extra = {}) => ({ definition: { name, description: name, inputSchema: { type: 'object' } }, manifest,
  decodeInput: x => x, execute: () => ({ ok: true }), mcpHook: { server: 'added', tool: name, call: async () => ({}) }, ...extra });

test('only declared MCP groups advertise names once, batch-load directly and reuse visible current schemas', async () => {
  const env = new RuntimeEnvironment(), registry = new ToolRegistry();
  assert.throws(() => env.register('mcpEntryPoints', () => ({})), /already owned/);
  registerMcpDiscovery(registry, undefined, async () => assert.fail('entry points must not start plugins'));
  registerBuiltinToolDisclosure(registry);
  const entries = ['index', 'lookup'].map(name => tool('mcp__fixture__' + name,
    { mcpHook: { server: 'fixture', tool: name, call: async () => ({}) } }));
  registry.replaceOwned('runtime_mcp', entries);
  const names = entries.map(entry => entry.definition.name);
  const request = { sessionId: 's', turnId: 'cold', tools: registry.definitions(), metadata: { mcpToolDiscovery: true, mcpCatalogUpdates: 'additions' } };
  const observe = (turn, history) => env.message(turn, history, undefined, mcpEntryPoints(registry, turn));
  const without = await observe(request, []);
  assert.doesNotMatch(without.content, /mcpEntryPoints|mcp__fixture__|browserPageTools/);
  entries[0].mcpHook.entryPoints = entries.map(entry => ({ tool: entry.mcpHook.tool, runtimeName: entry.definition.name }));
  registry.replaceOwned('runtime_mcp', entries);
  const first = await observe(request, []);
  const { observation, sections } = JSON.parse(first.content);
  assert.deepEqual(sections.mcpEntryPoints.names, names);
  assert.match(sections.mcpEntryPoints.guidance, /get_tool_schema/);
  assert.equal(observation, JSON.parse(without.content).observation);
  assert.deepEqual(JSON.parse((await observe(request, [without])).content).sections, { mcpEntryPoints: sections.mcpEntryPoints });
  assert.doesNotMatch(first.content, /inputSchema/);
  assert.equal(await observe(request, [first]), undefined);
  const projected = modelToolDefinitions(registry, request);
  assert.ok(!projected.some(t => names.includes(t.name)));
  for (const missing of [...names, 'call_tool', 'get_tool_schema']) {
    const limited = { ...request, tools: request.tools.filter(t => t.name !== missing) };
    const removal = await observe(limited, [first]);
    const update = JSON.parse(removal.content);
    assert.equal(update.kind, 'update');
    assert.equal(update.observation, undefined);
    assert.deepEqual(update.sections, { mcpEntryPoints: null });
    assert.equal(await observe(limited, [first, removal]), undefined);
  }
  for (const policy of [{ mcpToolDiscovery: false }, { toolExecutionPolicy: 'none' }, { toolExecutionPolicy: 'web_restricted' },
    { mcpPluginDiscovery: false }, { pluginSearchModes: ['skill'] }, { agentRole: 'child', disabledTools: [names[1]] },
    { pluginCommandDisallowedTools: [names[0]] }]) {
    const limited = { ...request, metadata: { ...request.metadata, ...policy } };
    assert.equal(JSON.parse((await observe(limited, [])).content).sections.mcpEntryPoints, undefined);
  }
  const load = registry.resolve('get_tool_schema');
  const input = { names: sections.mcpEntryPoints.names };
  const result = await load.execute({ sessionId: 's', input: load.decodeInput(input), turn: { request, contextMessages: [first] } });
  assert.deepEqual(result.matches.map(m => m.name), names);
  const messages = [first, { role: 'assistant', content: '', toolCalls: [{ id: 'load', name: 'get_tool_schema', argumentsText: JSON.stringify(input) }] },
    { role: 'tool', toolCallId: 'load', content: projectMcpDiscoveryResult(JSON.stringify(result)) }];
  const loaded = (turn, history) => {
    synchronizeMcpDiscovery(registry, turn, history);
    return names.filter(name => mcpToolWasDiscovered(registry, turn, name));
  };
  assert.deepEqual(loaded(request, [first]), [], 'a name alone cannot authorize execution');
  assert.deepEqual(loaded(request, messages), names);
  assert.deepEqual(modelToolDefinitions(registry, request), projected);
  const warm = { ...request, turnId: 'warm', metadata: { mcpToolDiscovery: true } };
  assert.deepEqual(loaded(warm, messages), names);
  registry.replaceOwned('runtime_mcp', [entries[0], { ...entries[1], definition: { ...entries[1].definition, description: 'revised' } }]);
  synchronizeMcpCatalog(registry, warm);
  assert.deepEqual(loaded(warm, messages), [names[0]], 'only the changed definition needs reloading');
  assert.deepEqual(loaded(warm, [first]), [], 'compaction can remove both schema receipts');
  env.close();
});

test('discovery lists dormant plugins and loads only the selected server within the current scope', async () => {
  const registry = new ToolRegistry(), opened = [];
  const directory = [{ server: 'added', description: 'Echo' }, { server: 'other', description: 'Another plugin' }];
  registerMcpDiscovery(registry, undefined, async server => {
    if (server) {
      opened.push(server);
      registry.replaceOwned('runtime_mcp', [tool('echo'), tool('hidden', { visibleToChild: false })]);
    }
    return directory;
  });
  const initial = registry.definitions();
  const request = metadata => ({ sessionId: 's', turnId: 't', tools: [...initial],
    metadata: { mcpToolDiscovery: true, mcpCatalogUpdates: 'additions', ...metadata } });
  const search = (request, server) => registry.resolve('mcp_search').execute({ input: { query: '*', server }, turn: { request } });
  const parent = request({});
  assert.deepEqual((await search(parent)).available_servers, directory);
  for (const restricted of [{ agentRole: 'child' }, { mcpCatalogUpdates: 'restricted' }, { registeredAgentReadOnly: true }]) {
    const result = await search(request(restricted), 'added');
    assert.equal(result.available_servers, undefined);
    assert.deepEqual(result.matches, []);
  }
  assert.deepEqual(opened, []);
  const child = request({ agentRole: 'child', inheritedPluginDiscovery: true });
  assert.deepEqual((await search(child, 'added')).matches.map(match => match.name), ['echo']);
  assert.deepEqual(opened, ['added']);
  assert.equal(mcpToolWasDiscovered(registry, child, 'echo'), false, 'a search does not authorize invocation');
  assert.deepEqual((await search(parent)).matches.map(match => match.name).sort(), ['echo', 'hidden']);
  assert.deepEqual(opened, ['added'], 'a broad search never connects another plugin');
});

test('live additions remain opt-in, scoped and unloaded; provider definitions stay stable', () => {
  const registry = new ToolRegistry(); registerMcpDiscovery(registry); registerBuiltinToolDisclosure(registry);
  const initial = registry.definitions();
  registry.replaceOwned('runtime_mcp', [tool('mcp__added__echo'), tool('private', { sessionScope: 'other' }),
    tool('ui_only', { mcpHook: { server: 'added', tool: 'ui_only', modelVisible: false, call: async () => ({}) } })]);
  registry.register(tool('unrelated'));
  for (const restrictions of [{ agentRole: 'child' }, { pluginAgentId: 'role' }, { automationRunId: 'job' }, { mcpCatalogUpdates: undefined }]) {
    const request = { sessionId: 's', turnId: 't', tools: [...initial], metadata: { mcpToolDiscovery: true, mcpCatalogUpdates: 'additions', ...restrictions } };
    synchronizeMcpCatalog(registry, request);
    assert.deepEqual(request.tools, initial);
  }
  const request = { sessionId: 's', turnId: 't', tools: [...initial], metadata: { mcpToolDiscovery: true, mcpCatalogUpdates: 'additions' } };
  const before = modelToolDefinitions(registry, request);
  synchronizeMcpCatalog(registry, request); synchronizeMcpCatalog(registry, request);
  assert.deepEqual(request.tools.map(t => t.name), [...initial.map(t => t.name), 'mcp__added__echo']);
  assert.deepEqual(modelToolDefinitions(registry, request), before);
  assert.equal(mcpToolWasDiscovered(registry, request, 'mcp__added__echo'), false);
});

test('targeted plugin search reports a launch failure and distinguishes a fixed child scope', async () => {
  const registry = new ToolRegistry();
  const failure = { server: 'added', phase: 'transport', code: 'fixture_launch_failed', nextAction: 'reconnect' };
  registerMcpDiscovery(registry, undefined, async () => [{ server: 'added', description: 'Asset plugin', failure }]);
  const search = async metadata => {
    const tool = registry.resolve('search_plugins');
    return tool.execute({ input: tool.decodeInput({ query: '*', mode: 'mcp', server: 'added' }),
      turn: { request: { sessionId: 's', turnId: 't', tools: registry.definitions(),
        metadata: { mcpToolDiscovery: true, mcpCatalogUpdates: 'additions', ...metadata } } } });
  };
  const outage = await search({});
  assert.deepEqual(outage.unavailable_servers, [failure]);
  assert.equal(outage.mcp_status, 'server_unavailable');
  const automation = await search({ automationRunId: 'report' });
  assert.equal(automation.mcp_status, 'no_match_in_scope');
  assert.equal(automation.can_expand_scope, false);
  assert.equal(automation.unavailable_servers, undefined);
  const child = await search({ agentRole: 'child', childToolAllowlist: ['search_plugins'] });
  assert.equal(child.mcp_scope, 'current_turn');
  assert.equal(child.mcp_status, 'no_match_in_scope');
  assert.equal(child.unavailable_servers, undefined);
  assert.deepEqual(child.matches, []);
});

test('no-tools policy suppresses both fresh and saved provider definitions without changing the live scope', () => {
  const registry = new ToolRegistry(); registerMcpDiscovery(registry); registerBuiltinToolDisclosure(registry);
  const initial = registry.definitions();
  const request = { sessionId: 's', turnId: 't', tools: [...initial], metadata: { mcpToolDiscovery: true } };
  const before = modelToolDefinitions(registry, request);
  assert.ok(before.length > 0);
  const snapshot = structuredClone(request.metadata.mcpModelToolSnapshot);

  request.metadata.toolExecutionPolicy = 'none';
  assert.deepEqual(modelToolDefinitions(registry, request), []);
  assert.deepEqual(request.metadata.mcpModelToolSnapshot, snapshot);
  assert.deepEqual(request.tools, initial);
  assert.deepEqual(registry.definitions(), initial);
  assert.deepEqual(modelToolDefinitions(registry, {
    sessionId: 's', turnId: 'fresh', tools: [...initial], metadata: { toolExecutionPolicy: 'none' },
  }), []);

  delete request.metadata.toolExecutionPolicy;
  assert.deepEqual(modelToolDefinitions(registry, request), before);
});

test('round boundaries reconcile additions, changes and removals with one bounded model notice', () => {
  const registry = new ToolRegistry(); registerMcpDiscovery(registry); registerBuiltinToolDisclosure(registry);
  registry.replaceOwned('runtime_mcp', [tool('old'), tool('edit'), tool('steady')]);
  const request = { sessionId: 's', turnId: 't', tools: registry.definitions(), metadata: { mcpToolDiscovery: true, mcpCatalogUpdates: 'additions' } };
  assert.equal(synchronizeMcpCatalog(registry, request), undefined);
  const provider = modelToolDefinitions(registry, request);
  registry.replaceOwned('runtime_mcp', [tool('added'), tool('edit', { definition: { name: 'edit', description: 'new parameters', inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } }), tool('steady')]);
  const message = synchronizeMcpCatalog(registry, request);
  const update = JSON.parse(message.content);
  assert.deepEqual(update.added, ['added']); assert.deepEqual(update.updated, ['edit']); assert.deepEqual(update.removed, ['old']);
  assert.equal(message.visibility, 'internal');
  assert.deepEqual(request.tools.find(tool => tool.name === 'edit').inputSchema.required, ['path']);
  assert.ok(!request.tools.some(tool => tool.name === 'old'));
  assert.deepEqual(modelToolDefinitions(registry, request), provider, 'MCP provider gateway remains stable');
  assert.equal(synchronizeMcpCatalog(registry, request), undefined, 'unchanged catalog produces no repeated guidance');
  const resumed = structuredClone(request);
  registry.replaceOwned('runtime_mcp', [tool('steady')]);
  assert.deepEqual(JSON.parse(synchronizeMcpCatalog(registry, resumed).content).removed, ['added', 'edit'], 'checkpoint resumes retain the previous catalog identity');
});

test('native extension scope refreshes without rewriting provider declarations or expanding a child scope', () => {
  const registry = new ToolRegistry(); registerMcpDiscovery(registry); registerBuiltinToolDisclosure(registry);
  registry.replaceOwned('extension:fixture', [{ ...tool('native'), mcpHook: undefined }]);
  const request = { sessionId: 's', turnId: 't', tools: registry.definitions(), metadata: { mcpToolDiscovery: true, mcpCatalogUpdates: 'additions' } };
  synchronizeMcpCatalog(registry, request);
  const frozen = modelToolDefinitions(registry, request);
  assert.ok(frozen.some(tool => tool.name === 'native'));
  const child = structuredClone(request); child.metadata.agentRole = 'child';
  registry.replaceOwned('extension:fixture', [{ ...tool('native', { definition: { name: 'native', description: 'new version', inputSchema: { type: 'object' } } }), mcpHook: undefined }, { ...tool('replacement'), mcpHook: undefined }]);
  synchronizeMcpCatalog(registry, request); synchronizeMcpCatalog(registry, child);
  assert.ok(request.tools.some(tool => tool.name === 'replacement'));
  assert.deepEqual(modelToolDefinitions(registry, request), frozen);
  assert.equal(child.tools.find(tool => tool.name === 'native').description, 'new version');
  assert.ok(!child.tools.some(tool => tool.name === 'replacement'));
  assert.deepEqual(modelToolDefinitions(registry, child), frozen, 'a fork retains the provider prefix');
  registry.replaceOwned('extension:fixture', []);
  synchronizeMcpCatalog(registry, request); synchronizeMcpCatalog(registry, child);
  assert.deepEqual(modelToolDefinitions(registry, request), frozen, 'removal changes admission, not the prefix');
  assert.ok(!request.tools.some(tool => tool.name === 'native'));
  assert.ok(!child.tools.some(tool => tool.name === 'native'));
});

test('a running product turn loads and calls a new plugin on its next round without changing provider tools', async () => {
  const registry = new ToolRegistry(); let round = 0, calls = 0, providerTools;
  registry.register({ ...tool('install_fixture'), mcpHook: undefined, execute: () => {
    registry.replaceOwned('runtime_mcp', [tool('mcp__added__echo', { execute: () => { calls++; return { ok: true }; } })]);
    return { installed: true };
  } });
  const host = new InMemoryRuntimeHost({ toolRegistry: registry, provider: { async *stream(request) {
    providerTools ??= request.tools;
    assert.deepEqual(request.tools, providerTools);
    const notices = request.messages.filter(message => message.name === 'mcp_catalog_update');
    assert.equal(notices.length, round === 0 ? 0 : 1, 'the next round sees exactly one capability update');
    if (notices.length) assert.deepEqual(JSON.parse(notices[0].content).added, ['mcp__added__echo']);
    const operations = [ ['install_fixture', {}], ['get_tool_schema', { name: 'mcp__added__echo' }],
      ['call_tool', { name: 'mcp__added__echo', arguments: {} }] ];
    const operation = operations[round++];
    const event = (sequence, kind, values) => ({ protocol: 'bush.model_event.v1', requestId: request.requestId,
      sequence, createdAt: new Date().toISOString(), kind, ...values });
    if (operation) yield event(0, 'tool_call_delta', { index: 0, toolCallId: `call_${round}`, nameDelta: operation[0], argumentsDelta: JSON.stringify(operation[1]) });
    else yield event(0, 'text_delta', { delta: 'Done' });
    yield event(1, 'response_completed', { finishReason: operation ? 'tool_calls' : 'stop' });
  } } });
  const result = await host.runSessionTurn({ protocol: 'bush.session_turn_request.v1', requestId: 'r', sessionId: 's', turnId: 't', model: 'fixture',
    prefixMessages: [], inputMessages: [{ messageId: 'u', createdAt: new Date().toISOString(), message: { role: 'user', content: 'Use the newly added plugin' } }],
    tools: registry.definitions(), permissionMode: 'all_free', metadata: { mcpCatalogUpdates: 'additions' } });
  assert.equal(result.kind, 'turn_terminal');
  assert.equal(calls, 1);
  assert.equal(round, 4);
});
