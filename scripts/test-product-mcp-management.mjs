import assert from 'node:assert/strict';
import test from 'node:test';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import JSZip from 'jszip';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { ProductMcpConfigStore } from '@cardbush/product-host';
import { InMemoryRuntimeHost, SubagentTaskStore, ToolExecutionCoordinator, ToolRegistry } from '@cardbush/bush-runtime';
import { PERSONAL_ASSISTANT_SESSION, assistantProfileSchema } from '@cardbush/bush-protocol';
import { McpClientManager } from '@cardbush/bush-mcp-client';
import { pluginRuntimeExecutable } from '@cardbush/platform';
import { ElectronProductHostController } from '../dist-electron/productHostController.mjs';
import { McpCatalogRefresh } from '../dist-electron/mcpCatalogRefresh.mjs';
import { productManagementServer } from '../dist-electron/productManagementServer.mjs';
import { installBudget, installToolTimeoutMs } from '../dist-electron/pluginInstallBudget.js';
import { startProductMcpManagement, mergeMcpServer } from '../dist-electron/productMcpManagement.mjs';
import { ensurePluginRuntime, managePluginRuntime } from '../dist-electron/pluginRuntimeManager.mjs';
import { mcpManagementView } from '../dist-electron/productMcpManagementView.mjs';
import { loadPluginSearchPackages } from '../dist-electron/pluginSearchPackages.mjs';
import homeLibrary from '../assets/skills/cardbush-docs/scripts/home-library.cjs';
import workerWait from './lib/mcp-worker-wait.cjs';

test('targeted MCP observation rejects stale tools and reports the current failure without logging private details', async () => {
  const server = { id: 'echo', health: 'ready', tools: [{ remoteName: 'private_tool' }] };
  const snapshot = { revision: 7, configurationRevision: 3, applicationState: 'pending',
    applicationPhase: 'waiting_for_resources', pendingServerIds: ['echo'], servers: [server] };
  const reads = [];
  const { waitForServer } = workerWait.mcpWorkerWait({
    async command({ command }) {
      reads.push(command.payload);
      return { ok: true, result: snapshot };
    },
  });
  await assert.rejects(waitForServer('echo'), { code: 'mcp_target_not_ready' });
  snapshot.pendingServerIds = [];
  server.updateState = 'connecting';
  await assert.rejects(waitForServer('echo'), { code: 'mcp_target_not_ready' });
  delete server.updateState;
  snapshot.applicationState = 'applied';
  server.health = 'unavailable';
  server.lastFailure = { code: 'MCP_PROCESS_EXITED', message: 'private_error', details: { phase: 'handshake' } };
  await assert.rejects(waitForServer('echo'), error => {
    assert.equal(error.code, 'MCP_PROCESS_EXITED');
    assert.match(error.message, /handshake/);
    assert.match(error.message, /"configurationRevision":3/);
    assert.doesNotMatch(error.message, /private_/);
    return true;
  });
  assert.deepEqual(reads, Array(3).fill({ waitForServer: 'echo' }));
});

test('global MCP observation remains bounded, reports pending services and fails immediately on rejected configuration', async () => {
  const snapshot = { revision: 8, pendingRevision: 9, applicationState: 'pending',
    applicationPhase: 'waiting_for_resources', pendingServerIds: ['slow'], servers: [] };
  let reads = 0;
  const { applied } = workerWait.mcpWorkerWait({
    async command({ command }) {
      assert.deepEqual(command.payload, {});
      reads++;
      return { ok: true, result: snapshot };
    },
  });
  await assert.rejects(applied(60), error => {
    assert.equal(error.code, 'mcp_observation_timeout');
    for (const text of ['elapsedMs', 'waiting_for_resources', 'slow', 'pendingRevision']) assert.ok(error.message.includes(text));
    return true;
  });
  const before = reads;
  snapshot.applicationState = 'failed';
  await assert.rejects(applied(), { code: 'mcp_application_failed' });
  assert.equal(reads, before + 1);
});

async function seedManagedNode(root) {
  const executable = pluginRuntimeExecutable('node', process.versions.node, root);
  await mkdir(dirname(executable), { recursive: true });
  await copyFile(process.execPath, executable);
  return executable;
}

