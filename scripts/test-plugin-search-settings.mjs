import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { CardbushAppsConfigStore, readCardbushSearchResultLimit } from '@cardbush/product-host';
import { InMemoryRuntimeHost, modelToolDefinitions, registerMcpDiscovery, registerSkillTools, ToolRegistry } from '@cardbush/bush-runtime';
import { loadChatTranscript } from './helpers/load-chat-transcript.mjs';
import { createCardbushBrowserServer } from '../packages/cardbush-chrome-mcp/dist/index.js';

test('the shipped Browser Use catalog can be discovered for web research without a search-specific plugin', async () => {
  const registry = new ToolRegistry(); registerMcpDiscovery(registry);
  const add = (server, name, description) => registry.register({
    definition: { name: `mcp__${server}__${name}`, description, inputSchema: { type: 'object' } },
    manifest: { effect_kind: 'observation', operation: 'test', risk: 'low', owner: 'fixture', dispatch_scope: 'parent_session', mutating: false },
    decodeInput: input => input, execute: () => { throw Error('Discovery must not execute tools'); },
    mcpHook: { server, tool: name, call: async () => { throw Error('No network expected'); } },
  });
  const browser = createCardbushBrowserServer({ connector: async () => { throw Error('No browser connection expected'); } });
  for (const [name, tool] of Object.entries(browser._registeredTools)) add('browser_use', name, tool.description);
  add('blender', 'search_api_docs', 'Full-text search over the bundled Blender Python API reference. Returns a ranked list of hits.');
  add('blender', 'get_object_summary', 'Return the current object and its properties for the scene.');
  add('github', 'search', 'Search repository code and current issues for the project.');
  const request = { sessionId: 'browser-discovery', turnId: 'turn', tools: registry.definitions(), metadata: { mcpToolDiscovery: true } };
  const search = registry.resolve('search_plugins');
  for (const query of ['web search news', 'search the internet for current news articles']) {
    const result = await search.execute({ input: search.decodeInput({ query, limit: 5 }), turn: { request, contextMessages: [] } });
    assert.equal(result.matches[0].name, 'mcp__browser_use__new_page');
    assert.ok(result.matches.every(tool => tool.inputSchema === undefined && tool.loaded === false));
    assert.ok(!result.matches.some(tool => tool.name === 'mcp__browser_use__export_image'));
  }
});

async function fixture(t) {
  const parent = resolve('tmp'); await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, 'plugin-search-settings-'));
  const hosts = [];
  t.after(async () => {
    for (const host of hosts) await host.sendCommand({ kind: 'runtime.shutdown', payload: {} });
    assert.ok(root.startsWith(parent + sep + 'plugin-search-settings-'));
    await rm(root, { recursive: true, force: true });
  });
  const path = join(root, 'apps.json'), store = new CardbushAppsConfigStore(path);
  const state = { commands: [], conflict: false };
  const api = await loadChatTranscript({ source: `export { savePluginSearchResultLimit } from ${JSON.stringify(resolve('src/backend/api.ts'))};`, globals: {
    structuredClone, AbortController, TextEncoder, TextDecoder, console, process: { env: { NODE_ENV: 'production' } },
    window: { setTimeout, clearTimeout, localStorage: { getItem: () => null }, cardbushDesktop: {
      productHostCommand: async command => {
        state.commands.push(command.kind);
        let value;
        if (command.kind === 'apps.get') value = await store.read();
        else if (command.kind === 'apps.update') {
          if (state.conflict) { state.conflict = false; await store.write({ ...await store.read(), serviceEnabled: false }); }
          value = await store.write(command.config);
        } else throw Error(`Unexpected command ${command.kind}`);
        return { protocol: 'cardbush.product_host_ipc.v1', ok: true, value };
      },
      runtime: { command: async () => { throw Error('Search settings must not request MCP synchronization'); } },
    } },
  } });
  return { root, hosts, path, store, state, api };
}

