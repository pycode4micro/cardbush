import { tmpdir } from 'node:os';
import { productManagementServer } from './productManagementServer.mjs';
import { RealtimeVoiceHistory } from './realtimeVoiceHistory.js';
import { readVisualThemeContext } from './visualThemeContext.js';
import { readAgentDesktopBridge, agentDesktopBridgeTransport, syncAgentDesktopBridgePolicy } from './agentDesktopBridge.mjs';
import { z } from 'zod';
import { parentPort as nodeParentPort } from 'node:worker_threads';
import type { Serializable } from 'node:child_process';
import {
  BUSH_RUNTIME_ERROR_PROTOCOL,
  BUSH_RUNTIME_IPC_PROTOCOL,
  APPLY_RUNTIME_MCP_SNAPSHOT_COMMAND,
  GET_RUNTIME_MCP_SNAPSHOT_COMMAND,
  GET_RUNTIME_CAPABILITIES_COMMAND,
  GET_RUNTIME_TOOL_CATALOG_COMMAND,
  GET_RUNTIME_TOOL_CATALOG_DETAILS_COMMAND,
  SHUTDOWN_RUNTIME_COMMAND,
  REMOVE_RUNTIME_PROVIDER_BINDING_COMMAND,
  UPSERT_RUNTIME_PROVIDER_BINDING_COMMAND,
  createProtocolVersionMismatchError,
  createTurnTimeContext,
  decodeRuntimeIpcInboundMessage,
  extractRuntimeIpcProtocol,
  runtimeProviderBindingConfigSchema,
  runtimeProviderBindingIdentitySchema,
  runtimeIpcOutboundMessageSchema,
  mcpSnapshotSchema, mcpServerSnapshotSchema,
  pluginProxyEnvironment, type McpDiscoveryIssue, type McpServerSnapshot, type NetworkProxySettings,
  type RuntimeIpcOutboundMessage,
  type RuntimePermissionAnswer,
  type RuntimeProtocolError,
  AUTOMATION_COMMAND, runtimeSessionTurnRequestSchema, type RuntimeProviderBindingRef,
} from '@cardbush/bush-protocol';
import {
  FileRuntimeCheckpointStore,
  FileRuntimeEventPersistence,
  FileCoordinationPersistence,
  FileSessionEventPersistence,
  FileSubagentTaskPersistence,
  FileToolExecutionPersistence,
  InMemoryRuntimeEventLog,
  InMemoryRuntimeHost,
  RuntimeShutdown,
  CoordinationStore,
  SessionStore,
  registerSkillTools,
  SubagentTaskStore,
  ToolExecutionStore,
  ToolRegistry,
  type ModelProvider,
  type SubagentPermissionPolicy,
  AutomationScheduler,
} from '@cardbush/bush-runtime';
import { McpClientManager, McpOAuthCoordinator, mcpDiscoveryError, mcpDiscoveryIssue, mcpSubscriptionFingerprint, type CredentialState } from '@cardbush/bush-mcp-client';
import { MissingPluginEnvironmentError } from './pluginEnvironment.js';
import { RuntimePluginState } from './runtimePluginState.mjs';
import { ProxyFetchPool } from './proxyFetch.mjs';
import { openPluginAgentMcp } from './pluginAgentMcp.mjs';
import { McpHostBridge, isMcpHostMessage } from './mcpHostBridge.js';
import { runtimeCommandSandbox } from './runtimeCommandSandbox.mjs';
import { registerDesktopBrowserTools } from './desktopBrowserTools.mjs';
import { registerAgentDesktopTools } from './agentDesktopTools.mjs';
import {
  decodeProductSubagentConfig,
  defaultProductSubagentConfig,
  readCardbushSearchResultLimit,
} from '@cardbush/product-host';
import type { ModelProviderRegistry } from '@cardbush/bush-provider-openai';
import {
  loadEnabledProductPluginSkillRoots,
  loadEnabledProductPluginMcpServers,
  loadEnabledProductPluginExtensions,
  loadEnabledProductRuntimeExtensions,
  type PluginRoot, type DeferredPluginServer,
} from './productPlugins.js';
import { loadPluginSearchPackages } from './pluginSearchPackages.mjs';
import { dirname, isAbsolute, join } from 'node:path';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { configureProcessResourceClient, type ProcessResourceGrant } from '@cardbush/bush-runtime/processes';
import { UsageLedger } from './usageLedger.js';
import { ModelNetwork } from './modelNetwork.mjs';
import { bindDesktopModelProvider } from './modelProviderBinding.mjs';

// Both hosts run the exact same Runtime. Only the private message envelope differs.
const parentPort = process.parentPort ?? (nodeParentPort ? {
  postMessage: (message: unknown) => nodeParentPort!.postMessage(message),
  on: (_event: 'message', listener: (event: { data: unknown }) => void) =>
    nodeParentPort!.on('message', data => listener({ data })),
} : process.send ? {
  postMessage: (message: unknown) => process.send!(message as Serializable),
  on: (_event: 'message', listener: (event: { data: unknown }) => void) =>
    process.on('message', data => listener({ data })),
} : undefined);
if (!parentPort) {
  throw new Error('The Runtime Host requires a desktop or service message port.');
}
// A forked Runtime has the same lifetime as its owning host, including crashes.
if (process.send && !process.parentPort && !nodeParentPort) process.once('disconnect', () => process.exit(0));

const shutdown = new RuntimeShutdown<{ accepted: true; drained: boolean }>();
const operations = new Map<string, AbortController>();
const mcpHost = new McpHostBridge(message => parentPort.postMessage(message));
// Older desktop controllers expect their first non-bridge message to be a Runtime frame.
if (process.env.CARDBUSH_RUNTIME_STARTUP_PROGRESS === '1') process.parentPort?.postMessage({ type: 'runtime_modules_loaded' });
if (process.env.CARDBUSH_RESOURCE_COORDINATION === 'desktop') {
  configureProcessResourceClient({
    async acquire(lifetime, signal, replace) {
      const id = randomUUID();
      const release = () => { void mcpHost.request('resources.release', { id }).catch(() => undefined); };
      try {
        const grant = await mcpHost.request<ProcessResourceGrant>('resources.acquire', { id, lifetime, replace }, signal);
        signal?.throwIfAborted();
        let released = false;
        return { ...grant, trackProcess: async pid => { if (!released) await mcpHost.request('resources.track', { id, pid }); },
          markReady: async () => { if (!released) await mcpHost.request('resources.ready', { id }); },
          release: () => { if (!released) { released = true; release(); } } };
      } catch (error) { release(); throw error; }
    },
  });
}
const pluginFetches = new ProxyFetchPool();
const hostNetworkAvailable = process.env.CARDBUSH_MCP_DESKTOP_BRIDGE === '1' || Boolean(process.env.CARDBUSH_SERVICE_ID);
const modelNetwork = new ModelNetwork(async signal => {
  if (!hostNetworkAvailable) return { key: 'direct', fetch: globalThis.fetch };
  const config = await mcpHost.request<NetworkProxySettings>('network.configuration', { model: true }, signal);
  const endpoint = await mcpHost.request<string>('network.route', config, signal);
  return { key: JSON.stringify([config, endpoint]), fetch: pluginFetches.forEndpoint(endpoint) };
});
async function pluginNetwork(server: Pick<McpServerSnapshot, 'networkProxy' | 'pluginId'> & { id?: string }, signal?: AbortSignal) {
  let config = server.networkProxy;
  if (!config) {
    const all = await mcpHost.request<{ default: NetworkProxySettings; plugins: Record<string, NetworkProxySettings>; servers?: Record<string, NetworkProxySettings> }>('network.configuration', {}, signal);
    config = all.plugins[server.pluginId ?? ''] ?? all.servers?.[server.id ?? ''] ?? all.default;
  }
  const endpoint = await mcpHost.request<string>('network.route', config, signal);
  return { fetch: pluginFetches.forEndpoint(endpoint), env: pluginProxyEnvironment(endpoint) };
}
const mcpOAuth = new McpOAuthCoordinator({
  read: key => mcpHost.request<CredentialState | undefined>('credentials.read', { key }),
  write: (key, value) => mcpHost.request<void>('credentials.write', { key, value }),
}, url => mcpHost.request<void>('open-url', { url }), server => async (input, init) => (await pluginNetwork(server, init?.signal ?? undefined)).fetch(input, init));
const subscriptions = new Map<string, AbortController>();
let host: InMemoryRuntimeHost;
let providerRegistry: Promise<ModelProviderRegistry> | undefined;
let mcp: McpClientManager;
let mcpUpdate: Promise<unknown> = Promise.resolve();
let effectiveMcp: ReturnType<typeof mcpSnapshotSchema.parse> | undefined;
type McpNetwork = { default: NetworkProxySettings; plugins: Record<string, NetworkProxySettings>; servers?: Record<string, NetworkProxySettings> };
let mcpNetwork: McpNetwork | undefined;
let sourceMcpRevision = 0;
let sourcePluginRevision: number | undefined;
let residentMode = process.env.CARDBUSH_ASSISTANT_BACKGROUND === '1';
const desktopAssistant = residentMode || (!process.env.CARDBUSH_SERVICE_ID && process.env.CARDBUSH_MCP_DESKTOP_BRIDGE === '1');
let initialMcpDirectory: Promise<unknown> | undefined;
const requestedPluginServers = new Set<string>();
let pluginServerDirectory = new Map<string, DeferredPluginServer>();