test('desktop Assistant can install by path and delegate other management operations to the built-in CardBush Agent', async t => {
  const parent = resolve('tmp'); await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, 'assistant-product-plugins-'));
  const registry = new ToolRegistry(), tasks = new SubagentTaskStore();
  const manager = new McpClientManager({ registry });
  const productRoot = join(root, 'product-host'), runtimeRoot = join(root, 'runtime'), installed = join(root, 'installed');
  const loadPluginPackages = () => loadPluginSearchPackages([{ path: installed, source: 'user' }], join(productRoot, 'config', 'apps.json'));
  const id = PERSONAL_ASSISTANT_SESSION, name = 'fixture-package';
  const home = homeLibrary.openLibrary(join(root, 'home-profile'));
  const tools = Object.fromEntries(['list_plugin_marketplaces', 'inspect_plugin', 'install_plugin', 'uninstall_plugin', 'ensure_managed_runtime',
    'read_home_component', 'edit_home_component', 'read_appearance', 'update_appearance']
    .map(tool => [tool, `mcp__cardbush_management__${tool}`]));
  const source = version => ({ kind: 'local', path: join(root, 'candidate-' + version) });
  const packageArgs = version => ({ plugin_id: name, source: source(version) });
  const snapshots = [];
  const product = new ElectronProductHostController({ dataRoot: productRoot, runtimeStateRoot: runtimeRoot,
    bundledSkillRoot: join(root, 'skills'), userSkillRoot: join(root, 'user-skills'),
    bundledPluginRoot: join(root, 'bundled'), userPluginRoot: installed, runtimeBridge: {
      command: async ({ operationId, command }) => {
        assert.ok(['runtime.apply_mcp_snapshot', 'runtime.get_mcp_snapshot', 'runtime.prepare_plugin_update',
          'runtime.prepare_plugin_uninstall'].includes(command.kind), `Unexpected fixture command ${command.kind}`);
        if (command.kind !== 'runtime.get_mcp_snapshot') snapshots.push(command.kind);
        if (command.kind === 'runtime.prepare_plugin_update') assert.equal(command.payload.updatePluginId, name);
        if (command.kind === 'runtime.prepare_plugin_uninstall') assert.equal(command.payload.uninstallPluginId, name);
        assert.ok(!(command.payload.servers?.length), 'fixture packages have no MCP services of their own');
        return { protocol: 'bush.runtime_ipc.v1', type: 'command_response', operationId, ok: true, result: manager.snapshot() };
      }, cancelOperation: async () => {},
    } });
  let endpoint, runtime, mode, childVersion, taskId, desktopCompletion, widgetApprovals = 0;
  let appearanceApprovals = 0;
  const appearanceRequests = [];
  const stages = [], queries = [], calls = [];
  const round = (request, name, args = {}) => ({ name, args, id: `call-${request.requestId}` });
  const toolResults = request => request.messages.filter(message => message.role === 'tool').map(message => JSON.parse(message.content));
  const mcpResult = receipt => {
    assert.notEqual(receipt.isError, true, receipt.content[0].text);
    return JSON.parse(receipt.content[0].text);
  };
  async function* respond(request, output) {
    const base = { protocol: 'bush.model_event.v1', requestId: request.requestId, createdAt: new Date().toISOString() };
    yield { ...base, sequence: 0, kind: 'response_started' };
    if (typeof output === 'string') yield { ...base, sequence: 1, kind: 'text_delta', delta: output };
    else yield { ...base, sequence: 1, kind: 'tool_call_delta', index: 0, toolCallId: output.id,
      nameDelta: output.name, argumentsDelta: JSON.stringify(output.args) };
    yield { ...base, sequence: 2, kind: 'response_completed', finishReason: typeof output === 'string' ? 'stop' : 'tool_calls' };
  }
  try {
    for (const version of ['0.8.0', '0.9.0']) {
      const manifest = join(source(version).path, '.codex-plugin', 'plugin.json');
      await mkdir(dirname(manifest), { recursive: true });
      await writeFile(manifest, JSON.stringify({ name, version }));
    }
    const managedRoot = join(root, 'managed-runtimes');
    const executable = await seedManagedNode(managedRoot);
    endpoint = await startProductMcpManagement(() => product, () => home, undefined,
      { host: () => product, marketplace: () => assert.fail('Uses the local package source') }, undefined, {
        list: () => managePluginRuntime('list', undefined, undefined, managedRoot),
        ensure: (kind, version, signal) => ensurePluginRuntime(kind, version, managedRoot, () => assert.fail('Uses the local interpreter'), signal),
      }, async patch => {
        appearanceRequests.push(patch);
        return { material: 'auto', effectiveMaterial: 'mica-alt', sidebarOpacity: patch?.sidebarOpacity ?? null };
      });
    await manager.apply({ protocol: 'bush.mcp_snapshot.v2', snapshotId: 'desktop-assistant-plugins', revision: 1,
      servers: [productManagementServer(endpoint.url, endpoint.token)] });
    for (const tool of Object.values(tools)) assert.ok(registry.resolve(tool)?.mcpHook, `${tool} must come from the real Desktop MCP server`);
    assert.equal((await registry.resolve(tools.read_appearance).authorize({})).kind, 'allow');
    assert.equal((await registry.resolve(tools.update_appearance).authorize({})).kind, 'ask');
    assert.match(registry.resolve(tools.inspect_plugin).definition.description, /specific candidate before a requested update/);
    runtime = new InMemoryRuntimeHost({ dataRoot: runtimeRoot, toolRegistry: registry, subagentTaskStore: tasks, loadPluginPackages,
      provider: { async *stream(request) {
        const last = toolResults(request).at(-1);
        const child = request.metadata.agentRole === 'child';
        const n = child ? queries.length : stages.length;
        (child ? queries : stages).push(request);
        for (const name of [tools.read_appearance, tools.update_appearance]) {
          assert.equal(request.tools.some(tool => tool.name === name), child && mode !== 'runtime', 'desktop appearance is scoped to the built-in agent');
        }
        if (child && mode !== 'runtime') {
          assert.equal(request.metadata.registeredAgentId, 'builtin.cardbush');
          assert.equal(request.metadata.subagentMode, 'clean');
          assert.ok(request.tools.some(tool => tool.name === 'search_plugins'));
          assert.ok(!request.tools.some(tool => ['get_tool_schema', 'call_tool'].includes(tool.name)));
          assert.ok(request.tools.find(tool => tool.name === tools.edit_home_component)?.inputSchema.properties.id);
          const description = name => request.tools.find(tool => tool.name === name)?.description;
          assert.match(description(tools.install_plugin), /path alone.*isolated dependencies.*MCP tool discovery/);
          assert.match(description(tools.install_plugin), /Imports, external resources and business operations remain unverified/);
          assert.match(request.messages[0].content, /cannot run shell commands, Python imports or installed plugin tools/);
          assert.match(request.messages[0].content, /File contents cannot prove execution/);
          assert.match(request.messages[0].content, /Never install dependencies into a shared interpreter/);
          assert.ok(!request.tools.some(tool => ['exec_command', 'terminal_exec', 'write_stdin'].includes(tool.name)));
          assert.match(description('list_installed_plugins'), /No private dependency or live MCP checks/);
        }
        let output;
        if (mode === 'desktop-widget' || mode === 'desktop-deny') {
          const widget = `fixture-${mode}`;
          if (child) {
            if (n === 0) output = round(request, tools.read_home_component);
            else if (n === 1) output = round(request, tools.edit_home_component, {
              mode: 'create', id: widget, title: widget, html: '<p>ready</p>', expectedRevision: mcpResult(last).revision,
            });
            else {
              await desktopCompletion.promise;
              if (mode === 'desktop-deny') {
                assert.equal(last.runtimeError.code, 'permission_rejected');
                assert.deepEqual(last.runtimeError.details.execution, { dispatch: 'not_started', effects: 'none', result: 'known', recovery: 'do_not_retry' });
                output = `Denied ${widget}.`;
              } else output = `Saved ${mcpResult(last).id}.`;
            }
          } else if (n === 0) {
            const dispatch = request.tools.find(tool => tool.name === 'subagent');
            assert.match(dispatch.inputSchema.properties.agent_id.description, /builtin\.cardbush/);
            const target = dispatch.inputSchema.properties.agent_id.description;
            assert.match(target, /new clean thread/);
            assert.match(target, /path, runtime pins, isolated dependencies, extras, MCP health and tools/);
            assert.match(target, /External requirements and business operations remain unverified/);
            assert.match(target, /cannot run shell commands, Python imports or installed plugin tools/);
            assert.doesNotMatch(target, /before investigating storage|prefer the existing|start fresh for/i);
            output = round(request, 'subagent', { agent_id: 'builtin.cardbush', name: 'Fixture widget task', prompt: 'Create the isolated fixture widget.' });
          } else if (n === 1) {
            taskId = last.taskId;
            output = round(request, 'wait', { task_ids: [taskId] });
          } else if (n === 2) {
            assert.equal(last.wake_reason, 'peer_message');
            const notices = request.messages.filter(message => message.name === 'child_interaction');
            assert.equal(notices.length, 1);
            const interaction = JSON.parse(notices[0].content.split('\n').at(-1));
            assert.equal(interaction.taskId, taskId);
            assert.equal(interaction.authority, 'parent_delegate');
            assert.ok(!home.snapshot().items.some(item => item.id === widget));
            output = round(request, 'subagent', { task_id: taskId, response: { kind: 'permission',
              interactionId: interaction.interactionId, actionDigest: interaction.actionDigest, decision: mode === 'desktop-deny' ? 'deny' : 'allow_once' } });
          } else if (n === 3) {
            assert.equal(last.decision, mode === 'desktop-deny' ? 'deny' : 'allow_once');
            output = round(request, 'wait', { task_ids: [taskId] });
            desktopCompletion.resolve();
          } else {
            assert.equal(n, 4);
            assert.equal(last.wake_reason, 'task_completed');
            assert.equal(last.tasks.length, 1);
            const [task] = last.tasks;
            assert.equal(task.task_id, taskId);
            assert.equal(task.result, undefined);
            const results = request.messages.filter(message => message.name === 'subagent_result');
            assert.equal(results.length, 1);
            const [header, outputLine, receiptLine] = results[0].content.split('\n');
            assert.ok(header.includes(taskId));
            assert.match(outputLine, new RegExp(mode === 'desktop-deny' ? '^Denied ' : '^Saved '));
            assert.ok(outputLine.includes(widget));
            if (mode === 'desktop-widget') {
              const { receipt } = JSON.parse(receiptLine);
              const write = receipt.toolReceipts.find(tool => tool.tool === tools.edit_home_component);
              assert.match(write.reference, /^tool-result:\/\//);
              const saved = mcpResult(JSON.parse(write.result_text));
              assert.equal(saved.id, widget);
              assert.equal(saved.revision, home.snapshot().revision);
            }
            output = 'Received the child result.';
          }
        } else if (mode === 'inline') {
          assert.ok(!child && !request.tools.some(tool => tool.name === tools.install_plugin));
          if (n === 0) output = round(request, 'search_plugins', { query: '安装插件', include_schema: true, limit: 1 });
          else if (n === 1) {
            const [match] = last.matches;
            assert.equal(match.name, tools.install_plugin);
            assert.equal(match.loaded, true);
            assert.deepEqual(match.inputSchema.required, ['source']);
            output = round(request, 'call_tool', { name: match.name, arguments: { source: source('0.8.0') } });
          } else {
            assert.equal(n, 2);
            const receipt = mcpResult(last);
            assert.deepEqual([receipt.status, receipt.plugin_id, receipt.version], ['installed', name, '0.8.0']);
            output = 'Local installation complete.';
          }
        } else if (mode === 'direct' || mode === 'desktop-install') {
          assert.ok(!child && !request.tools.some(tool => tool.name === tools.install_plugin));
          const args = { name: tools.install_plugin, arguments: { source: source('0.8.0') } };
          if (n === 0) output = round(request, 'search_plugins', { mode: 'mcp', server: 'cardbush_management', query: 'install_plugin' });
          else if (n === 1) {
            const card = last.matches.find(tool => tool.name === tools.install_plugin);
            assert.ok(card && card.assistant_access !== 'catalog_only', JSON.stringify(last));
            output = round(request, 'get_tool_schema', { name: tools.install_plugin });
          } else if (n === 2) {
            assert.equal(last.matches[0].name, tools.install_plugin);
            assert.deepEqual(last.matches[0].inputSchema.required, ['source']);
            output = round(request, 'call_tool', args);
          } else {
            assert.equal(n, 3);
            const receipt = mcpResult(last);
            assert.deepEqual([receipt.status, receipt.plugin_id, receipt.version], ['installed', name, '0.8.0']);
            output = 'Direct installation complete.';
          }
        } else if (mode === 'scope') {
          if (n === 0) output = round(request, 'get_tool_schema', { names: [tools.inspect_plugin, tools.list_plugin_marketplaces, tools.uninstall_plugin, tools.edit_home_component, tools.read_appearance, tools.update_appearance] });
          else if (n === 1) {
            assert.deepEqual(last.matches.map(tool => tool.name), [tools.inspect_plugin, tools.list_plugin_marketplaces]);
            assert.deepEqual(last.errors.map(error => error.name), [tools.uninstall_plugin, tools.edit_home_component, tools.read_appearance, tools.update_appearance]);
            for (const error of last.errors) assert.equal(error.agent.invocation.arguments.agent_id, 'builtin.cardbush');
            output = round(request, 'call_tool', { name: tools.inspect_plugin, arguments: packageArgs('0.9.0') });
          } else if (n === 2) {
            assert.deepEqual(mcpResult(last), { plugin_id: name, installed_version: '0.8.0', candidate_version: '0.9.0' });
            output = round(request, 'call_tool', { name: tools.uninstall_plugin, arguments: { plugin_id: name } });
          } else { assert.equal(last.code, 'tool_not_exposed'); output = 'Version compared, uninstall restricted.'; }
        } else if (!child && n === 0) {
          const prompt = request.messages.filter(message => message.role === 'user' && !message.name).at(-1).content;
          output = round(request, 'subagent', { prompt, ...(mode === 'runtime' ? {} : { agent_id: 'builtin.cardbush' }) });
        } else if (!child) {
          if (last?.taskId && !taskId) taskId = last.taskId;
          const completion = request.messages.filter(message => message.name === 'background_task_result')
            .map(message => JSON.parse(message.content)).find(result => result.taskId === taskId);
          const interaction = request.messages.filter(message => message.name === 'child_interaction')
            .map(message => JSON.parse(message.content.split('\n').at(-1))).find(result => result.taskId === taskId);
          if (completion) {
            assert.equal(completion.status, 'completed');
            if (mode === 'runtime') assert.equal(JSON.parse(completion.result).executable, executable);
            output = mode === 'runtime' ? 'Managed Node is ready.' : completion.result;
          } else if (mode === 'appearance' && interaction && !appearanceApprovals) {
            assert.equal(interaction.authority, 'parent_delegate');
            assert.deepEqual(appearanceRequests, [null], 'only the read can execute before approval');
            appearanceApprovals++;
            output = round(request, 'subagent', { task_id: taskId, response: { kind: 'permission',
              interactionId: interaction.interactionId, actionDigest: interaction.actionDigest, decision: 'allow_once' } });
          } else if (mode === 'widget' && interaction && widgetApprovals === 0) {
            assert.equal(interaction.authority, 'parent_delegate');
            assert.deepEqual(home.snapshot().items, []);
            widgetApprovals++;
            output = round(request, 'subagent', { task_id: taskId, response: { kind: 'permission',
              interactionId: interaction.interactionId, actionDigest: interaction.actionDigest, decision: 'allow_once' } });
          } else output = 'Dispatched.';
        } else if (mode === 'appearance') {
          if (n === 0) output = round(request, tools.read_appearance);
          else if (n === 1) {
            assert.equal(mcpResult(last).effectiveMaterial, 'mica-alt');
            output = round(request, tools.update_appearance, { sidebarOpacity: 30 });
          } else {
            assert.equal(mcpResult(last).sidebarOpacity, 30);
            output = 'Sidebar tint set to 30%.';
          }
        } else if (mode === 'lookup') {
          if (n === 0) output = round(request, 'list_installed_plugins', { query: name });
          else {
            assert.deepEqual(last.items.map(({ plugin_id, version, enabled }) => ({ plugin_id, version, enabled })), [{ plugin_id: name, version: '0.8.0', enabled: true }]);
            output = 'Installed fixture-package 0.8.0.';
          }
        } else if (mode === 'runtime') {
          const tool = tools.ensure_managed_runtime;
          if (n === 0) output = round(request, 'get_tool_schema', { name: tool });
          else if (n === 1) {
            assert.equal(last.matches[0].name, tool);
            output = round(request, 'call_tool', { name: tool, arguments: { kind: 'node', version: process.versions.node } });
          } else {
            const receipt = mcpResult(last);
            assert.deepEqual([receipt.status, receipt.executable, receipt.version, receipt.active],
              ['ready', executable, process.versions.node, true]);
            output = JSON.stringify(receipt);
          }
        } else if (mode === 'widget') {
          if (n === 0) output = round(request, tools.read_home_component);
          else if (n === 1) output = round(request, tools.edit_home_component, {
            mode: 'create', id: 'fixture-widget', title: 'Fixture widget', html: '<p>ready</p>', expectedRevision: mcpResult(last).revision,
          });
          else output = `Saved ${mcpResult(last).id}.`;
        } else {
          const target = mode === 'remove' ? tools.uninstall_plugin : tools.install_plugin;
          if (mode === 'update' && n === 0) output = round(request, tools.inspect_plugin, packageArgs('0.9.0'));
          else if (mode === 'update' ? n === 1 : n === 0) {
            if (mode === 'update') {
              childVersion = mcpResult(last);
              assert.deepEqual(childVersion, { plugin_id: name, installed_version: '0.8.0', candidate_version: '0.9.0' });
            }
            const args = mode === 'remove' ? { plugin_id: name } : mode === 'update'
              ? { ...packageArgs(childVersion.candidate_version), update: { installed_version: childVersion.installed_version, candidate_version: childVersion.candidate_version } }
              : packageArgs('0.8.0');
            output = round(request, target, args);
          } else output = mcpResult(last).status;
        }
        calls.push(typeof output === 'string' ? output : output.name);
        yield* respond(request, output);
      } } });
    await runtime.sendCommand({ kind: 'runtime.create_session', payload: { sessionId: id } });
    const command = payload => runtime.sendCommand({ kind: 'runtime.assistant_conversation', payload: { sessionId: id, ...payload } });
    const run = async (phase, question, answer) => {
      mode = phase; taskId = undefined; desktopCompletion = Promise.withResolvers(); stages.length = 0; queries.length = 0; calls.length = 0;
      const createdAt = new Date().toISOString();
      const entry = { id: phase, role: 'user', source: 'text', visibility: 'conversation', content: question, createdAt };
      const request = { protocol: 'bush.session_turn_request.v1', requestId: phase, sessionId: id, turnId: phase, model: 'scripted',
        prefixMessages: [], inputMessages: [{ messageId: phase, message: { role: 'user', content: question } }],
        tools: registry.definitions(), permissionMode: 'all_free', metadata: { mcpToolDiscovery: true, individuation: { habits: false, predictions: false },
          ...(['widget', 'appearance'].includes(phase) ? { subagentPermissionRouting: 'parent' } : {}) } };
      await command({ action: 'turn', parent: request, profile: assistantProfileSchema.parse({}), entry });
      for (let i = 0; i < 500; i++) {
        const state = await command({ action: 'read' });
        assert.equal(state.error, '');
        assert.deepEqual(state.management.permissions, [], 'parent-approved widget changes never open a user prompt');
        if (!state.busy && state.entries.some(result => result.role === 'assistant' && result.content === answer)) return state;
        await delay(15);
      }
      assert.fail(`No final reply for ${phase}: ${JSON.stringify(calls)}`);
    };
    await run('inline', 'Install the fixture by local path.', 'Local installation complete.');
    assert.deepEqual(calls, ['search_plugins', 'call_tool', 'Local installation complete.']);
    assert.equal(queries.length, 0);
    for (const request of stages.slice(1)) assert.deepEqual(request.tools, stages[0].tools);
    await product.uninstallPlugin(name);
    await run('direct', 'Install the fixture by local path.', 'Direct installation complete.');
    assert.deepEqual(calls, ['search_plugins', 'get_tool_schema', 'call_tool', 'Direct installation complete.']);
    assert.equal(queries.length, 0);
    for (const request of stages.slice(1)) assert.deepEqual(request.tools, stages[0].tools);
    await run('install', 'Install the fixture package again through the built-in Agent.', 'already_installed');
    assert.equal((await product.pluginInstallation(name)).version, '0.8.0');
    await run('scope', 'Check version and uninstall access.', 'Version compared, uninstall restricted.');
    assert.equal(queries.length, 0);
    const checked = await run('lookup', 'What version is the fixture package?', 'Installed fixture-package 0.8.0.');
    assert.equal(calls[0], 'subagent');
    assert.equal(calls.filter(call => call === 'list_installed_plugins').length, 1);
    assert.ok(!calls.includes('tasks'));
    assert.equal(checked.entries.filter(entry => entry.role === 'assistant' && entry.content === 'Installed fixture-package 0.8.0.').length, 1);
    assert.equal(stages.at(-1).messages.filter(message => message.name === 'background_task_result').length, 1);
    snapshots.length = 0;
    await run('update', 'Update the fixture package.', 'updated');
    assert.deepEqual(snapshots, ['runtime.prepare_plugin_update', 'runtime.apply_mcp_snapshot']);
    assert.equal((await product.pluginInstallation(name)).version, '0.9.0');
    await run('remove', 'Uninstall the fixture package.', 'uninstalled');
    assert.equal(await product.pluginInstallation(name), undefined);
    mode = 'desktop-install'; stages.length = 0; queries.length = 0; calls.length = 0;
    const directInstall = await runtime.runSessionTurn({ protocol: 'bush.session_turn_request.v1', requestId: mode, sessionId: mode,
      turnId: mode, model: 'scripted', prefixMessages: [], permissionMode: 'all_free', tools: registry.definitions(),
      inputMessages: [{ messageId: mode, message: { role: 'user', content: 'Install the local fixture.' } }],
      metadata: { desktopConversation: true, mcpToolDiscovery: true, mcpCatalogUpdates: 'additions',
        individuation: { habits: false, predictions: false } } });
    assert.equal(directInstall.payload.status, 'completed', JSON.stringify(directInstall.payload));
    assert.deepEqual(calls, ['search_plugins', 'get_tool_schema', 'call_tool', 'Direct installation complete.']);
    for (const request of stages.slice(1)) assert.deepEqual(request.tools, stages[0].tools);
    assert.equal((await product.pluginInstallation(name)).version, '0.8.0');
    await run('appearance', 'Adjust only the sidebar tint to 30%.', 'Sidebar tint set to 30%.');
    assert.equal(appearanceApprovals, 1);
    assert.deepEqual(appearanceRequests, [null, { sidebarOpacity: 30 }]);
    await run('widget', 'Create the fixture Home component.', 'Saved fixture-widget.');
    assert.equal(widgetApprovals, 1);
    assert.equal(home.snapshot().items[0].html, '<p>ready</p>');
    for (const phase of ['desktop-widget', 'desktop-deny']) {
      mode = phase; taskId = undefined; stages.length = 0; queries.length = 0; calls.length = 0;
      const terminal = await runtime.runSessionTurn({ protocol: 'bush.session_turn_request.v1', requestId: phase, sessionId: phase, turnId: phase,
        model: 'scripted', prefixMessages: [], inputMessages: [{ messageId: phase, message: { role: 'user', content: 'Change the isolated fixture widget.' } }],
        tools: registry.definitions(), permissionMode: 'ask_for_approval', metadata: { desktopConversation: true, subagentPermissionRouting: 'parent',
          individuation: { habits: false, predictions: false } } }, { signal: AbortSignal.timeout(6_000) });
      assert.equal(terminal.payload.status, 'completed', JSON.stringify(terminal.payload));
      assert.equal(stages.length, 5, 'dispatch, wait for approval, parent decision, wait for result, and final reply');
      assert.deepEqual(calls.filter(name => name === 'subagent' || name === 'wait'), ['subagent', 'wait', 'subagent', 'wait']);
      assert.equal(home.snapshot().items.some(item => item.id === `fixture-${phase}`), phase === 'desktop-widget');
    }
    const provided = await run('runtime', 'Prepare a managed Node interpreter for the task.', 'Managed Node is ready.');
    assert.equal(calls[0], 'subagent');
    assert.equal(calls.filter(call => call === 'call_tool').length, 1);
    assert.equal(queries.length, 3);
    assert.equal(provided.entries.filter(entry => entry.role === 'assistant' && entry.content === 'Managed Node is ready.').length, 1);
    assert.equal(stages.at(-1).messages.filter(message => message.name === 'background_task_result' &&
      JSON.parse(message.content).taskId === taskId).length, 1);
  } catch (error) {
    t.diagnostic(JSON.stringify({ mode, calls }));
    throw error;
  } finally {
    desktopCompletion?.resolve();
    await runtime?.sendCommand({ kind: 'runtime.shutdown', payload: {} });
    await manager.close();
    await endpoint?.close();
    await product.stopMaintenance();
    home.close();
    assert.ok(root.startsWith(parent + sep));
    await rm(root, { recursive: true, force: true });
  }
});

