// @desktop-test {"feature":[""]}
const assert = require('node:assert/strict');
const { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } = require('node:fs');
const { basename, resolve, join, sep } = require('node:path');
const { tmpdir } = require('node:os');
const electron = require('electron');
const { mcpWorkerWait, observationMs } = require('./lib/mcp-worker-wait.cjs');
const stress = process.argv.includes('--stress');
const deadlineMs = observationMs + (stress ? 240_000 : 45_000);

const parent = resolve(tmpdir());
if (typeof electron === 'string') {
  const root = mkdtempSync(join(parent, 'mcp-management-worker-'));
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = require('node:child_process').spawnSync(electron, [__filename, root, ...(stress ? ['--stress'] : [])], {
    env, stdio: 'inherit', windowsHide: true, timeout: deadlineMs + 5_000,
  });
  assert.ok(root.startsWith(parent + sep));
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  if (child.error) console.error(child.error);
  process.exit(child.status ?? 1);
}
const { app } = electron;
const root = resolve(process.argv[2]);
assert.ok(root.startsWith(parent + sep + 'mcp-management-worker-'));
const userData = join(root, 'electron-data');
mkdirSync(userData);
app.setPath('userData', userData);
const deadline = setTimeout(() => { console.error('MCP management worker test timed out'); app.exit(1); }, deadlineMs);

void run().then(() => app.exit(0), error => { console.error(error); app.exit(1); });

