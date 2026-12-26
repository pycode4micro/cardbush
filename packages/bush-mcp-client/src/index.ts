import { attachMcpResultFallback, McpResultValidationError } from "./resultFallback.js";
import { connectThreadService, isThreadReceiver, type ThreadHost } from './agentThreads.js';
import { EVENTS, EventsClient } from './eventsClient.js';
import { McpResourceSubscriptions } from './resourceSubscriptions.js';
export { mcpSubscriptionFingerprint } from './agentThreads.js';
import { projectMcpResult } from './modelResult.js';
import { mcpDiscoveryError, mcpDiscoveryIssue, startupFailure } from './discoveryFailure.js';
export { mcpDiscoveryError, mcpDiscoveryIssue } from './discoveryFailure.js';
import { mcpInputDecoder } from './inputValidation.js';
import { fileOperationPermission } from './fileOperationPermissions.js';
export { attachMcpResultFallback, McpResultValidationError } from "./resultFallback.js";
import { createHash } from "node:crypto";
import { StringDecoder } from 'node:string_decoder';
import { isDeepStrictEqual } from 'node:util';
import { McpInteractiveCalls, McpToolTimeoutError, ScopedMcpClient, type McpElicitationHandler } from './elicitation.js';
import { McpOAuthCoordinator, McpAuthenticationRequired, McpOAuthConfigurationRequired, credentialKey } from './oauth.js';
import { mcpHeaderFetch } from './headerHelper.js';
import { createOpenAiTransport, scopeOpenAiClient, attachOpenAiCatalogAdapter, type OpenAiTokenProvider } from './openaiHosted.js';
import { OpenAiAuthError } from './openaiAuth.js';
export * from './openaiAuth.js';
export { createOpenAiTransport, type OpenAiTokenProvider } from './openaiHosted.js';
export { McpOAuthCoordinator, credentialKey, McpAuthenticationRequired, McpOAuthConfigurationRequired, type McpCredentialStore, type CredentialState } from './oauth.js';
export type { McpElicitationHandler } from './elicitation.js';
export { validateMcpFormResponse } from './elicitation.js';

import {
  Client,
  SdkErrorCode,
  SSEClientTransport,
  StreamableHTTPClientTransport,
  UnauthorizedError,
  type OAuthClientProvider,
  type Tool as McpTool,
  type Transport,
  type ClientOptions,
} from "@modelcontextprotocol/client";
import { ManagedStdioClientTransport, McpProcessError } from './managedStdio.js';
import { isResourceAdmissionError } from '@cardbush/bush-runtime/processes';
import {
  BUSH_MCP_SNAPSHOT_RESULT_PROTOCOL,
  MCP_THREAD_SERVICE,
  actionManifestTemplateSchema,
  mcpSnapshotSchema,
  type McpServerSnapshot,
  type McpSnapshot,
  type McpSnapshotResult,
  type McpToolPolicy,
  type ActionManifestTemplate,
} from "@cardbush/bush-protocol";
import {
  localCommandExecutionChannel,
  TOOL_SCHEMA_BATCH_LIMIT,
  type ToolHandlerContext,
  type ToolRegistration,
  ToolRegistry,
  toolTurnResources,
  withToolFailureFacts,
} from "@cardbush/bush-runtime";

interface ConnectedServer {
  subscriptions?: McpResourceSubscriptions;
  threads?: ReturnType<typeof connectThreadService>;
  config: McpServerSnapshot;
  client: Client;
  transport: Transport;
  health: "ready" | "restarting" | "unavailable" | "auth_required" | "configuration_required";
  restartAttempts: number;
  readySince?: number;
  lastError?: string;
  lastFailure?: { code: string; message: string; occurredAt: string; details?: Record<string, unknown> };
  waitingForResources?: boolean;
  restartPromise?: Promise<void>;
  authorization?: Promise<void>;
  authorizationAbort?: AbortController;
  recoveryAbort?: AbortController;
  pendingClient?: Client;
  pendingTransport?: Transport;
  retired: boolean;
  draining?: boolean;
  activeUses?: number;
  retirement?: Promise<void>;
  tools: Array<{
    remote: McpTool;
    runtimeName: string;
    policy: McpToolPolicy;
    manifest: ActionManifestTemplate;
  }>;
}

interface ConnectionUpdate {
  config: McpServerSnapshot;
  controller: AbortController;
  state: 'queued' | 'connecting' | 'waiting_for_resources' | 'waiting_for_catalog' | 'failed';
  startup?: Promise<void>;
  drainFailure?: McpProcessError;
  retryAt?: number;
  connection?: ConnectedServer;
  error?: string;
  failure?: ConnectedServer['lastFailure'];
}

export interface McpClientManagerOptions {
  threadHost?: ThreadHost;
  network?: (server: McpServerSnapshot, signal?: AbortSignal) => Promise<{ fetch: typeof fetch; env: Record<string, string> }>;
  closeOAuthOnClose?: boolean;
  openai?: { getToken: OpenAiTokenProvider; fetch?: typeof fetch };
  oauth?: McpOAuthCoordinator;
  onElicitation?: McpElicitationHandler;
  onAuthenticationRequired?: (request: { serverId: string; sessionId: string; turnId: string; toolCallId: string }, signal: AbortSignal) => Promise<boolean>;
  registry: ToolRegistry;
  /** Host-owned servers allowed to declare desktop-control lease cleanup. Never inferred from remote metadata alone. */
  turnControlServers?: readonly string[];
  /** Optional embedding-host publication barrier; desktop updates use per-connection call lifetimes. */
  canApply?: () => boolean;
  createClient?: (server: McpServerSnapshot, options?: Pick<ClientOptions, 'listChanged'>) => Client;
  createTransport?: (server: McpServerSnapshot) => Transport;
  wait?: (milliseconds: number) => Promise<void>;
  closeTimeoutMs?: number;
  maxConcurrentConnections?: number;
  maxRestartAttempts?: number;
  onServiceStateChange?: (state: {
    serverId: string;
    health: "ready" | "restarting" | "unavailable" | "auth_required" | "configuration_required";
    restartAttempts: number;
    transportKind: McpServerSnapshot["transport"]["kind"];
    recoveryOwner: "cardbush_supervisor";
    error?: string;
    failure?: ConnectedServer['lastFailure'];
  }) => void;
  onServerStderr?: (entry: { serverId: string; message: string }) => void;
}

type TransportFactory = (server: McpServerSnapshot, signal?: AbortSignal) => Transport | Promise<Transport>;

/**
 * Applies product-owned MCP configuration snapshots to the Runtime Tool catalog.
 * It performs no task routing and never infers permission or concurrency policy
 * from a Tool name or description.
 */
export class McpClientManager {
  readonly #options: McpClientManagerOptions;
  readonly #openai?: McpClientManagerOptions['openai'];
  readonly #oauth?: McpOAuthCoordinator;
  readonly #interactive: McpInteractiveCalls;
  readonly #registry: ToolRegistry;
  readonly #turnResources: ReturnType<typeof toolTurnResources>;
  readonly #canApply: () => boolean;
  readonly #createClient: (server: McpServerSnapshot) => Client;
  readonly #createTransport: TransportFactory;
  readonly #wait: (milliseconds: number) => Promise<void>;
  readonly #closeTimeoutMs: number;
  readonly #maxConcurrentConnections: number;
  readonly #maxRestartAttempts: number;
  readonly #onServiceStateChange?: McpClientManagerOptions["onServiceStateChange"];
  readonly #onServerStderr?: McpClientManagerOptions["onServerStderr"];
  readonly #onAuthenticationRequired?: McpClientManagerOptions['onAuthenticationRequired'];
  #connections: ConnectedServer[] = [];
  #snapshot?: McpSnapshot;
  #pending?: McpSnapshot;
  #applicationError?: string;
  #retryTimer?: ReturnType<typeof setTimeout>;
  readonly #updates = new Map<string, ConnectionUpdate>();
  readonly #running = new Set<Promise<void>>();
  readonly #cleanup = new Set<Promise<void>>();
  readonly #drainChecks = new Set<{ pluginId: string; failed?: boolean }>();
  readonly #observers = new Set<() => void>();
  readonly #transitions = new Map<string, Promise<unknown>>();
  readonly #forks = new Set<McpClientManager>();
  readonly #pendingCatalogs = new WeakMap<Client, McpTool[]>();
  #parent?: McpClientManager;
  #closePromise?: Promise<void>;
  #pumpScheduled = false;
  #atomicUpdate = false;
  #closed = false;

  refresh(serverId: string, snapshot: McpSnapshot): Promise<McpSnapshotResult> {
    return this.refreshServers([serverId], snapshot);
  }

  refreshServers(serverIds: string[], snapshot: McpSnapshot): Promise<McpSnapshotResult> {
    return this.#applyAndWait(snapshot, serverIds);
  }

  async invalidateOpenAiConnections(): Promise<void> {
    for (const [id, update] of [...this.#updates]) {
      if (update.config.transport.kind === 'stdio' || update.config.transport.auth !== 'openai') continue;
      this.#discardUpdate(id, update);
      this.#updates.set(id, { config: update.config, controller: new AbortController(), state: 'failed', error: 'OpenAI account changed; reconnect this application.' });
    }
    await Promise.all(this.#connections.filter(item => item.config.transport.kind !== 'stdio' && item.config.transport.auth === 'openai').map(async connection => {
      connection.health = 'auth_required'; connection.lastError = 'OpenAI account changed; reconnect this application.';
      connection.authorizationAbort?.abort();
      this.#publishServiceState(connection, 'cardbush_supervisor');
      await closeConnection(connection.client, connection.transport, this.#closeTimeoutMs);
    }));
  }