test('legacy settings default to 8; updates persist and preserve unrelated fields and revision conflicts', async t => {
  const { path, store, api, state } = await fixture(t);
  assert.equal(await readCardbushSearchResultLimit(), 8);
  assert.equal(await readCardbushSearchResultLimit(path), 8);
  const initial = await store.read();
  assert.equal(initial.searchResultLimit, 8);
  const legacy = { ...initial }; delete legacy.searchResultLimit;
  await writeFile(path, JSON.stringify(legacy));
  assert.equal((await store.read()).searchResultLimit, 8);
  assert.equal(await readCardbushSearchResultLimit(path), 8);
  const original = await store.write({ ...initial, proxy: { mode: 'system' }, plugins: initial.plugins.map(plugin => ({ ...plugin,
    config: { ...plugin.config, proxy: { mode: 'none' } },
  })) });
  const saved = await api.savePluginSearchResultLimit(13);
  assert.equal(saved.searchResultLimit, 13);
  assert.deepEqual((await store.read()).plugins, original.plugins);
  assert.deepEqual(structuredClone(saved.proxy), original.proxy);
  assert.equal(saved.serviceEnabled, original.serviceEnabled);
  assert.equal((await new CardbushAppsConfigStore(path).read()).searchResultLimit, 13);
  assert.equal(await readCardbushSearchResultLimit(path), 13);
  assert.deepEqual(state.commands, ['apps.get', 'apps.update'], 'saving a preference needs no runtime connection operation');
  const unrelated = { ...await store.read(), serviceEnabled: false }; delete unrelated.searchResultLimit;
  assert.equal((await store.write(unrelated)).searchResultLimit, 13, 'older writers preserve the saved count');
  state.conflict = true;
  await assert.rejects(() => api.savePluginSearchResultLimit(5), /configuration changed/i);
  assert.equal((await store.read()).searchResultLimit, 13);
  assert.equal((await store.read()).serviceEnabled, false);
});

test('invalid preferences cannot overwrite settings; corrupt stored values are reported rather than replaced', async t => {
  const { path, store, api } = await fixture(t);
  await api.savePluginSearchResultLimit(50);
  const original = await store.read(), bytes = await readFile(path, 'utf8');
  for (const invalid of [0, -1, 51, 2.5, NaN, Infinity, '8', null]) {
    await assert.rejects(() => api.savePluginSearchResultLimit(invalid));
    await assert.rejects(() => store.write({ ...original, searchResultLimit: invalid }));
    assert.equal(await readFile(path, 'utf8'), bytes);
  }
  await writeFile(path, JSON.stringify({ ...original, searchResultLimit: 0 }));
  await assert.rejects(() => readCardbushSearchResultLimit(path));
  await assert.rejects(() => store.read());
  await writeFile(path, '{');
  await assert.rejects(() => readCardbushSearchResultLimit(path));
});