async function run() {
  const { Client, StreamableHTTPClientTransport } = await import('@modelcontextprotocol/client');
  const { RuntimeUtilityProcessController } = await import('../dist-electron/runtimeHostController.mjs');
  const { ElectronProductHostController } = await import('../dist-electron/productHostController.mjs');
  const { startProductMcpManagement } = await import('../dist-electron/productMcpManagement.mjs');
  const { PluginMarketplaceService } = require('../dist-electron/pluginMarketplaces.js');
  const { loadPluginSearchPackages } = await import('../dist-electron/pluginSearchPackages.mjs');
  await app.whenReady();
  let host;
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('CARDBUSH_')));
  const configRoot = join(root, 'product', 'config');
  mkdirSync(configRoot, { recursive: true });
  const appsConfig = join(configRoot, 'apps.json');
  const pluginRoot = join(root, 'user-plugins');
  const markets = new PluginMarketplaceService({
    dataRoot: join(root, 'markets'), userPluginRoot: pluginRoot, bundledPluginRoot: join(root, 'plugins'),
    fetch: () => assert.fail('The marketplace test uses isolated local catalogs'),
    replacePlugin: (id, replace) => host.replacePlugin(id, replace),
  });
  const endpoint = await startProductMcpManagement(() => host, undefined, undefined, { host: () => host, marketplace: () => markets });
  writeFileSync(appsConfig, JSON.stringify({ protocol: 'cardbush.apps_config.v1', revision: 1, serviceEnabled: false, plugins: [] }));
  const timings = [];
  const controller = new RuntimeUtilityProcessController({
    onCatalogTiming: (queueMs, elapsedMs, cancelled) => timings.push({ queueMs, elapsedMs, cancelled }),
    modulePath: resolve('dist-electron/runtimeHostWorker.mjs'),
    env: { ...env,
      CARDBUSH_RUNTIME_STATE_ROOT: join(root, 'runtime'),
      CARDBUSH_APPS_CONFIG_PATH: appsConfig,
      CARDBUSH_RUNTIME_SKILL_ROOTS: '[]', CARDBUSH_RUNTIME_PLUGIN_ROOTS: JSON.stringify([{ path: pluginRoot, source: 'user' }]),
      CARDBUSH_MCP_MANAGEMENT_URL: endpoint.url, CARDBUSH_MCP_MANAGEMENT_TOKEN: endpoint.token,
    },
  });
  host = new ElectronProductHostController({
    dataRoot: join(root, 'product'), runtimeStateRoot: join(root, 'runtime'),
    bundledSkillRoot: join(root, 'skills'), userSkillRoot: join(root, 'user-skills'),
    bundledPluginRoot: join(root, 'plugins'), userPluginRoot: join(root, 'user-plugins'), runtimeBridge: controller,
  });
  const client = new Client({ name: 'worker-management-test', version: '1.0.0' });
  const { applied, waitForServer } = mcpWorkerWait(controller);
  const gate = join(root, 'allow-connect');
  try {
    await controller.start();
    const [initial, joined] = await Promise.all(['startup', 'directory'].map(source =>
      host.refreshMcp(undefined, undefined, undefined, source)));
    assert.deepEqual(joined, initial);
    assert.equal(timings.length, 1);
    assert.ok(timings[0].queueMs >= 0 && timings[0].elapsedMs >= 0 && !timings[0].cancelled);
    assert.equal(initial.applicationState, 'pending');
    assert.equal(initial.configurationRevision, 1);
    assert.deepEqual(initial.servers.map(s => s.id), ['cardbush_management'], 'management remains available when Apps plugins are disabled');
    await applied();
    await client.connect(new StreamableHTTPClientTransport(new URL(endpoint.url), {
      requestInit: { headers: { Authorization: `Bearer ${endpoint.token}` } },
    }));
    const fixture = join(root, 'echo.mjs');
    const fixtureCode = `
      import { existsSync } from 'node:fs';
      import { createRequire } from 'node:module';
      const require = createRequire(${JSON.stringify(resolve('package.json'))});
      const { McpServer } = require('@modelcontextprotocol/server');
      const { serveStdio } = require('@modelcontextprotocol/server/stdio');
      while (!existsSync(${JSON.stringify(gate)})) await new Promise(resolve => setTimeout(resolve, 25));
      await serveStdio(() => {
        const server = new McpServer({ name: 'worker-echo', version: '1.0.0' });
        server.registerTool('echo', { inputSchema: {} }, async () => ({ content: [{ type: 'text', text: 'worker connected' }] }));
        return server;
      });
    `;
    writeFileSync(fixture, fixtureCode);
    const added = await client.callTool({ name: 'configure_mcp_server', arguments: {
      id: 'worker_echo', transport: 'stdio', command: process.execPath, args: [fixture], env: { ELECTRON_RUN_AS_NODE: '1' },
    } });
    assert.notEqual(added.isError, true, JSON.stringify(added));
    const status = JSON.parse(added.content[0].text);
    assert.equal(status.saved, true);
    assert.equal(status.runtime.applicationState, 'pending', 'configuration returns while the stdio child is deliberately blocked');
    assert.equal(status.runtime.configurationRevision, 2);
    const reconnected = await controller.command({ protocol: 'bush.runtime_ipc.v1', type: 'command', operationId: 'reconnect-existing',
      command: { kind: 'runtime.mcp_reconnect', payload: { serverId: 'cardbush_management' } } });
    assert.equal(reconnected.ok, true, 'another connection request is accepted before the blocked child is released');
    assert.equal(reconnected.result.applicationState, 'pending');
    const startupCheck = await host.waitForMcpServer('cardbush_management', AbortSignal.timeout(15_000));
    assert.ok(startupCheck.servers.find(item => item.id === 'cardbush_management').tools.some(tool => tool.remoteName === 'reconnect_mcp_server'));
    const managementReady = await waitForServer('cardbush_management');
    assert.equal(managementReady.applicationState, 'pending', 'targeted readiness must not wait for worker_echo');
    assert.deepEqual(managementReady.pendingServerIds, ['worker_echo']);
    await assert.rejects(waitForServer('worker_echo', 100), error =>
      error.code === 'mcp_observation_timeout' && error.message.includes('worker_echo') && error.message.includes('pending'));
    writeFileSync(gate, 'ready');
    const settled = await applied();
    const observed = await controller.command({ protocol: 'bush.runtime_ipc.v1', type: 'command', operationId: 'observe-mcp',
      command: { kind: 'runtime.get_mcp_snapshot', payload: {} } });
    assert.equal(observed.ok, true);
    assert.equal(observed.result.configurationRevision, 2);
    assert.equal(observed.result.revision, settled.revision, 'read-only observation preserves runtime revision');
    assert.equal(settled.servers.find(s => s.id === 'worker_echo').tools[0].runtimeName, 'mcp__worker_echo__echo');
    const catalog = await controller.command({ protocol: 'bush.runtime_ipc.v1', type: 'command', operationId: 'catalog',
      command: { kind: 'runtime.get_tool_catalog', payload: {} } });
    assert.equal(catalog.ok, true, JSON.stringify(catalog));
    assert.ok(catalog.result.some(tool => tool.name === 'mcp__worker_echo__echo'));
    assert.ok(catalog.result.some(tool => tool.name === 'mcp__cardbush_management__configure_mcp_server'));
    assert.ok(catalog.result.some(tool => tool.name === 'mcp__cardbush_management__reconnect_mcp_server'));
    for (const tool of ['list_plugin_marketplaces', 'install_plugin', 'uninstall_plugin']) {
      assert.ok(catalog.result.some(entry => entry.name === `mcp__cardbush_management__${tool}`));
    }
    writeFileSync(fixture, fixtureCode.replace("registerTool('echo'", "registerTool('echo_after_update'"));
    const reconnect = await client.callTool({ name: 'reconnect_mcp_server', arguments: { id: 'worker_echo' } });
    assert.notEqual(reconnect.isError, true, JSON.stringify(reconnect));
    const afterReconnect = await waitForServer('worker_echo');
    assert.equal(afterReconnect.configurationRevision, 2, 'reconnect leaves saved configuration alone');
    assert.deepEqual(afterReconnect.servers.find(s => s.id === 'worker_echo').tools.map(t => t.remoteName), ['echo_after_update']);

    const plugin = join(pluginRoot, 'hot');
    mkdirSync(join(plugin, '.codex-plugin'), { recursive: true });
    writeFileSync(join(plugin, 'logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
    const manifest = { name: 'hot', version: '1.0.0', description: 'Worker update fixture', author: { name: 'Fixture' }, mcpServers: './.mcp.json',
      interface: { displayName: 'Hot', shortDescription: 'Fixture', longDescription: 'Fixture', developerName: 'Fixture', category: 'Tests', logo: './logo.svg' } };
    writeFileSync(join(plugin, '.codex-plugin', 'plugin.json'), JSON.stringify(manifest));
    writeFileSync(join(plugin, 'server.mjs'), fixtureCode);
    writeFileSync(join(plugin, '.mcp.json'), JSON.stringify({ mcpServers: { main: { type: 'stdio', command: process.execPath,
      args: ['${CARDBUSH_PLUGIN_ROOT}/server.mjs'], env: { ELECTRON_RUN_AS_NODE: '1' } } } }));
    writeFileSync(appsConfig, JSON.stringify({ protocol: 'cardbush.apps_config.v1', revision: 2, serviceEnabled: true, plugins: [] }));
    await host.refreshMcp();
    const idle = await applied();
    assert.equal(idle.servers.find(s => s.id === 'plugin_hot_main').health, 'idle');
    const activate = await client.callTool({ name: 'reconnect_mcp_server', arguments: { id: 'plugin_hot_main' } });
    assert.notEqual(activate.isError, true, JSON.stringify(activate));
    const beforeUpdate = await waitForServer('plugin_hot_main');
    assert.deepEqual(beforeUpdate.servers.find(s => s.id === 'plugin_hot_main').tools.map(t => t.remoteName), ['echo']);
    writeFileSync(join(plugin, 'server.mjs'), fixtureCode.replace("registerTool('echo'", "registerTool('new_music_tool'"));
    await host.refreshMcp();
    const afterUpdate = await applied();
    assert.ok(afterUpdate.revision > beforeUpdate.revision, 'implementation changes advance the worker catalog revision');
    assert.deepEqual(afterUpdate.servers.find(s => s.id === 'plugin_hot_main').tools.map(t => t.remoteName), ['new_music_tool']);
    assert.deepEqual(afterUpdate.servers.find(s => s.id === 'worker_echo').tools.map(t => t.remoteName), ['echo_after_update']);
    manifest.version = '1.1.0';
    writeFileSync(join(plugin, '.codex-plugin', 'plugin.json'), JSON.stringify(manifest));
    await host.refreshMcp();
    const afterVersion = await applied();
    assert.ok(afterVersion.revision > afterUpdate.revision);
    const pluginReconnect = await client.callTool({ name: 'reconnect_mcp_server', arguments: { id: 'plugin_hot_main' } });
    assert.notEqual(pluginReconnect.isError, true, JSON.stringify(pluginReconnect));
    assert.equal((await waitForServer('plugin_hot_main')).servers.find(s => s.id === 'plugin_hot_main').health, 'ready');

    const invoke = async (name, args) => {
      const result = await client.callTool({ name, arguments: args });
      assert.notEqual(result.isError, true, JSON.stringify(result));
      return JSON.parse(result.content[0].text);
    };
    const packages = () => loadPluginSearchPackages([{ path: pluginRoot, source: 'user' }], appsConfig);
    const cases = stress ? ['single', 'duplicate', 'local', 'local-double', 'reconnect', 'ignore-eof'] : ['single'];
    for (const scenario of cases) for (const format of ['openai', 'claude']) {
      const id = `lifecycle-${format}-${scenario}`;
      const path = join(root, id);
      const catalogDir = join(path, format === 'openai' ? '.agents/plugins' : '.claude-plugin');
      const manifestPath = `${format === 'openai' ? '.codex-plugin' : '.claude-plugin'}/plugin.json`;
      const source = join(path, 'package');
      mkdirSync(catalogDir, { recursive: true });
      mkdirSync(join(source, manifestPath, '..'), { recursive: true });
      mkdirSync(join(source, 'skills', id), { recursive: true });
      const entry = format === 'openai'
        ? { name: id, source: { source: 'local', path: './package' }, policy: { installation: 'AVAILABLE' } }
        : { name: id, source: './package' };
      writeFileSync(join(catalogDir, 'marketplace.json'), JSON.stringify({ name: id, plugins: [entry] }));
      const sourceManifest = JSON.stringify({ name: id, version: '1.2.3', description: 'Disposable lifecycle fixture', mcpServers: './.mcp.json', skills: './skills' });
      writeFileSync(join(source, manifestPath), sourceManifest);
      writeFileSync(join(source, 'skills', id, 'SKILL.md'), `---\nname: ${id}\ndescription: Disposable fixture\n---\nRead only.\n`);
      writeFileSync(join(source, '.mcp.json'), readFileSync(join(plugin, '.mcp.json')));
      const starts = join(root, id + '.jsonl');
      writeFileSync(join(source, 'server.mjs'), `
        import { appendFileSync } from 'node:fs';
        appendFileSync(${JSON.stringify(starts)}, JSON.stringify([process.pid, process.ppid]) + '\\n');
        ${scenario === 'ignore-eof' ? 'setInterval(() => {}, 1000);' : ''}
        ${fixtureCode}`);
      const registered = await markets.addLocal(path);
      assert.ok((await invoke('list_plugin_marketplaces', {})).sources.some(item => item.source_id === registered.id));
      assert.deepEqual((await invoke('list_plugin_marketplaces', { source_id: registered.id, query: id })).entries.map(item => item.plugin_id), [id]);
      const args = scenario.startsWith('local') ? { source: { kind: 'local', path: source } }
        : { plugin_id: id, source: { kind: 'marketplace', source_id: registered.id } };
      assert.ok(!(await packages()).packages.some(item => item.name === id));
      const installed = await invoke('install_plugin', args);
      assert.equal(installed.status, 'installed');
      assert.equal(installed.version, '1.2.3');
      assert.equal(installed.format, format);
      assert.equal(installed.enabled, true);
      assert.deepEqual(installed.mcp, [{server_id: 'plugin_' + id + '_main', status: 'ready', tool_count: 1, discovery: 'tools_available', tool_names: ['echo']}]);
      assert.equal(basename(installed.installation.path), id);
      assert.equal(readFileSync(join(pluginRoot, id, manifestPath), 'utf8'), sourceManifest);
      assert.ok((await packages()).packages.some(item => item.name === id && item.installed && item.enabled));
      assert.equal((await invoke('install_plugin', args)).status, 'already_installed');
      writeFileSync(join(source, manifestPath), sourceManifest.replace('1.2.3', '1.3.0'));
      const retained = await invoke('install_plugin', args);
      assert.deepEqual([retained.status, retained.installed_version, retained.candidate_version], ['already_installed', '1.2.3', '1.3.0']);
      const versions = await invoke('inspect_plugin', args);
      assert.deepEqual([versions.installed_version, versions.candidate_version], ['1.2.3', '1.3.0']);
      const stale = await client.callTool({ name: 'install_plugin', arguments: { ...args, update: { installed_version: '1.0.0', candidate_version: '1.3.0' } } });
      assert.equal(stale.isError, true);
      const serverId = `plugin_${id}_main`;
      const update = { ...args, update: { installed_version: '1.2.3', candidate_version: '1.3.0' } };
      const requests = [client.callTool({ name: 'install_plugin', arguments: update })];
      if (scenario === 'duplicate' || scenario === 'local-double') requests.push(client.callTool({ name: 'install_plugin', arguments: update }));
      if (scenario === 'reconnect') requests.push(client.callTool({ name: 'reconnect_mcp_server', arguments: { id: serverId } }));
      const replies = await Promise.all(requests);
      const accepted = replies.filter(r => !r.isError).map(r => JSON.parse(r.content[0].text)).filter(r => r.status === 'updated');
      assert.ok(accepted.length, JSON.stringify(replies));
      for (const result of replies.filter(r => r.isError)) {
        assert.ok(['duplicate', 'local-double'].includes(scenario), JSON.stringify(result));
        assert.match(result.content[0].text, /installed package changed|version/i);
      }
      assert.deepEqual([accepted[0].status, accepted[0].version, accepted[0].enabled], ['updated', '1.3.0', true]);
      assert.equal(JSON.parse(readFileSync(join(pluginRoot, id, manifestPath), 'utf8')).version, '1.3.0');
      assert.ok((await applied()).servers.some(server => server.id === serverId));
      await invoke('reconnect_mcp_server', { id: serverId });
      assert.deepEqual((await waitForServer(serverId)).servers.find(server => server.id === serverId).tools.map(tool => tool.remoteName), ['echo']);
      assert.equal((await invoke('uninstall_plugin', { plugin_id: id })).status, 'uninstalled');
      assert.equal(existsSync(join(pluginRoot, id)), false);
      const generations = readFileSync(starts, 'utf8').trim().split('\n').map(line => JSON.parse(line));
      for (const [service, adapter] of generations) {
        for (const pid of process.platform === 'win32' ? [service, adapter] : [service]) {
          assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, 'service generation still alive after uninstall');
        }
      }
      if (stress) console.log(`${id} exited generations=${generations.length} updated receipts=${accepted.length}`);
      assert.ok(existsSync(join(source, manifestPath)));
      assert.ok(!(await packages()).packages.some(item => item.name === id));
      assert.ok(!(await applied()).servers.some(server => server.id === serverId));
      assert.equal((await invoke('uninstall_plugin', { plugin_id: id })).status, 'already_absent');
      console.log(`${format} marketplace: listed, installed, discovered, connected, uninstalled, and verified repeat calls.`);
    }

    const zip = new (require('jszip'))();
    zip.file('.claude-plugin/plugin.json', JSON.stringify({ name: 'local-zip', version: '2.0.0', description: 'Isolated ZIP fixture' }));
    zip.file('skills/local-zip/SKILL.md', '---\nname: local-zip\ndescription: Disposable fixture\n---\nRead only.\n');
    const archive = join(root, 'local.zip');
    writeFileSync(archive, await zip.generateAsync({ type: 'nodebuffer' }));
    const wrongId = await client.callTool({ name: 'install_plugin', arguments: { plugin_id: 'wrong-id', source: { kind: 'local', path: archive } } });
    assert.equal(wrongId.isError, true);
    assert.equal(existsSync(join(pluginRoot, 'local-zip')), false);
    const local = await invoke('install_plugin', { source: { kind: 'local', path: archive } });
    assert.equal(local.plugin_id, 'local-zip');
    assert.equal(local.status, 'installed');
    assert.equal(local.format, 'claude');
    assert.deepEqual(local.mcp, []);
    const localSource = { plugin_id: 'local-zip', source: { kind: 'local', path: archive } };
    zip.file('.claude-plugin/plugin.json', JSON.stringify({ name: 'local-zip', version: '2.1.0', description: 'Updated ZIP fixture' }));
    writeFileSync(archive, await zip.generateAsync({ type: 'nodebuffer' }));
    const inspected = await invoke('inspect_plugin', localSource);
    assert.deepEqual([inspected.installed_version, inspected.candidate_version], ['2.0.0', '2.1.0']);
    const localUpdate = await invoke('install_plugin', { ...localSource, update: { installed_version: '2.0.0', candidate_version: '2.1.0' } });
    assert.deepEqual([localUpdate.status, localUpdate.version], ['updated', '2.1.0']);
    assert.equal((await invoke('uninstall_plugin', { plugin_id: 'local-zip' })).status, 'uninstalled');
    console.log('Real Electron worker passed: management tools, targeted reconnect, unchanged saved config, source/version-only plugin replacement and new tool discovery without restarting the worker.');
  } catch (error) {
    console.error('MCP worker assertion before cleanup:', error);
    throw error;
  } finally {
    writeFileSync(gate, 'ready');
    clearTimeout(deadline);
    try {
      await client.close();
      await host.shutdown();
    } finally {
      controller.stop();
      await endpoint.close();
    }
    assert.ok(root.startsWith(parent + sep));
    // The Node parent removes this isolated directory after Electron releases it.
  }
}