test('local plugin identity comes from one validated package, with no implicit replacement or marketplace fallback', async t => {
  const root = await mkdtemp(resolve('tmp', 'local-path-install-'));
  const dir = join(root, '目录 with spaces'), manifest = join(dir, '.codex-plugin', 'plugin.json');
  const id = 'plugin.by-manifest', archive = join(root, 'different-name.zip');
  const makeZip = (name, version) => new JSZip().file('wrapper/.codex-plugin/plugin.json',
    JSON.stringify({ name, version })).generateAsync({ type: 'nodebuffer' });
  const pkg = path => ({ source: { kind: 'local', path } });
  let probes = 0, markets = 0;
  const host = new ElectronProductHostController({
    dataRoot: join(root, 'product'), runtimeStateRoot: join(root, 'state'), userPluginRoot: join(root, 'installed'),
    bundledSkillRoot: join(root, 'skills'), userSkillRoot: join(root, 'personal'), bundledPluginRoot: join(root, 'bundled'),
    runtimeBridge: {
      command: async ({ operationId, command }) => {
        if (command.kind === 'runtime.apply_mcp_snapshot') probes++;
        return { protocol: 'bush.runtime_ipc.v1', type: 'command_response', operationId, ok: true,
          result: { protocol: 'bush.mcp_snapshot_result.v1', snapshotId: 'fixture', revision: 1, applicationState: 'applied', servers: [] } };
      }, cancelOperation: async () => {},
    },
  });
  const endpoint = await startProductMcpManagement(() => host, undefined, undefined,
    { host: () => host, marketplace: () => { markets++; throw Error('Unexpected marketplace call'); } });
  const client = new Client({ name: 'path-only', version: '1' });
  t.after(async () => {
    await client.close(); await endpoint.close(); await host.stopMaintenance();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  await client.connect(new StreamableHTTPClientTransport(new URL(endpoint.url),
    { requestInit: { headers: { Authorization: `Bearer ${endpoint.token}` } } }));
  const call = (args, name = 'install_plugin') => client.callTool({ name, arguments: args });
  const success = result => {
    assert.notEqual(result.isError, true, result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
  await mkdir(dirname(manifest), { recursive: true });
  await writeFile(manifest, JSON.stringify({ name: id, version: '1.0.0' }));
  await writeFile(archive, await makeZip(id, '2.0.0'));
  for (const input of [
    pkg('relative.zip'), { ...pkg(dir), plugin_id: 'other' }, { ...pkg(archive), plugin_id: 'other' },
    { source: { kind: 'marketplace', source_id: 'no-id' } }, { ...pkg(dir), extra: 'ignore' },
  ]) assert.equal((await call(input)).isError, true);
  assert.equal(markets, 0);
  assert.equal(probes, 0);
  assert.equal(await host.pluginInstallation(id), undefined);
  const pair = (await Promise.all([call(pkg(dir)), call(pkg(dir))])).map(success);
  assert.deepEqual(pair.map(row => row.status).sort(), ['already_installed', 'installed']);
  const first = pair.find(row => row.status === 'installed');
  assert.deepEqual([first.plugin_id, first.version, first.status], [id, '1.0.0', 'installed']);
  assert.equal((await call({ ...pkg(archive), plugin_id: 'other' })).isError, true);
  const retained = success(await call(pkg(archive)));
  assert.deepEqual([retained.status, retained.version, retained.candidate_version], ['already_installed', '1.0.0', '2.0.0']);
  const inspected = success(await call(pkg(archive), 'inspect_plugin'));
  assert.deepEqual(inspected, { plugin_id: id, installed_version: '1.0.0', candidate_version: '2.0.0' });
  const update = { installed_version: '1.0.0', candidate_version: '2.0.0' };
  assert.equal((await call({ ...pkg(archive), update: { ...update, installed_version: 'stale' } })).isError, true);
  assert.equal((await call({ ...pkg(archive), update: { ...update, candidate_version: 'stale' } })).isError, true);
  assert.equal((await host.pluginInstallation(id)).version, '1.0.0');
  assert.equal(probes, 1, 'invalid or retained requests never reprobe');
  const installed = success(await call({ ...pkg(archive), update }));
  assert.deepEqual([installed.plugin_id, installed.version, installed.status], [id, '2.0.0', 'updated']);
  assert.equal((await call({ ...pkg(archive), update })).isError, true);
  // A mutable source cannot switch identity or version after inspection.
  for (const [name, version] of [['swapped', '1.0.0'], ['pinned', '3.0.0']]) {
    await writeFile(manifest, JSON.stringify({ name: 'pinned', version: '1.0.0' }));
    await host.withLocalPlugin(dir, async candidate => {
      await writeFile(manifest, JSON.stringify({ name, version }));
      await assert.rejects(candidate.install(host.pluginInstallOptions(candidate.id, new AbortController().signal)), /changed/);
    });
    assert.equal(await host.pluginInstallation(name), undefined);
  }
});

test('post-install discovery only probes eligible idle services and never reports a stale catalog as verified', async t => {
  const parent = resolve('tmp'); await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, 'product-post-install-'));
  const commands = [];
  const application = { protocol: 'bush.mcp_snapshot_result.v1', snapshotId: 'mock', revision: 1, applicationState: 'applied', servers: [] };
  const host = new ElectronProductHostController({
    dataRoot: join(root, 'product'), runtimeStateRoot: join(root, 'runtime'), bundledSkillRoot: join(root, 'skills'),
    userSkillRoot: join(root, 'user-skills'), bundledPluginRoot: join(root, 'plugins'), userPluginRoot: join(root, 'user-plugins'),
    runtimeBridge: {
      command: async ({operationId, command}) => {
        commands.push(command);
        throw Error('fixture: unavailable');
      },
      cancelOperation: async () => {},
    },
  });
  t.after(async () => { await host.stopMaintenance(); await rm(root, {recursive: true, force: true}); });
  host.refreshMcp = async () => application;
  const installed = {installed: true, enabled: true, plugin_id: 'fixture', mcp:
    ['idle','disabled','configuration_required','ready','auth_required','connecting','unavailable'].map(status => ({
      status, server_id: 'plugin_fixture_' + status, tool_count: status === 'ready' ? 5 : 0,
    }))};
  host.pluginInstallation = async () => installed;
  const result = await host.verifyPluginInstallation('fixture');
  assert.equal(result.installed, true);
  assert.equal(result.mcp[0].error_code, 'verification_failed');
  assert.deepEqual(result.mcp.slice(1), installed.mcp.slice(1));
  assert.deepEqual(commands, [{kind: 'runtime.mcp_reconnect', payload: {serverId: 'plugin_fixture_idle'}}]);
  for (const state of ['pending', 'failed']) {
    application.applicationState = state;
    const receipt = await host.verifyPluginInstallation('fixture');
    assert.equal(receipt.mcp[3].status, 'unverified');
    assert.equal(receipt.mcp[3].tool_count, 0);
  }
  application.applicationState = 'applied';
  installed.enabled = false;
  await host.verifyPluginInstallation('fixture');
  host.pluginInstallation = async () => { throw Error('unreadable'); };
  assert.equal((await host.verifyPluginInstallation('fixture')).verification, 'unverified');
  host.pluginInstallation = async () => undefined;
  assert.equal((await host.verifyPluginInstallation('fixture')).installed, false);
  assert.equal(commands.length, 1);
});

test('cancelled startup catalog refresh never submits late work and cancels an in-flight command', async () => {
  const parent = resolve('tmp'); await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, 'product-refresh-cancel-'));
  let release, rejectCommand, request, cancelled; let preparations = 0;
  let preparing = new Promise(resolve => { release = resolve; });
  const host = new ElectronProductHostController({
    dataRoot: join(root, 'product'), runtimeStateRoot: join(root, 'runtime'), bundledSkillRoot: join(root, 'skills'),
    userSkillRoot: join(root, 'user-skills'), bundledPluginRoot: join(root, 'plugins'), userPluginRoot: join(root, 'user-plugins'),
    prepareBundledMcp: async () => { preparations++; await preparing; },
    runtimeBridge: {
      command: input => { request = input; return new Promise((_resolve, reject) => { rejectCommand = reject; }); },
      cancelOperation: async input => { cancelled = input; rejectCommand(Error('cancelled pending refresh')); },
    },
  });
  try {
    await assert.rejects(host.refreshMcp(undefined, undefined, AbortSignal.abort()), { name: 'AbortError' });
    assert.equal(preparations, 0);
    const abort = new AbortController(), pending = host.refreshMcp(undefined, undefined, abort.signal);
    abort.abort(); release(); await assert.rejects(pending, { name: 'AbortError' });
    assert.equal(request, undefined, 'stopped initialization must not recreate a worker after its file preparation finishes');
    preparing = Promise.resolve(); const nextAbort = new AbortController();
    const inFlight = host.refreshMcp(undefined, undefined, nextAbort.signal);
    const rejected = assert.rejects(inFlight, /cancelled pending refresh/);
    for (let i = 0; i < 100 && !request; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(request); nextAbort.abort(); await rejected;
    assert.equal(cancelled.operationId, request.operationId);
  } finally { release(); await host.stopMaintenance(); assert.ok(root.startsWith(parent + sep)); await rm(root, { recursive: true, force: true }); }
});

test('compact MCP observations retain failures, pending state and unavailable-runtime distinctions', () => {
  const tools = Array.from({ length: 400 }, (_, i) => ({ remoteName: `tool_${i}`, runtimeName: `mcp__other__tool_${i}` }));
  const source = { configuration: { revision: 9, servers: [{ id: 'broken', enabled: true }, { id: 'disabled', enabled: false }] },
    runtime: { protocol: 'bush.mcp_snapshot_result.v1', snapshotId: 'fixture', revision: 12, configurationRevision: 8,
      applicationState: 'pending', applicationPhase: 'waiting_for_calls', pendingRevision: 13, pendingServerIds: ['broken'],
      servers: [{ id: 'other', health: 'ready', tools }, { id: 'broken', health: 'unavailable', lastError: 'ENOENT', updateState: 'failed', tools: [],
        lastFailure: { code: 'ENOENT', message: 'Executable unavailable', occurredAt: '2026-10-14T07:29:00.000Z', details: { diagnostic: 'Full detail' } } }] } };
  const original = JSON.stringify(source), summary = mcpManagementView(source);
  assert.ok(JSON.stringify(summary).length < original.length / 10, 'bulk tool names stay out of the default view');
  assert.equal(summary.runtime.servers[0].toolCount, 400);
  assert.equal(summary.runtime.servers[1].lastError, 'ENOENT');
  assert.equal(summary.runtime.servers[1].updateState, 'failed');
  assert.equal(summary.runtime.servers[1].lastFailure.details, undefined);
  assert.equal(summary.configuration.revision, 9); assert.equal(summary.runtime.configurationRevision, 8);
  assert.equal(summary.runtime.applicationPhase, 'waiting_for_calls');
  assert.deepEqual(summary.runtime.pendingServerIds, ['broken']);
  const detail = mcpManagementView(source, { serverId: 'broken', detail: true });
  assert.equal(detail.matched, true); assert.equal(detail.runtime.servers.length, 1);
  assert.deepEqual(detail.runtime.servers[0], source.runtime.servers[1]);
  const disabled = mcpManagementView(source, { serverId: 'disabled' });
  assert.equal(disabled.matched, true); assert.equal(disabled.configuration.servers[0].enabled, false);
  assert.deepEqual(disabled.runtime.servers, []);
  const offline = mcpManagementView({ configuration: source.configuration, runtime: null, runtimeError: 'Host unavailable' }, { serverId: 'broken' });
  assert.equal(offline.matched, true); assert.equal(offline.runtime, null); assert.equal(offline.runtimeError, 'Host unavailable');
  assert.equal(JSON.stringify(source), original, 'presentation does not alter the host snapshot');
});

test('plugin observation summaries filter services and keep full editable settings behind detail', () => {
  const connections = ['a', 'b'].map(componentId => ({ pluginId: 'fixture', componentId, serverId: `plugin_fixture_${componentId}`,
    name: componentId, pluginEnabled: true, source: 'direct', availableSources: ['direct'],
    settings: { tools: { run: { approval_mode: 'prompt' } } }, effective: { transport: 'stdio' } }));
  const source = { configurationRevision: 14, connections,
    runtime: { revision: 18, applicationState: 'applied', servers: connections.map(c => ({ id: c.serverId, health: 'ready', tools: [] })) } };
  const options = { serverId: 'plugin_fixture_b' }, summary = mcpManagementView(source, options);
  assert.equal(summary.configurationRevision, 14); assert.equal(summary.matched, true);
  assert.deepEqual(summary.connections.map(c => c.componentId), ['b']);
  assert.deepEqual(summary.runtime.servers.map(s => s.id), ['plugin_fixture_b']);
  assert.equal(summary.connections[0].settings, undefined);
  assert.deepEqual(mcpManagementView(source, { ...options, detail: true }).connections, [connections[1]]);
  const missing = mcpManagementView(source, { serverId: 'missing' });
  assert.equal(missing.matched, false); assert.deepEqual(missing.connections, []); assert.deepEqual(missing.runtime.servers, []);
});

test('MCP management uses the Product Host store and real Runtime MCP discovery', { timeout: 30_000 }, async (t) => {
  const parent = resolve('tmp');
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, 'product-mcp-management-'));
  const registry = new ToolRegistry();
  let idle = true;
  let runtimeUnavailable = false;
  let revision = 0;
  let lastContent = '';
  let activeSnapshot;
  const manager = new McpClientManager({ registry, canApply: () => idle });
  let host;
  const home = homeLibrary.openLibrary(root);
  const runtimes = join(root, 'runtimes');
  const endpoint = await startProductMcpManagement(() => host, () => home, undefined, undefined, undefined, {
    list: () => managePluginRuntime('list', undefined, undefined, runtimes),
    ensure: (kind, version, signal) => ensurePluginRuntime(kind, version, runtimes, () => assert.fail('Expected offline reuse'), signal),
  });
  const managementServer = productManagementServer(endpoint.url, endpoint.token);
  const bridge = {
    async command(request) {
      if (runtimeUnavailable) throw new Error('fixture runtime unavailable');
      let result;
      switch (request.command.kind) {
        case 'runtime.apply_mcp_snapshot': {
          const source = request.command.payload;
          const servers = [managementServer, ...source.servers];
          const content = JSON.stringify(servers);
          if (content !== lastContent) { revision++; lastContent = content; }
          activeSnapshot = { ...source, revision, servers };
          result = await manager.apply(activeSnapshot);
          break;
        }
        case 'runtime.get_mcp_snapshot': result = manager.snapshot() ?? null; break;
        case 'runtime.mcp_reconnect': {
          const id = request.command.payload.serverId;
          if (!activeSnapshot?.servers.some(server => server.id === id)) throw new Error('This MCP service is not enabled.');
          activeSnapshot = { ...activeSnapshot, revision: ++revision };
          result = manager.submit(activeSnapshot, [id]);
          break;
        }
        default: throw new Error(`Unexpected Runtime command: ${request.command.kind}`);
      }
      return { protocol: 'bush.runtime_ipc.v1', type: 'command_response', operationId: request.operationId, ok: true, result };
    },
    cancelOperation: async () => {},
  };
  host = new ElectronProductHostController({
    dataRoot: join(root, 'product-host'), runtimeStateRoot: join(root, 'runtime-state'),
    bundledSkillRoot: join(root, 'skills'), userSkillRoot: join(root, 'user-skills'),
    bundledPluginRoot: join(root, 'plugins'), userPluginRoot: join(root, 'user-plugins'),
    runtimeBridge: bridge,
  });
  const client = new Client({ name: 'management-test', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(endpoint.url), {
    requestInit: { headers: { Authorization: `Bearer ${endpoint.token}` } },
  });
  const configPath = join(root, 'product-host', 'config', 'mcp-servers.json');
  const readConfig = () => new ProductMcpConfigStore(configPath).read();
  const invoke = async (name, args = {}) => {
    const result = await client.callTool({ name, arguments: args });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    return JSON.parse(result.content[0].text);
  };
  const until = async (predicate) => {
    const deadline = Date.now() + 5_000;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error('MCP state did not settle');
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  };
  try {
    await t.test('endpoint rejects unauthenticated and browser-origin requests', async () => {
      assert.equal((await fetch(endpoint.url)).status, 403);
      assert.equal((await fetch(endpoint.url, { headers: { Authorization: `Bearer ${endpoint.token}`, Origin: 'https://example.invalid' } })).status, 403);
    });
    await host.refreshMcp();
    await client.connect(transport);
    await t.test('management is discovered through the ordinary Runtime MCP registry', async () => {
      const tools = await client.listTools();
      assert.deepEqual(tools.tools.map(t => t.name).sort(), ['configure_mcp_server', 'configure_plugin_connection', 'edit_home_component',
        'ensure_managed_runtime', 'list_managed_runtimes', 'list_mcp_servers', 'list_plugin_connections', 'read_home_component',
        'reconnect_mcp_server', 'remove_mcp_server', 'request_plugin_credentials']);
      for (const tool of tools.tools) assert.ok(registry.resolve(`mcp__cardbush_management__${tool.name}`));
      const description = name => tools.tools.find(tool => tool.name === name).description;
      assert.match(description('list_managed_runtimes'), /Excludes plugin-private packages/);
      assert.match(description('list_mcp_servers'), /cannot verify a business operation or reveal the running process environment/);
      assert.match(description('list_plugin_connections'), /saved plugin connection settings.*cannot show effective process environment values or credentials/);
      const status = await invoke('list_mcp_servers');
      assert.equal(status.runtime.applicationState, 'applied');
      assert.deepEqual(status.configuration.servers, []);
    });
    await t.test('managed runtime observation and provisioning follow the existing MCP admission rules', async () => {
      const listing = registry.resolve('mcp__cardbush_management__list_managed_runtimes');
      const ensure = registry.resolve('mcp__cardbush_management__ensure_managed_runtime');
      assert.equal(listing.visibleToChild, true);
      assert.equal(ensure.visibleToChild, true);
      assert.equal((await listing.authorize({})).kind, 'allow');
      assert.equal((await ensure.authorize({})).kind, 'ask');
      assert.deepEqual(await invoke('list_managed_runtimes'), [{ kind: 'node', versions: [] }, { kind: 'python', versions: [] }]);
      for (const args of [{ kind: 'ffmpeg' }, { kind: 'node', version: '../other' }, { kind: 'node', url: 'https://example.invalid' }]) {
        await assert.rejects(invoke('ensure_managed_runtime', args), /Input validation|isError/i);
      }
      const version = process.versions.node;
      const executable = await seedManagedNode(runtimes);
      const receipt = await invoke('ensure_managed_runtime', { kind: 'node', version });
      assert.deepEqual([receipt.status, receipt.action, receipt.executable, receipt.active], ['ready', 'reused', executable, true]);
      assert.deepEqual(await invoke('list_managed_runtimes'), [{ kind: 'node', versions: [version], active: version }, { kind: 'python', versions: [] }]);
    });
    await t.test('installed widget edits activate website declarations while keeping JSON and action grants separate', async () => {
      const origin = 'https://scores.example.org';
      const start = await invoke('read_home_component');
      const first = await invoke('edit_home_component', {mode:'create',id:'scores',title:'Scores',html:'one one two',home:true,width:12,height:680,
        networkDomains:[origin],embedDomains:['https://player.example.org'],resourceDomains:['https://graphics.example.org'],expectedRevision:start.revision});
      assert.deepEqual(first.approvedNetworkOrigins,[]);
      assert.deepEqual(first.embedDomains,['https://player.example.org']); assert.deepEqual(first.approvedEmbedOrigins,first.embedDomains);
      assert.deepEqual(first.resourceDomains,['https://graphics.example.org']);
      const other = await invoke('edit_home_component',{mode:'create',id:'other',title:'Other',html:'isolated'+' '.repeat(300000),expectedRevision:first.revision});
      assert.ok(other.bytes>256*1024,'the actual tool accepts frontend bundles larger than the former limit');
      const read = await invoke('read_home_component',{id:'scores',find:'two',limit:2});
      assert.equal(read.source,'tw'); assert.equal(read.nextOffset,10);
      const patch = {mode:'update',id:'scores',expectedRevision:other.revision};
      const denied = async (args,reason) => {const r = await client.callTool({name:'edit_home_component',arguments:args});
        assert.equal(r.isError,true); assert.match(r.content[0].text,reason);};
      await denied({...patch,replacements:[{before:'two',after:'three'},{before:'one',after:'zero'}]},/PATCH_CONTEXT_NOT_UNIQUE/);
      assert.equal(home.snapshot().items[0].html,'one one two');
      await denied({...patch,networkDomains:['https://127.0.0.1']},/INVALID_COMPONENT_ORIGIN/);
      await denied({...patch,embedDomains:['https://*.example.org']},/INVALID_COMPONENT_ORIGIN/);
      await denied({...patch,resourceDomains:['https://*.example.org']},/INVALID_COMPONENT_ORIGIN/);
      const before=home.snapshot();
      const approved=home.save([{...before.items[0],approvedNetworkOrigins:[origin],approvedEmbedOrigins:first.embedDomains,allowActions:true},before.items[1]],before.revision);
      await denied({...patch,title:'stale'},/REVISION_CONFLICT/);
      const renamed=await invoke('edit_home_component',{...patch,title:'Live scores',expectedRevision:approved.revision});
      assert.deepEqual(renamed.approvedNetworkOrigins,[origin]); assert.equal(renamed.allowActions,true);
      assert.deepEqual(renamed.approvedEmbedOrigins,first.embedDomains);
      const changed=await invoke('edit_home_component',{...patch,replacements:[{before:'two',after:'three'}],expectedRevision:renamed.revision});
      assert.deepEqual(changed.approvedNetworkOrigins,[]); assert.equal(changed.allowActions,false);
      assert.deepEqual(changed.approvedEmbedOrigins,first.embedDomains);
      assert.deepEqual(changed.resourceDomains,first.resourceDomains,'code edits retain declared frontend assets');
      assert.deepEqual([changed.home,changed.width,changed.height,changed.title],[true,12,680,'Live scores']);
      const final=home.snapshot(); assert.equal(final.items[0].html,'one one three'); assert.deepEqual(final.items[1],before.items[1]);
    });
    const fixture = join(root, 'fixture.mjs');
    await writeFile(fixture, `
      import { McpServer } from '@modelcontextprotocol/server';
      import { serveStdio } from '@modelcontextprotocol/server/stdio';
      await serveStdio(() => {
        const server = new McpServer({ name: 'fixture', version: '1.0.0' });
        server.registerTool('echo', { inputSchema: {}, description: 'Read fixture process identity' }, async () => ({
          content: [{ type: 'text', text: JSON.stringify({ value: process.env.FIXTURE_VALUE, pid: process.pid }) }],
        }));
        return server;
      });
    `);
    const server = { id: 'fixture', transport: 'stdio', command: process.execPath, args: [fixture], env: { FIXTURE_VALUE: 'one', API_TOKEN: 'fixture-private-value' } };
    let firstPid;
    const echo = async () => {
      const registration = registry.resolve('mcp__fixture__echo');
      assert.ok(registration);
      const result = await registration.execute({
        requestId: 'test', sessionId: 'test', turnId: 'test', input: {}, capabilityIds: [],
        toolCall: { id: 'test', name: 'mcp__fixture__echo' },
      });
      return JSON.parse(result.content[0].text);
    };
    await t.test('configure persists, connects, discovers and executes the actual server', async () => {
      const result = await invoke('configure_mcp_server', server);
      assert.equal(result.saved, true);
      assert.equal(result.runtime.applicationState, 'applied');
      assert.equal(result.runtime.servers.find(s => s.id === 'fixture').health, 'ready');
      assert.deepEqual(result.runtime.servers.find(s => s.id === 'fixture').tools.map(t => t.runtimeName), ['mcp__fixture__echo']);
      assert.equal((await readConfig()).servers[0].command, process.execPath);
      const execution = await echo();
      assert.equal(execution.value, 'one');
      firstPid = execution.pid;
      assert.ok(!JSON.stringify(result).includes('fixture-private-value'));
      assert.deepEqual(result.configuration.servers[0].environmentKeys, ['FIXTURE_VALUE', 'API_TOKEN']);
    });
    await t.test('observations default to counts and expand one service without changing native snapshots', async () => {
      const summary = await invoke('list_mcp_servers', { serverId: 'fixture' });
      assert.equal(summary.view, 'summary'); assert.equal(summary.matched, true);
      assert.deepEqual(summary.runtime.servers.map(s => s.id), ['fixture']);
      assert.deepEqual(summary.configuration.servers.map(s => s.id), ['fixture']);
      assert.equal(summary.runtime.servers[0].toolCount, 1);
      assert.equal(summary.runtime.servers[0].tools, undefined);
      assert.equal(summary.runtime.protocol, undefined, 'summary does not claim to be a native protocol snapshot');
      const detail = await invoke('list_mcp_servers', { serverId: 'fixture', detail: true });
      assert.equal(detail.view, 'detail');
      assert.deepEqual(detail.runtime.servers[0].tools.map(t => t.runtimeName), ['mcp__fixture__echo']);
      assert.ok((await host.listMcpServers()).runtime.servers[0].tools, 'UI and host reads keep full snapshots');
      const missing = await invoke('list_mcp_servers', { serverId: 'missing' });
      assert.equal(missing.matched, false); assert.deepEqual(missing.runtime.servers, []);
      assert.doesNotMatch(JSON.stringify(detail), /fixture-private-value/);
    });
    await t.test('active turn returns pending and preserves the old connection until idle', async () => {
      idle = false;
      const result = await invoke('configure_mcp_server', { id: 'fixture', env: { FIXTURE_VALUE: 'two' } });
      assert.equal(result.runtime.applicationState, 'pending');
      assert.equal((await echo()).pid, firstPid);
      assert.equal((await echo()).value, 'one');
      assert.equal((await readConfig()).servers[0].env.API_TOKEN, 'fixture-private-value');
      assert.ok(!(await readFile(configPath, 'utf8')).includes('fixture-private-value'), 'preserved credentials stay encrypted on disk');
      idle = true;
      await until(() => manager.snapshot()?.applicationState === 'applied');
      assert.equal((await echo()).value, 'two');
    });
    await t.test('bad configuration leaves the saved configuration untouched', async () => {
      const before = await readFile(configPath, 'utf8');
      for (const args of [{ id: 'invalid', transport: 'stdio', command: '' }, { id: 'cardbush_management', enabled: false }, { id: 'plugin_blender_main', enabled: true }]) {
        assert.equal((await client.callTool({ name: 'configure_mcp_server', arguments: args })).isError, true);
      }
      assert.equal(await readFile(configPath, 'utf8'), before);
    });
    await t.test('targeted reconnect waits for idle, refreshes the process and does not alter saved settings', async () => {
      const before = await readFile(configPath, 'utf8');
      const pid = (await echo()).pid;
      idle = false;
      const result = await invoke('reconnect_mcp_server', { id: 'fixture' });
      assert.equal(result.serverId, 'fixture');
      assert.equal(result.runtime.applicationState, 'pending');
      assert.equal((await echo()).pid, pid);
      assert.equal(await readFile(configPath, 'utf8'), before);
      idle = true;
      await until(() => manager.snapshot()?.applicationState === 'applied');
      assert.notEqual((await echo()).pid, pid);
      assert.equal((await echo()).value, 'two');
      // The management connection stayed alive throughout the targeted reconnect.
      assert.equal((await invoke('list_mcp_servers')).runtime.applicationState, 'applied');
    });
    await t.test('reconnect rejects built-in, unknown and cancelled targets without changing configuration', async () => {
      const before = await readFile(configPath, 'utf8');
      const pid = (await echo()).pid;
      for (const id of ['cardbush_management', 'cardbush_apps', 'chrome_devtools', 'missing']) {
        assert.equal((await client.callTool({ name: 'reconnect_mcp_server', arguments: { id } })).isError, true);
      }
      await assert.rejects(host.reconnectMcpServer('fixture', AbortSignal.abort()));
      assert.equal((await echo()).pid, pid);
      assert.equal(await readFile(configPath, 'utf8'), before);
    });
    await t.test('connection failure is reported per server while working tools stay available', async () => {
      const result = await invoke('configure_mcp_server', { id: 'broken', transport: 'stdio', command: join(root, 'missing-executable') });
      assert.equal(result.saved, true);
      assert.equal(result.runtime.applicationState, 'applied');
      const broken = result.runtime.servers.find(s => s.id === 'broken');
      assert.equal(broken.health, 'unavailable');
      assert.ok(broken.lastError);
      assert.deepEqual(broken.tools, []);
      assert.equal((await echo()).value, 'two');
      const repaired = await invoke('remove_mcp_server', { id: 'broken' });
      assert.equal(repaired.runtime.applicationState, 'applied');
    });
    await t.test('concurrent targeted updates preserve unrelated servers and credentials', async () => {
      const storeA = new ProductMcpConfigStore(configPath);
      const storeB = new ProductMcpConfigStore(configPath);
      const staleUiSnapshot = await storeA.read();
      await Promise.all(Array.from({ length: 8 }, (_, i) => (i % 2 ? storeA : storeB).updateServer(`extra_${i}`, current => mergeMcpServer(current, {
        id: `extra_${i}`, transport: 'stdio', command: process.execPath, enabled: false,
      }))));
      const config = await readConfig();
      assert.equal(config.servers.length, 9);
      assert.equal(config.servers.find(s => s.id === 'fixture').env.API_TOKEN, 'fixture-private-value');
      await assert.rejects(storeA.write({
        expectedRevision: staleUiSnapshot.revision, servers: staleUiSnapshot.servers,
      }), { code: 'mcp_configuration_conflict' }, 'a stale UI save cannot erase agent-added connections');
      await invoke('configure_mcp_server', { id: 'fixture', env: { API_TOKEN: null } });
      assert.equal((await readConfig()).servers.find(s => s.id === 'fixture').env.API_TOKEN, undefined);
    });
    await t.test('runtime read failure is returned separately from saved configuration', async () => {
      runtimeUnavailable = true;
      const result = await invoke('configure_mcp_server', { id: 'fixture', name: 'Updated name' });
      assert.equal(result.saved, true);
      assert.equal(result.runtime, null);
      assert.match(result.runtimeError, /fixture runtime unavailable/);
      assert.equal(result.configuration.servers.find(s => s.id === 'fixture').name, 'Updated name');
      runtimeUnavailable = false;
      await host.refreshMcp();
    });
    await t.test('cancelled mutation does not write; removal disconnects without deleting package files', async () => {
      const before = await readFile(configPath, 'utf8');
      await assert.rejects(host.configureMcpServer({ id: 'fixture', enabled: false }, AbortSignal.abort()));
      assert.equal(await readFile(configPath, 'utf8'), before);
      const removed = await invoke('remove_mcp_server', { id: 'fixture' });
      assert.equal(removed.runtime.applicationState, 'applied');
      assert.equal(registry.resolve('mcp__fixture__echo'), undefined);
      assert.ok((await readFile(fixture, 'utf8')).includes('serveStdio'));
      const config = await new ProductMcpConfigStore(configPath).read();
      assert.equal(config.servers.length, 8);
    });
  } finally {
    await client.close();
    await manager.close();
    await endpoint.close();
    home.close();
    assert.ok(root.startsWith(parent + sep));
    await rm(root, { recursive: true, force: true });
  }
});