test('saved default immediately affects both searches, overrides and pagination, without changing model tools or history', async t => {
  const { root, path, store, api, hosts } = await fixture(t);
  const skills = join(root, 'skills');
  await Promise.all(Array.from({ length: 52 }, async (_, i) => {
    const name = `search-fixture-${String(i).padStart(2, '0')}`, directory = join(skills, name);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'SKILL.md'), `---\nname: ${name}\ndescription: Shared search fixture\n---\nRead the source first.`);
  }));
  const makeRuntime = (withSettings = true) => {
    const registry = new ToolRegistry();
    const loadSearchResultLimit = withSettings ? () => readCardbushSearchResultLimit(path) : undefined;
    registerSkillTools(registry, [skills], loadSearchResultLimit);
    // Verify the actual host option wires the MCP search registration too.
    hosts.push(new InMemoryRuntimeHost({ toolRegistry: registry, loadSearchResultLimit, dataRoot: root,
      registerDefaultWorkspaceTools: false, provider: { generate: async () => { throw Error('No API calls expected'); } },
    }));
    for (let i = 0; i < 52; i++) {
      const name = `search_fixture_${String(i).padStart(2, '0')}`;
      registry.register({ definition: { name: `mcp__fixture__${name}`, description: 'Shared search fixture', inputSchema: { type: 'object' } },
        manifest: { effect_kind: 'observation', operation: 'test', risk: 'low', owner: 'fixture', dispatch_scope: 'parent_session', mutating: false },
        decodeInput: input => input, execute: () => { throw Error('Discovery must not execute the target'); },
        mcpHook: { server: 'fixture', tool: name, call: async () => { throw Error('No MCP calls expected'); } },
      });
    }
    const request = { sessionId: 's', turnId: 't', tools: registry.definitions(), messages: [{ role: 'user', content: 'Find relevant tools' }], metadata: { mcpToolDiscovery: true } };
    const search = (mode, input = {}) => {
      const tool = registry.resolve(mode === 'get_tool_schema' ? mode : 'search_plugins');
      return tool.execute({ input: tool.decodeInput({ ...(input.cursor ? {} : mode === 'get_tool_schema' ? {} : { mode, query: 'fixture' }), ...input }), turn: { request, contextMessages: request.messages } });
    };
    return { registry, request, search };
  };
  const runtime = makeRuntime(), originalTools = JSON.stringify(modelToolDefinitions(runtime.registry, runtime.request));
  const originalMessages = JSON.stringify(runtime.request.messages);
  for (const name of ['skill', 'mcp', 'all']) assert.equal((await runtime.search(name)).matches.length, 8);
  // Reuse registrations and the turn: a UI edit changes only subsequent tool results.
  for (const limit of [13, 1, 50, 8]) {
    await api.savePluginSearchResultLimit(limit);
    for (const name of ['skill', 'mcp', 'all']) {
      assert.equal((await runtime.search(name)).matches.length, limit);
      assert.equal((await runtime.search(name, { limit: 3 })).matches.length, 3);
    }
    assert.equal(JSON.stringify(modelToolDefinitions(runtime.registry, runtime.request)), originalTools);
    assert.equal(JSON.stringify(runtime.request.messages), originalMessages);
    assert.equal(JSON.stringify(modelToolDefinitions(runtime.registry, { ...runtime.request, turnId: `next-${limit}`, metadata: { mcpToolDiscovery: true } })), originalTools);
  }
  await api.savePluginSearchResultLimit(13);
  const first = await runtime.search('mcp'), second = await runtime.search('mcp', { cursor: first.next_cursor });
  assert.ok(first.next_cursor); assert.ok(second.next_cursor);
  assert.equal(new Set([...first.matches, ...second.matches].map(item => item.name)).size, 26);
  const fullPage = await runtime.search('mcp', { limit: 50 });
  const last = await runtime.search('mcp', { cursor: fullPage.next_cursor });
  assert.equal(last.matches.length, 2); assert.equal(last.more, false);
  assert.equal((await runtime.search('mcp', { query: 'absent_query_xyz' })).matches.length, 0);
  assert.equal(first.matches[0].inputSchema, undefined);
  assert.equal((await runtime.search('skill')).matches[0].mainResource, join(skills, 'search-fixture-00', 'SKILL.md'));
  const restarted = makeRuntime();
  for (const name of ['skill', 'mcp', 'all']) {
    assert.equal((await restarted.search(name)).matches.length, 13);
    for (const limit of [0, -1, 51, 1.2, '5', null]) assert.throws(() => restarted.search(name, { limit }));
  }
  const standalone = makeRuntime(false);
  for (const name of ['skill', 'mcp', 'all']) assert.equal((await standalone.search(name)).matches.length, 8);
  // A complete load is a single exact tool and does not depend on search preferences.
  const config = await store.read(); await writeFile(path, JSON.stringify({ ...config, searchResultLimit: 0 }));
  for (const name of ['skill', 'mcp', 'all']) {
    await assert.rejects(() => runtime.search(name));
    assert.equal((await runtime.search(name, { limit: 2 })).matches.length, 2);
  }
  const loaded = await runtime.search('get_tool_schema', { name: first.matches[0].name });
  assert.equal(loaded.matches.length, 1); assert.deepEqual(loaded.matches[0].inputSchema, { type: 'object' });
});