function withMcpNetwork(server: McpServerSnapshot, network?: McpNetwork): McpServerSnapshot {
  if (!network) return server;
  // Desktop-owned loopback MCP must not leave the host through a plugin proxy.
  const loopback = server.id === 'cardbush_management' ||
    server.id === 'cardbush_apps' && Boolean(process.env.CARDBUSH_SERVICE_ID) && server.transport.kind === 'streamable_http' ||
    server.id === 'browser_use' && server.transport.kind === 'streamable_http' && server.transport.url === process.env.CARDBUSH_BROWSER_USE_URL?.trim();
  return { ...server, networkProxy: loopback ? { mode: 'none', httpProxy: '', httpsProxy: '', noProxy: '' }
    : network.plugins[server.pluginId ?? ''] ?? network.servers?.[server.id] ?? network.default };
}

function publishedMcpCatalog() {
  const current = mcp.snapshot();
  if (!current) return null;
  const visible = new Set(current.servers.map(server => server.id));
  for (const [id, entry] of pluginServerDirectory) if (!visible.has(id)) {
    current.servers.push({ id, health: entry.environmentError ? 'configuration_required' : 'idle',
      ...(entry.environmentError ? { lastError: entry.environmentError.message } : {}), restartAttempts: 0, tools: [] });
  }
  return { ...current, configurationRevision: sourceMcpRevision, pluginConfigurationRevision: sourcePluginRevision };
}

async function ensureMcpDirectory(signal?: AbortSignal) {
  await mcpUpdate;
  signal?.throwIfAborted();
  if (!effectiveMcp && hostNetworkAvailable) {
    initialMcpDirectory ??= mcpHost.request('mcp.ensure-directory', {}).finally(() => { initialMcpDirectory = undefined; });
    await initialMcpDirectory;
    signal?.throwIfAborted();
  }
}

function environmentIssue(server: string, error: MissingPluginEnvironmentError): McpDiscoveryIssue {
  return { server, phase: 'configuration', code: error.code, nextAction: error.code === 'plugin_dependency_runtime_unavailable'
    ? 'repair_environment_then_reconnect' : 'configure_then_reconnect' };
}

async function preparePluginSearch(id?: string, signal?: AbortSignal, reconnect = false) {
  await ensureMcpDirectory(signal);
  if (id && pluginServerDirectory.has(id)) {
    if (!effectiveMcp?.servers.some(server => server.id === id)) {
      const start = mcpUpdate.then(async () => {
        const entry = pluginServerDirectory.get(id);
        if (!entry || !effectiveMcp || effectiveMcp.servers.some(server => server.id === id)) return;
        signal?.throwIfAborted();
        if (entry.environmentError && !reconnect) throw mcpDiscoveryError(environmentIssue(id, entry.environmentError), entry.environmentError.message);
        let server: McpServerSnapshot;
        try { server = withMcpNetwork(mcpServerSnapshotSchema.parse(await entry.load()), mcpNetwork); }
        catch (error) {
          if (error instanceof MissingPluginEnvironmentError) {
            entry.environmentError = error;
            throw mcpDiscoveryError(environmentIssue(id, error), error.message);
          }
          const code = (error as NodeJS.ErrnoException)?.code ?? 'mcp_configuration_failed';
          throw mcpDiscoveryError({ server: id, phase: 'configuration', code, nextAction: 'inspect_service_then_reconnect' },
            error instanceof Error ? error.message : String(error));
        }
        signal?.throwIfAborted();
        const next = { ...effectiveMcp, revision: effectiveMcp.revision + 1, servers: [...effectiveMcp.servers, server] };
        mcp.submit(next);
        effectiveMcp = next;
        delete entry.environmentError;
        requestedPluginServers.add(id);
      });
      mcpUpdate = start.catch(() => undefined);
      await start;
    }
    await mcp.waitForServer(id, signal);
  } else if (id && effectiveMcp?.servers.some(server => server.id === id)) {
    await mcp.waitForServer(id, signal);
  }
  if (id || !pluginServerDirectory.size) return [];
  const statuses = new Map(mcp.snapshot()?.servers.map(server => [server.id, server]));
  return Array.from(pluginServerDirectory.values(), entry => {
    const status = statuses.get(entry.id);
    const failure = entry.environmentError ? environmentIssue(entry.id, entry.environmentError) : status && mcpDiscoveryIssue(status);
    return { server: entry.id, description: entry.description, ...(failure ? { failure } : {}) };
  });
}

async function handleMessage(input: unknown) {
  if (isMcpHostMessage(input)) { mcpHost.receive(input); return; }
  let message;
  try {
    message = decodeRuntimeIpcInboundMessage(input);
  } catch (error) {
    const received = extractRuntimeIpcProtocol(input);
    post({
      protocol: BUSH_RUNTIME_IPC_PROTOCOL,
      type: 'protocol_error',
      error: received !== BUSH_RUNTIME_IPC_PROTOCOL
        ? createProtocolVersionMismatchError(received)
        : runtimeError('protocol', 'invalid_ipc_message', errorMessage(error)),
    });
    return;
  }

  switch (message.type) {
    case 'command': {
      if (operations.has(message.operationId)) {
        postCommandError(
          message.operationId,
          runtimeError(
            'protocol',
            'duplicate_operation_id',
            `Operation ${message.operationId} already exists.`,
            message.operationId,
          ),
        );
        return;
      }
      const controller = new AbortController();
      operations.set(message.operationId, controller);
      try {
        const result = await executeRuntimeCommand(
          message.command,
          controller.signal,
        );
        post({
          protocol: BUSH_RUNTIME_IPC_PROTOCOL,
          type: 'command_response',
          operationId: message.operationId,
          ok: true,
          result,
        });
      } catch (error) {
        postCommandError(
          message.operationId,
          runtimeErrorFromUnknown(error, message.operationId, controller.signal.aborted),
        );
      } finally {
        operations.delete(message.operationId);
      }
      return;
    }
    case 'cancel_operation':
      operations.get(message.operationId)?.abort();
      return;
    case 'start_stream': {
      if (subscriptions.has(message.subscriptionId)) {
        postStreamError(
          message.subscriptionId,
          runtimeError(
            'protocol',
            'duplicate_subscription_id',
            `Subscription ${message.subscriptionId} already exists.`,
          ),
        );
        return;
      }
      const controller = new AbortController();
      subscriptions.set(message.subscriptionId, controller);
      void streamEvents(message.subscriptionId, message.request, controller);
      return;
    }
    case 'stop_stream':
      subscriptions.get(message.subscriptionId)?.abort();
      subscriptions.delete(message.subscriptionId);
      return;
  }
}

async function streamEvents(
  subscriptionId: string,
  request: {
    sessionId: string;
    turnId: string;
    cursor?: { afterSequence?: number; lastEventId?: string };
  },
  controller: AbortController,
) {
  try {
    for await (const event of host.openEventStream({
      ...request,
      signal: controller.signal,
    })) {
      post({
        protocol: BUSH_RUNTIME_IPC_PROTOCOL,
        type: 'stream_frame',
        subscriptionId,
        frame: { kind: 'event', event },
      });
    }
    post({
      protocol: BUSH_RUNTIME_IPC_PROTOCOL,
      type: 'stream_frame',
      subscriptionId,
      frame: { kind: 'end' },
    });
  } catch (error) {
    postStreamError(
      subscriptionId,
      runtimeError('runtime', 'runtime_stream_failed', errorMessage(error)),
    );
  } finally {
    subscriptions.delete(subscriptionId);
  }
}

