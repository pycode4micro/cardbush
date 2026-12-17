// @desktop-test {"release":[""]}
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { CardbushAppsConfigStore } from '@cardbush/product-host';
import { ModelProviderRegistry } from '@cardbush/bush-provider-openai';
import { PERSONAL_ASSISTANT_SESSION as sessionId } from '@cardbush/bush-protocol';
import { AgentRuntimeHost } from '../dist-electron/agentRuntimeHost.mjs';
import { loadEnabledProductPluginMcpServers, loadProductPluginCatalog } from '../dist-electron/productPlugins.js';
import { table, until } from '../packages/bush-mcp-client/test/fixtures/threadTable.mjs';

const serverId = 'plugin_table_main';
const direct = { mode: 'none', httpProxy: '', httpsProxy: '', noProxy: '' };
const event = eventId => ({ threadId: 'seat-3', eventId, text: JSON.stringify({ actionType: 'speak', secret: eventId }) });

for (const events of [undefined, 'push']) test('desktop cold start restores only approved, unchanged subscriptions without a manual tool call (' + (events ?? 'resource') + ')', async t => {
  const requests = [], unexpected = [];
  let prepared = 0, roots, config, manifest, plugin, store;
  const server = createServer(async (req, res) => {
    if (req.url !== '/v1/chat/completions') {
      unexpected.push(req.url);
      res.writeHead(404).end();
      return;
    }
    let text = '';
    for await (const chunk of req) text += chunk;
    const body = JSON.parse(text);
    requests.push(body);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: ' + JSON.stringify({ id: 'fixture', model: body.model,
      choices: [{ index: 0, delta: { content: 'Restored.' }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const baseURL = 'http://127.0.0.1:' + server.address().port;
  const model = { protocol: 'bush.provider_binding_config.v1', bindingId: 'fixture',
    adapter: 'openai_chat_completions', apiKey: 'fixture', baseURL: baseURL + '/v1' };
  const { binding } = new ModelProviderRegistry().upsert(model);
  const game = await table(t, { events, http: true, serverId, binding, assistantInbox: true, resident: true,
    async configure(transport, root) {
      roots = [{ path: join(root, 'plugins'), source: 'user' }];
      const dir = join(roots[0].path, 'table', '.codex-plugin');
      await mkdir(dir, { recursive: true });
      manifest = join(dir, 'plugin.json');
      plugin = { name: 'table', version: '1.0.0', description: 'fixture', mcpServers: {
        main: { type: 'http', url: transport.url, auth: 'none', versionMode: 'modern' },
        ordinary: { type: 'http', url: baseURL + '/ordinary', auth: 'none' },
      } };
      await writeFile(manifest, JSON.stringify(plugin));
      config = join(root, 'product', 'config', 'apps.json');
      store = new CardbushAppsConfigStore(config, { loadCatalog: excluded => loadProductPluginCatalog(roots, excluded) });
      await store.write(await store.read());
      const servers = await loadEnabledProductPluginMcpServers(roots, config, [], join(root, 'plugin-data'));
      return { ...servers.find(s => s.id === serverId), networkProxy: direct };
    } });
  // The receiver observes the result before its ACK makes the HTTP round trip.
  // A clean restart requires the Runtime commit. Lost ACK replay is covered by threadService.test.mjs.
  async function waitForCommittedDeliveries(count) {
    const db = new DatabaseSync(join(game.root, 'agent-threads', 'services.sqlite'), { readOnly: true });
    try {
      const delivered = db.prepare("SELECT COUNT(*) AS total FROM receipts WHERE state='delivered'");
      await until(() => delivered.get().total === count, () => JSON.stringify({ expected: count, ...delivered.get() }));
    } finally { db.close(); }
  }
  if (events) await until(() => game.streams.size === 7);
  const first = event('prior-game');
  await game.send(first);
  assert.equal((await game.result(first)).status, 'completed');
  assert.deepEqual([...game.grants().keys()], [serverId]);
  await waitForCommittedDeliveries(1);
  await game.suspend();
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(CARDBUSH_|NODE_OPTIONS$)/.test(key)));
  Object.assign(env, { CARDBUSH_RUNTIME_STATE_ROOT: game.root, CARDBUSH_RUNTIME_SKILL_ROOTS: '[]',
    CARDBUSH_APPS_CONFIG_PATH: config, CARDBUSH_MCP_DESKTOP_BRIDGE: '1', CARDBUSH_ASSISTANT_BACKGROUND: '1', CARDBUSH_RUNTIME_PROVIDER_MAX_ATTEMPTS: '1',
    CARDBUSH_RUNTIME_PLUGIN_ROOTS: JSON.stringify(roots) });
  async function restart(check) {
    const runtime = new AgentRuntimeHost(env, async (operation, payload) => {
      if (operation === 'network.configuration') return payload.model ? direct : { default: direct, plugins: {} };
      if (operation === 'network.route') return '';
      if (operation === 'credentials.write') {
        assert.equal(payload.value, undefined, 'uninstall may only remove the fixture credential');
        return;
      }
      if (operation === 'browser.inherit-scope' || operation === 'assistant.attention') return;
      if (operation === 'subagent.prepare-model') {
        assert.equal(payload.modelId, 'fixture');
        prepared++;
        const { binding } = await command('runtime.upsert_provider_binding', model);
        return { modelId: 'fixture', model: 'fixture', binding };
      }
      throw Error('Unexpected host operation: ' + operation);
    });
    const command = (kind, payload = {}) => runtime.transport.sendCommand({ kind, payload });
    const health = async id => (await command('runtime.get_mcp_snapshot')).servers.find(s => s.id === id)?.health;
    try {
      await runtime.ready;
      await command('runtime.apply_mcp_snapshot', { protocol: 'bush.mcp_snapshot.v2', snapshotId: 'fixture', revision: 1, servers: [] });
      assert.equal(await health('plugin_table_ordinary'), 'idle');
      await check(health, command);
    } finally { await runtime.close(); }
    assert.deepEqual(unexpected, []);
  }

  const pending = event('while-offline');
  game.inbox.push(first, pending);
  if (events) await game.emit(first, pending);
  const reads = game.reads;
  await writeFile(manifest, JSON.stringify({ ...plugin, mcpServers: { ...plugin.mcpServers,
    main: { ...plugin.mcpServers.main, url: baseURL + '/replacement' } } }));
  await restart(async health => assert.equal(await health(serverId), 'idle'));
  assert.equal(game.reads, reads);
  if (events) assert.equal(game.opens.length, 7);
  assert.equal(prepared, 0);
  await writeFile(manifest, JSON.stringify(plugin));
  await restart(async health => {
    await until(async () => await health(serverId) === 'ready');
    assert.deepEqual(await game.result(pending), { threadId: pending.threadId, eventId: pending.eventId,
      status: 'completed', text: 'Restored.' });
    const next = event('after-reconnect');
    await game.send(next);
    assert.equal((await game.result(next)).text, 'Restored.');
    assert.equal(prepared, 1);
    assert.equal(requests.length, 2);
    assert.match(JSON.stringify(requests[0].messages), /prior-game/);
    assert.match(JSON.stringify(requests[1].messages), /while-offline/);
    await waitForCommittedDeliveries(3);
    assert.deepEqual(game.finals.map(item => item.eventId), [first.eventId, pending.eventId, next.eventId]);
    assert.equal(game.finals.length, 3);
    // A crash after the resource ACK, before the resident Assistant starts processing.
    const alert = { threadId: 'alerts', eventId: 'pending-alert', text: events ? JSON.stringify({ actionType: 'alert', text: 'wake-local-owner' }) : 'wake-local-owner' };
    await game.send(alert);
    assert.deepEqual(await game.result(alert), { threadId: alert.threadId, eventId: alert.eventId, status: 'accepted' });
    await waitForCommittedDeliveries(4);
    assert.equal(requests.length, 2);
  });
  await restart(async (health, command) => {
    assert.equal(await command('runtime.assistant_background_start'), true);
    const read = () => command('runtime.assistant_conversation', { sessionId, action: 'read' });
    await until(async () => requests.length === 3 && !(await read()).busy);
    assert.match(JSON.stringify(requests[2].messages), /wake-local-owner/);
    assert.doesNotMatch(JSON.stringify(requests[2].messages), /while-offline/);
    assert.equal(game.finals.length, 4);
    await until(async () => await health(serverId) === 'ready');
    const catalog = await store.read();
    await store.write({ ...catalog, plugins: catalog.plugins.map(p => ({ ...p, enabled: false })) });
    await command('runtime.prepare_plugin_uninstall', { protocol: 'bush.mcp_snapshot.v2', snapshotId: 'fixture',
      revision: 2, servers: [], uninstallPluginId: 'table' });
    assert.equal(await health(serverId), undefined);
    // Simulate a reinstall with the exact same launch configuration and service ID.
    await store.write(catalog);
  });
  const retired = game.reads;
  const opens = game.opens?.length;
  game.inbox.push(event('after-removal'));
  await restart(async (health, command) => {
    assert.equal(await health(serverId), 'idle');
    assert.equal(await command('runtime.assistant_background_start'), true);
    assert.equal((await command('runtime.assistant_conversation', { sessionId, action: 'read' })).busy, false);
  });
  assert.equal(game.reads, retired);
  assert.equal(game.opens?.length, opens);
  assert.equal(requests.length, 3);
});
