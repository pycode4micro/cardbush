import { McpCatalogRefresh, type CatalogSource, type CatalogRefreshTrace } from './mcpCatalogRefresh.mjs';
import { installBudget } from './pluginInstallBudget.js';
import { installationFacts } from './pluginDependencyReceipt.mjs';
import { pluginRootForManifest } from './pluginManifest.js';
import { pluginShutdownError } from './pluginFileOperations.js';
import {
  cp,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
} from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { uiText } from '@cardbush/platform/i18n';
import { clearDiagnosticFiles, emptyCleanup, mergeCleanup, scheduleDiagnosticRetention, type CleanupResult } from './cacheMaintenance.js';
import { storageInventory, type StorageInventoryRoot } from './storageInventory.mjs';

import {
  CardbushAppsConfigStore,
  ProductHost,
  ProductHostProtocolError,
  ProductModelConfigStore,
  ProductMcpConfigStore,
  ProductSubagentConfigStore,
  type ProductSandboxHost,
  type RuntimeAssetCategory,
} from '@cardbush/product-host';
import type { ElectronRuntimeBridge } from '@cardbush/bush-runtime-electron';
import { ElectronRuntimeTransport } from '@cardbush/bush-runtime-electron';
import { loadProductPluginCatalog, removeProductPlugin, withProductPluginLifecycle, type ProductPluginInstallOptions } from './productPlugins.js';
import { withLocalPluginCandidate, type LocalPluginCandidate } from './localPluginInstall.js';
import { PluginConnectionManager } from './pluginConnectionManagement.mjs';
import type { McpCredentialStore } from '@cardbush/bush-mcp-client';
import type { ClientCredentialsPrompt, ClientCredentialsAnswer } from './pluginConnectionManagement.mjs';
import {
  assertUserMcpServerId,
  assertReconnectableMcpServerId,
  mergeMcpServer,
  mcpServerPatchSchema,
  publicMcpServer,
  type McpServerPatch,
} from './productMcpManagement.mjs';
import {
  CLEAR_RUNTIME_SESSIONS_COMMAND,
  UPSERT_RUNTIME_PROVIDER_BINDING_COMMAND,
  SHUTDOWN_RUNTIME_COMMAND,
  runtimeProviderBindingResultSchema,
  APPLY_RUNTIME_MCP_SNAPSHOT_COMMAND,
  GET_RUNTIME_MCP_SNAPSHOT_COMMAND,
  BUSH_MCP_SNAPSHOT_PROTOCOL,
  mcpSnapshotSchema,
  mcpOAuthFromConfig,
  mcpSnapshotResultSchema,
} from '@cardbush/bush-protocol';

export interface ElectronProductHostControllerOptions {
  sandbox?: ProductSandboxHost;
  dataRoot: string;
  runtimeStateRoot: string;
  storageInventoryRoot?: StorageInventoryRoot;
  bundledSkillRoot: string;
  userSkillRoot: string;
  bundledPluginRoot: string;
  userPluginRoot: string;
  legacyModelConfigPaths?: string[];
  runtimeBridge: ElectronRuntimeBridge;
  credentials?: McpCredentialStore;
  requestClientCredentials?: (input: ClientCredentialsPrompt, signal: AbortSignal) => Promise<ClientCredentialsAnswer>;
  logRoots?: string[];
  clearApplicationCaches?: (clearBrowserCookies: boolean) => Promise<CleanupResult>;
  clearCrashReports?: () => Promise<CleanupResult>;
  onCatalogRefresh?: (trace: CatalogRefreshTrace) => void;
  prepareBundledMcp?: () => Promise<unknown>;
}

export class ElectronProductHostController {
  readonly #models: ProductModelConfigStore;
  readonly #apps: CardbushAppsConfigStore;
  readonly #userPluginRoot: string;
  readonly #mcp: ProductMcpConfigStore;
  readonly #refresh: McpCatalogRefresh;
  // Bind the restore observation to the actual publication object. Never reuse
  // another install's state, even for the same ID or configuration revision.
  #restored = new WeakMap<object, { id: string; snapshot: unknown }>();
  readonly #subagents: ProductSubagentConfigStore;
  readonly #runtime: ElectronRuntimeTransport;
  readonly #runtimeStateRoot: string;
  readonly #bundledSkillRoot: string;
  readonly #userSkillRoot: string;
  readonly #legacyModelConfigPaths: string[];
  readonly #dataRoot: string;
  readonly #host: ProductHost;
  readonly #pluginConnections: PluginConnectionManager;
  #legacyCredentialMigration?: Promise<void>;
  readonly #logRoots: string[];
  readonly #clearApplicationCaches?: ElectronProductHostControllerOptions['clearApplicationCaches'];
  readonly #applicationCacheClears = new Map<boolean, Promise<CleanupResult>>();
  readonly #clearCrashReports?: ElectronProductHostControllerOptions['clearCrashReports'];
  readonly #prepareBundledMcp?: ElectronProductHostControllerOptions['prepareBundledMcp'];
  readonly #stopDiagnosticRetention: () => Promise<void>;