test('the real management MCP scheduler admits independent approved installations concurrently', async t => {
  const registry = new ToolRegistry(), manager = new McpClientManager({ registry });
  const release = Promise.withResolvers(), entered = Promise.withResolvers();
  const approvals = [], executions = [];
  const host = {
    pluginInstallation: async () => undefined,
    pluginInstallOptions: (expectedId, signal) => ({ expectedId, signal }),
    withLocalPlugin: async (path, use) => {
      const id = path === resolve('tmp', 'one') ? 'one' : 'two';
      return use({ id, version: '1.0.0', install: async ({ trace }) => {
        trace.enter('staging');
        executions.push(id);
        if (id === 'one') { entered.resolve(); await release.promise; }
        trace.enter('publication');
        trace.committed();
        return { id };
      } });
    },
    verifyPluginInstallation: async plugin_id => ({ plugin_id, installed: true, mcp: [] }),
  };
  const endpoint = await startProductMcpManagement(() => host, undefined, undefined,
    { host: () => host, marketplace: () => assert.fail('local installation') });
  t.after(async () => { release.resolve(); await manager.close(); await endpoint.close(); });
  await manager.apply({ protocol: 'bush.mcp_snapshot.v2', snapshotId: 'parallel', revision: 1,
    servers: [productManagementServer(endpoint.url, endpoint.token)] });
  const name = 'mcp__cardbush_management__install_plugin';
  assert.equal(registry.isParallelSafe(name), true);
  const coordinator = new ToolExecutionCoordinator({ registry, permissions: { request: async permission => {
    approvals.push(permission.toolCallId);
    return { decision: 'allow_once', grantedCapabilityIds: permission.capabilityIds };
  } } });
  const request = { protocol: 'bush.model_request.v1', requestId: 'r', sessionId: 's', turnId: 't', model: 'fixture',
    permissionMode: 'ask_for_approval', tools: registry.definitions(), messages: [], metadata: { desktopConversation: true } };
  const install = (id, ordinal) => coordinator.execute({ protocol: 'bush.tool_call.v1', id, name,
    argumentsText: JSON.stringify({ source: { kind: 'local', path: resolve('tmp', id) } }) },
    { ...request, round: 1, ordinal }, AbortSignal.timeout(6000), { request, contextMessages: [] });
  const first = install('one', 0);
  try {
    await Promise.race([entered.promise, first]);
    const second = await install('two', 1);
    assert.equal(second.kind, 'returned', JSON.stringify(second.error));
    assert.equal(JSON.parse(second.result.content[0].text).plugin_id, 'two');
    assert.equal(JSON.parse(second.result.content[0].text).status, 'installed');
    assert.deepEqual(executions, ['one', 'two']);
    assert.deepEqual(approvals, ['one', 'two']);
  } finally { release.resolve(); }
  const done = await first;
  assert.equal(done.kind, 'returned');
  assert.equal(JSON.parse(done.result.content[0].text).plugin_id, 'one');
});

