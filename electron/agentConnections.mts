import { sendSharedConfiguration, type SharedConfigurationArchive, type SharedConfigurationReceipt } from './agentSharedConfiguration.mjs';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { z } from 'zod';
import { AgentHttpClient, AgentHttpError, AgentIdentityError, AgentNetworkError, agentBaseUrl, isAgentBusyError } from './agentHttpClient.mjs';
import { AgentBusyError } from './agentErrors.mjs';
import { withFileLock as withWorkerStoreLock } from './fileLock.mjs';
import { assertConnectorFile } from './browserConnectorFiles.js';
import type { AgentInfo, AgentJob, AgentOperation, AgentConnection, AgentConnectionInput, AgentDesktopApi, AgentEventRequest } from './agentTypes.js';
import type { SshConnectionManager } from './sshConnections.mjs';
import type { SshTunnel } from './sshTunnel.mjs';
import { uiText } from '@cardbush/platform/i18n';
type Saved = Omit<AgentConnection, 'hasToken' | 'connected' | 'info' | 'connectionState' | 'connectionError' | 'connectionErrorCode' | 'lastCheckedAt' | 'verifiedAt'> & { token?: string; legacyLaunch?: Record<string, unknown> };
type Live = { client: AgentHttpClient; info: AgentInfo };
type Entry = { promise: Promise<Live>; abort: AbortController; fingerprint: string; client?: AgentHttpClient; tunnel?: SshTunnel; verification?: Promise<AgentInfo> };
type DeferredConfiguration = { live: Live; error: Error; timer?: ReturnType<typeof setTimeout>; checking?: Promise<void> };
const tunnelSchema = z.object({ connectionId: z.string().min(1), remoteHost: z.enum(['127.0.0.1', 'localhost', '::1']), remotePort: z.number().int().min(1).max(65535) }).strict();
const connectionFingerprint = (item: Saved) => JSON.stringify([item.url, item.token, item.sshTunnel, item.migrationIssue, item.agentId]);
const storeIdentity = (path: string) => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path);
const connectionFailureCode = (error: unknown): NonNullable<AgentConnection['connectionErrorCode']> =>
  error instanceof AgentIdentityError ? 'identity_changed'
    : error instanceof AgentHttpError && [401, 403].includes(error.status) ? 'authentication_failed'
      : error instanceof AgentNetworkError ? 'network_unavailable' : 'verification_failed';
