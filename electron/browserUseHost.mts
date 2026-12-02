import { readFileSync } from 'node:fs';
import type { WebContents } from 'electron';
import { createCardbushBrowserServer, createBrowserUseState, BrowserConnectorError, requestBrowserConnector } from '@cardbush/chrome-mcp';
import { startDesktopMcpServer } from './desktopMcpServer.mjs';
import type { IntegratedBrowser } from './integratedBrowser.js';
import { parseBrowserTabReference, type BrowserTabOpenResult } from '@cardbush/bush-protocol';
import { writePrivateJson } from './atomicJsonFile.mjs';

type Params = Record<string, unknown>;
type Options = NonNullable<Parameters<typeof requestBrowserConnector>[2]>;

/** One Browser Use API, with an explicit per-conversation browser identity. No URL-based fallback. */
export class BrowserUseRouter {
  private readonly routes = new Map<string, 'cardbush' | 'external'>();
  private readonly queues = new Map<string, Promise<unknown>>();
  private routeWrites = Promise.resolve();
  constructor(private readonly integrated: IntegratedBrowser, private readonly options: {
    routesPath?: string; external: typeof requestBrowserConnector;
  }) {
    if (options.routesPath) {
      try {
        const saved = JSON.parse(readFileSync(options.routesPath, 'utf8'));
        if (saved.version !== 1 || !Array.isArray(saved.routes) || saved.routes.length > 4096) throw new Error('Invalid Browser Use routes.');
        for (const [scope, route] of saved.routes) {
          if (typeof scope !== 'string' || !scope || scope.length > 160 || !['cardbush', 'external'].includes(route)) throw new Error('Invalid Browser Use route.');
          this.routes.set(scope, route);
        }
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
  }
  environment(scope: string) {
    const route = this.routes.get(scope) ?? (this.integrated.hasScope(scope) ? 'cardbush' : null);
    return { selected: route, websiteAuthorization: 'connection', tabIsolation: 'session',
      integrated: this.integrated.environment(scope), external: { status: route === 'external' ? 'unknown' : 'not_selected' } };
  }
  private save(scope: string, route: 'cardbush' | 'external', signal?: AbortSignal) {
    // Browser commands have per-scope queues, but the persisted routes share one file.
    const write = this.routeWrites.then(async () => {
      signal?.throwIfAborted();
      if (this.routes.get(scope) === route) return;
      if (!this.routes.has(scope) && this.routes.size >= 4096) throw new Error('Browser Use session route limit reached.');
      if (this.options.routesPath) {
        const routes = new Map(this.routes).set(scope, route);
        await writePrivateJson(this.options.routesPath, { version: 1, routes: [...routes] });
      }
      this.routes.set(scope, route);
    });
    this.routeWrites = write.catch(() => {});
    return write;
  }
  private serialized<T>(scope: string, run: () => Promise<T>): Promise<T> {
    const pending = (this.queues.get(scope) ?? Promise.resolve()).catch(() => {}).then(run);
    this.queues.set(scope, pending);
    void pending.finally(() => { if (this.queues.get(scope) === pending) this.queues.delete(scope); }).catch(() => {});
    return pending;
  }
  /** UI navigation bypasses the agent's binding and command queue. */
  async openReference(href: string, reopen = false, ownerId?: number): Promise<BrowserTabOpenResult> {
    const reference = parseBrowserTabReference(href);
    if (!reference) return { status: 'unavailable', message: 'Invalid browser tab reference.' };
    if (reference.connectionId === 'cardbush') {
      if (ownerId === undefined || !reference.targetKey || reopen) return { status: 'unavailable' };
      return { status: this.integrated.matchesReference(ownerId, reference.tabId, reference.targetKey) ? 'opened' : 'missing' };
    }
    try {
      await this.options.external(reopen ? 'tabs.reopen' : 'tabs.reveal', {
        scopeId: 'browser-reference', connectionId: reference.connectionId, tabId: Number(reference.tabId),
        expectedTargetKey: reference.targetKey, ...(reopen ? { url: reference.url } : {}),
      }, { timeoutMs: 8000 });
      return { status: 'opened' };
    } catch (error) {
      return { status: (error as { code?: string }).code === 'browser_tab_missing' ? 'missing' : 'unavailable',
        message: error instanceof Error ? error.message : String(error) };
    }
  }
  bindReferences(owner: WebContents, scope: string, references: Array<{ tabId: string; pageId?: string; url?: string }>) {
    return this.serialized(scope, async () => {
      const pages = await this.integrated.bind(owner, scope, references);
      await this.releaseExternal(scope);
      await this.save(scope, 'cardbush');
      return pages;
    });
  }
  /** Called through private Runtime RPC after the host verifies child ownership. */
  inheritScope(parent: string, child: string, signal?: AbortSignal) {
    if ([parent, child].some(scope => typeof scope !== 'string' || !scope || scope.length > 160) || parent === child)
      return Promise.reject(new Error('Invalid browser delegation scopes.'));
    return this.serialized(parent, () => this.serialized(child, async () => {
      signal?.throwIfAborted();
      // A child can be the first browser user in the task. Its pages still
      // belong in the root conversation, even when there are no grants to copy.
      this.integrated.registerDelegation(parent, child);
      if (this.routes.get(parent) !== 'cardbush') return { inherited: false };
      // Guidance without a new parent binding must preserve both the child's
      // page selection and any browser it explicitly chose while working.
      if (this.integrated.hasInheritedScope(parent, child)) {
        // Merge newly returned child pages without resetting a sibling's page
        // selection or a browser it explicitly chose while working.
        return { inherited: this.integrated.inheritScope(parent, child) };
      }
      // Persist the browser identity first so a stale/missing grant cannot fall
      // through to Chrome/Edge, including after a restart or failed transfer.
      await this.releaseExternal(child, { signal });
      signal?.throwIfAborted();
      await this.save(child, 'cardbush', signal);
      return { inherited: this.integrated.inheritScope(parent, child) };
    }));
  }
  private async releaseExternal(scope: string, options: Options = {}) {
    if (this.routes.get(scope) !== 'external') return;
    try { await this.options.external('debugger.detachScope', { scopeId: scope }, options); }
    catch (error) {
      // An explicit choice can leave a disconnected browser; never replay its pending action.
      if (!['browser_unavailable', 'bridge_config_missing', 'bridge_config_unavailable', 'cardbush_bridge_unavailable'].includes(String((error as { code?: string }).code))) throw error;
    }
  }
  request = (method: string, params: Params = {}, options: Options = {}): Promise<unknown> => {
    const scope = String(params.scopeId ?? '');
    if (!scope || scope.length > 160) return Promise.reject(new BrowserConnectorError('browser_scope_missing', 'A CardBush conversation is required.'));
    return this.serialized(scope, () => this.route(method, params, options)).catch(error => {
      if (error instanceof BrowserConnectorError || error?.name === 'AbortError') throw error;
      throw new BrowserConnectorError(String(error?.code ?? 'cardbush_browser_failed'), error instanceof Error ? error.message : String(error),
        error?.details && typeof error.details === 'object' ? error.details : undefined);
    });
  };
  private async route(method: string, params: Params, options: Options): Promise<unknown> {
    options?.signal?.throwIfAborted();
    const scope = String(params.scopeId);
    let route = this.routes.get(scope);
    // A trusted child may have created the task's first browser page. Adopt it
    // on first use, while retaining any browser already bound by the parent.
    if (!route && method !== 'browser.select' && this.integrated.hasScope(scope)) {
      await this.save(scope, 'cardbush', options.signal);
      route = 'cardbush';
    }
    if (method === 'browser.list') {
      let external: Params = {};
      try { external = await this.options.external(method, params, options) as Params; }
      catch (error) { external = { connections: [], externalError: error instanceof Error ? error.message : String(error) }; }
      return { ...external, connections: [
        { id: 'cardbush', browser: 'cardbush', name: 'CardBush', label: 'CardBush integrated browser', connected: true, requiresPairing: false },
        ...(Array.isArray(external.connections) ? external.connections : []),
      ], selectedConnectionId: route === 'cardbush' ? 'cardbush' : external.selectedConnectionId ?? null,
        defaultConnectionId: external.defaultConnectionId ?? null };
    }
    if (method === 'browser.select') {
      if (params.connectionId === 'cardbush') {
        const select = this.integrated.prepareSelection(scope);
        await this.releaseExternal(scope, options);
        await this.save(scope, 'cardbush', options.signal);
        select?.();
        return { connectionId: 'cardbush' };
      }
      const selected = await this.options.external(method, params, options);
      await this.save(scope, 'external');
      this.integrated.release(scope);
      return selected;
    }
    if (route === 'cardbush') {
      // Restore the conversation's browser after a host restart. This creates
      // an empty scope, never grants another conversation's tabs or revives
      // stale page/element identities. Discovery and new work can continue.
      this.integrated.select(scope);
      if (typeof params.expectedTargetKey === 'string' && !params.expectedTargetKey.startsWith('cardbush:')) throw new BrowserConnectorError('browser_target_changed', 'The user selected a CardBush tab. Take a fresh snapshot; old browser element ids cannot be reused.');
      const deadline = new AbortController();
      const timer = setTimeout(() => deadline.abort(new BrowserConnectorError('cardbush_browser_timeout',
        'CardBush browser operation timed out. An action may already have executed; observe the page before retrying. No other browser was used.')), options.timeoutMs ?? 30_000);
      const signal = options.signal ? AbortSignal.any([options.signal, deadline.signal]) : deadline.signal;
      try { return await this.integrated.request(method, params, signal); }
      finally { clearTimeout(timer); }
    }
    if (typeof params.expectedTargetKey === 'string' && params.expectedTargetKey.startsWith('cardbush:')) throw new BrowserConnectorError('browser_target_changed', 'The selected browser changed. Take a fresh snapshot before another action.');
    const result = await this.options.external(method, params, options);
    if (!route) await this.save(scope, 'external');
    return method === 'tabs.list' && Array.isArray(result)
      ? result.map(page => ({ ...page, browser: page.browser ?? 'external', targetKey: page.targetKey ?? `external:${page.id}` })) : result;
  }
}

export function startBrowserUseHost(router: BrowserUseRouter, options: { browserConfigPath: string; artifactsDirectory: string }) {
  const state = createBrowserUseState(options.artifactsDirectory);
  return startDesktopMcpServer(() => createCardbushBrowserServer({ ...options, state, connector: router.request }));
}

export { requestBrowserConnector };