// Opening the desktop or reading history needs neither model SDK. Concurrent binds,
// token counts and turns must still resolve through the same immutable binding registry.
function providers(): Promise<ModelProviderRegistry> {
  return providerRegistry ??= import('@cardbush/bush-provider-openai').then(sdk => {
    const capabilityStore = runtimeStateRoot
      ? new sdk.FileProviderCapabilityStore(join(runtimeStateRoot, 'provider-capabilities.json'))
      : new sdk.InMemoryProviderCapabilityStore();
    const apiKey = process.env.CARDBUSH_RUNTIME_PROVIDER_API_KEY?.trim();
    const fallback = apiKey && { apiKey, baseURL: process.env.CARDBUSH_RUNTIME_PROVIDER_BASE_URL?.trim() || undefined,
      timeoutMs: positiveInteger(process.env.CARDBUSH_RUNTIME_PROVIDER_TIMEOUT_MS, undefined) };
    const bind = (config: import('@cardbush/bush-provider-openai').ModelProviderConfig) =>
      bindDesktopModelProvider(modelNetwork, config, sdk.createModelProvider, usageLedger?.record.bind(usageLedger));
    return new sdk.ModelProviderRegistry({
      ...((process.env.CARDBUSH_MCP_DESKTOP_BRIDGE === '1' && !process.env.CARDBUSH_SERVICE_ID) || process.env.CARDBUSH_LOCAL_ACCOUNT_ACCESS === '1' ? {
        chatGptAccess: (accountId, input) => mcpHost.request<string>('siwc.access-token', { accountId, rejectedToken: input.rejectedToken }, input.signal),
      } : {}),
      fallbackProvider: fallback ? bind({ ...fallback, capabilityStore,
        capabilityScope: sdk.modelProviderCapabilityScope(fallback) }) : undefined,
      createProvider: bind,
      capabilityStore,
    });
  }).catch(error => {
    providerRegistry = undefined;
    throw error;
  });
}