test('desktop installer budgets cover mixed projects and retain private diagnostic metadata on real MCP calls', async t => {
  const { returnedToolError } = await import('@cardbush/bush-protocol');
  const registry = new ToolRegistry(), manager = new McpClientManager({ registry });
  let mode = 'success', calls = 0;
  const host = {
    pluginInstallation: async () => undefined,
    pluginInstallOptions: (expectedId, signal) => ({ expectedId, signal }),
    withLocalPlugin: async (_path, use) => use({ id: 'fixture', version: '1.0.0', install: async ({ trace }) => {
      calls++;
      trace.enter('staging');
      trace.enter('python_prepare');
      if (mode === 'failure') {
        const detail = { stage: 'dependencies', phase: 'python_prepare', code: 'dependency_prepare_timeout',
          diagnostic: 'Preparation timed out.' };
        throw Object.assign(Error(detail.diagnostic), { detail });
      }
      trace.enter('publication');
      trace.committed();
    } }),
    verifyPluginInstallation: async () => ({ installed: true, mcp: [mode === 'timeout'
      ? { status: 'unverified', error_code: 'verification_timeout' }
      : { status: 'ready', tool_count: 1 }] }),
  };
  const endpoint = await startProductMcpManagement(() => host, undefined, undefined,
    { host: () => host, marketplace: () => assert.fail('local installation') });
  t.after(async () => { await manager.close(); await endpoint.close(); });
  const server = productManagementServer(endpoint.url, endpoint.token);
  const policy = server.toolPolicies.install_plugin;
  assert.equal(server.toolTimeoutMs, 300_000);
  assert.equal(policy.toolTimeoutMs, installToolTimeoutMs);
  assert.ok(policy.toolTimeoutMs > installBudget.acquisition + installBudget.pythonPrepare
    + 2 * installBudget.dependencyInstall + installBudget.verification);
  assert.deepEqual({ ...policy, toolTimeoutMs: undefined }, { ...server.defaultToolPolicy, parallelSafe: true, toolTimeoutMs: undefined });
  assert.ok(Object.entries(server.toolPolicies).every(([name, entry]) => name === 'install_plugin' || entry.toolTimeoutMs === undefined));
  await manager.apply({ protocol: 'bush.mcp_snapshot.v2', snapshotId: 'install-test', revision: 1, servers: [server] });
  const name = 'mcp__cardbush_management__install_plugin';
  const reg = registry.resolve(name);
  const input = { plugin_id: 'fixture', source: { kind: 'local', path: resolve('tmp') } };
  assert.equal((await reg.authorize(input)).kind, 'ask');
  const invoke = async scenario => {
    mode = scenario;
    const native = await reg.execute({ requestId: scenario, sessionId: 's', turnId: 't',
      input, capabilityIds: [], toolCall: { id: scenario, name } });
    const journal = native._meta['cardbush/installation'];
    assert.ok(journal.phases.every(item => item.elapsed_ms >= 0));
    assert.doesNotMatch(reg.renderModelResult(native), /cardbush\/installation|elapsed_ms/);
    assert.doesNotMatch(JSON.stringify(journal), /fixture|Bearer|tmp/);
    return { native, journal };
  };
  const done = await invoke('success');
  assert.equal(done.journal.outcome, 'completed');
  assert.equal(done.journal.published, true);
  const failed = await invoke('failure');
  assert.equal(failed.journal.cancellation_source, 'process_deadline');
  assert.equal(failed.journal.published, false);
  const error = returnedToolError(name, failed.native, true);
  assert.equal(error.code, 'dependency_prepare_timeout');
  assert.equal(error.details.phase, 'python_prepare');
  assert.equal(error.details.stage, 'dependencies');
  const probe = await invoke('timeout');
  assert.equal(probe.journal.published, true);
  assert.equal(probe.journal.outcome, 'unverified');
  assert.equal(probe.journal.cancellation_source, 'verification_deadline');
  assert.equal(JSON.parse(probe.native.content[0].text).installed, true);
  assert.equal(calls, 3);
});