test('asynchronous settings lookup does not use a tool removed while it was pending', async () => {
  const registry = new ToolRegistry(); let release;
  registerMcpDiscovery(registry, () => new Promise(resolve => { release = resolve; }));
  const name = 'mcp__fixture__removed';
  registry.register({ definition: { name, description: 'fixture', inputSchema: { type: 'object' } },
    manifest: { effect_kind: 'observation', operation: 'test', risk: 'low', owner: 'fixture', dispatch_scope: 'parent_session', mutating: false },
    decodeInput: input => input, execute: () => ({}), mcpHook: { server: 'fixture', tool: 'removed', call: async () => ({}) },
  });
  const tool = registry.resolve('search_plugins'), request = { sessionId: 's', turnId: 't', tools: registry.definitions(), metadata: {} };
  const pending = tool.execute({ input: tool.decodeInput({ query: 'fixture' }), turn: { request } });
  registry.resolve(name).sessionScope = 'other-session'; release(8);
  assert.deepEqual((await pending).matches, []);
});

test('one discovery entry serves mixed installation guidance, package inventory and scoped MCP results', async () => {
  const registry = new ToolRegistry(), calls = [];
  registerSkillTools(registry, [resolve('assets/skills')]);
  registerMcpDiscovery(registry, undefined, async server => { calls.push(server ?? 'directory'); return []; }, async () => {
    calls.push('packages');
    return { packages: [{ name: 'production-assets', displayName: 'Asset management', description: '资产管理插件',
      source: 'user', version: '1.0.0', installed: true, enabled: true }] };
  });
  const request = { sessionId: 'install', turnId: 'turn', tools: registry.definitions(), metadata: { mcpCatalogUpdates: 'additions' } };
  // The connection specialist has a private inventory tool. Only search belongs in the caller's catalog.
  assert.deepEqual(request.tools.map(tool => tool.name), ['search_plugins', 'list_installed_plugins']);
  assert.deepEqual(modelToolDefinitions(registry, request).map(tool => tool.name), ['search_plugins']);
  const search = registry.resolve('search_plugins');
  const run = input => search.execute({ input: search.decodeInput(input), turn: { request } });
  const query = '帮我安装cardbush-pliguns的资产管理插件';
  const result = await run({ query });
  assert.equal(result.mode, 'all');
  assert.ok(result.matches.some(card => card.kind === 'skill' && card.name === 'cardbush-docs' && card.mainResource.endsWith('SKILL.md')));
  assert.ok(result.matches.some(card => card.kind === 'plugin' && card.name === 'production-assets'));
  assert.deepEqual(calls.sort(), ['directory', 'packages']);
  calls.length = 0;
  const scoped = await run({ mode: 'plugins', query: '*' });
  assert.deepEqual(scoped.matches.map(card => card.kind), ['plugin']); assert.deepEqual(calls, ['packages']);
  assert.equal(scoped.matches[0].source, 'user'); assert.equal(scoped.matches[0].keywords, undefined);
  calls.length = 0;
  request.metadata.toolExecutionPolicy = 'web_restricted';
  request.metadata.allowedSkills = ['cardbush-docs'];
  assert.deepEqual((await run({ query: '*' })).matches.map(card => card.name), ['cardbush-docs']);
  assert.deepEqual((await run({ mode: 'mcp', query: '*', server: 'fixture' })).matches, []);
  assert.deepEqual(calls, []);
  for (const input of [{ mode: 'plugin', query }, { mode: 'skill', server: 'fixture', query }, { mode: 'all' }, { cursor: 'bad' }])
    assert.throws(() => search.decodeInput(input));
});