  /** Manual and tool-initiated login report failures through the same connection state. */
  async login(server: McpServerSnapshot, signal?: AbortSignal): Promise<void> {
    if (server.transport.kind !== 'stdio' && server.transport.auth === 'openai') {
      throw new OpenAiAuthError();
    }
    if (!this.#oauth) throw new McpAuthenticationRequired();
    try { await this.#oauth.login(server, signal); }
    catch (error) {
      const connection = this.#connections.find(item => item.config.id === server.id);
      // A late failure from an older configuration must not overwrite its replacement.
      if (connection && server.transport.kind !== 'stdio' && connection.config.transport.kind !== 'stdio'
        && credentialKey(connection.config) === credentialKey(server)) this.#recordAuthenticationFailure(connection, error);
      throw error;
    }
  }

  constructor(options: McpClientManagerOptions) {
    this.#options = options;
    this.#openai = options.openai;
    this.#oauth = options.oauth;
    this.#onAuthenticationRequired = options.onAuthenticationRequired;
    this.#interactive = new McpInteractiveCalls(options.onElicitation);
    this.#registry = options.registry;
    this.#turnResources = toolTurnResources(this.#registry);
    this.#canApply = options.canApply ?? (() => true);
    this.#createClient = server => {
      const listChanged: ClientOptions['listChanged'] = { tools: { onChanged: (error, tools) => {
        if (error) {
          this.#onServerStderr?.({ serverId: server.id, message: `Tool catalog refresh failed: ${errorMessage(error)}` });
          return;
        }
        if (tools) this.#receiveToolCatalog(client, tools);
      } } };
      const client = options.createClient?.(server, { listChanged }) ?? createClient(server, this.#interactive, listChanged);
      if (server.transport.kind !== 'stdio' && server.transport.auth === 'openai') scopeOpenAiClient(client, server.transport.openaiAppId!);
      return client;
    };
    const create: TransportFactory = options.createTransport ?? (async (server, signal) => {
      const network = await options.network?.(server, signal);
      signal?.throwIfAborted();
      const oauthProvider = server.transport.kind !== 'stdio' && server.transport.auth !== 'none' && server.transport.auth !== 'openai' &&
        !Object.keys(server.transport.headers).some(key => key.toLowerCase() === 'authorization') ? this.#oauth?.provider(server) : undefined;
      const transportNetwork = oauthProvider ? {
        fetch: this.#oauth!.fetchForTransport(server, network?.fetch), env: network?.env ?? {},
      } : network;
      return server.transport.kind !== 'stdio' && server.transport.auth === 'openai'
        ? createOpenAiTransport(server, this.#openai?.getToken, network?.fetch ?? this.#openai?.fetch)
        : createTransport(server, oauthProvider, transportNetwork);
    });
    this.#createTransport = async (server, signal) => {
      const transport = await create(server, signal);
      if (transport instanceof ManagedStdioClientTransport) {
        transport.onDrainFailure = (code, stage) => {
          console.warn('[mcp-service-drain]', { pluginId: server.pluginId, serverId: server.id, code, stage });
          // A superseding reconnect may be waiting for this generation as well.
          // Fail only the transition in flight, never poison a subsequent explicit retry.
          const update = this.#updates.get(server.id);
          if (update) update.drainFailure = new McpProcessError('Previous MCP service shutdown was not confirmed.', code,
            { details: { stage } });
          for (const check of this.#drainChecks) if (check.pluginId === server.pluginId) check.failed = true;
        };
      }
      return transport;
    };
    this.#wait = options.wait ?? delay;
    this.#closeTimeoutMs = options.closeTimeoutMs ?? 1_000;
    this.#maxConcurrentConnections = options.maxConcurrentConnections ?? 4;
    this.#maxRestartAttempts = options.maxRestartAttempts ?? 3;
    if (!Number.isSafeInteger(this.#maxConcurrentConnections) || this.#maxConcurrentConnections < 1) {
      throw new Error('maxConcurrentConnections must be a positive integer.');
    }
    if (!Number.isSafeInteger(this.#maxRestartAttempts) || this.#maxRestartAttempts < 1) {
      throw new Error('maxRestartAttempts must be a positive integer.');
    }
    this.#onServiceStateChange = options.onServiceStateChange;
    this.#onServerStderr = options.onServerStderr;
  }

  snapshot(): McpSnapshotResult | undefined {
    const desired = this.#pending ?? this.#snapshot;
    if (!desired) return undefined;
    const removed = this.#connections.filter(c => !desired.servers.some(s => s.id === c.config.id));
    const ids = [...desired.servers.map(s => s.id), ...removed.map(c => c.config.id)];
    const pendingServerIds = [...this.#updates].filter(([, update]) => update.state !== 'failed' || this.#applicationError).map(([id]) => id).concat(removed.map(c => c.config.id));
    const connecting = [...this.#updates.values()].some(update => update.state === 'connecting' ||
      (update.state === 'queued' && (!this.#replacement(update) || this.#canApply() && !this.#replacement(update)?.activeUses)));
    const waitingForCalls = [...this.#updates.values()].some(update => Boolean(this.#replacement(update)?.activeUses));
    const waitingForResources = [...this.#updates.values()].some(update => update.state === 'waiting_for_resources');
    return structuredClone({
      protocol: BUSH_MCP_SNAPSHOT_RESULT_PROTOCOL,
      snapshotId: desired.snapshotId,
      revision: this.#snapshot?.snapshotId === desired.snapshotId ? this.#snapshot.revision : desired.revision,
      applicationState: this.#pending ? (this.#applicationError ? 'failed' : 'pending') : 'applied',
      backgroundConnectionPending: Boolean(this.#pending && !this.#applicationError && !this.#atomicUpdate &&
        !removed.length && [...this.#updates.values()].every(update =>
          update.state !== 'waiting_for_catalog' && !this.#replacement(update)?.activeUses)),
      ...(this.#pending ? { pendingRevision: desired.revision, pendingServerIds,
        ...(!this.#applicationError ? { applicationPhase: connecting ? 'connecting' : waitingForResources ? 'waiting_for_resources' : waitingForCalls ? 'waiting_for_calls' : 'waiting_for_idle' } : {}),
      } : {}),
      ...(this.#applicationError ? { applicationError: this.#applicationError } : {}),
      servers: ids.map(id => {
        const current = this.#connections.find(c => c.config.id === id);
        const update = this.#updates.get(id);
        const lastError = update?.error ?? update?.connection?.lastError ?? (!update ? current?.lastError : undefined);
        const lastFailure = update ? update.failure ?? update.connection?.lastFailure : current?.lastFailure;
        return {
          id,
          negotiatedProtocolVersion: current?.client.getNegotiatedProtocolVersion() ?? undefined,
          health: update?.state === 'failed' ? 'unavailable' : update?.connection?.health ?? current?.health ?? 'unavailable',
          restartAttempts: current?.restartAttempts ?? 0,
          ...(update ? { updateState: update.state === 'queued' && this.#replacement(update)?.activeUses ? 'waiting_for_calls' : update.state } : current?.waitingForResources ? { updateState: 'waiting_for_resources' }
            : removed.some(c => c.config.id === id) ? { updateState: 'waiting_for_catalog' } : {}),
          ...(lastError ? { lastError } : {}),
          ...(lastFailure ? { lastFailure } : {}),
          // Only published tools belong to the active catalog, including while a replacement connects.
          tools: current?.tools.filter(tool => !isThreadReceiver(tool)).map(tool => ({ remoteName: tool.remote.name, runtimeName: tool.runtimeName })) ?? [],
        };
      }),
    }) as McpSnapshotResult;
  }

  /** Accept a configuration immediately; connection work and publication continue in the background. */
  submit(input: unknown, reconnectServerIds: readonly string[] = []): McpSnapshotResult {
    if (this.#closed) throw new Error('MCP manager is closed.');
    const snapshot = mcpSnapshotSchema.parse(input);
    const latest = this.#pending ?? this.#snapshot;
    if (latest?.snapshotId === snapshot.snapshotId) {
      if (snapshot.revision < latest.revision) throw new Error('MCP snapshot revision cannot move backwards.');
      if (snapshot.revision === latest.revision && fingerprint(snapshot) !== fingerprint(latest)) {
        throw new Error('MCP snapshot identity was reused with different content.');
      }
      if (snapshot.revision === latest.revision && !reconnectServerIds.length) {
        this.#queuePump();
        return this.snapshot()!;
      }
    }
    const reconnect = new Set(reconnectServerIds);
    const retryFailedTransaction = Boolean(this.#applicationError);
    this.#pending = snapshot;
    this.#applicationError = undefined;
    for (const [id, update] of this.#updates) {
      const config = snapshot.servers.find(server => server.id === id);
      if (!config || JSON.stringify(config) !== JSON.stringify(update.config) || reconnect.has(id) || (retryFailedTransaction && update.state === 'failed')) {
        this.#discardUpdate(id, update);
      }
    }
    for (const config of snapshot.servers) {
      if (this.#updates.has(config.id)) continue;
      const current = this.#connections.find(c => c.config.id === config.id && !c.retired && !c.draining);
      if (!reconnect.has(config.id) && current && JSON.stringify(current.config) === JSON.stringify(config)) continue;
      this.#updates.set(config.id, { config, controller: new AbortController(), state: 'queued' });
    }
    // Required changes retain the existing transaction guarantee. Ordinary optional services publish independently.
    this.#atomicUpdate = [...this.#updates.values()].some(update => update.config.required) ||
      this.#connections.some(c => c.config.required && !snapshot.servers.some(s => s.id === c.config.id));
    // Sign-in has not dispatched an operation yet. Do not retain an obsolete
    // authorization dialog (and subsequently send a call on that generation).
    for (const connection of this.#connections) if (this.#updates.has(connection.config.id) ||
      !snapshot.servers.some(server => server.id === connection.config.id)) {
      connection.authorizationAbort?.abort(new Error('MCP configuration changed during sign-in.'));
    }
    this.#queuePump();
    this.#notifyObservers();
    return this.snapshot()!;
  }

  /** Internal callers that need the catalog (for example an isolated agent) can explicitly await readiness. */
  apply(input: unknown): Promise<McpSnapshotResult> {
    return this.#applyAndWait(input);
  }

  /** File changes need a positive shutdown receipt even though ordinary SDK cleanup is best effort. */
  async applyPluginRemoval(input: unknown, pluginId: string): Promise<McpSnapshotResult> {
    const check = { pluginId, failed: false };
    this.#drainChecks.add(check);
    try {
      const result = await this.apply(input);
      if (check.failed) return { ...result, applicationState: 'failed', applicationError: 'plugin_service_drain_failed' };
      return result;
    } finally { this.#drainChecks.delete(check); }
  }

  async #applyAndWait(input: unknown, reconnectServerIds: readonly string[] = []): Promise<McpSnapshotResult> {
    this.submit(input, reconnectServerIds);
    while (!this.#closed) {
      if (this.#applicationError) {
        const error = this.#applicationError;
        await this.#drainCleanup();
        throw new Error(error);
      }
      if (!this.#pending || !this.#canApply()) break;
      if (!this.#running.size && [...this.#updates.values()].some(update => update.state === 'waiting_for_resources')) break;
      await new Promise<void>(resolve => this.#observers.add(resolve));
    }
    await this.#drainCleanup();
    return this.snapshot()!;
  }

  #notifyObservers(): void {
    const observers = [...this.#observers];
    this.#observers.clear();
    observers.forEach(resolve => resolve());
    if (this.#parent) this.#parent.#notifyObservers();
  }

  /** Wait for one requested server without coupling discovery to other connections. */
  async waitForServer(id: string, signal?: AbortSignal): Promise<void> {
    for (;;) {
      signal?.throwIfAborted();
      const update = this.#updates.get(id);
      if (this.#closed || !update || update.state === 'failed' || this.#applicationError) break;
      let wake!: () => void;
      try {
        await new Promise<void>(resolve => {
          wake = resolve;
          this.#observers.add(wake);
          signal?.addEventListener('abort', wake, { once: true });
        });
      } finally { this.#observers.delete(wake); signal?.removeEventListener('abort', wake); }
    }
    const server = this.snapshot()?.servers.find(item => item.id === id);
    const issue = server && mcpDiscoveryIssue(server);
    if (issue) throw mcpDiscoveryError(issue, server.lastError ?? server.health);
    if (server?.health !== 'ready') throw Error(server?.lastError || `MCP server ${id} is ${server?.health ?? 'unavailable'}.`);
  }

  #queuePump(): void {
    if (this.#closed || this.#pumpScheduled) return;
    this.#pumpScheduled = true;
    queueMicrotask(() => { this.#pumpScheduled = false; this.#pump(); });
  }

  #pump(): void {
    if (this.#closed || !this.#pending || this.#applicationError) { this.#notifyObservers(); return; }
    this.#publishAvailable();
    if (!this.#applicationError) {
      for (const update of this.#updates.values()) {
        if (this.#running.size >= this.#maxConcurrentConnections) break;
        if (update.state !== 'queued' && update.state !== 'waiting_for_resources') continue;
        if (update.retryAt && update.retryAt > Date.now()) { this.#schedulePublication(update.retryAt - Date.now()); continue; }
        // Local services may own a fixed port. Drain this service's calls,
        // independently of other services and of the containing conversation.
        const old = this.#replacement(update);
        if (old && !this.#canApply()) { this.#schedulePublication(); continue; }
        if (old?.activeUses) continue; // Releasing the last call wakes the pump.
        update.state = 'connecting';
        const work = this.#connectUpdate(update).then(connection => {
          if (this.#closed || this.#updates.get(update.config.id) !== update) {
            this.#trackCleanup(this.#retireConnections([connection]));
            return;
          }
          update.connection = connection;
          update.state = 'waiting_for_catalog';
        }, error => {
          if (this.#closed || this.#updates.get(update.config.id) !== update) return;
          if (update.state === 'waiting_for_resources') {
            update.state = 'waiting_for_resources'; update.retryAt = Date.now() + 2_000;
            update.error = undefined;
          } else if ((error as { code?: string })?.code === 'mcp_waiting_for_idle') {
            update.state = 'queued'; update.retryAt = Date.now() + 250;
          } else {
            update.failure ??= startupFailure(error, 'transport');
            if (update.config.required) this.#failUpdate(error);
            else { update.state = 'failed'; update.error = errorMessage(error); }
          }
        }).finally(() => { update.startup = undefined; this.#running.delete(work); this.#pump(); });
        update.startup = work;
        this.#running.add(work);
      }
    }
    this.#notifyObservers();
  }

  #replacement(update: ConnectionUpdate): ConnectedServer | undefined {
    return this.#connections.find(connection => connection.config.id === update.config.id &&
      connection.transport instanceof ManagedStdioClientTransport);
  }

  async #connectUpdate(update: ConnectionUpdate): Promise<ConnectedServer> {
    const id = update.config.id;
    const previous = this.#transitions.get(id);
    const work = (async () => {
      // Includes cancellation/teardown of superseded startups for this service.
      await previous?.catch(() => undefined);
      update.controller.signal.throwIfAborted();
      const transport = await withConnectionDeadline(update.config, 'transport setup', update.controller.signal,
        stepSignal => Promise.resolve(this.#createTransport(update.config, stepSignal)));
      try {
        if (transport instanceof ManagedStdioClientTransport) {
          const previousTransport = this.#replacement(update)?.transport;
          try { await transport.prepare(update.controller.signal, previousTransport instanceof ManagedStdioClientTransport ? previousTransport.resourceId : undefined); }
          catch (error) { if (isResourceAdmissionError(error)) update.state = 'waiting_for_resources'; throw error; }
        }
        update.controller.signal.throwIfAborted();
        const old = this.#replacement(update);
        if (old && !this.#canApply()) throw Object.assign(new Error('MCP catalog publication is paused.'), { code: 'mcp_waiting_for_idle' });
        if (old) { old.health = 'restarting'; await this.#retireConnections([old]); }
        update.controller.signal.throwIfAborted();
        if (update.drainFailure) throw update.drainFailure;
        return await this.#connect(update, transport);
      } catch (error) {
        await settleWithin(Promise.resolve().then(() => transport.close?.()), this.#closeTimeoutMs);
        throw error;
      }
    })();
    this.#transitions.set(id, work);
    try { return await work; }
    finally { if (this.#transitions.get(id) === work) this.#transitions.delete(id); }
  }

  #publishAvailable(): void {
    const desired = this.#pending;
    if (!desired || this.#applicationError) return;
    const idle = this.#canApply();
    if (!idle && this.#atomicUpdate) { this.#schedulePublication(); return; }
    if (this.#atomicUpdate && [...this.#updates.values()].some(update => !update.connection && update.state !== 'failed')) return;
    // Replacements publish atomically. Retired generations retain their
    // transports until their already dispatched calls finish.
    const additions = [...this.#updates.values()].flatMap(update => update.connection &&
      !this.#connections.some(connection => connection.config.id === update.config.id) ? [update.connection] : []);
    const next = idle ? desired.servers.flatMap(server => {
      const update = this.#updates.get(server.id);
      if (update?.state === 'failed') return [];
      const connection = update?.connection ?? this.#connections.find(c => c.config.id === server.id);
      return connection ? [connection] : [];
    }) : [...this.#connections, ...additions];
    try {
      if (next.length !== this.#connections.length || next.some((connection, index) => connection !== this.#connections[index])) {
        for (const connection of next) {
          // A notification can arrive after discovery but before this connection is published.
          const pending = this.#pendingCatalogs.get(connection.client);
          if (pending && !this.#connections.includes(connection)) {
            connection.tools = connectionTools(connection.config, pending);
            this.#pendingCatalogs.delete(connection.client);
          }
        }
        this.#registry.replaceOwned('runtime_mcp', next.flatMap(connection => connection.tools.filter(tool => !isThreadReceiver(tool)).map(tool => {
          const current = this.#connections.includes(connection) && this.#registry.resolve(tool.runtimeName);
          return current ? current as ToolRegistration<Record<string, unknown>> : this.#registration(connection, tool);
        })));
      }
    } catch (error) { this.#failUpdate(error); return; }
    const previous = this.#connections;
    this.#connections = next;
    for (const [id, update] of this.#updates) if (update.connection && next.includes(update.connection)) this.#updates.delete(id);
    this.#trackCleanup(this.#retireConnections(previous.filter(connection => !next.includes(connection))));
    for (const connection of next) if (!previous.includes(connection)) this.#syncThreadService(connection);
    const pendingRetirement = next.some(connection => this.#updates.has(connection.config.id) ||
      !desired.servers.some(server => server.id === connection.config.id));
    if (!pendingRetirement && [...this.#updates.values()].every(update => update.state === 'failed')) {
      this.#snapshot = desired;
      this.#pending = undefined;
      clearTimeout(this.#retryTimer);
      this.#retryTimer = undefined;
    }
    if (!idle && this.#pending) this.#schedulePublication();
  }

  #failUpdate(error: unknown): void {
    this.#applicationError = errorMessage(error);
    for (const connection of this.#connections) if (connection.retired) {
      connection.health = 'unavailable'; connection.lastError = this.#applicationError;
    }
    for (const [id, update] of [...this.#updates]) {
      this.#discardUpdate(id, update);
      this.#updates.set(id, { config: update.config, controller: new AbortController(), state: 'failed', error: this.#applicationError, failure: update.failure });
    }
  }

  #discardUpdate(id: string, update: ConnectionUpdate): void {
    this.#updates.delete(id);
    update.controller.abort(new Error('MCP connection update was superseded or cancelled.'));
    // A cancelled handshake can still own the plugin directory. Include teardown
    // in apply()'s cleanup barrier without blocking submit() or unrelated startups.
    if (update.startup) this.#trackCleanup(update.startup);
    if (update.connection) this.#trackCleanup(this.#retireConnections([update.connection]));
  }

  #trackCleanup(work: Promise<void>): void {
    const settled = work.catch(() => undefined).finally(() => this.#cleanup.delete(settled));
    this.#cleanup.add(settled);
  }

  async #drainCleanup(): Promise<void> {
    while (this.#cleanup.size) await Promise.all(this.#cleanup);
  }

  #schedulePublication(delay = 250): void {
    if (this.#closed || this.#retryTimer) return;
    this.#retryTimer = setTimeout(() => { this.#retryTimer = undefined; this.#pump(); }, delay);
    this.#retryTimer.unref?.();
  }

  fork(registry: ToolRegistry): McpClientManager {
    if (this.#closed) throw new Error('MCP manager is closed.');
    const fork = new McpClientManager({ ...this.#options, registry, threadHost: undefined, turnControlServers: [], canApply: () => true, closeOAuthOnClose: false });
    fork.#parent = this;
    this.#forks.add(fork);
    return fork;
  }

  /** Isolated Agent scopes pin their package for the subtask lifetime. Physical
   * file replacement waits only for scopes belonging to that package. */
  async waitForPluginScopes(pluginId: string, signal?: AbortSignal): Promise<void> {
    const owns = (manager: McpClientManager): boolean => {
      const snapshot = manager.#pending ?? manager.#snapshot;
      return !snapshot || snapshot.servers.some(server => server.pluginId === pluginId) || [...manager.#forks].some(owns);
    };
    while ([...this.#forks].some(owns)) {
      signal?.throwIfAborted();
      let wake!: () => void;
      try {
        await new Promise<void>(resolve => {
          wake = resolve;
          this.#observers.add(wake);
          signal?.addEventListener('abort', wake, { once: true });
        });
      } finally { this.#observers.delete(wake); signal?.removeEventListener('abort', wake); }
    }
    signal?.throwIfAborted();
  }

  /** Agent startup may require authentication before a server can disclose any tools. */
  async prepareAgentScope(request: import('@cardbush/bush-protocol').RuntimeSessionTurnRequest, signal?: AbortSignal): Promise<void> {
    const reconnect: string[] = [];
    for (const connection of this.#connections) {
      if (connection.health === 'configuration_required') throw new McpOAuthConfigurationRequired(connection.lastError);
      if (connection.health === 'auth_required' && !connection.tools.length) {
        if (request.metadata.pluginAgentDontAsk || request.metadata.pluginAgentPermissionMode === 'dontAsk') throw new McpAuthenticationRequired();
        await this.#authenticate(connection, { sessionId: request.sessionId, turnId: request.turnId, signal,
          toolCall: { protocol: 'bush.tool_call.v1', id: `agent-mcp-setup-${connection.config.id}`, name: 'agent_mcp_connect', argumentsText: '{}' } });
        reconnect.push(connection.config.id);
      }
    }
    if (reconnect.length && this.#snapshot) await this.refreshServers(reconnect, { ...this.#snapshot, revision: this.#snapshot.revision + 1 });
    const unavailable = this.#connections.find(connection => connection.config.required && connection.health !== 'ready');
    if (unavailable) throw new Error(`Agent MCP ${unavailable.config.id}: ${unavailable.lastError || unavailable.health}`);
  }

  close(): Promise<void> {
    return this.#closePromise ??= this.#close();
  }

  async #close(): Promise<void> {
    if (this.#options.closeOAuthOnClose !== false) this.#oauth?.close();
    this.#closed = true;
    clearTimeout(this.#retryTimer);
    for (const [id, update] of [...this.#updates]) this.#discardUpdate(id, update);
    this.#notifyObservers();
    const current = this.#connections;
    this.#connections = [];
    this.#snapshot = undefined;
    this.#pending = undefined;
    this.#registry.removeOwned("runtime_mcp");
    await Promise.allSettled([...this.#forks].map(fork => fork.close()));
    // Shutdown cancels transports even when an operation is still draining.
    await this.#retireConnections([...current, ...this.#drainingConnections], true);
    await Promise.all(this.#running);
    await this.#drainCleanup();
    if (this.#parent) { this.#parent.#forks.delete(this); this.#parent.#notifyObservers(); }
  }

  async #connect(update: ConnectionUpdate, transport: Transport): Promise<ConnectedServer> {
    const { config, controller: { signal } } = update;
    signal.throwIfAborted();
    const client = this.#createClient(config);
    this.#interactive.prepare(client);
    drainTransportStderr(transport, config.id, this.#onServerStderr);
    let closedDuringStartup = false;
    let phase: 'handshake' | 'tool_discovery' = 'handshake';
    try {
      await withConnectionDeadline(config, 'handshake', signal, stepSignal => {
        const connecting = connectClient(client, transport, { timeout: config.startupTimeoutMs ?? 15_000, signal: stepSignal });
        void connecting.then(() => {
          // A client can finish after ignoring cancellation or its own timeout.
          if (stepSignal.aborted && closedDuringStartup) this.#trackCleanup(closeConnection(client, transport, this.#closeTimeoutMs));
        }, () => undefined);
        return connecting;
      });
      if (config.transport.kind !== 'stdio' && config.transport.auth === 'openai') attachOpenAiCatalogAdapter(transport, config.transport.openaiAppId!);
      attachMcpResultFallback(client, transport);
      phase = 'tool_discovery';
      const listed = await withConnectionDeadline(config, 'tool discovery', signal,
        stepSignal => this.#listCatalog(client, config, stepSignal));
      signal?.throwIfAborted();
      if (config.transport.kind !== 'stdio' && config.transport.auth === 'openai' && !listed.tools.length) throw new McpOAuthConfigurationRequired('This application is not available in the signed-in OpenAI account. Connect it in ChatGPT Apps, then reconnect.');
      const tools = connectionTools(config, this.#pendingCatalogs.get(client) ?? listed.tools);
      this.#pendingCatalogs.delete(client);
      const connection: ConnectedServer = {
        config,
        client,
        transport,
        tools,
        health: "ready",
        restartAttempts: 0,
        readySince: Date.now(),
        retired: false,
      };
      this.#watchClientLifecycle(connection, client);
      return connection;
    } catch (error) {
      closedDuringStartup = true;
      await closeConnection(client, transport, this.#closeTimeoutMs);
      signal?.throwIfAborted();
      const authentication = authenticationFailure(error);
      update.failure = startupFailure(authentication?.error ?? error, phase);
      // Keep sign-in/configuration failures visible and recoverable even for required services.
      if (!config.required || authentication) return { config, client, transport, tools: [], health: authentication?.health ?? 'unavailable',
        restartAttempts: 0, retired: false, lastError: authentication?.error.message ?? errorMessage(error), lastFailure: update.failure };
      throw error;
    }
  }

  async #listCatalog(client: Client, config: McpServerSnapshot, signal: AbortSignal) {
    if (this.#options.threadHost && client instanceof EventsClient && client.supportsEvents &&
        !config.attachmentReaders && !config.fileOperations && (config.transport.kind === 'stdio' || config.transport.auth !== 'openai')) {
      // Discovery grants no subscription. Keep tools usable if an optional event catalog fails.
      const deadline = AbortSignal.timeout(Math.min(5_000, Math.floor((config.startupTimeoutMs ?? 15_000) / 2)));
      const discovery = client.discoverEvents(AbortSignal.any([signal, deadline])).catch(() => {
        this.#onServerStderr?.({ serverId: config.id, message: 'mcp_events_discovery_failed' });
      });
      const [catalog] = await Promise.all([client.getServerCapabilities()?.tools
        ? listToolCatalog(client, config.startupTimeoutMs, signal) : { tools: [] }, discovery]);
      signal.throwIfAborted();
      return catalog;
    }
    return listToolCatalog(client, config.startupTimeoutMs, signal);
  }

  #receiveToolCatalog(client: Client, tools: McpTool[]): void {
    if (this.#closed) return;
    this.#pendingCatalogs.set(client, tools);
    const connection = this.#connections.find(item => item.client === client && !item.retired && !item.draining && item.health === 'ready');
    if (!connection) return;
    try {
      this.#replaceToolCatalog(connection, tools);
      this.#pendingCatalogs.delete(client);
      this.#publishServiceState(connection, 'cardbush_supervisor');
    } catch (error) {
      this.#onServerStderr?.({ serverId: connection.config.id, message: `Tool catalog refresh failed: ${errorMessage(error)}` });
    }
  }

  /** Catalog changes are atomic. Unchanged registrations retain their live admission identity. */
  #replaceToolCatalog(connection: ConnectedServer, tools: McpTool[]): void {
    const next = connectionTools(connection.config, tools);
    if (this.#connections.includes(connection)) {
      const previous = new Map(connection.tools.map(tool => [tool.runtimeName, tool]));
      this.#registry.replaceOwned('runtime_mcp', this.#connections.flatMap(item => {
        return (item === connection ? next : item.tools).filter(tool => !isThreadReceiver(tool)).map(tool => {
          const current = this.#registry.resolve(tool.runtimeName);
          const unchanged = item !== connection || isDeepStrictEqual(previous.get(tool.runtimeName), tool);
          return current && unchanged ? current as ToolRegistration<Record<string, unknown>> : this.#registration(item, tool);
        });
      }));
    }
    if (!isDeepStrictEqual(connection.tools, next)) {
      connection.threads?.close();
      connection.threads = undefined;
    }
    connection.tools = next;
  }

  #syncThreadService(connection: ConnectedServer) {
    if (!this.#options.threadHost || !this.#connections.includes(connection)) return;
    if (connection.health !== 'ready' || connection.draining || connection.retired) {
      connection.threads?.close();
      connection.threads = undefined;
      connection.subscriptions?.close();
      connection.subscriptions = undefined;
      return;
    }
    if (connection.threads) return;
    const { config, client } = connection;
    const report = (message: string) => this.#onServerStderr?.({ serverId: config.id, message });
    try {
      const onFailure = (error?: unknown) => {
        if (error === undefined || isMcpConnectionFailure(error))
          this.#invalidateConnection(connection, client, error ?? Error('thread_subscription_closed'));
        else this.#recordAuthenticationFailure(connection, error);
      };
      connection.threads = connectThreadService(this.#options.threadHost, config, client, connection.tools, report, onFailure,
        () => connection.subscriptions ??= new McpResourceSubscriptions(client, report, onFailure));
    } catch { report('thread_service_conflict'); }
  }

  #registration(
    connection: ConnectedServer,
    tool: ConnectedServer["tools"][number],
  ): ToolRegistration<Record<string, unknown>> {
    const resource = `mcp://${connection.config.id}/tools/${encodeURIComponent(tool.remote.name)}`;
    const decodeInput = mcpInputDecoder(tool.runtimeName, tool.remote.inputSchema);
    const implementationFingerprint = connection.config.implementationFingerprint;
    const localImplementation = implementationFingerprint && connection.config.transport.kind === 'stdio';
    const operations = connection.config.fileOperations;
    const fileOperation = localImplementation && operations && Object.hasOwn(operations, tool.remote.name)
      ? operations[tool.remote.name] : undefined;
    const declaredReader = connection.config.attachmentReaders && Object.hasOwn(connection.config.attachmentReaders, tool.remote.name)
      ? connection.config.attachmentReaders[tool.remote.name] : undefined;
    const reader = declaredReader && implementationFingerprint && localImplementation && tool.remote.annotations?.readOnlyHint === true
      ? { ...declaredReader, implementationFingerprint } : undefined;
    const use = <T>(operation: () => Promise<T>): Promise<T> => {
      if (!isDeepStrictEqual(connection.tools.find(item => item.runtimeName === tool.runtimeName), tool)) {
        return Promise.reject(preflightMcpError('tool_definition_changed', 'This MCP tool changed before dispatch. Load its current definition before calling again.',
          { serverId: connection.config.id, inputDispatched: false, recovery: { tool: 'get_tool_schema', arguments: { name: tool.runtimeName } } }));
      }
      return this.#useConnection(connection, operation);
    };
    const toolTimeoutMs = tool.policy.toolTimeoutMs ?? connection.config.toolTimeoutMs ?? 60_000;
    const meta = tool.remote._meta ?? {};
    const entryPoints = meta['cardbush/entry_points'];
    const desktopControl = this.#options.turnControlServers?.includes(connection.config.id) &&
      meta['cardbush/plugin_id'] === 'computer_use' && meta['cardbush/control_lifecycle'] === 'turn';
    const startControl = (context: Parameters<typeof mcpRequestMetadata>[0], input: Record<string, unknown>) => {
      if (desktopControl && typeof input.action === 'string' && input.action !== 'finish') this.#turnResources.desktopControl.begin(context);
    };
    const recordControl = (context: Parameters<typeof mcpRequestMetadata>[0], input: Record<string, unknown>, result: {
      isError?: boolean; structuredContent?: unknown;
    }) => {
      if (!desktopControl) return;
      const receipt = result.structuredContent as {
        error?: { code?: unknown; details?: { terminal?: unknown } };
        output?: { released?: unknown; control_stopped?: unknown };
      } | undefined;
      const error = receipt?.error, output = receipt?.output;
      if (result.isError && (error?.code === 'user_stopped' ||
          (error?.code === 'policy_blocked' || error?.code === 'application_control_blocked') && error.details?.terminal === true)) {
        this.#turnResources.desktopControl.finish(context, true);
      } else if (input.action === 'finish' && !result.isError && output?.released === true) {
        this.#turnResources.desktopControl.finish(context, output.control_stopped === true);
      }
    };
    const retainControl = (context: Parameters<typeof mcpRequestMetadata>[0]) => {
      if (!desktopControl) return;
      const client = connection.client;
      const requestMetadata = mcpRequestMetadata(context, connection.config.id, tool.remote);
      this.#turnResources.retain(context.sessionId, context.turnId, client, async () => {
        // Never send an old lease's release to a reconnected service or another turn.
        if (connection.retired || connection.client !== client || connection.health !== 'ready') return;
        try {
          const input = { action: 'finish' };
          const result = client.callTool({ name: tool.remote.name, arguments: input, _meta: requestMetadata },
            { signal: AbortSignal.timeout(2_000), timeout: 2_000, toolDefinition: tool.remote }).catch(error => {
              this.#onServerStderr?.({ serverId: connection.config.id, message: `Desktop control release failed: ${errorMessage(error)}` });
            });
          if (await settleWithin(result, 2_000)) {
            const receipt = await result;
            if (receipt) recordControl(context, input, receipt);
          } else this.#onServerStderr?.({ serverId: connection.config.id, message: 'Desktop control release timed out.' });
        } catch (error) { this.#onServerStderr?.({ serverId: connection.config.id, message: `Desktop control release failed: ${errorMessage(error)}` }); }
      });
    };
    const ui = meta.ui as { resourceUri?: string; visibility?: string[] } | undefined;
    const resourceUri = ui?.resourceUri ?? meta['openai/outputTemplate'];
    return {
      registrationOwner: "runtime_mcp",
      mcpHook: {
        server: connection.config.id,
        tool: tool.remote.name,
        ...(Array.isArray(entryPoints) && entryPoints.length <= TOOL_SCHEMA_BATCH_LIMIT && entryPoints.includes(tool.remote.name)
          && entryPoints.every(name => typeof name === 'string') && {
            entryPoints: entryPoints.map(name => ({ tool: name, runtimeName: runtimeToolName(connection.config.id, name) })),
          }),
        readOnly: tool.remote.annotations?.readOnlyHint === true,
        modelVisible: !ui?.visibility || ui.visibility.includes('model'),
        appCallable: !fileOperation && !reader && (ui ? !ui.visibility || ui.visibility.includes('app') : meta['openai/outputTemplate'] ? meta['openai/widgetAccessible'] === true : true),
        call: async (input, options) => use(async () => {
          const validated = decodeInput(input);
          if (connection.retired || connection.health !== 'ready') throw preflightMcpError('mcp_service_unavailable',
            `MCP service ${connection.config.id} is not connected.`, { serverId: connection.config.id });
          const context = { requestId: options.request.requestId, sessionId: options.request.sessionId, turnId: options.request.turnId, turn: { request: options.request, contextMessages: [] } };
          retainControl(context);
          startControl(context, validated);
          try {
            const result = await this.#interactive.run(connection.client, { serverId: connection.config.id, sessionId: options.request.sessionId, turnId: options.request.turnId, signal: options.signal },
              Math.min(options.timeoutMs, toolTimeoutMs), signal => connection.client.callTool({ name: tool.remote.name, arguments: validated,
                _meta: mcpRequestMetadata(context, connection.config.id, tool.remote) },
              { signal, timeout: 2_147_483_647, toolDefinition: tool.remote }));
            recordControl(context, validated, result);
            return result;
          } catch (error) { this.#recordAuthenticationFailure(connection, error); throw error; }
        }),
      },
      definition: {
        name: tool.runtimeName,
        description: tool.remote.description ?? "",
        inputSchema: jsonObject(tool.remote.inputSchema),
      },
      ...(typeof resourceUri === 'string' && resourceUri.startsWith('ui://') ? { mcpApp: {
        resourceUri,
        get connectionIdentity() { return !connection.retired && !connection.draining && connection.health === 'ready' ? connection.client : undefined; },
        title: tool.remote.title ?? tool.remote.annotations?.title,
        serverTitle: connection.client.getServerVersion()?.title ?? connection.client.getServerVersion()?.name,
        readResource: async (uri: string, signal?: AbortSignal) => use(async () => {
          if (connection.retired || connection.health !== 'ready') throw new Error('MCP UI service is no longer connected.');
          return connection.client.readResource({ uri }, { signal, timeout: 30_000 });
        }),
      } } : {}),
      // UI-only metadata remains in native execution records, never in model context.
      renderModelResult: projectMcpResult,
      manifest: tool.manifest,
      parallelSafe: !desktopControl && tool.policy.parallelSafe,
      executionChannel: desktopControl ? localCommandExecutionChannel : `mcp:${connection.config.id}`,
      visibleToChild: tool.policy.visibleToChild,
      decodeInput,
      authorize: async context => {
        if (fileOperation || reader) {
          const { request, outsideScope, parentApproval } = await fileOperationPermission(context, resource, fileOperation, reader);
          if (tool.policy.permission === 'allow' && !outsideScope && !request.requiresHuman && !parentApproval) {
            return { kind: 'allow', capabilityIds: request.capabilityIds };
          }
          return { kind: 'ask', request };
        }
        if (tool.policy.permission === "allow") {
          return { kind: "allow" as const };
        }
        const capabilityId = `capability:mcp:${createHash("sha256")
          .update(resource)
          .digest("hex")}`;
        return {
          kind: "ask" as const,
          request: {
            reason: "The selected external MCP tool requires explicit permission.",
            actions: ["external_tool_call"],
            targets: [{ kind: "mcp_resource" as const, value: resource }],
            capabilityIds: [capabilityId],
          },
        };
      },
      execute: async (context) => use(async () => {
        let input = context.input;
        if (fileOperation || reader) {
          const admission = await fileOperationPermission(context, resource, fileOperation, reader);
          if (!context.capabilityIds.includes(admission.capabilityId)) throw preflightMcpError('document_permission_changed',
            'The operation or file paths changed after authorization. Request permission for the current operation.', {}, 'retry');
          input = admission.input;
        }
        if (connection.retired) throw preflightMcpError('mcp_service_unavailable', `MCP service ${connection.config.id} has been disconnected.`, { serverId: connection.config.id });
        if (connection.health === 'configuration_required') throw withToolFailureFacts(new McpOAuthConfigurationRequired(connection.lastError),
          { dispatch: 'not_started', effects: 'none', result: 'known', recovery: 'correct_input' });
        if (connection.health !== "ready" && connection.health !== 'auth_required') {
          throw preflightMcpError(
            connection.health === "restarting"
              ? "mcp_service_restarting"
              : "mcp_service_unavailable",
            `MCP service ${connection.config.id} is recovering; use another available capability instead of retrying this connection.`,
            {
              serverId: connection.config.id,
              health: connection.health,
              restartAttempts: connection.restartAttempts,
              retryable: true,
              ...(connection.lastFailure ? { failure: connection.lastFailure } : {}),
            },
            'retry',
          );
        }
        const activeClient = connection.client;
        retainControl(context);
        let candidate;
        const invoke = () => {
          startControl(context, context.input);
          return this.#interactive.run(activeClient, { serverId: connection.config.id, sessionId: context.sessionId, turnId: context.turnId, toolCallId: context.toolCall.id, signal: context.signal },
            toolTimeoutMs, signal => activeClient.callTool(
            {
              name: tool.remote.name,
              arguments: input,
              _meta: mcpRequestMetadata(context, connection.config.id, tool.remote, connection.threads),
            },
            {
              signal,
              timeout: 2_147_483_647,
              toolDefinition: tool.remote,
            },
           ));
        };
        try {
          let authorized = false;
          if (connection.health === 'auth_required') { await this.#authenticate(connection, context); authorized = true; }
          try { candidate = await invoke(); }
          catch (error) {
            const failure = this.#recordAuthenticationFailure(connection, error);
            if (authorized || failure?.health !== 'auth_required') throw error;
            await this.#authenticate(connection, context);
            // Only an authentication rejection is retried, once, with the original input.
            candidate = await invoke();
          }
        } catch (error) {
          if ((error as { code?: string })?.code === 'tool_definition_changed') throw error;
          const authentication = this.#recordAuthenticationFailure(connection, error);
          if (authentication) throw authentication.error;
          if (context.signal?.aborted || isAbortError(error)) {
            throw abortErrorFromSignal(context.signal, error);
          }
          if (error instanceof McpToolTimeoutError) {
            throw codedMcpError(error.code, error.message, { ...error.details, resource, serverId: connection.config.id });
          }
          if (!isMcpConnectionFailure(error)) {
            throw codedMcpError(
              "mcp_protocol_error",
              errorMessage(error),
              {
                resource,
                sdkCode: error instanceof McpResultValidationError ? error.sdkCode : mcpErrorCode(error),
                ...(error instanceof McpResultValidationError ? { rawResult: error.rawResult, resultValidationFailed: true } : {}),
              },
            );
          }
          this.#invalidateConnection(connection, activeClient, error);
          throw codedMcpError(
            "mcp_service_connection_lost",
            `MCP service ${connection.config.id} lost its connection; service recovery does not resume interrupted background jobs. ${connection.lastFailure?.message ?? errorMessage(error)}`,
            {
              serverId: connection.config.id,
              health: connection.health,
              transportKind: connection.config.transport.kind,
              recoveryOwner: "cardbush_supervisor",
              retryable: true,
              interruptedCallReplayed: false,
              ...(connection.lastFailure ? { failure: connection.lastFailure } : {}),
            },
          );
        }
        recordControl(context, context.input, candidate);
        return candidate;
      }),
    };
  }

  #watchClientLifecycle(connection: ConnectedServer, client: Client): void {
    const previousError = client.onerror;
    client.onerror = error => {
      previousError?.(error);
      if (error instanceof McpProcessError) this.#invalidateConnection(connection, client, error);
    };
    client.onclose = () => {
      this.#invalidateConnection(
        connection,
        client,
        Object.assign(new Error(`MCP service ${connection.config.id} connection closed.`), {
          code: SdkErrorCode.ConnectionClosed,
        }),
      );
    };
  }

  #recordAuthenticationFailure(connection: ConnectedServer, error: unknown) {
    const failure = authenticationFailure(error);
    if (failure && !connection.retired) {
      const changed = connection.health !== failure.health || connection.lastError !== failure.error.message;
      connection.health = failure.health;
      connection.lastError = failure.error.message;
      if (changed) this.#publishServiceState(connection, 'cardbush_supervisor');
    }
    return failure;
  }

  async #authenticate(connection: ConnectedServer, context: Pick<ToolHandlerContext<Record<string, unknown>>, 'sessionId' | 'turnId' | 'toolCall' | 'signal'>) {
    if (connection.retired || connection.draining || this.#updates.has(connection.config.id) ||
      this.#pending && !this.#pending.servers.some(server => server.id === connection.config.id)) {
      throw codedMcpError('tool_definition_changed', 'MCP configuration changed before sign-in. Load the current tool definition before calling again.',
        { serverId: connection.config.id, inputDispatched: false });
    }
    // Reauthentication changes the shared account and requires fresh app-scoped sessions.
    // The account settings own that transition; never resume an old session after login.
    if (connection.config.transport.kind !== 'stdio' && connection.config.transport.auth === 'openai') throw new OpenAiAuthError();
    if (!this.#oauth || !this.#onAuthenticationRequired) throw new McpAuthenticationRequired();
    if (!connection.authorization) {
      const client = connection.client, controller = new AbortController();
      connection.authorizationAbort = controller;
      const signal = context.signal ? AbortSignal.any([context.signal, controller.signal]) : controller.signal;
      connection.authorization = (async () => {
        signal.throwIfAborted();
        const accepted = await this.#onAuthenticationRequired!({ serverId: connection.config.id, sessionId: context.sessionId, turnId: context.turnId, toolCallId: context.toolCall.id }, signal);
        signal.throwIfAborted();
        if (!accepted) throw new McpAuthenticationRequired();
        await this.login(connection.config, signal);
        signal.throwIfAborted();
        if (connection.retired || connection.client !== client) throw new Error('The MCP connection changed during sign-in.');
        connection.health = 'ready'; connection.lastError = undefined;
        this.#publishServiceState(connection, 'cardbush_supervisor');
      })().finally(() => { connection.authorization = undefined; connection.authorizationAbort = undefined; });
    }
    // A second caller can stop waiting without cancelling the originating task's login.
    const pending = connection.authorization;
    if (!context.signal) return pending;
    const signal = context.signal;
    let abort!: () => void;
    try { await Promise.race([pending, new Promise<never>((_resolve, reject) => {
      abort = () => reject(abortErrorFromSignal(signal, 'MCP sign-in was cancelled.'));
      if (signal.aborted) abort(); else signal.addEventListener('abort', abort, { once: true });
    })]); } finally { signal.removeEventListener('abort', abort); }
  }

  #invalidateConnection(
    connection: ConnectedServer,
    failedClient: Client,
    error: unknown,
  ): void {
    // EOF may race the native exit receipt. Keep the later, specific resource
    // diagnosis without starting another recovery or overwriting a new client.
    if (!connection.retired && connection.client === failedClient && connection.health === 'restarting' && error instanceof McpProcessError) {
      connection.lastError = error.message;
      connection.lastFailure = { code: error.code, message: error.message,
        occurredAt: connection.lastFailure?.occurredAt ?? new Date().toISOString(), ...(error.details ? { details: error.details } : {}) };
      this.#publishServiceState(connection, 'cardbush_supervisor');
    }
    if (
      connection.retired || connection.draining ||
      connection.client !== failedClient ||
      connection.health !== "ready"
    ) return;
    // A service that stays healthy gets a fresh recovery budget. Rapid crash /
    // successful-handshake loops share the same cap, instead of restarting forever.
    if (connection.readySince && Date.now() - connection.readySince >= 60_000) connection.restartAttempts = 0;
    connection.health = "restarting";
    connection.lastError = errorMessage(error);
    connection.lastFailure = { code: String(mcpErrorCode(error) ?? 'mcp_connection_closed'), message: connection.lastError, occurredAt: new Date().toISOString(),
      ...(error instanceof McpProcessError && error.details ? { details: error.details } : {}) };
    this.#publishServiceState(connection, "cardbush_supervisor");
    connection.restartPromise = this.#restartConnection(connection, failedClient)
      .catch((restartError) => {
        if (connection.retired) return;
        connection.health = "unavailable";
        connection.lastError = errorMessage(restartError);
        connection.restartPromise = undefined;
        this.#publishServiceState(connection, "cardbush_supervisor");
      });
  }

  async #restartConnection(
    connection: ConnectedServer,
    failedClient: Client,
  ): Promise<void> {
    const recovery = new AbortController();
    connection.recoveryAbort = recovery;
    const failedTransport = connection.transport;
    await closeConnection(failedClient, failedTransport, this.#closeTimeoutMs);
    while (!connection.retired) {
      if (connection.restartAttempts >= this.#maxRestartAttempts) {
        throw new Error(`MCP service ${connection.config.id} stopped after ${this.#maxRestartAttempts} restart attempts. Reconnect it manually after fixing the service. Last error: ${connection.lastError ?? 'connection closed'}`);
      }
      const attempt = connection.restartAttempts + 1;
      const backoff = Math.min(
        10_000,
        connection.config.restartBackoffMs * 2 ** Math.min(attempt - 1, 5),
      );
      if (backoff > 0) await abortable(this.#wait(backoff), recovery.signal);
      if (connection.retired) return;
      connection.health = "restarting";
      this.#publishServiceState(connection, "cardbush_supervisor");
      const client = this.#createClient(connection.config);
      this.#interactive.prepare(client);
      let transport: Transport | undefined;
      let admissionPending = false;
      try {
        transport = await withConnectionDeadline(connection.config, 'transport setup', recovery.signal,
          stepSignal => Promise.resolve(this.#createTransport(connection.config, stepSignal)));
        if (transport instanceof ManagedStdioClientTransport) {
          try { await transport.prepare(recovery.signal); }
          catch (error) { admissionPending = isResourceAdmissionError(error); throw error; }
        }
        connection.waitingForResources = false;
        connection.restartAttempts = attempt;
        if (connection.retired) { await closeConnection(client, transport, this.#closeTimeoutMs); return; }
        drainTransportStderr(transport, connection.config.id, this.#onServerStderr);
        connection.pendingClient = client;
        connection.pendingTransport = transport;
        const pendingTransport = transport;
        await withConnectionDeadline(connection.config, 'handshake', recovery.signal, stepSignal => {
          const connecting = connectClient(client, pendingTransport, { timeout: connection.config.startupTimeoutMs ?? 15_000, signal: stepSignal });
          void connecting.then(() => {
            if (stepSignal.aborted) this.#trackCleanup(closeConnection(client, pendingTransport, this.#closeTimeoutMs));
          }, () => undefined);
          return connecting;
        });
        if (connection.config.transport.kind !== 'stdio' && connection.config.transport.auth === 'openai') attachOpenAiCatalogAdapter(transport, connection.config.transport.openaiAppId!);
        attachMcpResultFallback(client, transport);
        const listed = await withConnectionDeadline(connection.config, 'tool discovery', recovery.signal,
          stepSignal => this.#listCatalog(client, connection.config, stepSignal));
        const freshTools = this.#pendingCatalogs.get(client) ?? listed.tools;
        if (!freshTools.length && connection.config.transport.kind !== 'stdio' && connection.config.transport.auth === 'openai') {
          throw new McpOAuthConfigurationRequired('OpenAI application tools changed or access was removed. Refresh the application connection.');
        }
        if (connection.retired) {
          connection.pendingClient = undefined;
          connection.pendingTransport = undefined;
          await closeConnection(client, transport, this.#closeTimeoutMs);
          return;
        }
        connection.client = client;
        connection.transport = transport;
        this.#watchClientLifecycle(connection, client);
        connection.pendingClient = undefined;
        connection.pendingTransport = undefined;
        this.#replaceToolCatalog(connection, freshTools);
        this.#pendingCatalogs.delete(client);
        connection.health = "ready";
        connection.readySince = Date.now();
        connection.lastError = undefined;
        connection.restartPromise = undefined;
        this.#publishServiceState(connection, "cardbush_supervisor");
        return;
      } catch (error) {
        connection.pendingClient = undefined;
        connection.pendingTransport = undefined;
        if (connection.retired) {
          if (transport) await closeConnection(client, transport, this.#closeTimeoutMs);
          else await settleWithin(client.close(), this.#closeTimeoutMs);
          return;
        }
        if (admissionPending) {
          if (transport) await closeConnection(client, transport, this.#closeTimeoutMs);
          else await settleWithin(client.close(), this.#closeTimeoutMs);
          connection.waitingForResources = true;
          connection.lastError = undefined;
          this.#publishServiceState(connection, 'cardbush_supervisor');
          await abortable(this.#wait(2_000), recovery.signal);
          continue;
        }
        connection.restartAttempts = attempt;
        connection.waitingForResources = false;
        const authentication = authenticationFailure(error);
        connection.health = authentication?.health ?? "unavailable";
        connection.lastError = authentication?.error.message ?? errorMessage(error);
        this.#publishServiceState(connection, "cardbush_supervisor");
        if (transport) await closeConnection(client, transport, this.#closeTimeoutMs);
        else await settleWithin(client.close(), this.#closeTimeoutMs);
        if (authentication) { connection.restartPromise = undefined; return; }
      }
    }
  }

  readonly #drainingConnections = new Set<ConnectedServer>();

  async #useConnection<T>(connection: ConnectedServer, operation: () => Promise<T>): Promise<T> {
    if (connection.draining || connection.retired) throw preflightMcpError('tool_definition_changed',
      `MCP service ${connection.config.id} is updating. This call was not dispatched; load the current tool definition before calling again.`,
      { serverId: connection.config.id, inputDispatched: false, recovery: { tool: 'get_tool_schema', note: 'Load the exact name of the attempted tool.' } });
    connection.activeUses = (connection.activeUses ?? 0) + 1;
    try { return await operation(); }
    finally {
      connection.activeUses = (connection.activeUses ?? 1) - 1;
      this.#notifyObservers();
      this.#queuePump();
    }
  }

  async #retireConnections(connections: ConnectedServer[], force = false): Promise<void> {
    await Promise.allSettled(connections.map(connection => {
      if (connection.retired && connection.retirement) return connection.retirement;
      connection.draining = true;
      connection.threads?.close();
      connection.threads = undefined;
      connection.subscriptions?.close();
      connection.subscriptions = undefined;
      this.#drainingConnections.add(connection);
      connection.recoveryAbort?.abort();
      if (force) {
        connection.retired = true;
        connection.authorizationAbort?.abort();
        this.#notifyObservers();
      }
      return connection.retirement ??= (async () => {
        while (connection.activeUses && !connection.retired) await new Promise<void>(resolve => this.#observers.add(resolve));
        connection.retired = true;
        connection.authorizationAbort?.abort();
        await Promise.allSettled([
          closeConnection(connection.client, connection.transport, this.#closeTimeoutMs),
          ...(connection.pendingClient && connection.pendingTransport
            ? [closeConnection(connection.pendingClient, connection.pendingTransport, this.#closeTimeoutMs)] : []),
        ]);
        await connection.restartPromise?.catch(() => undefined);
      })().finally(() => this.#drainingConnections.delete(connection));
    }));
  }

  #publishServiceState(
    connection: ConnectedServer,
    recoveryOwner: "cardbush_supervisor",
  ): void {
    this.#syncThreadService(connection);
    this.#onServiceStateChange?.({
      serverId: connection.config.id,
      health: connection.health,
      restartAttempts: connection.restartAttempts,
      transportKind: connection.config.transport.kind,
      recoveryOwner,
      ...(connection.lastError ? { error: connection.lastError } : {}),
      ...(connection.lastFailure ? { failure: connection.lastFailure } : {}),
    });
  }
}

function mcpRequestMetadata(
  context: Pick<ToolHandlerContext<unknown>, 'requestId' | 'sessionId' | 'turnId' | 'turn'>,
  serverId: string,
  tool: McpTool,
  threads?: ConnectedServer['threads'],
): Record<string, unknown> {
  const request = context.turn?.request;
  if (request?.metadata.agentThreadServiceTurn) {
    if (!threads) throw Error('thread_service_unavailable');
    const identity = threads.identity(request, runtimeToolName(serverId, tool.name));
    return identity ? { [MCP_THREAD_SERVICE]: identity } : {};
  }
  const rawContext = context.turn?.request.metadata.mcpContext;
  const declared = rawContext != null && typeof rawContext === "object" && !Array.isArray(rawContext)
    ? rawContext as Record<string, unknown>
    : {};
  const filesystemRoots = Array.isArray(declared.filesystemRoots)
    ? declared.filesystemRoots
        .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
        .map((value) => value.trim())
    : [];
  const transportChannel = typeof declared.transportChannel === "string"
    ? declared.transportChannel.trim()
    : "";
  const sessionTitle = typeof declared.sessionTitle === "string"
    ? declared.sessionTitle.trim().slice(0, 80)
    : "";
  const browserScoped = serverId === "browser_use" &&
    tool._meta?.["cardbush/plugin_id"] === "chrome";
  const desktopScoped = tool._meta?.["cardbush/plugin_id"] === "computer_use";
  return {
    filesystem_roots: filesystemRoots,
    ...(transportChannel ? { transport_channel: transportChannel } : {}),
    ...(browserScoped || desktopScoped ? {
      cardbush_session_id: context.sessionId,
      cardbush_turn_id: context.turnId,
      cardbush_request_id: context.requestId,
      ...(typeof context.turn?.request.metadata.uiLanguage === 'string' ? { cardbush_ui_language: context.turn.request.metadata.uiLanguage } : {}),
      ...(sessionTitle ? { cardbush_session_title: sessionTitle } : {}),
    } : {}),
  };
}

function explicitActionManifest(
  serverId: string,
  remoteName: string,
  policy: McpToolPolicy,
): ActionManifestTemplate {
  const parsed = actionManifestTemplateSchema.safeParse(policy.actionManifest);
  if (parsed.success) return parsed.data;
  return {
    effect_kind: "external_mcp",
    operation: `mcp.${serverId}.${remoteName}`,
    risk: policy.permission === "allow" ? "configured_allow" : "requires_user_permission",
    owner: `mcp:${serverId}`,
    dispatch_scope: "external",
    mutating: true,
  };
}

function connectionTools(config: McpServerSnapshot, catalog: McpTool[]): ConnectedServer['tools'] {
  const exposed = config.exposeTools ? new Set(config.exposeTools) : undefined;
  const tools = catalog.filter(tool => (!exposed || exposed.has(tool.name)) && !config.disabledTools?.includes(tool.name) && config.toolPolicies[tool.name]?.enabled !== false)
    .map(remote => {
      const policy = config.toolPolicies[remote.name] ?? config.defaultToolPolicy;
      return { remote, runtimeName: runtimeToolName(config.id, remote.name), policy,
        manifest: explicitActionManifest(config.id, remote.name, policy) };
    });
  assertUnique(tools.map(tool => tool.runtimeName), `MCP server ${config.id}`);
  return tools;
}

function createClient(server: McpServerSnapshot, calls: McpInteractiveCalls, listChanged?: ClientOptions['listChanged']): Client {
  return new ScopedMcpClient(
    { name: "cardbush-runtime", version: "0.1.0" },
    {
      capabilities: { extensions: { [EVENTS]: {}, 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app', 'text/html+skybridge'] } } },
      listChanged,
      versionNegotiation: {
        mode: server.versionMode === "modern"
          ? { pin: "2026-07-28" }
          : server.versionMode,
      },
    }, calls,
  );
}

export function createTransport(server: McpServerSnapshot, authProvider?: OAuthClientProvider, network?: { fetch: typeof fetch; env: Record<string, string> }): Transport {
  const transport = server.transport;
  if (transport.kind === "stdio") {
    return new ManagedStdioClientTransport({
      command: transport.command,
      args: transport.args,
      cwd: transport.cwd,
      env: network ? { ...transport.env, ...network.env } : Object.keys(transport.env).length > 0 ? transport.env : undefined,
      stderr: "pipe",
    });
  }
  const requestInit = Object.keys(transport.headers).length > 0
    ? { headers: transport.headers }
    : undefined;
  const fetchWithHeaders = transport.headersHelper ? mcpHeaderFetch(transport.url,
    { ...transport.headersHelper, env: { ...transport.headersHelper.env, ...network?.env } }, network?.fetch) : network?.fetch;
  if (transport.kind === "sse") {
    return new SSEClientTransport(new URL(transport.url), { requestInit, authProvider, fetch: fetchWithHeaders });
  }
  return new StreamableHTTPClientTransport(new URL(transport.url), { requestInit, authProvider, fetch: fetchWithHeaders });
}

function authenticationFailure(error: unknown) {
  if (error instanceof McpOAuthConfigurationRequired || (error as { code?: unknown })?.code === 'mcp_oauth_configuration_required') return { health: 'configuration_required' as const, error: error as Error };
  if (error instanceof OpenAiAuthError) return { health: 'auth_required' as const, error };
  if (error instanceof UnauthorizedError || mcpErrorCode(error) === SdkErrorCode.ClientHttpAuthentication || (error as { code?: unknown })?.code === 'mcp_auth_required') return { health: 'auth_required' as const, error: new McpAuthenticationRequired() };
  return undefined;
}

function preflightMcpError(code: string, message: string, details: Record<string, unknown>, recovery: 'retry' | 'correct_input' = 'correct_input') {
  return withToolFailureFacts(codedMcpError(code, message, details), {
    dispatch: 'not_started', effects: 'none', result: 'known', recovery,
  });
}

function codedMcpError(
  code: string,
  message: string,
  details: Record<string, unknown>,
): Error & { code: string; details: Record<string, unknown> } {
  return Object.assign(new Error(message), { code, details });
}

function runtimeToolName(serverId: string, remoteName: string): string {
  const normalize = (value: string) => value.replace(/[^A-Za-z0-9_-]/g, "_");
  return `mcp__${normalize(serverId)}__${normalize(remoteName)}`;
}

function jsonObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("MCP Tool input and schemas must be JSON objects.");
  }
  return toJson(value) as Record<string, unknown>;
}

function toJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function assertUnique(values: string[], scope: string): void {
  const unique = new Set(values);
  if (unique.size !== values.length) {
    throw new Error(`${scope} exposes colliding normalized Tool names.`);
  }
}

function fingerprint(snapshot: McpSnapshot): string {
  return createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
}

function mcpErrorCode(error: unknown): unknown {
  return error && typeof error === "object" && "code" in error
    ? (error as { code?: unknown }).code
    : undefined;
}


/** A process error must reject startup before the SDK replaces it with a closed-channel error. */
async function connectClient(client: Client, transport: Transport, options: Parameters<Client['connect']>[1]) {
  if (!(transport instanceof ManagedStdioClientTransport)) return client.connect(transport, options);
  let connecting = true;
  let rejectProcessError!: (error: McpProcessError) => void;
  const processFailed = new Promise<never>((_resolve, reject) => { rejectProcessError = reject; });
  const previousError = transport.onerror;
  transport.onerror = error => {
    if (connecting && error instanceof McpProcessError) rejectProcessError(error);
    previousError?.(error);
  };
  try { await Promise.race([client.connect(transport, options), processFailed]); await transport.markReady(); }
  finally { connecting = false; }
}

function drainTransportStderr(
  transport: Transport,
  serverId: string,
  onServerStderr?: McpClientManagerOptions["onServerStderr"],
): void {
  const stderr = (transport as {
    stderr?: NodeJS.ReadableStream | null;
  }).stderr;
  if (!stderr || typeof stderr.on !== "function") return;
  if (!onServerStderr) {
    (stderr as NodeJS.ReadableStream & { resume?: () => void }).resume?.();
    return;
  }
  const decoder = new StringDecoder('utf8');
  stderr.on("data", (chunk: unknown) => {
    const message = Buffer.isBuffer(chunk)
      ? decoder.write(chunk)
      : String(chunk);
    const normalized = message.trim();
    if (!normalized) return;
    onServerStderr({ serverId, message: normalized.slice(0, 8_192) });
  });
  stderr.on('end', () => {
    const remaining = decoder.end().trim();
    if (remaining) onServerStderr({ serverId, message: remaining });
  });
}

function isMcpConnectionFailure(error: unknown): boolean {
  if (error instanceof McpProcessError) return true;
  const code = mcpErrorCode(error);
  return (
    code === SdkErrorCode.ConnectionClosed ||
    code === SdkErrorCode.SendFailed ||
    code === SdkErrorCode.NotConnected ||
    code === "ECONNRESET" ||
    code === "ECONNREFUSED" ||
    code === "EPIPE"
  );
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function abortErrorFromSignal(
  signal: AbortSignal | undefined,
  fallback: unknown,
): Error {
  const reason = signal?.reason;
  if (reason instanceof Error && reason.name === "AbortError") {
    return reason;
  }
  const error = new Error(
    reason instanceof Error
      ? reason.message
      : typeof reason === "string" && reason.trim()
        ? reason
        : errorMessage(fallback), { cause: reason },
  );
  error.name = "AbortError";
  return error;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function closeConnection(
  client: Client,
  transport: Transport,
  timeoutMs: number,
): Promise<void> {
  let clientCloseSucceeded = false;
  const clientSettled = await settleWithin(
    Promise.resolve().then(async () => {
      await client.close();
      clientCloseSucceeded = true;
    }),
    timeoutMs,
  );
  if (transport instanceof ManagedStdioClientTransport) {
    // A timeout bounds the protocol close, not our ownership of its processes.
    // This also handles SDK/client implementations that close without closing their transport.
    await transport.close();
    return;
  }
  if (clientSettled && clientCloseSucceeded) return;
  const close = (transport as { close?: () => Promise<void> }).close;
  if (typeof close === "function") {
    await settleWithin(Promise.resolve().then(() => close.call(transport)), timeoutMs);
  }
}

async function settleWithin(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then(() => true, () => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function abortable<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  let onAbort!: () => void;
  try {
    return await Promise.race([work, new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(abortErrorFromSignal(signal, 'MCP connection was cancelled.'));
      if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true });
    })]);
  } finally { signal.removeEventListener('abort', onAbort); }
}

/** SDK request timers do not cover every transport/probe/handshake teardown path. */
async function withConnectionDeadline<T>(
  config: McpServerSnapshot,
  phase: 'transport setup' | 'handshake' | 'tool discovery',
  parent: AbortSignal | undefined,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const cancel = () => controller.abort(parent?.reason);
  if (parent?.aborted) cancel(); else parent?.addEventListener('abort', cancel, { once: true });
  const timeoutMs = config.startupTimeoutMs ?? (phase === 'tool discovery' ? 60_000 : 15_000);
  const timer = setTimeout(() => controller.abort(Object.assign(new Error(
    `MCP service ${config.id}: ${phase} timed out after ${timeoutMs}ms. Check the server startup command and retry the connection.`,
  ), { code: 'mcp_connection_timeout' })), timeoutMs);
  timer.unref?.();
  try {
    controller.signal.throwIfAborted();
    return await abortable(work(controller.signal), controller.signal);
  } finally {
    clearTimeout(timer);
    parent?.removeEventListener('abort', cancel);
  }
}

async function listToolCatalog(client: Client, timeoutMs = 60_000, signal?: AbortSignal): Promise<{ tools: McpTool[] }> {
  const tools: McpTool[] = [];
  const cursors = new Set<string>();
  const deadline = Date.now() + timeoutMs;
  let cursor: string | undefined;
  do {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error('MCP tool catalog discovery timed out.');
    const page = await client.listTools(cursor === undefined ? undefined : { cursor }, { timeout: remaining, signal });
    tools.push(...page.tools);
    cursor = page.nextCursor;
    if (cursor !== undefined) {
      if (cursors.has(cursor)) throw new Error('MCP tool catalog repeated a pagination cursor.');
      cursors.add(cursor);
    }
  } while (cursor !== undefined);
  return { tools };
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, milliseconds);
    timer.unref?.();
  });
}