async function executeRuntimeCommand(
  command: { kind: string; payload: unknown },
  signal: AbortSignal,
) {
  if (command.kind === SHUTDOWN_RUNTIME_COMMAND) {
    return shutdown.run({
      host: () => {
        // Signal shutdown before aborting subscriptions so terminal interruption
        // is distinguishable from a user cancelling an observation.
        const closing = host.sendCommand(command);
        optionalRuntimePlugins.close();
        modelNetwork.close();
        for (const controller of operations.values()) if (controller.signal !== signal) controller.abort();
        for (const controller of subscriptions.values()) controller.abort();
        return closing;
      },
      automation: () => automation?.close(),
      drain: async () => {
        const deadline = Date.now() + 5_000;
        while (host.hasActiveWork() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
      },
      mcp: () => mcp.close(),
      pluginFetches: () => pluginFetches.close(),
    }, () => ({ accepted: true, drained: !host.hasActiveWork() }));
  }
  if (shutdown.started) throw new Error('Runtime is shutting down.');
  if (desktopAssistant && command.kind === 'runtime.sync_assistant_residency') {
    const enabled = await mcpHost.request<boolean>('assistant.is-resident', {});
    residentMode = enabled;
    return { resident: enabled };
  }
  if (command.kind === 'runtime.assistant_background_start' && residentMode) {
    const { prepareWebhookParentModels } = await import('./contextWebhookRuntime.mjs');
    return host.restoreAssistantEvents(parent => prepareWebhookParentModels(parent,
      modelId => mcpHost.request('subagent.prepare-model', { modelId }, signal), signal), signal);
  }
  if (command.kind === 'runtime.personalization') {
    const { personalizationCommandSchema } = await import('@cardbush/bush-protocol');
    const payload = personalizationCommandSchema.parse(command.payload);
    if (payload.action !== 'summarize') return host.sendCommand({kind:command.kind,payload},signal);
    if (!payload.settings.habits && !payload.settings.predictions) return host.sendCommand({ kind: command.kind, payload: { action: 'status', settings: payload.settings } }, signal);
    if (!payload.modelId) throw new Error('Choose a configured model before summarizing memory.');
    const selected = await mcpHost.request<{ model: string; binding: RuntimeProviderBindingRef; maxContextTokens?: number; maxOutputTokens?: number; reasoningEffort?: import('@cardbush/bush-protocol').ReasoningEffort }>('automation.prepare-model', { modelId: payload.modelId }, signal);
    return host.sendCommand({ kind: command.kind, payload: { action: payload.action, settings: payload.settings, model: {
      protocol: 'bush.model_request.v1', requestId: randomUUID(), sessionId: 'personalization-memory', turnId: randomUUID(),
      model: selected.model, providerBinding: selected.binding, reasoningEffort: selected.reasoningEffort, maxOutputTokens: selected.maxOutputTokens,
      messages: [], tools: [], metadata: { contextWindowTokens: selected.maxContextTokens },
    } } }, signal);
  }
  if (command.kind === 'runtime.local_activity') return { active: host.hasActiveWork() };
  if ([GET_RUNTIME_CAPABILITIES_COMMAND, GET_RUNTIME_TOOL_CATALOG_COMMAND, GET_RUNTIME_TOOL_CATALOG_DETAILS_COMMAND].some(kind => kind === command.kind) ||
    !host.capabilities().supportedCommands.includes(command.kind) || host.isExtensionCommand(command.kind) || command.kind.startsWith('plugin.')) {
    await optionalRuntimePlugins.refresh();
    signal.throwIfAborted();
  }
  if (command.kind === AUTOMATION_COMMAND) {
    if (!automation) throw new Error('Persistent automation storage is unavailable.');
    return automation.manage(command.payload);
  }
  if (command.kind === 'runtime.automation_start') { automation?.start(); return { started: Boolean(automation) }; }
  if (command.kind === UPSERT_RUNTIME_PROVIDER_BINDING_COMMAND) {
    return (await providers()).upsert(runtimeProviderBindingConfigSchema.parse(command.payload));
  }
  if (command.kind === 'runtime.siwc_account_changed') {
    const { accountId } = z.object({ accountId: z.string().uuid() }).parse(command.payload);
    (await providerRegistry)?.invalidateChatGptAccount(accountId);
    return { accepted: true };
  }
  if (command.kind === REMOVE_RUNTIME_PROVIDER_BINDING_COMMAND) {
    return (await providers()).remove(runtimeProviderBindingIdentitySchema.parse(command.payload));
  }
  if (command.kind === APPLY_RUNTIME_MCP_SNAPSHOT_COMMAND || command.kind === 'runtime.prepare_plugin_uninstall' || command.kind === 'runtime.prepare_plugin_update') {
    const enqueued = performance.now();
    let started = enqueued;
    const operation = mcpUpdate.then(async () => {
      started = performance.now();
      signal.throwIfAborted();
      const source = mcpSnapshotSchema.parse(command.payload);
      const uninstallPluginId = command.kind === 'runtime.prepare_plugin_uninstall'
        ? String((command.payload as { uninstallPluginId?: unknown }).uninstallPluginId ?? '') : undefined;
      const updatePluginId = command.kind === 'runtime.prepare_plugin_update'
        ? String((command.payload as { updatePluginId?: unknown }).updatePluginId ?? '') : undefined;
      const suspendedPluginId = updatePluginId ?? uninstallPluginId;
      if (suspendedPluginId !== undefined && !suspendedPluginId) throw new Error('Plugin identity is required.');
      const removedServers = uninstallPluginId ? effectiveMcp?.servers.filter(server => server.pluginId === uninstallPluginId) ?? [] : [];
      // A late UI read must not overwrite a newer saved configuration.
      if (source.snapshotId === effectiveMcp?.snapshotId && source.revision < sourceMcpRevision) {
        if (suspendedPluginId) throw new Error('MCP configuration changed. Retry the plugin operation.');
        return publishedMcpCatalog();
      }
      const appsConfig = readBundledAppsConfig(process.env.CARDBUSH_APPS_CONFIG_PATH?.trim());
      const directory = new Map<string, DeferredPluginServer>();
      const pluginServers = await loadEnabledProductPluginMcpServers(
        pluginRoots, process.env.CARDBUSH_APPS_CONFIG_PATH?.trim() ?? '', source.servers,
        join(runtimeStateRoot || process.cwd(), 'plugin-data'),
        process.env.CARDBUSH_SERVICE_ID && process.env.CARDBUSH_LOCAL_PLUGIN_DISCOVERY !== '1' ? undefined : entry => {
          if (directory.has(entry.id)) throw new Error('Plugin MCP server IDs collide after namespacing.');
          directory.set(entry.id, entry);
          return requestedPluginServers.has(entry.id);
        },
      );
      signal.throwIfAborted();
      const combined = mcpSnapshotSchema.parse(withBundledAppsServer({
        ...source, servers: [...source.servers, ...pluginServers],
      }, appsConfig));
      if (suspendedPluginId && combined.servers.some(server => server.pluginId === suspendedPluginId)) {
        throw new Error('Plugin is still enabled. Refresh before replacing or uninstalling it.');
      }
      await optionalRuntimePlugins.refresh();
      signal.throwIfAborted();
      if (suspendedPluginId) {
        await host.preparePluginUninstall(suspendedPluginId, signal);
        await mcp.waitForPluginScopes(suspendedPluginId, signal);
      }
      if (!suspendedPluginId) await host.refreshPluginHooks();
      signal.throwIfAborted();
      const network = hostNetworkAvailable ? await mcpHost.request<McpNetwork>('network.configuration', {}, signal) : undefined;
      signal.throwIfAborted();
      combined.servers = combined.servers.map(server => withMcpNetwork(server, network));
      // Reconsider grants on every catalog refresh. Do not promote restored plugins to explicitly requested servers.
      if (directory.size) {
        let grants: Map<string, Set<string>>;
        try { grants = host.pluginSubscriptions(); }
        catch {
          console.warn('[mcp-subscription] Cannot read subscription grants. Skipping automatic connections.');
          grants = new Map();
        }
        for (const [id, hashes] of grants) {
          const entry = directory.get(id);
          if (!entry || entry.environmentError || entry.pluginId === suspendedPluginId ||
              combined.servers.some(server => server.id === id)) continue;
          signal.throwIfAborted();
          try {
            const server = mcpServerSnapshotSchema.parse(withMcpNetwork(mcpServerSnapshotSchema.parse(await entry.load()), network));
            if (hashes.has(mcpSubscriptionFingerprint(server))) combined.servers.push(server);
          } catch (error) {
            if (error instanceof MissingPluginEnvironmentError) entry.environmentError = error;
            console.warn('[mcp-subscription] Plugin configuration could not be restored:', id);
          }
        }
      }
      signal.throwIfAborted();
      const revision = effectiveMcp && combined.snapshotId === effectiveMcp.snapshotId && JSON.stringify(combined.servers) === JSON.stringify(effectiveMcp.servers)
        ? effectiveMcp.revision : Math.max(combined.revision, (effectiveMcp?.revision ?? 0) + 1);
      effectiveMcp = { ...combined, revision };
      mcpNetwork = network;
      sourceMcpRevision = source.revision;
      sourcePluginRevision = appsConfig.revision;
      const result = suspendedPluginId ? await mcp.applyPluginRemoval(effectiveMcp, suspendedPluginId) : mcp.submit(effectiveMcp);
      if (result.applicationError === 'plugin_service_drain_failed') return result;
      if (uninstallPluginId && result.applicationState === 'applied') {
        host.forgetPluginSubscriptions(uninstallPluginId);
        for (const server of removedServers) if (server.transport.kind !== 'stdio' && server.transport.auth !== 'openai') await mcpOAuth.logout(server);
      }
      if (uninstallPluginId) for (const entry of pluginServerDirectory.values()) {
        if (entry.pluginId === uninstallPluginId) requestedPluginServers.delete(entry.id);
      }
      pluginServerDirectory = directory;
      return publishedMcpCatalog();
    });
    mcpUpdate = operation.catch(() => undefined);
    try {
      return await operation;
    } finally {
      if (process.env.CARDBUSH_RUNTIME_STARTUP_PROGRESS === '1') {
        process.parentPort?.postMessage({ type: 'runtime_catalog_timing', queueMs: Math.round(started - enqueued),
          elapsedMs: Math.round(performance.now() - started), cancelled: signal.aborted });
      }
    }
  }
  if (command.kind === GET_RUNTIME_MCP_SNAPSHOT_COMMAND) {
    // Opt-in observation only. Never activate a deferred plugin or submit a reconnect here.
    const target = (command.payload as { waitForServer?: unknown } | null)?.waitForServer;
    if (target !== undefined) {
      const id = mcpServerSnapshotSchema.shape.id.parse(target);
      await mcp.waitForServer(id, AbortSignal.any([signal, AbortSignal.timeout(120_000)]));
    }
    return publishedMcpCatalog();
  }
  if (command.kind === 'runtime.openai_account_changed') {
    await mcp.invalidateOpenAiConnections();
    const operation = mcpUpdate.then(async () => {
      signal.throwIfAborted();
      if (!effectiveMcp) return null;
      const ids = effectiveMcp.servers.filter(server => server.transport.kind !== 'stdio' && server.transport.auth === 'openai').map(server => server.id);
      effectiveMcp = { ...effectiveMcp, revision: effectiveMcp.revision + 1 };
      return { ...mcp.submit(effectiveMcp, ids), configurationRevision: sourceMcpRevision, pluginConfigurationRevision: sourcePluginRevision };
    });
    mcpUpdate = operation.catch(() => undefined); return operation;
  }
  if (['runtime.mcp_login', 'runtime.mcp_logout', 'runtime.mcp_cancel_login', 'runtime.mcp_reconnect'].includes(command.kind)) {
    const id = String((command.payload as { serverId?: unknown })?.serverId ?? '');
    if (command.kind === 'runtime.mcp_cancel_login') { mcpOAuth.cancel(id); return { cancelled: true }; }
    if (!effectiveMcp?.servers.some(item => item.id === id) && pluginServerDirectory.has(id) &&
        (command.kind === 'runtime.mcp_reconnect' || command.kind === 'runtime.mcp_login')) {
      try { await preparePluginSearch(id, signal, command.kind === 'runtime.mcp_reconnect'); }
      catch (error) { if (command.kind !== 'runtime.mcp_login' || !effectiveMcp?.servers.some(item => item.id === id)) throw error; }
      if (command.kind === 'runtime.mcp_reconnect') return publishedMcpCatalog();
    }
    const server = effectiveMcp?.servers.find(item => item.id === id);
    if (!server) throw new Error('This MCP service is not enabled. Enable it before connecting.');
    if (server.transport.kind !== 'stdio' && server.transport.auth === 'openai' && command.kind !== 'runtime.mcp_reconnect') {
      throw new Error('Manage the shared OpenAI login in CardBush plugin settings.');
    }
    if (command.kind === 'runtime.mcp_login') await mcp.login(server, signal);
    if (command.kind === 'runtime.mcp_logout') await mcpOAuth.logout(server);
    const operation = mcpUpdate.then(async () => {
      signal?.throwIfAborted();
      const current = effectiveMcp?.servers.find(item => item.id === id);
      if (!current || JSON.stringify(current.transport) !== JSON.stringify(server.transport)) throw new Error('This MCP connection changed during sign-in. Use the latest saved connection.');
      effectiveMcp = { ...effectiveMcp!, revision: effectiveMcp!.revision + 1 };
      return { ...mcp.submit(effectiveMcp, [id]), configurationRevision: sourceMcpRevision, pluginConfigurationRevision: sourcePluginRevision };
    });
    mcpUpdate = operation.catch(() => undefined);
    return operation;
  }
  return host.sendCommand(command, signal);
}

function withBundledAppsServer(input: unknown, appsConfig: ReturnType<typeof readBundledAppsConfig>): unknown {
  const managementUrl = process.env.CARDBUSH_MCP_MANAGEMENT_URL?.trim();
  const managementToken = process.env.CARDBUSH_MCP_MANAGEMENT_TOKEN?.trim();
  const appsEntry = process.env.CARDBUSH_APPS_MCP_ENTRY?.trim();
  const desktopBridge = process.env.CARDBUSH_SERVICE_ID
    ? readAgentDesktopBridge(process.env.CARDBUSH_AGENT_DESKTOP_BRIDGE, process.env.CARDBUSH_SERVICE_ID) : undefined;
  const browserConnectorEntry = process.env.CARDBUSH_CHROME_CONNECTOR_MCP_ENTRY?.trim();
  const browserUseUrl = !process.env.CARDBUSH_SERVICE_ID && process.env.CARDBUSH_MCP_DESKTOP_BRIDGE === '1'
    ? process.env.CARDBUSH_BROWSER_USE_URL?.trim() : undefined;
  const chromeRemoteDebuggingEntry = process.env.CARDBUSH_CHROME_REMOTE_DEBUGGING_MCP_ENTRY?.trim();
  if (!managementUrl && !appsEntry && !browserConnectorEntry && !chromeRemoteDebuggingEntry && !browserUseUrl) return input;
  const snapshot = object(input, 'MCP snapshot must be an object.');
  const configured = Array.isArray(snapshot.servers) ? snapshot.servers : [];
  const reservedIds = new Set(['cardbush_apps', 'browser_use', 'chrome_devtools', 'cardbush_management']);
  const overridden = configured.find((candidate) =>
    candidate && typeof candidate === 'object' && reservedIds.has(String((candidate as { id?: unknown }).id ?? ''))
  );
  if (overridden && typeof overridden === 'object') {
    throw new Error(`${String((overridden as { id?: unknown }).id)} is a bundled MCP server id and cannot be overridden.`);
  }
  const appsConfigPath = process.env.CARDBUSH_APPS_CONFIG_PATH?.trim();
  if (desktopBridge) {
    if (!appsConfigPath) throw Error('Agent desktop bridge requires its host Apps configuration.');
    syncAgentDesktopBridgePolicy(process.env.CARDBUSH_AGENT_DESKTOP_BRIDGE!, appsConfigPath);
  }
  const sourceRevision = Number(snapshot.revision);
  if (!Number.isSafeInteger(sourceRevision) || sourceRevision <= 0) {
    throw new Error('MCP snapshot revision must be a positive integer.');
  }
  const revision = sourceRevision * 1_000_000 + appsConfig.revision;
  const bundled = [];
  if (managementUrl) {
    if (!managementToken) throw new Error('CardBush MCP management authentication is missing.');
    bundled.push(productManagementServer(managementUrl, managementToken));
  }
  if (!appsConfig.serviceEnabled) return { ...snapshot, revision, servers: [...bundled, ...configured] };
  if (appsEntry) {
    bundled.push({
      id: 'cardbush_apps',
      pluginId: 'computer-use',
      transport: desktopBridge ? { ...agentDesktopBridgeTransport(desktopBridge), headers: {
        ...agentDesktopBridgeTransport(desktopBridge).headers,
        'X-CardBush-Apps-Config': appsConfig.fingerprint,
      } } : {
        kind: 'stdio',
        command: process.execPath,
        args: [appsEntry],
        env: runtimeChildEnvironment({
          ELECTRON_RUN_AS_NODE: '1',
          ...(process.env.CARDBUSH_DESKTOP_PROCESS_ID ? { CARDBUSH_DESKTOP_PROCESS_ID: process.env.CARDBUSH_DESKTOP_PROCESS_ID } : {}),
          ...(appsConfigPath ? { CARDBUSH_APPS_CONFIG_PATH: appsConfigPath } : {}),
          // The bundled Apps process reads its config at launch. Only that
          // connection needs replacement when its effective config changes.
          CARDBUSH_APPS_CONFIG_FINGERPRINT: appsConfig.fingerprint,
          ...(process.env.CARDBUSH_RUNTIME_STATE_ROOT ? { CARDBUSH_OWNED_CAPTURE_ROOT: join(process.env.CARDBUSH_RUNTIME_STATE_ROOT, 'captures') } : {}),
        }),
      },
      versionMode: 'auto',
      defaultToolPolicy: {
        permission: 'ask',
        parallelSafe: false,
        visibleToChild: true,
      },
      toolPolicies: {},
    });
  }
  const browserEntry = appsConfig.browserConnectionMode === 'remote_debugging'
    ? chromeRemoteDebuggingEntry
    : browserConnectorEntry;
  if ((browserEntry || browserUseUrl && appsConfig.browserConnectionMode !== 'remote_debugging') && appsConfig.enabledPluginIds.has('chrome')) {
    const remoteDebugging = appsConfig.browserConnectionMode === 'remote_debugging';
    const integrated = Boolean(browserUseUrl && !remoteDebugging);
    if (integrated && !process.env.CARDBUSH_BROWSER_USE_TOKEN) throw new Error('CardBush Browser Use authentication is missing.');
    bundled.push({
      id: 'browser_use',
      pluginId: 'chrome',
      transport: integrated ? { kind: 'streamable_http', url: browserUseUrl!,
        headers: { Authorization: `Bearer ${process.env.CARDBUSH_BROWSER_USE_TOKEN}` } } : {
        kind: 'stdio',
        command: process.execPath,
        args: remoteDebugging
          ? [
              browserEntry,
              '--no-usage-statistics',
              '--no-performance-crux',
              // Advanced compatibility mode only. It never launches a
              // separate profile and only attaches to an opted-in Chrome.
              '--auto-connect',
            ]
          : [browserEntry],
        env: runtimeChildEnvironment({
          ELECTRON_RUN_AS_NODE: '1',
          ...(remoteDebugging ? {
            CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS: '1',
            CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS: '1',
          } : {
            CARDBUSH_CHROME_CONNECTOR_CONFIG:
              process.env.CARDBUSH_CHROME_CONNECTOR_CONFIG?.trim() ?? '',
            CARDBUSH_CHROME_CONNECTOR_HEALTH: process.env.CARDBUSH_CHROME_CONNECTOR_HEALTH?.trim() ?? '',
            CARDBUSH_BROWSER_CONFIG_PATH: process.env.CARDBUSH_BROWSER_CONFIG_PATH?.trim() ?? '',
          }),
        }),
      },
      versionMode: 'auto',
      restartBackoffMs: 500,
      defaultToolPolicy: {
        // Extension consent or an explicit integrated-tab selection scopes access.
        // Avoid a duplicate CardBush permission prompt for every browser command.
        permission: remoteDebugging ? 'ask' : 'allow',
        parallelSafe: false,
        visibleToChild: true,
      },
      toolPolicies: {},
    });
    console.error(JSON.stringify({
      type: 'runtime_browser_connection',
      requestedMode: appsConfig.browserConnectionMode,
      effectiveMode: appsConfig.browserConnectionMode,
      reason: remoteDebugging ? 'advanced_remote_debugging' : integrated ? 'desktop_browser_router' : 'configured_loopback_websocket',
      connectionStatus: 'unverified',
    }));
  }
  return {
    ...snapshot,
    revision,
    servers: [...bundled, ...configured],
  };
}

function readBundledAppsConfig(path: string | undefined): {
  serviceEnabled: boolean;
  revision: number;
  enabledPluginIds: Set<string>;
  browserConnectionMode: 'connector' | 'remote_debugging';
  fingerprint: string;
} {
  if (!path) {
    return {
      serviceEnabled: true,
      revision: 1,
      enabledPluginIds: new Set(),
      browserConnectionMode: 'connector',
      fingerprint: '',
    };
  }
  if (!isAbsolute(path)) throw new Error('CARDBUSH_APPS_CONFIG_PATH must be absolute.');
  try {
    const value = object(JSON.parse(readFileSync(path, 'utf8')), 'Apps config must be an object.');
    if (typeof value.serviceEnabled !== 'boolean') {
      throw new Error('Apps config serviceEnabled must be a boolean.');
    }
    const revision = Number(value.revision);
    if (!Number.isSafeInteger(revision) || revision <= 0 || revision >= 1_000_000) {
      throw new Error('Apps config revision must be a positive integer below 1000000.');
    }
    const plugins = Array.isArray(value.plugins) ? value.plugins : [];
    const enabledPluginIds = new Set(plugins.flatMap((candidate) => {
      if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return [];
      const plugin = candidate as Record<string, unknown>;
      const id = String(plugin.id ?? '').trim().replaceAll('_', '-');
      return id && plugin.installed === true && plugin.enabled === true ? [id] : [];
    }));
    const browserPlugin = plugins.find((candidate) => {
      if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return false;
      return String((candidate as Record<string, unknown>).id ?? '').replaceAll('_', '-') === 'chrome';
    }) as Record<string, unknown> | undefined;
    const browserConfig = browserPlugin?.config && typeof browserPlugin.config === 'object' &&
      !Array.isArray(browserPlugin.config)
      ? browserPlugin.config as Record<string, unknown>
      : {};
    const browserConnectionMode = browserConfig.connectionMode === 'remote_debugging'
      ? 'remote_debugging' as const
      : 'connector' as const;
    return {
      serviceEnabled: value.serviceEnabled,
      revision,
      enabledPluginIds,
      browserConnectionMode,
      fingerprint: createHash('sha256').update(JSON.stringify({
        serviceEnabled: value.serviceEnabled,
        plugins: plugins.filter((candidate) => candidate && typeof candidate === 'object' &&
          ['computer-use', 'computer_use'].includes(String((candidate as Record<string, unknown>).id))),
      })).digest('hex'),
    };
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      return {
        serviceEnabled: true,
        revision: 1,
        enabledPluginIds: new Set(),
        browserConnectionMode: 'connector',
        fingerprint: '',
      };
    }
    throw error;
  }
}