  constructor(options: ElectronProductHostControllerOptions) {
    const dataRoot = resolve(options.dataRoot);
    this.#dataRoot = dataRoot;
    this.#logRoots = [...new Set([...(options.logRoots ?? []), join(dataRoot, 'logs')].map(root => resolve(root)))];
    this.#clearApplicationCaches = options.clearApplicationCaches;
    this.#clearCrashReports = options.clearCrashReports;
    this.#prepareBundledMcp = options.prepareBundledMcp;
    this.#refresh = new McpCatalogRefresh(options.onCatalogRefresh);
    this.#userPluginRoot = resolve(options.userPluginRoot);
    this.#runtimeStateRoot = resolve(options.runtimeStateRoot);
    this.#bundledSkillRoot = resolve(options.bundledSkillRoot);
    this.#userSkillRoot = resolve(options.userSkillRoot);
    this.#legacyModelConfigPaths = [...new Set(
      (options.legacyModelConfigPaths ?? []).map((candidate) => resolve(candidate)),
    )];
    this.#runtime = new ElectronRuntimeTransport(options.runtimeBridge);
    this.#models = new ProductModelConfigStore(join(dataRoot, 'config', 'models.json'));
    this.#apps = new CardbushAppsConfigStore(join(dataRoot, 'config', 'apps.json'), {
      loadCatalog: excludedIds => loadProductPluginCatalog([
        { path: options.bundledPluginRoot, source: 'bundled' },
        { path: options.userPluginRoot, source: 'user' },
      ], excludedIds),
    });
    this.#mcp = new ProductMcpConfigStore(join(dataRoot, 'config', 'mcp-servers.json'));
    this.#subagents = new ProductSubagentConfigStore(join(dataRoot, 'config', 'subagents.json'));
    this.#pluginConnections = new PluginConnectionManager({
      apps: this.#apps, mcp: this.#mcp, credentials: options.credentials,
      pluginDataRoot: join(this.#runtimeStateRoot, 'plugin-data'),
      requestCredentials: options.requestClientCredentials,
      refresh: () => this.refreshMcp(),
      runtime: async () => {
        const state = objectValue(await this.listMcpServers(), 'MCP management state');
        return { runtime: state.runtime, ...(typeof state.runtimeError === 'string' ? { runtimeError: state.runtimeError } : {}) };
      },
    });
    this.#host = new ProductHost({
      get: async () => {
        const snapshot = await this.#models.read();
        return this.#models.publicPayload(snapshot);
      },
      update: async (config) => {
        const snapshot = await this.#models.write(config);
        return this.#models.publicPayload(snapshot);
      },
      resolve: (modelId) => this.#resolveModel(modelId),
      updateReasoning: async (modelId, effort) => this.#models.publicPayload(await this.#models.updateReasoning(modelId, effort)),
    }, {
      clearConversations: () => this.#clearConversations(),
      clearLogsCache: () => this.#clearLogsCache(),
      clearCache: (clearBrowserCookies) => {
        if (clearBrowserCookies && !options.storageInventoryRoot?.desktop) {
          throw new ProductHostProtocolError('maintenance_unavailable', 'Browser cookie cleanup is only available on the desktop.');
        }
        return this.#clearCache(clearBrowserCookies);
      },
      storageInventory: () => storageInventory(this.#runtimeStateRoot,
        options.storageInventoryRoot ?? { path: dirname(dataRoot), desktop: false }, this.#logRoots),
      runtimeAssetPlan: () => Promise.resolve(this.#runtimeAssetPlan()),
      resetRuntimeAssets: (categories) => this.#resetRuntimeAssets(categories),
      diagnostics: () => this.#diagnostics(),
    }, {
      get: async () => this.#apps.read(),
      update: async (config) => this.#apps.write(config),
    }, {
      get: async () => this.#mcp.read(),
      update: async (config) => {
        if (!Array.isArray(config.servers)) throw new Error('servers must be an array.');
        return this.#mcp.write({
          expectedRevision: config.expectedRevision,
          servers: config.servers.map((server) => mergeMcpServer(undefined, server)),
        });
      },
    }, {
      get: async () => this.#subagents.read(),
    }, options.sandbox);
    this.#stopDiagnosticRetention = scheduleDiagnosticRetention(this.#logRoots);
  }

  async execute(command: unknown): Promise<unknown> {
    await this.#ensureLegacyModelCredentials();
    return this.#host.execute(command);
  }
  /** Trusted desktop host only; never expose this snapshot through renderer IPC. */
  async exportSharedConfiguration() {
    await this.#ensureLegacyModelCredentials();
    const [models, subagents] = await Promise.all([this.#models.read(), this.#subagents.read()]);
    const sandbox = await readFile(join(this.#dataRoot, 'config', 'sandbox.json'), 'utf8').then(text => JSON.parse(text), (error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; return undefined; });
    return { models, subagents, sandbox };
  }

  async resolveAutomationModel(modelId: string) {
    await this.#ensureLegacyModelCredentials();
    const config = await this.#models.read();
    if (!config.models.some(model => model.id === modelId)) throw new Error('The automation model was removed. Send a message in the target conversation with an available model.');
    return this.#resolveModel(modelId);
  }

  async resolveWebhookModel(modelId: string, language?: string) {
    await this.#ensureLegacyModelCredentials();
    return this.#resolveModel(modelId, uiText(language)('webhookConnection.modelUnavailable'));
  }

  async subagentModels() {
    const config = await this.#models.read();
    return config.models.map(({ id, model, maxContextTokens, maxOutputTokens, reasoningEffort }) => ({ id, model, maxContextTokens, maxOutputTokens, reasoningEffort }));
  }

  async resolveSubagentModel(modelId: string) {
    await this.#ensureLegacyModelCredentials();
    return this.#resolveModel(modelId, 'The selected clean Agent model is not configured. Use list_subagent_options section=settings to select an available model.');
  }

  /** Validate the Worker default using the same store and credential rules as a turn. */
  async checkDefaultModel(): Promise<string> {
    await this.#ensureLegacyModelCredentials();
    const snapshot = await this.#models.read();
    const selected = snapshot.models.find(item => item.id === snapshot.defaultModelId);
    if (!selected) throw new ProductHostProtocolError('product_model_not_configured', 'Configure a default model on the target Agent before delegating.');
    this.#requireModelCredential(selected);
    return selected.id;
  }

  refreshMcp(uninstallPluginId?: string, updatePluginId?: string, signal?: AbortSignal,
    source: 'startup' | 'directory' | 'watch' | 'explicit' = 'explicit'): Promise<unknown> {
    this.#restored = new WeakMap();
    const reason: CatalogSource = updatePluginId ? 'update' : uninstallPluginId ? 'uninstall' : source;
    return this.#refresh.request(reason, signal, abort => this.#submitMcp(abort, uninstallPluginId, updatePluginId));
  }

  async waitForMcpServer(id: string, signal: AbortSignal) {
    const snapshot = await this.#runtime.sendCommand({
      kind: GET_RUNTIME_MCP_SNAPSHOT_COMMAND, payload: { waitForServer: id },
    }, signal);
    return mcpSnapshotResultSchema.parse(snapshot);
  }

  async #submitMcp(signal: AbortSignal, uninstallPluginId?: string, updatePluginId?: string) {
    await this.#prepareBundledMcp?.();
    signal.throwIfAborted();
    const config = await this.#mcp.read();
    signal.throwIfAborted();
    const snapshot = mcpSnapshotSchema.parse({
      protocol: BUSH_MCP_SNAPSHOT_PROTOCOL,
      snapshotId: 'cardbush-product-mcp',
      revision: config.revision,
      servers: config.servers.filter((server) => server.enabled === true).map((server) => ({
        id: server.id,
        transport: server.transport === 'stdio' ? {
          kind: 'stdio', command: server.command, args: server.args ?? [],
          ...(server.cwd ? { cwd: server.cwd } : {}), env: server.env ?? {},
        } : {
          kind: server.transport === 'http' ? 'streamable_http' : server.transport,
          url: server.url, headers: server.headers ?? {},
          oauth: mcpOAuthFromConfig(server.oauth),
          auth: server.auth === 'none' ? 'none' : 'oauth',
        },
        defaultToolPolicy: { permission: 'ask', parallelSafe: false, visibleToChild: true },
        toolPolicies: {},
      })),
    });
    return this.#runtime.sendCommand(updatePluginId
      ? { kind: 'runtime.prepare_plugin_update', payload: { ...snapshot, updatePluginId } }
      : uninstallPluginId
      ? { kind: 'runtime.prepare_plugin_uninstall', payload: { ...snapshot, uninstallPluginId } }
      : { kind: APPLY_RUNTIME_MCP_SNAPSHOT_COMMAND, payload: snapshot }, signal);
  }

  async replacePlugin<T>(pluginId: string, replace: () => Promise<T>): Promise<T> {
    let suspended = false;
    let publication: T | undefined;
    try {
      publication = await this.#apps.withPluginUpdate(pluginId, async () => {
        suspended = true;
        const state = mcpSnapshotResultSchema.parse(await this.refreshMcp(undefined, pluginId));
        if (state.applicationError === 'plugin_service_drain_failed') throw pluginShutdownError(pluginId);
        if (state.applicationState !== 'applied' || state.applicationError) {
          throw new Error(state.applicationError || '插件调用尚未完成，请稍后重试更新。');
        }
        return replace();
      });
      return publication;
    } finally {
      // File replacement (or rollback) has settled and the original settings
      // have been restored. A reconnect failure must not misreport the commit.
      if (suspended) {
        const restore = this.refreshMcp();
        const generation = this.#restored;
        const snapshot = await restore.catch(error => console.warn('Plugin reconnect deferred:', pluginId, error));
        if (publication && typeof publication === 'object') generation.set(publication, { id: pluginId, snapshot });
      }
    }
  }

  async uninstallPlugin(pluginId: string) {
    return (await this.#removePlugin(pluginId)).snapshot;
  }

  async uninstallPluginForTool(pluginId: string, signal: AbortSignal) {
    const result = await this.#removePlugin(pluginId, { ignoreMissing: true, signal });
    if (result.pending) return { plugin_id: pluginId, status: 'removal_pending', phase: result.pending, installed: true, enabled: false };
    return { plugin_id: pluginId, status: result.removed ? 'uninstalled' : 'already_absent', installed: false };
  }

  async #removePlugin(pluginId: string, options?: { ignoreMissing: boolean; signal: AbortSignal }) {
    let removed = false;
    let pending: string | undefined;
    const snapshot = await withProductPluginLifecycle(this.#userPluginRoot, pluginId, () => this.#apps.uninstall(pluginId, async (plugin, commit, otherPlugins, pendingSnapshot) => {
      const state = mcpSnapshotResultSchema.parse(await this.refreshMcp(plugin.id, undefined, options?.signal));
      if (state.applicationError === 'plugin_service_drain_failed') throw pluginShutdownError(plugin.id);
      if (state.applicationState !== 'applied' || state.applicationError) {
        if (options && state.applicationState === 'pending' && !state.applicationError) {
          pending = state.applicationPhase ?? 'waiting_for_runtime';
          return pendingSnapshot;
        }
        throw new Error(state.applicationError || '插件调用尚未完成，请稍后重试卸载。');
      }
      await this.#pluginConnections.clearPluginCredentials(plugin, otherPlugins);
      const result = await removeProductPlugin(plugin, this.#userPluginRoot, [
        { root: join(dirname(this.#userPluginRoot), 'plugin-data'), name: plugin.id },
        { root: join(this.#runtimeStateRoot, 'plugin-data'), name: createHash('sha256').update(plugin.id).digest('hex').slice(0, 24) },
      ], commit);
      removed = true;
      return result;
    }, options));
    return { snapshot, removed, pending };
  }

  pluginInstallOptions(pluginId: string, signal: AbortSignal, update?: { installedVersion: string; candidateVersion: string }): ProductPluginInstallOptions {
    return { expectedId: pluginId, signal, expectedVersion: update?.candidateVersion, checkNewPackage: async id => {
      const plugin = (await this.#apps.read()).plugins.find(item => item.id === id);
      if (plugin?.removalPending) throw new Error('Finish uninstalling this plugin before reinstalling it.');
      if (update) {
        if (!plugin?.installed || plugin.source !== 'user' || plugin.version !== update.installedVersion) throw new Error('The installed package changed or cannot be replaced. Inspect it again.');
        return true;
      }
      if (plugin?.installed) throw Object.assign(new Error('The plugin is already installed.'), { code: 'plugin_already_installed' });
      if (plugin) throw new Error('This plugin is already managed by CardBush. Use the product plugin page to change its state.');
    } };
  }

  withLocalPlugin<T>(sourcePath: string, use: (candidate: LocalPluginCandidate) => Promise<T>) {
    return withLocalPluginCandidate(sourcePath, this.#userPluginRoot, (id, replace) => this.replacePlugin(id, replace), use);
  }

  async pluginInstallation(pluginId: string) {
    const state = await this.#apps.read();
    const plugin = state.plugins.find(item => item.id === pluginId);
    if (!plugin || !plugin.installed || plugin.removalPending) return undefined;
    const manifestDirectory = basename(dirname(plugin.manifestPath));
    const format = manifestDirectory === '.codex-plugin' ? 'openai'
      : manifestDirectory === '.claude-plugin' || basename(plugin.manifestPath) === '.cardbush-marketplace.json' ? 'claude' : 'agent-plugins';
    const { connections, runtime } = await this.#pluginConnections.list(pluginId);
    const snapshot = mcpSnapshotResultSchema.safeParse(runtime).data;
    const mcp = connections.map(connection => {
      const service = snapshot?.servers.find(server => server.id === connection.serverId);
      const status = !state.serviceEnabled || !plugin.enabled || connection.settings.enabled === false ? 'disabled'
        : connection.configurationError ? 'configuration_required'
        : !snapshot ? 'unverified' : service?.updateState ?? service?.health ?? 'not_connected';
      return { server_id: connection.serverId, status, tool_count: service?.tools.length ?? 0,
        ...(status === 'ready' ? { discovery: service?.tools.length ? 'tools_available' : 'empty_catalog',
          tool_names: (service?.tools ?? []).slice(0, 12).map(tool => tool.remoteName).filter(name => name.length <= 128) }
          : service?.lastFailure?.code ? { error_code: service.lastFailure.code } : {}) };
    });
    return {
      plugin_id: plugin.id, version: plugin.version, format, source: plugin.source,
      ...(plugin.source === 'user' ? { installation: await installationFacts(pluginRootForManifest(plugin.manifestPath)) } : {}),
      installed: true, enabled: state.serviceEnabled && plugin.enabled, mcp,
    };
  }

  /** Verify only the installed plugin through the normal lazy connection path.
   * Publication is already committed. Never repeat an install on a probe failure. */
  async verifyPluginInstallation(pluginId: string, signal?: AbortSignal, publication?: object) {
    const check = AbortSignal.timeout(installBudget.verification);
    const abort = signal ? AbortSignal.any([signal, check]) : check;
    const restored = publication && this.#restored.get(publication);
    if (publication) this.#restored.delete(publication);
    const snapshot = restored?.id === pluginId ? restored.snapshot
      : await this.refreshMcp(undefined, undefined, abort).catch(() => undefined);
    const application = mcpSnapshotResultSchema.safeParse(snapshot).data;
    const read = () => this.pluginInstallation(pluginId).catch(() => null);
    let saved = await read();
    const failures = new Set<string>();
    const applied = application && (!application.applicationState || application.applicationState === 'applied');
    if (saved?.enabled && applied) {
      const idle = saved.mcp.filter(item => item.status === 'idle');
      for (const { server_id } of idle) {
        try {
          abort.throwIfAborted();
          assertReconnectableMcpServerId(server_id);
          await this.#runtime.sendCommand({ kind: 'runtime.mcp_reconnect', payload: { serverId: server_id } }, abort);
        } catch { failures.add(server_id); }
      }
      if (idle.length) saved = await read();
    }
    const state = { application_state: application?.applicationState ?? 'unverified', application_phase: application?.applicationPhase };
    if (saved === undefined) return { ...state, plugin_id: pluginId, installed: false };
    if (saved === null) return { ...state, plugin_id: pluginId, installed: true, verification: 'unverified' };
    return { ...state, ...saved, mcp: saved.mcp.map(item => {
      if (item.status === 'disabled' || item.status === 'configuration_required') return item;
      // A failed or deferred refresh may still expose the previous version's tools.
      if (!applied || (failures.has(item.server_id) && item.status === 'idle') || (abort.aborted && item.status !== 'ready')) {
        return { server_id: item.server_id, status: 'unverified', tool_count: 0,
          error_code: signal?.aborted ? 'verification_cancelled' : check.aborted ? 'verification_timeout'
            : state.application_state === 'pending' ? 'catalog_pending' : 'verification_failed' };
      }
      return item;
    }) };
  }

  async listMcpServers(): Promise<unknown> {
    const config = await this.#mcp.read();
    const configuration = { revision: config.revision, servers: config.servers.map(publicMcpServer) };
    try {
      const snapshot = await this.#runtime.sendCommand({ kind: GET_RUNTIME_MCP_SNAPSHOT_COMMAND, payload: {} });
      return { configuration, runtime: snapshot == null ? null : mcpSnapshotResultSchema.parse(snapshot) };
    } catch (error) {
      return { configuration, runtime: null, runtimeError: error instanceof Error ? error.message : String(error) };
    }
  }

  async configureMcpServer(input: McpServerPatch, signal?: AbortSignal): Promise<unknown> {
    const patch = mcpServerPatchSchema.parse(input);
    assertUserMcpServerId(patch.id);
    const config = await this.#mcp.updateServer(patch.id, (current) => {
      signal?.throwIfAborted();
      return mergeMcpServer(current, patch);
    });
    return this.#applyMcpConfiguration(config.revision);
  }

  listPluginConnections(pluginId?: string) { return this.#pluginConnections.list(pluginId); }
  pluginTroubleshootingContext(pluginId: string, componentId: string) { return this.#pluginConnections.troubleshootingContext(pluginId, componentId); }
  configurePluginConnection(input: unknown, signal?: AbortSignal) { return this.#pluginConnections.configure(input, signal); }
  savePluginConnections(input: unknown) { return this.#pluginConnections.save(input); }
  requestPluginCredentials(input: unknown, signal: AbortSignal) { return this.#pluginConnections.requestCredentials(input, signal); }

  async removeMcpServer(id: string, signal?: AbortSignal): Promise<unknown> {
    assertUserMcpServerId(id);
    const config = await this.#mcp.updateServer(id, () => {
      signal?.throwIfAborted();
      return undefined;
    });
    return this.#applyMcpConfiguration(config.revision);
  }

  async #applyMcpConfiguration(configurationRevision: number): Promise<unknown> {
    let applicationError: string | undefined;
    try {
      await this.refreshMcp();
    } catch (error) {
      applicationError = error instanceof Error ? error.message : String(error);
    }
    return {
      saved: true,
      configurationRevision,
      ...objectValue(await this.listMcpServers(), 'MCP management state'),
      ...(applicationError ? { applicationError } : {}),
    };
  }

  async shutdown(): Promise<void> {
    await this.stopMaintenance();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.#runtime.sendCommand({ kind: SHUTDOWN_RUNTIME_COMMAND, payload: {} }),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Runtime shutdown timed out.')), 6_000); }),
      ]);
    } finally { clearTimeout(timer); }
  }

  stopMaintenance(): Promise<void> {
    this.#refresh.close();
    return this.#stopDiagnosticRetention();
  }

  async #ensureLegacyModelCredentials(): Promise<void> {
    this.#legacyCredentialMigration ??= this.#migrateLegacyModelCredentials();
    await this.#legacyCredentialMigration;
  }

  async #migrateLegacyModelCredentials(): Promise<void> {
    for (const legacyPath of this.#legacyModelConfigPaths) {
      try {
        const payload = JSON.parse(await readFile(legacyPath, 'utf8')) as unknown;
        const imported = await this.#models.migrateMissingCredentials(payload);
        if (imported > 0) {
          console.info(
            `[product-host] imported ${imported} missing model credential(s) from legacy storage`,
          );
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        console.warn(
          '[product-host] legacy model credential migration skipped:',
          error instanceof Error ? error.message : String(error),
        );
      }
    }
  }

  async #clearConversations(): Promise<Record<string, unknown>> {
    return objectValue(await this.#runtime.sendCommand({ kind: CLEAR_RUNTIME_SESSIONS_COMMAND, payload: {} }), 'clear sessions result');
  }

  async #clearLogsCache(): Promise<Record<string, unknown>> {
    const results: CleanupResult[] = [];
    for (const root of this.#logRoots) {
      try { results.push(await clearDiagnosticFiles(root)); }
      catch (error) { results.push({ counts: {}, errors: [error instanceof Error ? error.message : String(error)] }); }
    }
    if (this.#clearCrashReports) results.push(await this.#clearCrashReports());
    const result = mergeCleanup(...results);
    return { target: 'logs-cache', cleared: result.counts.files! > 0, ...result };
  }

  async reconnectMcpServer(id: string, signal?: AbortSignal): Promise<unknown> {
    signal?.throwIfAborted();
    assertReconnectableMcpServerId(id);
    // Load any newly installed package/configuration before targeting the service.
    await this.refreshMcp();
    signal?.throwIfAborted();
    const snapshot = await this.#runtime.sendCommand({ kind: 'runtime.mcp_reconnect', payload: { serverId: id } }, signal);
    return { serverId: id, runtime: mcpSnapshotResultSchema.parse(snapshot) };
  }

  async #clearCache(clearBrowserCookies: boolean): Promise<Record<string, unknown>> {
    // Host-owned caches have their own cleanup and leases. Runtime history
    // reference collection has a separate lifetime and is not a prerequisite.
    let clear = this.#applicationCacheClears.get(clearBrowserCookies);
    if (!clear) {
      clear = Promise.all(this.#applicationCacheClears.values())
        .then(() => this.#clearApplicationCaches?.(clearBrowserCookies) ?? emptyCleanup())
        .catch(error => ({ counts: {}, errors: [error instanceof Error ? error.message : String(error)] }))
        .finally(() => { this.#applicationCacheClears.delete(clearBrowserCookies); });
      this.#applicationCacheClears.set(clearBrowserCookies, clear);
    }
    const result = mergeCleanup(await clear);
    return { target: 'application-cache', cleared: Object.values(result.counts).some(count => count > 0), ...result };
  }

  #runtimeAssetPlan(): Record<string, unknown> {
    return {
      protocol: 'cardbush.runtime_asset_reset.v1',
      target: 'runtime-assets',
      categories: {
        prompts: { authority: 'typescript_runtime', reset_mode: 'compiled_defaults' },
        skills: {
          authority: 'product_host',
          source_path: this.#bundledSkillRoot,
          target_path: this.#userSkillRoot,
        },
      },
      requires_confirmation: true,
      requires_idle_runtime: true,
      destructive: true,
      removes_runtime_customizations: true,
      restart_required_after_change: false,
    };
  }

  async #resetRuntimeAssets(
    categories: RuntimeAssetCategory[],
  ): Promise<Record<string, unknown>> {
    const selected = [...new Set(categories)];
    let changed = false;
    const categoryResults: Record<string, unknown> = {};
    for (const category of selected) {
      if (category === 'skills') {
        const seed = await treeCounts(this.#bundledSkillRoot);
        if (seed.files === 0) {
          throw new ProductHostProtocolError(
            'runtime_asset_seed_unavailable',
            'The bundled Skill seed is unavailable; existing Product Skills were not changed.',
          );
        }
        const before = await treeCounts(this.#userSkillRoot);
        await replaceDirectoryFromSeed(this.#bundledSkillRoot, this.#userSkillRoot);
        const after = await treeCounts(this.#userSkillRoot);
        const skillChanged = before.files !== after.files ||
          before.bytes !== after.bytes || before.directories !== after.directories;
        changed ||= skillChanged;
        categoryResults.skills = {
          changed: skillChanged,
          files: after.files,
          bytes: after.bytes,
        };
      } else {
        // Prompt defaults are compiled into the Agent package.
        categoryResults[category] = { changed: false, reset_mode: 'compiled_or_product_policy' };
      }
    }
    return {
      protocol: 'cardbush.runtime_asset_reset.v1',
      target: 'runtime-assets',
      selected_categories: selected,
      changed,
      restart_required: false,
      categories: categoryResults,
    };
  }

  async #diagnostics(): Promise<Record<string, unknown>> {
    const [runtime, product] = await Promise.all([
      treeCounts(this.#runtimeStateRoot),
      treeCounts(this.#dataRoot),
    ]);
    const logFiles = (await Promise.all(this.#logRoots.map(root => recentFiles(root, 50)))).flat();
    return {
      protocol: 'cardbush.product_diagnostics.v1',
      chain: [{
        source: 'electron_runtime',
        root: this.#runtimeStateRoot,
        files: runtime.files,
        bytes: runtime.bytes,
      }],
      toolFailures: logFiles.map((file) => ({ source: 'product_host', file })),
      storage: {
        runtime,
        product,
      },
    };
  }

  async #resolveModel(modelId: string, missingModelMessage?: string): Promise<Record<string, unknown>> {
    const snapshot = await this.#models.read();
    const exact = snapshot.models.find((item) => item.id === modelId);
    if (!exact && missingModelMessage) throw new ProductHostProtocolError('product_model_not_configured', missingModelMessage);
    const selected = exact ?? snapshot.models.find((item) => item.id === snapshot.defaultModelId) ?? snapshot.models[0];
    if (!selected) {
      throw new ProductHostProtocolError(
        'product_model_not_configured',
        'No Product model is configured.',
      );
    }
    this.#requireModelCredential(selected);
    const configured = runtimeProviderBindingResultSchema.parse(
      await this.#runtime.sendCommand({
        kind: UPSERT_RUNTIME_PROVIDER_BINDING_COMMAND,
        payload: {
          protocol: 'bush.provider_binding_config.v1',
          bindingId: selected.id,
          adapter: selected.apiProtocol ?? 'openai_responses',
          anthropicThinkingMode: selected.anthropicThinkingMode,
          apiKey: selected.apiKey,
          authentication: selected.authentication,
          baseURL: selected.baseURL,
          defaultHeaders: selected.defaultHeaders ?? {},
        },
      }),
    );
    if (configured.status !== 'configured' || !configured.binding) {
      throw new ProductHostProtocolError(
        'product_model_binding_failed',
        `Runtime rejected model ${selected.id}.`,
      );
    }
    return {
      protocol: 'cardbush.product_model_resolution.v1',
      modelId: selected.id,
      provider: selected.provider,
      model: selected.model,
      binding: configured.binding,
      reasoningEffort: selected.reasoningEffort,
      maxContextTokens: selected.maxContextTokens,
      maxOutputTokens: selected.maxOutputTokens,
    };
  }

  #requireModelCredential(selected: { id: string; apiKey: string; authentication?: { kind: string } }) {
    if (!selected.apiKey && selected.authentication?.kind !== 'chatgpt') {
      throw new ProductHostProtocolError('product_model_credential_missing', `Model ${selected.id} has no provider credential.`);
    }
  }
}

function objectValue(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ProductHostProtocolError('invalid_product_host_tool', `${label} must be an object`);
  }
  return value as Record<string, unknown>;
}


interface TreeCounts {
  files: number;
  directories: number;
  bytes: number;
}

async function treeCounts(root: string): Promise<TreeCounts> {
  const counts: TreeCounts = { files: 0, directories: 0, bytes: 0 };
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return counts;
    throw error;
  }
  for (const entry of entries) {
    const path = join(root, entry.name);
    if (entry.isDirectory() && !entry.isSymbolicLink()) {
      counts.directories += 1;
      const child = await treeCounts(path);
      counts.files += child.files;
      counts.directories += child.directories;
      counts.bytes += child.bytes;
    } else if (entry.isFile()) {
      counts.files += 1;
      counts.bytes += (await stat(path)).size;
    }
  }
  return counts;
}

async function replaceDirectoryFromSeed(source: string, target: string): Promise<void> {
  const parent = dirname(target);
  await mkdir(parent, { recursive: true });
  const temporary = join(parent, `.${target.split(/[\\/]/).at(-1)}.${process.pid}.tmp`);
  const backup = join(parent, `.${target.split(/[\\/]/).at(-1)}.${process.pid}.bak`);
  await rm(temporary, { recursive: true, force: true });
  await rm(backup, { recursive: true, force: true });
  await mkdir(temporary, { recursive: true });
  try {
    if ((await stat(source)).isDirectory()) {
      await cp(source, temporary, { recursive: true, force: true });
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  let movedExisting = false;
  try {
    await rename(target, backup);
    movedExisting = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  try {
    await rename(temporary, target);
  } catch (error) {
    if (movedExisting) await rename(backup, target).catch(() => undefined);
    throw error;
  }
  if (movedExisting) await rm(backup, { recursive: true, force: true });
}

async function recentFiles(root: string, limit: number): Promise<string[]> {
  const files: Array<{ path: string; time: number }> = [];
  async function visit(directory: string) {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isDirectory() && !entry.isSymbolicLink()) await visit(path);
      else if (entry.isFile()) files.push({ path, time: (await stat(path)).mtimeMs });
    }
  }
  await visit(root);
  return files.sort((left, right) => right.time - left.time).slice(0, limit).map((item) => item.path);
}