function sshAgentUrl(tunnel: z.infer<typeof tunnelSchema>, previousUrl?: string) {
  const url = new URL(`http://${tunnel.remoteHost === '::1' ? '[::1]' : tunnel.remoteHost}:${tunnel.remotePort}/`);
  // Preserve an existing service path while discarding the obsolete local port.
  if (previousUrl) url.pathname = new URL(agentBaseUrl(previousUrl)).pathname;
  return url.href;
}
/** All Agent hosts use HTTP; desktop Runtime IPC and plugin MCP stay independent. */
export class AgentConnectionManager implements Omit<AgentDesktopApi, 'watchEvents' | 'filePreview' | 'releaseFilePreview'> {
  #clients = new Map<string, Entry>();
  #live = new Map<string, Live>();
  #desired = new Set<string>();
  #managed = new Set<string>();
  #timers = new Map<string, ReturnType<typeof setTimeout>>();
  #attempts = new Map<string, number>();
  #errors = new Map<string, string>();
  #errorCodes = new Map<string, NonNullable<AgentConnection['connectionErrorCode']>>();
  #checkedAt = new Map<string, string>();
  #verifiedAt = new Map<string, string>();
  #disconnected = new Set<string>();
  #reconnecting = new Map<string, Promise<AgentInfo>>();
  #generations = new Map<string, number>();
  #writes: Promise<unknown> = Promise.resolve();
  #closing = false;
  #configuration = new Map<string, { promise: Promise<SharedConfigurationReceipt> }>();
  #configurationRetry = new Map<string, { until: number; error: Error }>();
  #deferredConfiguration = new Map<string, DeferredConfiguration>();
  #configurationErrors = new Map<string, string>();
  #configurationWarnings = new Map<string, string[]>();
  constructor(readonly path: string, readonly cipher: { encrypt(value: string): string; decrypt(value: string): string },
    readonly options: { sharedConfiguration?: () => Promise<SharedConfigurationArchive>;
      ssh?: Pick<SshConnectionManager, 'list' | 'tunnel'>; reconnectDelayMs?: number; healthIntervalMs?: number; configurationRetryMs?: number } = {}) {}
  /** Restore saved managed tunnels without delaying desktop startup. */
  async restore() {
    if (this.#closing) return;
    for (const item of await this.#read()) if (item.sshTunnel && !item.migrationIssue && !this.#closing) void this.connect(item.id).catch(() => undefined);
  }
  async #read(): Promise<Saved[]> {
    return (await this.#readStore()).connections;
  }
  async #readStore(): Promise<{ connections: Saved[]; imports: string[] }> {
    assertConnectorFile(this.path);
    const raw = await readFile(this.path, 'utf8').catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return '[]'; throw error; });
    const stored = JSON.parse(raw);
    const items = Array.isArray(stored) ? stored : stored?.version === 1 ? stored.connections : undefined;
    const imports: string[] = Array.isArray(stored) ? [] : stored?.imports;
    if (!Array.isArray(items) || !Array.isArray(imports) || imports.some(id => typeof id !== 'string')) throw new Error('Invalid Agent connection store.');
    return { imports, connections: items.map(item => {
      // Retired switches must not survive a reconnect or a subsequent store write.
      delete item.autoSyncPlugins; delete item.excludedPluginIds; delete item.syncSkills;
      if (item.transport === 'stdio') {
        const { command, args, cwd, ...rest } = item;
        return { ...rest, transport: 'http', url: '', legacyLaunch: { command, args, cwd },
          migrationIssue: '此连接原先使用 stdio。请先将 Agent 启动为 HTTP 服务，再重新添加连接；原服务数据保留。' };
      }
      return { ...item, transport: 'http', url: item.sshTunnel ? sshAgentUrl(tunnelSchema.parse(item.sshTunnel), item.url) : item.url ? agentBaseUrl(item.url) : '' };
    }) };
  }
  #change(change: (items: Saved[]) => Saved[] | Promise<Saved[]>, importId?: string) {
    const next = this.#writes.then(async () => {
      await mkdir(dirname(this.path), { recursive: true });
      await withWorkerStoreLock(this.path, async () => {
        const store = await this.#readStore();
        if (importId && store.imports.some(id => storeIdentity(id) === storeIdentity(importId))) return;
        const items = await change(store.connections), temp = `${this.path}.${randomUUID()}.tmp`;
        const imports = importId ? [...store.imports, importId] : store.imports;
        try {
          await writeFile(temp, JSON.stringify(imports.length ? { version: 1, connections: items, imports } : items), { mode: 0o600, flag: 'wx' });
          assertConnectorFile(this.path); await rename(temp, this.path);
        } finally { await rm(temp, { force: true }); }
      });
    });
    this.#writes = next.catch(() => undefined); return next;
  }
  /** Re-encrypt locally, preserve IDs/identity, and atomically remember imports.
   * A removed shared registration must never reappear from an old installation. */
  async importLegacy(source: AgentConnectionManager) {
    if (storeIdentity(source.path) === storeIdentity(this.path)) return;
    await this.#change(async items => {
      for (const item of await source.#read()) {
        if (items.some(current => current.id === item.id)) continue;
        items.push({ ...item, token: item.token ? this.cipher.encrypt(source.cipher.decrypt(item.token)) : undefined });
      }
      return items;
    }, source.path);
  }
  async hasImportedLegacy(path: string) {
    return (await this.#readStore()).imports.some(id => storeIdentity(id) === storeIdentity(path));
  }
  async list(): Promise<AgentConnection[]> {
    return (await this.#read()).map(item => ({ id: item.id, name: item.name, transport: 'http', url: item.url,
      sshTunnel: item.sshTunnel, agentId: item.agentId, migrationIssue: item.migrationIssue, hasToken: Boolean(item.token), configurationError: this.#configurationErrors.get(item.id), configurationWarnings: this.#configurationWarnings.get(item.id),
      connected: this.#live.has(item.id), info: this.#live.get(item.id)?.info,
      connectionState: this.#reconnecting.has(item.id) ? 'reconnecting' : this.#clients.get(item.id)?.verification ? 'verifying'
        : this.#live.has(item.id) ? 'connected' : this.#clients.has(item.id) ? 'connecting'
          : this.#desired.has(item.id) && this.#managed.has(item.id) && this.#errors.has(item.id) ? 'reconnecting'
            : this.#errors.has(item.id) ? 'failed' : this.#disconnected.has(item.id) ? 'disconnected' : 'unverified',
      connectionError: this.#errors.get(item.id), connectionErrorCode: this.#errorCodes.get(item.id),
      lastCheckedAt: this.#checkedAt.get(item.id), verifiedAt: this.#verifiedAt.get(item.id) }));
  }
  async save(input: AgentConnectionInput) {
    const value = z.object({ id: z.string().optional(), name: z.string().trim().min(1).max(100), transport: z.literal('http'),
      url: z.string().min(1).optional(), token: z.string().optional(), sshTunnel: tunnelSchema.nullable().optional(),
    }).strict().parse(input);
    if (value.sshTunnel) {
      if (!this.options.ssh || !(await this.options.ssh.list()).some(item => item.id === value.sshTunnel!.connectionId)) throw Error('请选择已保存的 SSH 连接。');
    }
    await this.#change(items => {
      const old = items.find(item => item.id === value.id);
      if (value.id && !old) throw new Error('Agent connection was removed.');
      const sshTunnel = value.sshTunnel === undefined ? old?.sshTunnel : value.sshTunnel ?? undefined;
      if (!sshTunnel && !value.url) throw Error('请填写 Agent 服务地址。');
      const url = sshTunnel ? sshAgentUrl(tunnelSchema.parse(sshTunnel), old?.sshTunnel ? old.url : undefined) : agentBaseUrl(value.url!);
      if (old && !old.sshTunnel && old.url !== url && !sshTunnel) throw new Error('Add a new connection when changing its endpoint.');
      const token = value.token === undefined || value.token === '' ? old?.token : this.cipher.encrypt(value.token);
      if (!token) throw new Error('Enter the Agent access token.');
      const item: Saved = { ...value, url, id: old?.id ?? randomUUID(), agentId: old?.agentId, token, sshTunnel };
      return [...items.filter(item => item.id !== old?.id), item];
    });
    if (value.id) await this.disconnect(value.id);
    return this.list();
  }
  async remove(id: string) { await this.disconnect(id); await this.#change(items => items.filter(item => item.id !== id)); return this.list(); }
  async #connection(id: string): Promise<Live> {
    if (this.#closing) throw new Error('Agent connections are closing.');
    const generation = this.#generations.get(id) ?? 0;
    const assertCurrentGeneration = () => {
      if (this.#closing || generation !== (this.#generations.get(id) ?? 0)) throw Error('worker_connection_superseded');
    };
    // Another host may remove or rotate a registration while this host keeps a
    // live client. Recheck persisted authority before reusing any credentials.
    const saved = (await this.#read()).find(item => item.id === id);
    assertCurrentGeneration();
    if (!saved) { await this.disconnect(id); throw new Error('Unknown Agent connection.'); }
    const fingerprint = connectionFingerprint(saved);
    const current = this.#clients.get(id);
    if (current && current.fingerprint === fingerprint) return current.promise;
    // Another process may finish the first identity pin while our own handshake
    // is still in flight. Coalesce only when the route/credentials are unchanged.
    if (current && saved.agentId && current.fingerprint === connectionFingerprint({ ...saved, agentId: undefined })) {
      const live = await current.promise;
      if (live.info.id !== saved.agentId) throw new AgentIdentityError('Agent identity changed.');
      return live;
    }
    if (current) await this.#disconnect(id);
    assertCurrentGeneration();
    this.#desired.add(id);
    this.#clearTimer(id);
    const entry: Entry = { abort: new AbortController(), fingerprint, promise: undefined! };
    this.#clients.set(id, entry);
    const assertCurrent = () => { entry.abort.signal.throwIfAborted(); if (this.#clients.get(id) !== entry || this.#closing) throw Error('Agent connection was closed.'); };
    entry.promise = (async () => {
      assertCurrent();
      if (saved.migrationIssue) throw new Error(saved.migrationIssue);
      if (!saved.token) throw new Error('Enter the Agent access token.');
      const endpoint = new URL(saved.url);
      if (saved.sshTunnel) {
        this.#managed.add(id);
        const tunnel = tunnelSchema.parse(saved.sshTunnel);
        if (!this.options.ssh) throw Error('SSH 隧道管理不可用。');
        entry.tunnel = await this.options.ssh.tunnel(tunnel.connectionId, tunnel.remoteHost, tunnel.remotePort, entry.abort.signal);
        void entry.tunnel.closed.then(() => this.#failed(id, entry, Error('SSH 隧道已断开，正在重新连接。')));
        assertCurrent();
      }
      const client = entry.client = new AgentHttpClient(endpoint.href, this.cipher.decrypt(saved.token), saved.agentId, entry.tunnel?.connect);
      const info = await client.info(entry.abort.signal);
      assertCurrent();
      await this.#change(items => {
        const current = items.find(item => item.id === id);
        if (!current || connectionFingerprint({ ...current, agentId: saved.agentId }) !== fingerprint || current.agentId && current.agentId !== info.id)
          throw new Error('Worker registration changed during verification. Retry the current registration.');
        return items.map(item => item.id === id ? { ...item, agentId: info.id } : item);
      });
      entry.fingerprint = connectionFingerprint({ ...saved, agentId: info.id });
      assertCurrent();
      const live = { client, info }; this.#live.set(id, live); this.#verified(id); this.#attempts.delete(id);
      this.#health(id, entry);
      const deferred = this.#deferredConfiguration.get(id);
      if (deferred) this.#deferConfiguration(id, live, deferred.error);
      return live;
    })().catch(error => { this.#failed(id, entry, error); throw error; });
    return entry.promise;
  }
  #clearTimer(id: string) { clearTimeout(this.#timers.get(id)); this.#timers.delete(id); }
  #timer(id: string, delay: number, run: () => void) {
    this.#clearTimer(id);
    const timer = setTimeout(() => { this.#timers.delete(id); run(); }, delay); timer.unref(); this.#timers.set(id, timer);
  }
  #health(id: string, entry: Entry) {
    if (!this.#desired.has(id) || this.#closing) return;
    this.#timer(id, this.options.healthIntervalMs ?? 15_000, () => {
      void this.#verifyLive(id, entry).then(() => {
        if (this.#clients.get(id) === entry) this.#health(id, entry);
      }, () => undefined);
    });
  }
  #failed(id: string, entry: Entry, error: unknown) {
    if (this.#clients.get(id) !== entry) return;
    this.#clients.delete(id); this.#live.delete(id); this.#clearTimer(id);
    this.#configuration.delete(id);
    clearTimeout(this.#deferredConfiguration.get(id)?.timer);
    entry.abort.abort(); entry.client?.close();
    const closed = entry.tunnel?.close() ?? Promise.resolve();
    const code = connectionFailureCode(error);
    this.#errorCodes.set(id, code);
    this.#errors.set(id, uiText('en')(`workerConnection.error.${code}`));
    this.#checkedAt.set(id, new Date().toISOString());
    const detail = error as { fingerprint?: string; level?: string; code?: string } | undefined;
    if (error instanceof AgentIdentityError || error instanceof z.ZodError || detail?.fingerprint ||
        detail?.level === 'client-authentication' || detail?.code === 'ENOENT' ||
        (error instanceof AgentHttpError && error.status >= 400 && error.status < 500 && ![408, 429].includes(error.status))) {
      this.#desired.delete(id); // Credentials or identity require correction, not repeated login attempts.
    }
    if (!this.#closing && this.#desired.has(id) && this.#managed.has(id)) {
      const attempts = this.#attempts.get(id) ?? 0; this.#attempts.set(id, attempts + 1);
      if (attempts >= 3) { this.#desired.delete(id); return; }
      this.#timer(id, Math.min(30_000, (this.options.reconnectDelayMs ?? 1_000) * 2 ** Math.min(attempts, 5)), () => {
        void closed.then(() => {
          if (!this.#closing && this.#desired.has(id)) return this.#connection(id);
        }).catch(() => undefined);
      });
    }
  }
  async connect(id: string) { if (this.#closing) throw Error('Agent connections are closing.'); if (!this.#desired.has(id)) this.#attempts.delete(id); this.#desired.add(id); return (await this.#connection(id)).info; }
  #verified(id: string) {
    const now = new Date().toISOString();
    this.#checkedAt.set(id, now); this.#verifiedAt.set(id, now);
    this.#errors.delete(id); this.#errorCodes.delete(id); this.#disconnected.delete(id);
  }
  #verifyLive(id: string, entry: Entry): Promise<AgentInfo> {
    if (entry.verification) return entry.verification;
    const verification = (async () => {
      const live = await entry.promise;
      const info = await entry.client!.info(entry.abort.signal);
      if (this.#clients.get(id) !== entry || this.#closing) throw Error('worker_connection_superseded');
      const saved = (await this.#read()).find(item => item.id === id);
      if (!saved || connectionFingerprint(saved) !== entry.fingerprint) throw Error('worker_registration_changed');
      if (this.#clients.get(id) !== entry || this.#closing) throw Error('worker_connection_superseded');
      live.info = info;
      this.#verified(id);
      return info;
    })().catch(error => { this.#failed(id, entry, error); throw error; }).finally(() => {
      if (entry.verification === verification) entry.verification = undefined;
    });
    entry.verification = verification;
    return verification;
  }
  async verify(id: string): Promise<AgentInfo> {
    try {
      const previous = this.#clients.get(id), wasLive = this.#live.has(id);
      const live = await this.#connection(id);
      const current = this.#clients.get(id);
      if (!current || this.#closing) throw Error('worker_connection_superseded');
      return await (wasLive && current === previous ? this.#verifyLive(id, current) : live.info);
    } catch (error) {
      // A superseded probe cannot update current state, but its HTTP error body
      // must still never escape through IPC or a model-facing tool failure.
      if (error instanceof Error && ['worker_connection_superseded', 'Unknown Agent connection.', 'Agent connections are closing.'].includes(error.message)) throw error;
      const code = this.#errorCodes.get(id) ?? connectionFailureCode(error);
      throw Object.assign(new Error(uiText('en')(`workerConnection.error.${code}`)), { code });
    }
  }
  reconnect(id: string): Promise<AgentInfo> {
    const existing = this.#reconnecting.get(id);
    if (existing) return existing;
    const disconnected = this.disconnect(id);
    const generation = this.#generations.get(id);
    const operation = disconnected.then(() => {
      if (this.#closing || this.#generations.get(id) !== generation) throw Error('worker_connection_superseded');
      return this.verify(id);
    }).finally(() => {
      if (this.#reconnecting.get(id) === operation) this.#reconnecting.delete(id);
    });
    this.#reconnecting.set(id, operation);
    return operation;
  }
  async disconnect(id: string) {
    this.#generations.set(id, (this.#generations.get(id) ?? 0) + 1);
    this.#reconnecting.delete(id);
    await this.#disconnect(id);
  }
  async #disconnect(id: string) {
    this.#desired.delete(id); this.#managed.delete(id); this.#clearTimer(id); this.#attempts.delete(id); this.#errors.delete(id);
    this.#errorCodes.delete(id); this.#disconnected.add(id);
    this.#cancelDeferredConfiguration(id); this.#configuration.delete(id);
    const entry = this.#clients.get(id); this.#clients.delete(id); this.#live.delete(id);
    entry?.abort.abort(); entry?.client?.close(); await entry?.tunnel?.close();
    await entry?.promise.catch(() => undefined);
    this.#configurationRetry.delete(id);
  }
  #current(id: string, live: Live) { return !this.#closing && this.#live.get(id)?.client === live.client; }
  #cancelDeferredConfiguration(id: string) {
    clearTimeout(this.#deferredConfiguration.get(id)?.timer);
    this.#deferredConfiguration.delete(id);
  }
  #deferConfiguration(id: string, live: Live, error: Error) {
    if (!this.#current(id, live)) return;
    this.#configurationErrors.delete(id); this.#configurationRetry.delete(id);
    let deferred = this.#deferredConfiguration.get(id);
    if (deferred?.live.client !== live.client) {
      this.#cancelDeferredConfiguration(id);
      deferred = { live, error }; this.#deferredConfiguration.set(id, deferred);
    }
    if (!deferred.timer && !deferred.checking) this.#scheduleConfigurationRetry(id, deferred);
  }
  #scheduleConfigurationRetry(id: string, deferred: DeferredConfiguration) {
    deferred.timer = setTimeout(() => {
      deferred.timer = undefined;
      void this.#retryDeferredConfiguration(id);
    }, this.options.configurationRetryMs ?? 2_000);
    deferred.timer.unref();
  }
  async #retryDeferredConfiguration(id: string) {
    const deferred = this.#deferredConfiguration.get(id);
    if (!deferred || deferred.checking || !this.#current(id, deferred.live)) return;
    clearTimeout(deferred.timer); deferred.timer = undefined;
    deferred.checking = (async () => {
      // Only inspect durable jobs while busy; apply shared settings once the Agent is idle.
      const jobs = await deferred.live.client.call('chat.jobs', {}) as AgentJob[];
      if (this.#deferredConfiguration.get(id) !== deferred || !this.#current(id, deferred.live)) return;
      if (!jobs.some(job => job.status === 'queued' || job.status === 'running')) {
        await this.#syncConfiguration(id, deferred.live, true);
      }
    })().catch(error => {
      if (this.#deferredConfiguration.get(id) !== deferred || !this.#current(id, deferred.live)) return;
      if (error instanceof AgentNetworkError) {
        const entry = this.#clients.get(id); if (entry) this.#failed(id, entry, error);
      } else if (!isAgentBusyError(error)) {
        this.#configurationErrors.set(id, error instanceof Error ? error.message : 'Configuration sync failed.');
        this.#cancelDeferredConfiguration(id);
      }
    }).finally(() => {
      deferred.checking = undefined;
      if (this.#deferredConfiguration.get(id) === deferred && this.#current(id, deferred.live)) this.#scheduleConfigurationRetry(id, deferred);
    });
    await deferred.checking;
  }
  async #syncConfiguration(id: string, live: Live, retryDeferred = false): Promise<SharedConfigurationReceipt> {
    const pending = this.#configuration.get(id);
    if (pending) return pending.promise;
    const deferred = this.#deferredConfiguration.get(id);
    if (!retryDeferred && deferred?.live.client === live.client) throw deferred.error;
    const backoff = this.#configurationRetry.get(id);
    if (backoff && backoff.until > Date.now()) throw backoff.error;
    // Register before reading settings so simultaneous catalog/model/task requests share one job.
    const entry = { promise: undefined! as Promise<SharedConfigurationReceipt> };
    this.#configuration.set(id, entry);
    const assertCurrent = () => {
      if (!this.#current(id, live) || this.#configuration.get(id) !== entry) throw new Error('Agent connection was closed.');
    };
    entry.promise = (async () => {
      assertCurrent();
      if (!live.info.capabilities.sharedConfiguration || live.info.capabilities.sharedConfigurationVersion !== 2) throw new Error('请更新云端 Agent 服务以使用共享运行设置。Update the Agent service to support shared configuration v2.');
      if (!this.options.sharedConfiguration) throw new Error('Shared configuration source is unavailable.');
      const jobs = await live.client.call('chat.jobs', {}) as AgentJob[];
      assertCurrent();
      if (jobs.some(job => job.status === 'queued' || job.status === 'running')) throw new AgentBusyError();
      const snapshot = await this.options.sharedConfiguration();
      assertCurrent();
      const receipt = await sendSharedConfiguration(input => { assertCurrent(); return live.client.call('configuration.sync', input); }, snapshot);
      assertCurrent();
      this.#cancelDeferredConfiguration(id);
      this.#configurationWarnings.set(id, receipt.warnings); this.#configurationErrors.delete(id); this.#configurationRetry.delete(id);
      return receipt;
    })().catch(error => {
      const failure = error instanceof Error ? error : new Error('Configuration sync failed.');
      if (!this.#current(id, live) || this.#configuration.get(id) !== entry) throw failure;
      if (isAgentBusyError(failure)) {
        this.#deferConfiguration(id, live, failure);
        throw failure;
      }
      // Let the deferred worker reconnect the transport without losing its pending sync.
      if (failure instanceof AgentNetworkError && this.#deferredConfiguration.has(id)) throw failure;
      this.#cancelDeferredConfiguration(id);
      this.#configurationErrors.set(id, failure.message);
      this.#configurationRetry.set(id, { until: Date.now() + 15_000, error: failure });
      throw failure;
    }).finally(() => { if (this.#configuration.get(id) === entry) this.#configuration.delete(id); });
    return entry.promise;
  }
  async call(id: string, operation: AgentOperation, input: Record<string, unknown> = {}, signal?: AbortSignal) {
    signal?.throwIfAborted();
    this.#desired.add(id);
    const live = await this.#connection(id), { client } = live;
    try {
      const acknowledged = this.options.sharedConfiguration && (operation === 'chat.send' || operation === 'delegation.submit')
        ? (await client.call('chat.jobs', { sessionId: input.sessionId }) as Array<{ id: string }>).some(job => job.id === (operation === 'chat.send' ? input.requestId : input.taskId)) : false;
      if (!acknowledged && this.options.sharedConfiguration && (operation === 'chat.send' || operation === 'delegation.submit' || operation === 'conversation.catalog' ||
          operation === 'product.command' && input.kind === 'models.get')) {
        try { await this.#syncConfiguration(id, live); }
        catch (error) {
          // Busy tasks and their queued guidance retain the last applied configuration until idle.
          if (isAgentBusyError(error)) this.#deferConfiguration(id, live, error);
          // Genuine sync failures still block new tasks; existing state remains readable.
          else if (operation === 'chat.send' || operation === 'delegation.submit') throw error;
        }
      }
      // Never replay a failed mutation. Task submissions have their own durable identity.
      return await client.call(operation, input, signal);
    }
    catch (error) { const entry = this.#clients.get(id); if (error instanceof AgentNetworkError && entry?.client === client) this.#failed(id, entry, error); throw error; }
  }
  async *events(id: string, input: AgentEventRequest, signal: AbortSignal, format: 'sse' | 'ndjson' = 'sse') {
    this.#desired.add(id);
    const { client } = await this.#connection(id);
    for await (const frame of client.events(input, signal, format)) {
      if (frame.type === 'end') void this.#retryDeferredConfiguration(id);
      yield frame;
    }
  }
  async close() { this.#closing = true; await Promise.allSettled([...new Set([...this.#clients.keys(), ...this.#desired, ...this.#deferredConfiguration.keys()])].map(id => this.disconnect(id))); await this.#writes; }
}