test('directory readers join startup; edits during discovery get one fresh pass even at the same revision', async () => {
  const traces = [], scans = [], queue = new McpCatalogRefresh(trace => traces.push(trace));
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let content = 'old';
  const submit = async () => {
    const value = content;
    scans.push(value);
    await gate;
    return value;
  };
  const startup = queue.request('startup', undefined, submit);
  const read = queue.request('directory', undefined, submit);
  await delay(0);
  const changes = [];
  for (let i = 1; i <= 30; i++) {
    content = 'version-' + i;
    changes.push(queue.request('watch', undefined, submit));
    await Promise.resolve();
  }
  const last = queue.request('directory', undefined, submit);
  assert.deepEqual(scans, ['old']);
  release();
  assert.deepEqual(await Promise.all([startup, read]), ['old', 'old']);
  assert.ok((await Promise.all([...changes, last])).every(value => value === 'version-30'));
  assert.deepEqual(scans, ['old', 'version-30']);
  assert.deepEqual(traces.map(item => item.sources), [['startup', 'directory'], ['watch', 'directory']]);
  assert.ok(traces.every(entry => entry.queueMs >= 0 && entry.elapsedMs >= 0 && entry.outcome === 'submitted'));
  assert.doesNotMatch(JSON.stringify(traces), /version-30/);
  content = 'newer';
  assert.equal(await queue.request('directory', undefined, submit), content);
});