function runtimeChildEnvironment(extra: Record<string, string>): Record<string, string> {
  const inheritedKeys = [
    'APPDATA',
    'HOME',
    'LOCALAPPDATA',
    'PATH',
    'PROGRAMFILES',
    'PROGRAMFILES(X86)',
    'SystemRoot',
    'TEMP',
    'TMP',
    'USERPROFILE',
  ];
  const inherited = Object.fromEntries(inheritedKeys.flatMap((key) => {
    const value = process.env[key];
    return typeof value === 'string' && value ? [[key, value]] : [];
  }));
  return { ...inherited, ...extra };
}

function object(value: unknown, message: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(message);
  return value as Record<string, unknown>;
}

function readSubagentPermissionPolicy(path: string | undefined): SubagentPermissionPolicy {
  const fallback = defaultProductSubagentConfig();
  if (!path) return {
    permissionRouting: fallback.permissionRouting,
    childPermissionMode: fallback.childPermissionMode,
    model: { mode: 'inherit' },
    disabledTools: fallback.disabledTools,
  };
  if (!isAbsolute(path)) throw new Error('CARDBUSH_SUBAGENT_CONFIG_PATH must be absolute.');
  let payload: unknown;
  try {
    payload = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, `${JSON.stringify(fallback, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      return {
        permissionRouting: fallback.permissionRouting,
        childPermissionMode: fallback.childPermissionMode,
        model: { mode: 'inherit' },
        disabledTools: fallback.disabledTools,
      };
    }
    throw error;
  }
  const config = decodeProductSubagentConfig(payload);
  if (JSON.stringify(payload) !== JSON.stringify(config)) {
    writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  }
  if (config.permissionRouting === 'parent' && config.childPermissionMode !== 'ask_for_approval') {
    process.stderr.write(`${JSON.stringify({
      code: 'subagent_elevated_permission_mode',
      message: `Subagent childPermissionMode is ${config.childPermissionMode}; child Agents may operate beyond project-scoped ask_for_approval boundaries.`,
    })}\n`);
  }
  return {
    permissionRouting: config.permissionRouting,
    childPermissionMode: config.childPermissionMode,
    model: { mode: 'inherit' },
    disabledTools: config.disabledTools,
  };
}

const runtimeStateRoot = process.env.CARDBUSH_RUNTIME_STATE_ROOT?.trim();
if (runtimeStateRoot && !isAbsolute(runtimeStateRoot)) {
  throw new Error('CARDBUSH_RUNTIME_STATE_ROOT must be an absolute path.');
}
const subagentPermissionPolicy = readSubagentPermissionPolicy(
  process.env.CARDBUSH_SUBAGENT_CONFIG_PATH?.trim(),
);
const eventLog = runtimeStateRoot
  ? new InMemoryRuntimeEventLog({
      persistence: new FileRuntimeEventPersistence({
        root: join(runtimeStateRoot, 'events'),
        onRecoveryIssue: (issue) => {
          process.stderr.write(`${JSON.stringify(issue)}\n`);
        },
      }),
    })
  : undefined;
const checkpointStore = runtimeStateRoot
  ? new FileRuntimeCheckpointStore(join(runtimeStateRoot, 'checkpoints'))
  : undefined;
const sessionPersistence = runtimeStateRoot
  ? new FileSessionEventPersistence({
      root: join(runtimeStateRoot, 'sessions'),
      onRecoveryIssue: (issue) => {
        process.stderr.write(`${JSON.stringify(issue)}\n`);
      },
    })
  : undefined;
const toolExecutionPersistence = runtimeStateRoot
  ? new FileToolExecutionPersistence({
      root: join(runtimeStateRoot, 'tool-executions'),
      onTruncatedTail: (issue) => {
        process.stderr.write(`${JSON.stringify({ code: 'truncated_tail_removed', ...issue })}\n`);
      },
    })
  : undefined;
const coordinationPersistence = runtimeStateRoot
  ? new FileCoordinationPersistence({
      root: join(runtimeStateRoot, 'coordination'),
      onTruncatedTail: (issue) => {
        process.stderr.write(`${JSON.stringify({ code: 'truncated_tail_removed', ...issue })}\n`);
      },
    })
  : undefined;
const subagentPersistence = runtimeStateRoot
  ? new FileSubagentTaskPersistence({
      root: join(runtimeStateRoot, 'subagents'),
      onTruncatedTail: (issue) => {
        process.stderr.write(`${JSON.stringify({ code: 'truncated_tail_removed', ...issue })}\n`);
      },
    })
  : undefined;

const modelProvider: ModelProvider = {
  async estimateInputTokens(request, options) { return (await providers()).estimateInputTokens(request, options); },
  async countInputTokens(request, options) { return (await providers()).countInputTokens(request, options); },
  async *stream(request, options) { yield* (await providers()).stream(request, options); },
};
const usageLedgerPath = process.env.CARDBUSH_USAGE_LEDGER_PATH?.trim();
if (usageLedgerPath && !isAbsolute(usageLedgerPath)) throw new Error('CARDBUSH_USAGE_LEDGER_PATH must be an absolute path.');
const usageLedger = usageLedgerPath ? new UsageLedger(usageLedgerPath) : undefined;
process.once('exit', () => usageLedger?.close());

const toolRegistry = new ToolRegistry();
if (process.env.CARDBUSH_SERVICE_ID && process.env.CARDBUSH_AGENT_DESKTOP === '1') {
  registerAgentDesktopTools(toolRegistry, mcpHost);
}
if (process.env.CARDBUSH_MCP_DESKTOP_BRIDGE === '1' && !process.env.CARDBUSH_SERVICE_ID) {
  registerDesktopBrowserTools(toolRegistry, mcpHost);
}
const loadSearchResultLimit = () => readCardbushSearchResultLimit(process.env.CARDBUSH_APPS_CONFIG_PATH?.trim());
const skillRoots = skillRootsFromEnvironment();
const pluginRoots = pluginRootsFromEnvironment();
const automation = runtimeStateRoot ? new AutomationScheduler({
  path: join(runtimeStateRoot, 'scheduler', 'automations.json'),
  canRun: sessionId => host.canRunAutomation(sessionId),
  sessionExists: sessionId => host.hasSession(sessionId),
  changed: () => { void mcpHost.request('automation.changed', {}).catch(() => {}); },
  onError: error => process.stderr.write(`${JSON.stringify({ code: 'automation_error', message: errorMessage(error) })}\n`),
  run: async (job, run, context, signal) => {
    signal.throwIfAborted();
    const sessionId = run.sessionId ?? job.sessionId;
    if (sessionId === job.sessionId && !host.hasSession(sessionId)) throw new Error('The target conversation was removed.');
    if (sessionId !== job.sessionId) {
      const workspaceDir = String(context.metadata.workspaceDir || context.metadata.projectDir || '');
      await host.sendCommand({ kind: 'runtime.create_session', payload: { sessionId,
        metadata: { title: `${job.name} · ${new Date(run.queuedAt).toLocaleString('zh-CN', { timeZone: job.timeZone })}`,
          automationId: job.id, automationRunId: run.id, automationSourceSessionId: job.sessionId, hidden: true,
          ...(context.metadata.projectDir ? { projectDir: context.metadata.projectDir } : {}) },
        ...(workspaceDir ? { workspace: { mode: 'direct', sourceDir: workspaceDir } } : {}),
      } }, signal);
    }
    if (job.plugin) {
      const extensions = await loadEnabledProductPluginExtensions(pluginRoots, process.env.CARDBUSH_APPS_CONFIG_PATH?.trim() ?? '');
      if (!extensions.hooks.some(hook => hook.id === job.plugin!.hookId && hook.definitionHash === job.plugin!.definitionHash && hook.trusted === true)) throw new Error('The originating plugin hook is disabled, changed, or no longer trusted.');
    }
    const selected = await mcpHost.request<{ model: string; binding: RuntimeProviderBindingRef; maxContextTokens?: number; maxOutputTokens?: number; reasoningEffort?: import('@cardbush/bush-protocol').ReasoningEffort }>('automation.prepare-model', { modelId: context.providerBinding?.bindingId ?? context.model }, signal);
    signal.throwIfAborted();
    const available = new Map(toolRegistry.definitions().map(tool => [tool.name, tool]));
    const activatedAt = run.startedAt ?? run.queuedAt;
    const request = runtimeSessionTurnRequestSchema.parse({ ...context,
      protocol: 'bush.session_turn_request.v1', sessionId, turnId: run.turnId, requestId: `request_${run.id}`,
      model: selected.model, providerBinding: selected.binding,
      reasoningEffort: context.reasoningEffort ?? selected.reasoningEffort,
      maxOutputTokens: selected.maxOutputTokens ?? context.maxOutputTokens,
      // Refresh availability/definitions without changing the source conversation's order.
      tools: context.tools.flatMap(tool => { const current = available.get(tool.name); return current ? [current] : []; }),
      prefixMessages: context.prefixMessages,
      inputMessages: [
        { messageId: `context_${run.id}`, createdAt: activatedAt, message: { role: 'developer', name: 'automation_context', content:
          `This turn was activated by the saved automation ${JSON.stringify(job.name)}. Run: ${run.id}. Trigger: ${run.reason}. Activated at: ${activatedAt}. Time zone: ${job.timeZone}. Execute its saved prompt in this conversation. Do not infer a request to create further automations. Existing permissions still apply.` } },
        { messageId: `time_${run.id}`, createdAt: activatedAt, message: { role: 'user', name: 'turn_runtime_context', visibility: 'internal',
          content: createTurnTimeContext({ createdAt: activatedAt, timeZone: job.timeZone, timeZoneSource: 'scheduled_task' }) } },
        { messageId: `message_${run.id}`, createdAt: activatedAt, message: { role: 'user', name: 'automation_prompt', content: job.prompt } },
      ],
      sessionMetadata: {},
      metadata: { ...context.metadata, automationRunId: run.id, automationId: job.id,
        ...(selected.maxContextTokens ? { maxContextTokens: selected.maxContextTokens } : {}) },
    });
    const result = await host.runSessionTurn(request, { signal });
    if (result.kind !== 'turn_terminal') throw new Error('Automation did not produce a terminal result.');
    const snapshot = await host.sendCommand({ kind: 'runtime.get_session', payload: { sessionId } }) as { turns?: Array<{ turnId: string; messages: Array<{ message: { role: string; content: string } }> }> } | null;
    const finalText = [...(snapshot?.turns?.find(turn => turn.turnId === run.turnId)?.messages ?? [])].reverse().find(item => item.message.role === 'assistant' && item.message.content)?.message.content;
    return { status: result.payload.status, reason: result.payload.reason, result: finalText };
  },
}) : undefined;
if (skillRoots.length > 0 || pluginRoots.length > 0) {
  registerSkillTools(toolRegistry, async () => {
    try {
      const activePluginRoots = await loadEnabledProductPluginSkillRoots(
        pluginRoots,
        process.env.CARDBUSH_APPS_CONFIG_PATH?.trim() ?? '',
      );
      return [
        ...skillRoots.slice(0, 1),
        ...activePluginRoots,
        ...skillRoots.slice(1),
      ];
    } catch (error) {
      process.stderr.write(`${JSON.stringify({
        code: 'runtime_plugin_skill_discovery_failed',
        message: error instanceof Error ? error.message : String(error),
      })}\n`);
      return skillRoots;
    }
  }, loadSearchResultLimit);
}

const visualThemePath = process.env.CARDBUSH_THEME_CONTEXT_PATH?.trim();
host = new InMemoryRuntimeHost({
  preparePluginSearch,
  loadPluginPackages: () => loadPluginSearchPackages(pluginRoots, process.env.CARDBUSH_APPS_CONFIG_PATH?.trim()),
  prepareToolCatalog: async tool => {
    await ensureMcpDirectory();
    const servers = new Set([...pluginServerDirectory.keys(), ...(effectiveMcp?.servers.map(server => server.id) ?? [])]);
    const matching = [...servers].filter(id => tool.startsWith(`mcp__${id}__`));
    if (matching.length === 1) await preparePluginSearch(matching[0]);
  },
  ...(desktopAssistant ? {
    onAssistantAttention: notice => { void mcpHost.request('assistant.attention', notice).catch(error => console.warn('[assistant-notification]', error)); },
  } : {}),
  // Desktop, server Agent and CLI share this worker and compaction policy.
  // Product prompts no longer request tool_summary; reuse recorded tool facts.
  preferRecordedToolHandoffs: true,
  environmentSources: {
    ...(visualThemePath ? { visualTheme: ({ signal }) => readVisualThemeContext(visualThemePath, signal) } : {}),
    hostResources: ({ request, signal }) => mcpHost.request('environment.snapshot', { sessionId: request.sessionId }, signal),
    mcp: () => ({ servers: (publishedMcpCatalog()?.servers ?? []).map(server => ({ id: server.id, health: server.health, updateState: server.updateState })) }),
  },
  ...runtimeCommandSandbox(process.env, mcpHost),
  // Only the desktop host implements ssh.workspace. A service's local tasks
  // must not acquire an unavailable SSH source from this shared worker.
  ...(!process.env.CARDBUSH_SERVICE_ID && process.env.CARDBUSH_MCP_DESKTOP_BRIDGE === '1' ? {
    remoteWorkspace: { request: (action, payload, signal) => mcpHost.request('ssh.workspace', { action, ...payload }, signal) },
    ...(process.platform === 'win32' ? { pythonDependencyFetch: async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
      (await pluginNetwork({}, init?.signal ?? undefined)).fetch(input, init) } : {}),
  } : {}),
  ...((process.env.CARDBUSH_SERVICE_ID ? process.env.CARDBUSH_WEBHOOK_HOST === '1' : process.env.CARDBUSH_MCP_DESKTOP_BRIDGE === '1') ? {
    botMessaging: {
      context: (sessionId, sourceRef, signal) => mcpHost.request('webhook.bot', { action: 'context', sessionId, sourceRef }, signal),
      catalog: (sessionId, signal) => mcpHost.request('webhook.bot', { action: 'catalog', sessionId }, signal),
      call: (sessionId, input, signal, files) => mcpHost.request('webhook.bot', { action: 'call', sessionId, input, files }, signal),
    },
  } : {}),
  loadSearchResultLimit,
  ...(hostNetworkAvailable ? { pluginNetwork: (pluginId: string) => pluginNetwork({ pluginId }) } : {}),
  automation,
  provider: modelProvider,
  toolRegistry,
  dataRoot: runtimeStateRoot,
  ...(runtimeStateRoot && process.env.CARDBUSH_DESKTOP_PROCESS_ID ? {
    onSessionExpired: (id: string) => RealtimeVoiceHistory.forget(join(dirname(runtimeStateRoot), 'voice-history'), id),
  } : {}),
  legacyCaptureCacheRoot: join(tmpdir(), 'cardbush-apps', 'captures'),
  eventLog,
  checkpointStore,
  sessionStore: new SessionStore({ persistence: sessionPersistence }),
  toolExecutionStore: new ToolExecutionStore({
    persistence: toolExecutionPersistence,
  }),
  coordinationStore: new CoordinationStore({
    persistence: coordinationPersistence,
  }),
  subagentTaskStore: new SubagentTaskStore({
    persistence: subagentPersistence,
  }),
  durableRecovery: Boolean(runtimeStateRoot),
  durableSessions: Boolean(runtimeStateRoot),
  durableCoordination: Boolean(runtimeStateRoot),
  durableSubagentTasks: Boolean(runtimeStateRoot),
  subagentPermissionPolicy,
  remoteAgents: process.env.CARDBUSH_SERVICE_ID && process.env.CARDBUSH_WEB_REMOTE_AGENTS !== '1' && process.env.CARDBUSH_LOCAL_WORKERS !== '1' ? undefined : {
    list: signal => mcpHost.request('agents.list', {}, signal),
    ...(process.env.CARDBUSH_WEB_REMOTE_AGENTS !== '1' ? {
      connection: (input: { action: 'verify' | 'reconnect'; connectionId: string }, signal?: AbortSignal) =>
        mcpHost.request<import('@cardbush/bush-protocol').WorkerConnectionSnapshot>(input.action === 'verify' ? 'agents.verify' : 'agents.reconnect', { connectionId: input.connectionId }, signal),
    } : {}),
    run: (input, signal, onAccepted) => mcpHost.request('agents.delegate', input, signal, true, onAccepted),
    read: (input, signal) => mcpHost.request('agents.read-child', input, signal),
    readReceipt: (input, signal) => mcpHost.request('agents.read-child', input, signal),
    guide: (input, signal) => mcpHost.request('agents.guide-child', input, signal),
    control: (input, signal) => mcpHost.request('agents.control', input, signal, true),
  },
  ...(!process.env.CARDBUSH_SERVICE_ID && process.env.CARDBUSH_MCP_DESKTOP_BRIDGE === '1' && process.env.CARDBUSH_BROWSER_USE_URL?.trim() ? {
    inheritBrowserScope: async (parentSessionId: string, childSessionId: string, signal?: AbortSignal) => {
      await mcpHost.request('browser.inherit-scope', { parentSessionId, childSessionId }, signal);
    },
  } : {}),
  subagentModels: {
    ...(hostNetworkAvailable ? { isPrepared: async (binding: RuntimeProviderBindingRef) => (await providers()).hasBinding(binding) } : {}),
    list: signal => mcpHost.request<import('@cardbush/bush-runtime').SubagentModelOption[]>('subagent.models', {}, signal),
    resolve: async (modelId, signal) => {
      const selected = await mcpHost.request<{ modelId: string; model: string; binding: RuntimeProviderBindingRef; maxContextTokens?: number; maxOutputTokens?: number; reasoningEffort?: import('@cardbush/bush-protocol').ReasoningEffort }>('subagent.prepare-model', { modelId }, signal);
      return { id: selected.modelId, model: selected.model, providerBinding: selected.binding, maxContextTokens: selected.maxContextTokens, maxOutputTokens: selected.maxOutputTokens, reasoningEffort: selected.reasoningEffort };
    },
  },
  loadPluginExtensions: () => loadEnabledProductPluginExtensions(pluginRoots, process.env.CARDBUSH_APPS_CONFIG_PATH?.trim() ?? ''),
  openAgentMcpScope: (agent, request, signal) => openPluginAgentMcp(mcp, agent, request, signal, join(runtimeStateRoot || process.cwd(), 'plugin-data')),
  requestBackgroundPermission: (input, signal) => mcpHost.request<RuntimePermissionAnswer['decision']>('background-agent.permission', {
    sessionId: input.sessionId, turnId: input.turnId, reason: input.reason, targets: input.targets,
    actions: input.actions, scope: input.scope, requestedCapabilityIds: input.capabilityIds,
  }, signal),
  settleOrphanedTurns: Boolean(runtimeStateRoot),
  additionalSupportedCommands: [
    'runtime.siwc_account_changed',
    AUTOMATION_COMMAND,
    UPSERT_RUNTIME_PROVIDER_BINDING_COMMAND,
    REMOVE_RUNTIME_PROVIDER_BINDING_COMMAND,
    APPLY_RUNTIME_MCP_SNAPSHOT_COMMAND,
    GET_RUNTIME_MCP_SNAPSHOT_COMMAND,
  ],
  additionalFeatures: [
    "product_mcp_snapshot",
    "mcp_protocol_2",
    ...(process.env.CARDBUSH_APPS_MCP_ENTRY ? ["bundled_cardbush_apps_mcp"] : []),
    "native_image_inputs",
  ],
  hostId: process.env.CARDBUSH_SERVICE_ID || `electron-utility-${process.pid}`,
  runtimeVersion: '0.1.0',
  // Keep transient provider failures alive by default; an explicit positive cap is optional.
  maxAttempts: process.env.CARDBUSH_RUNTIME_PROVIDER_MAX_ATTEMPTS?.trim()
    ? positiveInteger(process.env.CARDBUSH_RUNTIME_PROVIDER_MAX_ATTEMPTS, 5)
    : null,
  backgroundMaxAttempts: positiveInteger(process.env.CARDBUSH_RUNTIME_BACKGROUND_PROVIDER_MAX_ATTEMPTS, undefined),
  onRecoveryError: (error) => {
    process.stderr.write(
      `${JSON.stringify({ code: 'runtime_checkpoint_cleanup_failed', message: error.message })}\n`,
    );
  },
});
mcp = new McpClientManager({
  threadHost: host,
  ...(hostNetworkAvailable ? { network: pluginNetwork } : {}),
  ...(process.env.CARDBUSH_MCP_DESKTOP_BRIDGE === '1' ? {
    oauth: mcpOAuth,
    openai: {
      getToken: input => mcpHost.request('openai.access-token', { rejectedToken: input.rejectedToken }, input.signal),
    },
    onElicitation: (({ signal: _signal, ...input }, signal) => mcpHost.request('elicitation', input, signal)) as import('@cardbush/bush-mcp-client').McpElicitationHandler,
    onAuthenticationRequired: async (input, signal) => (await mcpHost.request<{ action: string }>('authentication', input, signal)).action === 'accept',
  } : {}),
  registry: toolRegistry,
  turnControlServers: ['cardbush_apps'],
  onServiceStateChange: (state) => {
    process.stderr.write(`${JSON.stringify({
      code: 'runtime_mcp_service_state',
      ...state,
    })}\n`);
  },
  onServerStderr: (entry) => {
    process.stderr.write(`${JSON.stringify({
      code: 'runtime_mcp_stderr',
      ...entry,
    })}\n`);
  },
});

function skillRootsFromEnvironment(): string[] {
  const raw = process.env.CARDBUSH_RUNTIME_SKILL_ROOTS?.trim();
  if (!raw) return [];
  let roots: unknown;
  try {
    roots = JSON.parse(raw);
  } catch {
    throw new Error('CARDBUSH_RUNTIME_SKILL_ROOTS must be a JSON array.');
  }
  if (!Array.isArray(roots) || roots.some((root) => typeof root !== 'string' || !isAbsolute(root))) {
    throw new Error('Every Runtime Skill root must be an absolute path.');
  }
  return roots;
}

function pluginRootsFromEnvironment(): PluginRoot[] {
  const raw = process.env.CARDBUSH_RUNTIME_PLUGIN_ROOTS?.trim();
  if (!raw) return [];
  let roots: unknown;
  try {
    roots = JSON.parse(raw);
  } catch {
    throw new Error('CARDBUSH_RUNTIME_PLUGIN_ROOTS must be a JSON array.');
  }
  if (!Array.isArray(roots)) {
    throw new Error('CARDBUSH_RUNTIME_PLUGIN_ROOTS must be a JSON array.');
  }
  return roots.map((candidate) => {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
      throw new Error('Every Runtime plugin root must be an object.');
    }
    const root = candidate as Record<string, unknown>;
    if (typeof root.path !== 'string' || !isAbsolute(root.path) ||
        (root.source !== 'bundled' && root.source !== 'user')) {
      throw new Error('Every Runtime plugin root must have an absolute path and valid source.');
    }
    return { path: root.path, source: root.source };
  });
}

const optionalRuntimePlugins = new RuntimePluginState({
  host, dataRoot: process.env.CARDBUSH_RUNTIME_PLUGIN_DATA_ROOT?.trim() || join(runtimeStateRoot || process.cwd(), 'plugin-data'),
  loadEnabled: () => loadEnabledProductRuntimeExtensions(pluginRoots, process.env.CARDBUSH_APPS_CONFIG_PATH?.trim() ?? ''),
  reportError: message => console.warn(`[runtime-plugin] Optional extensions are unavailable: ${message}`),
});

parentPort.on('message', (messageEvent) => {
  void handleMessage(messageEvent.data);
});

post({
  protocol: BUSH_RUNTIME_IPC_PROTOCOL,
  type: 'ready',
  capabilities: host.capabilities(),
});

function post(message: RuntimeIpcOutboundMessage) {
  parentPort.postMessage(runtimeIpcOutboundMessageSchema.parse(message));
}

function postCommandError(operationId: string, error: RuntimeProtocolError) {
  post({
    protocol: BUSH_RUNTIME_IPC_PROTOCOL,
    type: 'command_response',
    operationId,
    ok: false,
    error,
  });
}

function postStreamError(subscriptionId: string, error: RuntimeProtocolError) {
  post({
    protocol: BUSH_RUNTIME_IPC_PROTOCOL,
    type: 'stream_frame',
    subscriptionId,
    frame: { kind: 'error', error },
  });
}

function runtimeError(
  kind: RuntimeProtocolError['kind'],
  code: string,
  message: string,
  requestId?: string,
): RuntimeProtocolError {
  return {
    protocol: BUSH_RUNTIME_ERROR_PROTOCOL,
    kind,
    code,
    message,
    retryable: false,
    details: {},
    requestId,
  };
}

function runtimeErrorFromUnknown(
  error: unknown,
  requestId?: string,
  cancelled = false,
): RuntimeProtocolError {
  if (cancelled) {
    return runtimeError('cancelled', 'operation_cancelled', errorMessage(error), requestId);
  }
  const value = error && typeof error === 'object'
    ? error as Record<string, unknown>
    : {};
  const code = typeof value.code === 'string' && value.code.trim()
    ? value.code.trim()
    : 'runtime_command_failed';
  const details = value.details && typeof value.details === 'object' && !Array.isArray(value.details)
    ? value.details as Record<string, unknown>
    : {};
  return {
    protocol: BUSH_RUNTIME_ERROR_PROTOCOL,
    kind: value.kind === 'protocol' || value.kind === 'transport' ||
      value.kind === 'runtime' || value.kind === 'cancelled'
      ? value.kind
      : 'runtime',
    code,
    message: errorMessage(error),
    retryable: value.retryable === true,
    details,
    requestId,
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function positiveInteger(
  input: string | undefined,
  fallback: number,
): number;
function positiveInteger(
  input: string | undefined,
  fallback: undefined,
): number | undefined;
function positiveInteger(
  input: string | undefined,
  fallback: number | undefined,
): number | undefined {
  const value = Number(input);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}