test('shared refresh cancellation affects only its caller and retirement prevents late submissions', async () => {
  const queue = new McpCatalogRefresh();
  let release, shared;
  const gate = new Promise(resolve => { release = resolve; });
  const abort = new AbortController();
  const first = queue.request('startup', abort.signal, async signal => { shared = signal; await gate; });
  const peer = queue.request('directory', undefined, () => assert.fail('duplicate shared scan'));
  await delay(0);
  abort.abort();
  await assert.rejects(first, { name: 'AbortError' });
  assert.equal(shared.aborted, false);
  const cancelChange = new AbortController();
  const cancelled = queue.request('watch', cancelChange.signal, () => assert.fail('cancelled edit'));
  cancelChange.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  const late = queue.request('watch', undefined, () => assert.fail('retired watcher'));
  queue.close();
  assert.equal(shared.aborted, true);
  release();
  for (const pending of [peer, late, queue.request('directory', undefined, () => assert.fail('retired host'))]) {
    await assert.rejects(pending, { name: 'AbortError' });
  }
});

test('writes, worker recovery and lifecycle commands do not join an obsolete observation', async () => {
  const queue = new McpCatalogRefresh();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const initial = queue.request('directory', undefined, async () => { await gate; throw Error('old worker'); });
  await delay(0);
  for (const source of ['update', 'uninstall', 'explicit']) {
    assert.equal(await queue.request(source, undefined, async () => source), source);
  }
  assert.equal(await queue.request('directory', undefined, async () => 'new worker'), 'new worker');
  release();
  await assert.rejects(initial, /old worker/);
  assert.equal(await queue.request('watch', undefined, async () => 'newer'), 'newer');
});
