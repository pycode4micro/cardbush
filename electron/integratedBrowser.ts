import { randomUUID } from 'node:crypto';
import type { WebContents } from 'electron';
import { browserNavigation } from './browserNavigation';
import { BrowserClickDownloads } from './browserClickDownloads';

type Reference = { tabId: string; pageId?: string; url?: string };
type Entry = { tabId: string; ownerId: number; guestId: number; targetKey: string };
type AgentTab = { ownerId: number; scopeId: string; sessionId: string; reusable: boolean };
type Scope = { ownerId: number; entries: Map<string, Entry>; selected: string; bindingRevision: number;
  inheritedFrom?: { parentId: string; revision: number } };
export type BrowserTabAction = { action: 'open' | 'bind' | 'activate' | 'close' | 'inspect'; tabId: string;
  tabIds?: string[]; url?: string; sessionId?: string; requestId?: string; background?: boolean };
export type BrowserTabPresentation = { tabId: string; guestWebContentsId: number | null; inWorkspace: boolean; open: boolean; active: boolean; visible: boolean };
export type BrowserTabActionResult = { requestId: string; pages: BrowserTabPresentation[] };
const pageCommands = new Set([
  'Accessibility.enable', 'Accessibility.getFullAXTree', 'DOM.resolveNode', 'DOM.describeNode', 'DOM.getContentQuads',
  'DOM.getFrameOwner', 'DOM.getNodeForLocation', 'DOM.setFileInputFiles', 'Runtime.evaluate', 'Runtime.callFunctionOn', 'Runtime.releaseObject',
  'Page.getFrameTree', 'Page.getLayoutMetrics', 'Page.captureScreenshot', 'Input.insertText', 'Input.dispatchKeyEvent',
  'Input.dispatchMouseEvent', 'Page.handleJavaScriptDialog',
]);
const agentTabLimit = 8;

function unavailable(message: string, code = 'cardbush_page_unavailable', details?: Record<string, unknown>): never {
  throw Object.assign(new Error(message), { code, details });
}
function pageUrl(value: unknown): string {
  if (value === 'about:blank') return value;
  const url = new URL(String(value));
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('CardBush browser control requires an HTTP(S) page without URL credentials.');
  return url.href;
}
function abortable<T>(operation: Promise<T>, signal: AbortSignal | undefined, cancel: () => void): Promise<T> {
  if (!signal) return operation;
  return new Promise((resolve, reject) => {
    const abort = () => { reject(signal.reason); try { cancel(); } catch { /* The guest may already be gone. */ } };
    signal.addEventListener('abort', abort, { once: true });
    operation.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    if (signal.aborted) abort();
  });
}

/** Only registered inspector guests, never the application renderer or unrelated previews. */
export class IntegratedBrowser {
  private readonly clickDownloads = new BrowserClickDownloads();
  private readonly dialogInterrupt = new Map<number, AbortController>();
  private readonly entries = new Map<string, Entry>();
  private readonly agentTabs = new Map<string, AgentTab>();
  private readonly reusingTabs = new Set<string>();
  private readonly scopes = new Map<string, Scope>();
  private readonly parents = new Map<string, string>();
  private readonly attached = new Set<number>();
  private readonly attachmentReady = new Map<number, Promise<unknown>>();
  private readonly pendingActions = new Map<string, { ownerId: number; tabIds: string[]; resolve: (pages: BrowserTabPresentation[]) => void }>();
  constructor(private readonly options: {
    getContents: (id: number) => WebContents | undefined;
    defaultOwner: () => WebContents | null;
    action: (ownerId: number, action: BrowserTabAction) => void;
    ownerVisible?: (id: number) => boolean;
    actionTimeoutMs?: number;
  }) {}
  /** Replies are accepted only from the requesting app window, never a guest. */
  acknowledge(ownerId: number, result: BrowserTabActionResult): void {
    const pending = this.pendingActions.get(result?.requestId);
    if (!pending || pending.ownerId !== ownerId || !Array.isArray(result.pages) || result.pages.length !== pending.tabIds.length) return;
    if (result.pages.some(page => !page || typeof page !== 'object') ||
      pending.tabIds.some(id => result.pages.filter(page => page.tabId === id).length !== 1) || result.pages.some(page =>
      (page.guestWebContentsId !== null && !Number.isSafeInteger(page.guestWebContentsId)) ||
      ['inWorkspace', 'open', 'active', 'visible'].some(key => typeof page[key as keyof BrowserTabPresentation] !== 'boolean'))) return;
    pending.resolve(result.pages);
  }
  private present(scope: Scope, action: BrowserTabAction, signal?: AbortSignal): Promise<BrowserTabPresentation[]> {
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
      const requestId = randomUUID(), tabIds = action.tabIds ?? [action.tabId];
      const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); this.pendingActions.delete(requestId); };
      const abort = () => { cleanup(); reject(signal?.reason); };
      const timer = setTimeout(() => { cleanup(); reject(Object.assign(new Error(
        'CardBush did not acknowledge the tab presentation. The page may exist, but visibility is unconfirmed. Do not create a replacement tab.'),
        { code: 'cardbush_presentation_timeout', details: { action: action.action, tabId: action.tabId, sessionId: action.sessionId } })); }, this.options.actionTimeoutMs ?? 3000);
      this.pendingActions.set(requestId, { ownerId: scope.ownerId, tabIds, resolve: pages => { cleanup(); resolve(pages); } });
      signal?.addEventListener('abort', abort, { once: true });
      try { this.options.action(scope.ownerId, { ...action, requestId }); }
      catch (error) { cleanup(); reject(error); }
    });
  }
  private async inspect(scopeId: string, scope: Scope, entries: Entry[], signal?: AbortSignal) {
    if (!entries.length) return [];
    return this.present(scope, { action: 'inspect', tabId: entries[0].tabId, tabIds: entries.map(entry => entry.tabId), sessionId: this.actionSession(scopeId) }, signal);
  }
  private requirePresented(entry: Entry, presentation: BrowserTabPresentation | undefined): void {
    if (presentation?.guestWebContentsId !== entry.guestId || !presentation.inWorkspace) throw Object.assign(new Error(
      'The original CardBush tab was not attached to this conversation. Re-select that tab with @; do not open a replacement.'),
      { code: 'cardbush_page_not_presented', details: { tabId: entry.tabId, expectedGuestId: entry.guestId, presentation } });
  }
  private key(ownerId: number, tabId: string) { return JSON.stringify([ownerId, tabId]); }
  private actionSession(scopeId: string): string {
    const visited = new Set<string>();
    while (!visited.has(scopeId)) {
      visited.add(scopeId);
      const parent = this.parents.get(scopeId);
      if (!parent) break;
      scopeId = parent;
    }
    return scopeId;
  }
  /** Return only a newly created guest through the host-verified task ancestry. */
  private grantCreatedPage(scopeId: string, entry: Entry): void {
    for (let parentId = this.parents.get(scopeId); parentId; parentId = this.parents.get(parentId)) {
      const previous = this.scopes.get(parentId);
      // A parent re-bound in another window must not receive an old-window guest.
      if (previous && previous.ownerId !== entry.ownerId) break;
      const parent = previous ?? { ownerId: entry.ownerId, entries: new Map<string, Entry>(), selected: '', bindingRevision: 0 };
      parent.entries.set(entry.tabId, entry);
      if (!parent.selected) parent.selected = entry.tabId;
      // An additive grant is not a new explicit binding. Keep both sides' page
      // choices, including on the next child continuation.
      this.scopes.set(parentId, parent);
    }
  }
  private forgetClosedPage(entry: Entry): void {
    for (const scope of this.scopes.values()) {
      if (scope.entries.get(entry.tabId) !== entry) continue;
      // Keep the selected guest as a tombstone. A later list or inherited scope
      // must not turn closing this tab into permission to target another one.
      if (scope.selected === entry.tabId) scope.bindingRevision++;
      else scope.entries.delete(entry.tabId);
    }
  }
  register(owner: WebContents, input: { tabId: string; guestWebContentsId: number }): void {
    if (typeof input?.tabId !== 'string' || !input.tabId || input.tabId.length > 8192 || !Number.isSafeInteger(input.guestWebContentsId)) throw new Error('Invalid CardBush browser registration.');
    const guest = this.options.getContents(input.guestWebContentsId);
    if (!guest || guest.isDestroyed() || guest.hostWebContents?.id !== owner.id || owner.isDestroyed() || guest.getType() !== 'webview') unavailable('This page does not belong to the requesting CardBush window.');
    pageUrl(guest.getURL());
    browserNavigation(guest);
    const key = this.key(owner.id, input.tabId);
    const previous = this.entries.get(key);
    if (previous?.guestId === guest.id) return;
    if (previous) {
      this.clickDownloads.detach(previous.guestId);
      this.agentTabs.delete(key);
    }
    const entry = { tabId: input.tabId, ownerId: owner.id, guestId: guest.id, targetKey: `cardbush:${randomUUID()}` };
    this.entries.set(key, entry);
    guest.once('destroyed', () => {
      this.clickDownloads.detach(entry.guestId);
      if (this.entries.get(key) === entry) {
        this.entries.delete(key);
        this.agentTabs.delete(key);
      }
      this.attached.delete(guest.id);
      this.dialogInterrupt.delete(guest.id);
    });
  }
  unregister(ownerId: number, input: { tabId: string; guestWebContentsId: number }): void {
    const key = this.key(ownerId, input.tabId), entry = this.entries.get(key);
    if (entry?.guestId !== input.guestWebContentsId) return;
    this.entries.delete(key);
    this.agentTabs.delete(key);
    this.detach(entry.guestId);
  }
  matchesReference(ownerId: number, tabId: string, targetKey: string): boolean {
    const entry = this.entries.get(this.key(ownerId, tabId));
    if (!entry || entry.targetKey !== targetKey) return false;
    try { this.guest(entry); this.retainTab(entry); return true; } catch { return false; }
  }
  private retainTab(entry: Entry) {
    const tab = this.agentTabs.get(this.key(entry.ownerId, entry.tabId));
    if (tab) tab.reusable = false;
  }
  /** Explicit @ selections grant only these exact guests to the submitting conversation. */
  async bind(owner: WebContents, scopeId: string, references: Reference[]) {
    if (!scopeId || scopeId.length > 160 || !Array.isArray(references) || !references.length || references.length > 32) throw new Error('Invalid CardBush browser reference scope.');
    const selected = references.map(reference => {
      const entry = this.entries.get(this.key(owner.id, reference.tabId));
      if (!entry || reference.pageId !== undefined && String(entry.guestId) !== reference.pageId) unavailable('The referenced CardBush tab was closed or replaced. Select the tab again with @; Chrome/Edge will not be used.');
      this.guest(entry);
      return entry;
    });
    const previous = this.scopes.get(scopeId);
    const scope: Scope = previous?.ownerId === owner.id ? previous : { ownerId: owner.id, entries: new Map(), selected: '', bindingRevision: 0 };
    for (const entry of selected) {
      this.retainTab(entry);
      scope.entries.set(entry.tabId, entry);
    }
    scope.selected = selected[0].tabId;
    scope.bindingRevision++;
    this.scopes.set(scopeId, scope);
    const tabIds = [...new Set(selected.map(entry => entry.tabId))];
    const presentations = await this.present(scope, { action: 'bind', tabId: scope.selected, tabIds, sessionId: this.actionSession(scopeId) });
    return selected.map(entry => {
      const presentation = presentations.find(page => page.tabId === entry.tabId);
      this.requirePresented(entry, presentation);
      return this.page(entry, scope, presentation);
    });
  }
  environment(scopeId: string) {
    const scope = this.scopes.get(scopeId);
    return { available: !!this.options.defaultOwner(), bound: !!scope, selectedTabId: scope?.selected || null,
      tabs: [...scope?.entries.values() ?? []].map(entry => ({ tabId: entry.tabId,
        available: !this.options.getContents(entry.guestId)?.isDestroyed() && !!this.options.getContents(entry.guestId),
        authorized: this.entries.get(this.key(entry.ownerId, entry.tabId))?.targetKey === entry.targetKey })) };
  }
  hasScope(scopeId: string): boolean { return this.scopes.has(scopeId); }
  /** Trusted task ownership determines where pages appear, independently of browser grants. */
  registerDelegation(parentId: string, childId: string): void {
    if ([parentId, childId].some(id => typeof id !== 'string' || !id || id.length > 160) || parentId === childId)
      throw new Error('Invalid browser delegation scopes.');
    const previous = this.parents.get(childId);
    if (previous && previous !== parentId) unavailable('The child belongs to another conversation.', 'cardbush_scope_parent_changed');
    for (let ancestor: string | undefined = parentId; ancestor; ancestor = this.parents.get(ancestor)) {
      if (ancestor === childId) unavailable('Browser delegation cannot contain a cycle.', 'cardbush_scope_cycle');
    }
    this.parents.set(childId, parentId);
  }
  hasInheritedScope(parentId: string, childId: string): boolean {
    const parent = this.scopes.get(parentId), child = this.scopes.get(childId);
    return !!parent && child?.ownerId === parent.ownerId && child.inheritedFrom?.parentId === parentId
      && child.inheritedFrom.revision === parent.bindingRevision;
  }
  /** Trusted local delegation only. Copy exact grants, never all registered tabs. */
  inheritScope(parentId: string, childId: string) {
    this.registerDelegation(parentId, childId);
    const parent = this.scopes.get(parentId);
    // A closed tab or lost scope must fail when it is used, not prevent an
    // otherwise unrelated child task from starting after a browser restart.
    if (!parent) return false;
    const previous = this.scopes.get(childId);
    if (previous && previous.ownerId !== parent.ownerId) unavailable('The parent browser window changed. Start a new child for the selected window.', 'cardbush_scope_owner_changed');
    const child: Scope = this.hasInheritedScope(parentId, childId) ? previous! : {
      ownerId: parent.ownerId, entries: new Map(previous?.entries), selected: parent.selected || previous?.selected || '',
      bindingRevision: (previous?.bindingRevision ?? 0) + 1, inheritedFrom: { parentId, revision: parent.bindingRevision } };
    // Preserve stale identities too: normal guest validation rejects them and
    // cannot silently select a different live tab if the chosen one has closed.
    for (const entry of parent.entries.values()) child.entries.set(entry.tabId, entry);
    this.scopes.set(childId, child);
    return true;
  }
  select(scopeId: string): void {
    this.prepareSelection(scopeId)?.();
  }
  prepareSelection(scopeId: string): (() => void) | undefined {
    if (this.scopes.has(scopeId)) return;
    const owner = this.options.defaultOwner();
    if (!owner || owner.isDestroyed()) unavailable('No CardBush window is available.', 'cardbush_browser_unavailable');
    return () => {
      if (!this.scopes.has(scopeId)) this.scopes.set(scopeId, { ownerId: owner.id, entries: new Map(), selected: '', bindingRevision: 0 });
    };
  }
  private guest(entry: Entry): WebContents {
    const guest = this.options.getContents(entry.guestId);
    if (this.entries.get(this.key(entry.ownerId, entry.tabId))?.guestId !== entry.guestId || !guest || guest.isDestroyed() || guest.hostWebContents?.id !== entry.ownerId) {
      unavailable('The selected CardBush tab is no longer available. Re-select it with @ or explicitly choose another tab. No other browser was used.');
    }
    pageUrl(guest.getURL());
    return guest;
  }
  private page(entry: Entry, scope: Scope, presentation?: BrowserTabPresentation) {
    const guest = this.guest(entry);
    const confirmed = presentation?.guestWebContentsId === guest.id;
    return { id: guest.id, tabId: entry.tabId, title: guest.getTitle(), url: guest.getURL(), active: confirmed && presentation.active,
      visible: confirmed && presentation.visible && (this.options.ownerVisible?.(entry.ownerId) ?? true), presentationKnown: confirmed,
      loading: guest.isLoadingMainFrame?.() ?? false,
      selected: entry.tabId === scope.selected, browser: 'cardbush', targetKey: entry.targetKey };
  }
  private async navigateTo(scopeId: string, scope: Scope, entry: Entry, requestedUrl: string, signal?: AbortSignal, dispatch?: () => void) {
    const guest = this.guest(entry);
    const navigation = browserNavigation(guest);
    const targetKey = entry.targetKey;
    let confirming = false;
    try {
      const confirm = await navigation.open(requestedUrl, dispatch, signal);
      confirming = true;
      const [presentation] = await this.inspect(scopeId, scope, [entry], signal);
      this.requirePresented(entry, presentation);
      if (targetKey !== entry.targetKey || scope.entries.get(entry.tabId) !== entry || this.guest(entry) !== guest)
        unavailable('The tab was replaced while confirming navigation.', 'browser_target_changed');
      const phase = confirm();
      const page = this.page(entry, scope, presentation);
      return { ...page, currentUrl: page.url, requestedUrl, phase, reusable: true };
    } catch (error) {
      if (!(error instanceof Error) || error.name === 'AbortError') throw error;
      const code = 'code' in error && typeof error.code === 'string' ? error.code : 'cardbush_navigation_failed';
      let page;
      try { page = this.page(entry, scope); } catch { /* The tab may have been closed during navigation. */ }
      let phase = page?.loading ? 'loading' : 'navigation_interrupted';
      if (!page) phase = 'tab_unavailable';
      else if (code === 'browser_target_changed') phase = 'navigation_interrupted';
      else if (confirming) phase = 'presentation_unconfirmed';
      else if (navigation.committed) phase = 'committed';
      unavailable(error.message, code, {
        tabId: entry.tabId, requestedUrl, phase,
        reusable: !!page, ...(page ? { pageId: page.id, currentUrl: page.url, page } : {}),
      });
    }
  }
  private detach(id: number): void {
    this.clickDownloads.detach(id);
    if (!this.attached.delete(id)) return;
    const guest = this.options.getContents(id);
    if (guest && !guest.isDestroyed() && guest.debugger.isAttached()) guest.debugger.detach();
  }
  release(scopeId: string): void {
    const scope = this.scopes.get(scopeId);
    if (!scope) return;
    for (const entry of scope.entries.values()) this.detach(entry.guestId);
  }
  private async openPage(scopeId: string, scope: Scope, params: Record<string, unknown>, signal?: AbortSignal) {
    const url = pageUrl(params.url), sessionId = this.actionSession(scopeId), background = params.background !== false;
    if (background && params.reuseExisting !== false) {
      const candidates = [...scope.entries.values()].reverse().filter(entry => {
        const key = this.key(entry.ownerId, entry.tabId), tab = this.agentTabs.get(key);
        return tab?.scopeId === scopeId && tab.sessionId === sessionId && tab.reusable && !this.reusingTabs.has(key) && this.entries.get(key) === entry;
      });
      const presentations = await this.inspect(scopeId, scope, candidates, signal);
      for (const entry of candidates) {
        const key = this.key(entry.ownerId, entry.tabId), presentation = presentations.find(item => item.tabId === entry.tabId);
        if (!this.agentTabs.get(key)?.reusable || this.reusingTabs.has(key) || this.entries.get(key) !== entry ||
            presentation?.guestWebContentsId !== entry.guestId || !presentation.inWorkspace) continue;
        if (presentation.visible || (presentation.active && presentation.open)) { this.retainTab(entry); continue; }
        this.reusingTabs.add(key);
        try {
          signal?.throwIfAborted();
          // Repurposing an Agent tab for new work invalidates its old citations.
          // Explicit navigation preserves the existing tab's citation identity.
          if (this.guest(entry).getURL() !== url) {
            this.clickDownloads.detach(entry.guestId);
            entry.targetKey = `cardbush:${randomUUID()}`;
          }
          scope.selected = entry.tabId;
          scope.bindingRevision++;
          return { ...await this.navigateTo(scopeId, scope, entry, url, signal), reused: true };
        } finally { this.reusingTabs.delete(key); }
      }
    }
    signal?.throwIfAborted();
    const count = [...this.agentTabs.values()].filter(tab => tab.ownerId === scope.ownerId && tab.sessionId === sessionId).length;
    if (count >= agentTabLimit) throw Object.assign(new Error(
      'This CardBush conversation has reached its Agent tab limit. Use list_pages and navigate an existing Agent tab, or close an Agent tab before creating another.'),
      { code: 'cardbush_agent_tab_limit', details: { limit: agentTabLimit, execution: 'not_dispatched' } });
    const tabId = `browser:${randomUUID()}`, key = this.key(scope.ownerId, tabId);
    // Reserve before signaling the renderer, including while sibling Agents are opening pages.
    this.agentTabs.set(key, { ownerId: scope.ownerId, scopeId, sessionId, reusable: background && params.reuseExisting !== false });
    // Attach a local blank guest first. A slow destination can interrupt
    // navigation without hiding the already-created tab from the caller.
    try { this.options.action(scope.ownerId, { action: 'open', tabId, url: 'about:blank', sessionId, background }); }
    catch (error) { this.agentTabs.delete(key); throw error; }
    try {
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        signal?.throwIfAborted();
        const entry = this.entries.get(key);
        if (entry) {
          scope.entries.set(tabId, entry); scope.selected = tabId; scope.bindingRevision++;
          this.grantCreatedPage(scopeId, entry);
          return await this.navigateTo(scopeId, scope, entry, url, signal);
        }
        await new Promise(resolve => setTimeout(resolve, 30));
      }
      unavailable('The requested CardBush tab did not become ready. List pages before opening another tab.', 'cardbush_page_open_timeout');
    } catch (error) {
      if (!scope.entries.has(tabId)) {
        // This request never acquired a guest. Roll back its own unfinished tab and
        // retain the slot if the renderer cannot confirm that it is gone.
        void this.present(scope, { action: 'close', tabId, sessionId }).then(([page]) => {
          if (!page?.inWorkspace && page?.guestWebContentsId === null) this.agentTabs.delete(key);
        }).catch(() => {});
        if (error instanceof Error && error.name !== 'AbortError')
          unavailable(error.message, 'cardbush_page_open_timeout', { tabId, requestedUrl: url, phase: 'attachment_unconfirmed', reusable: false });
      }
      throw error;
    }
  }
  async request(method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    signal?.throwIfAborted();
    const scopeId = String(params.scopeId ?? ''), scope = this.scopes.get(scopeId);
    if (!scope) unavailable('Select CardBush with select_browser before using its pages.', 'cardbush_browser_unselected');
    if (method === 'debugger.detachScope') { this.release(scopeId); return { released: true, browser: 'cardbush' }; }
    if (method === 'downloads.status' && String(params.taskId).startsWith('click-')) {
      return this.clickDownloads.status(scopeId, String(params.taskId), Number(params.waitMs), (id, targetKey) =>
        [...scope.entries.values()].some(entry => entry.guestId === id && entry.targetKey === targetKey &&
          this.entries.get(this.key(entry.ownerId, entry.tabId)) === entry), signal);
    }
    if (method === 'tabs.create') return this.openPage(scopeId, scope, params, signal);
    if (method === 'tabs.list') {
      // Listing is discovery, not target admission: stale selection must not
      // hide the remaining authorized tabs needed for explicit recovery.
      const entries = [...scope.entries.values()].filter(entry => { try { this.guest(entry); return true; } catch { return false; } });
      const presentations = await this.inspect(scopeId, scope, entries, signal).catch(error => {
        if (error?.code !== 'cardbush_presentation_timeout') throw error;
        return [];
      });
      const pages = entries.flatMap(entry => {
        // The user may close a tab while the renderer confirms presentation.
        try { return [this.page(entry, scope, presentations.find(page => page.tabId === entry.tabId))]; }
        catch { return []; }
      });
      return {
        pages,
        selectedPageId: scope.entries.get(scope.selected)?.guestId ?? null,
        selectionState: !scope.selected ? 'none' : pages.some(page => page.selected) ? 'selected' : 'missing',
      };
    }
    const entry = [...scope.entries.values()].find(item => item.guestId === params.tabId);
    if (!entry) unavailable('This CardBush page was not selected or created in this conversation.', 'cardbush_page_not_authorized');
    const key = this.key(entry.ownerId, entry.tabId);
    if (this.reusingTabs.has(key)) unavailable('The Agent tab is being reused. List pages before issuing another command.', 'cardbush_agent_tab_busy');
    if (typeof params.expectedTargetKey === 'string' && params.expectedTargetKey !== entry.targetKey)
      unavailable('The Agent tab now contains a different document. List pages and take a fresh snapshot before using it again.', 'browser_target_changed', { pageId: entry.guestId, execution: 'not_dispatched' });
    const guest = this.guest(entry);
    const verifyExpectedUrl = () => {
      if (typeof params.expectedUrl !== 'string') return;
      const currentUrl = guest.getURL();
      if (currentUrl !== params.expectedUrl || (typeof params.expectedTargetKey === 'string' && params.expectedTargetKey !== entry.targetKey)) {
        unavailable('The requested page identity changed. Use list_pages before retrying.', 'browser_target_changed',
          { pageId: guest.id, expectedUrl: params.expectedUrl, currentUrl, execution: 'not_dispatched' });
      }
    };
    verifyExpectedUrl();
    const tab = this.agentTabs.get(key);
    if (tab && (tab.scopeId !== scopeId || method === 'tabs.activate' && params.bringToFront === true)) this.retainTab(entry);
    if (method === 'tabs.activate') {
      scope.selected = entry.tabId;
      scope.bindingRevision++;
      const [presentation] = params.bringToFront === true
        ? await this.present(scope, { action: 'activate', tabId: entry.tabId, sessionId: this.actionSession(scopeId) }, signal)
        : await this.inspect(scopeId, scope, [entry], signal);
      this.requirePresented(entry, presentation);
      return this.page(entry, scope, presentation);
    }
    if (method === 'tabs.close') {
      const [presentation] = await this.present(scope, { action: 'close', tabId: entry.tabId, sessionId: this.actionSession(scopeId) }, signal);
      if (presentation?.guestWebContentsId != null) unavailable('CardBush has not closed the tab in the interface.', 'cardbush_page_close_unconfirmed');
      this.unregister(scope.ownerId, { tabId: entry.tabId, guestWebContentsId: guest.id });
      this.forgetClosedPage(entry);
      return { closed: true, pageId: guest.id };
    }
    if (method === 'tabs.navigate') {
      if (params.action === 'url') return this.navigateTo(scopeId, scope, entry, pageUrl(params.url), signal);
      if (params.action === 'reload') return this.navigateTo(scopeId, scope, entry, guest.getURL(), signal,
        () => params.ignoreCache ? guest.reloadIgnoringCache() : guest.reload());
      if (params.action !== 'back' && params.action !== 'forward') throw new Error('Unsupported navigation action.');
      const history = guest.navigationHistory, back = params.action === 'back';
      if (!(back ? history.canGoBack() : history.canGoForward())) {
        const [presentation] = await this.inspect(scopeId, scope, [entry], signal);
        return this.page(entry, scope, presentation);
      }
      const target = history.getEntryAtIndex(history.getActiveIndex() + (back ? -1 : 1));
      if (!target) unavailable('The requested history entry changed. List pages before retrying.', 'browser_target_changed');
      return this.navigateTo(scopeId, scope, entry, pageUrl(target.url), signal, () => back ? history.goBack() : history.goForward());
    }
    if (method === 'debugger.command' || method === 'downloads.press') {
      const observe = method === 'downloads.press';
      const command = observe ? 'Input.dispatchMouseEvent' : String(params.command ?? '');
      const commandParams = params.commandParams as Record<string, unknown> ?? {};
      if (observe && commandParams.type !== 'mousePressed') throw new Error('Expected mousePressed.');
      // Page-scoped CDP only: no Target/Browser commands that can reach other guests or the app.
      if (!pageCommands.has(command)) throw new Error('Unsupported CardBush page command.');
      if (command === 'Page.captureScreenshot') {
        const [presentation] = await this.inspect(scopeId, scope, [entry], signal);
        if (!this.page(entry, scope, presentation).visible) throw Object.assign(new Error(
          'The selected CardBush tab is not visible. Show its conversation and select the existing tab before taking a screenshot. Do not create a replacement or alter the website DOM.'),
          { code: 'cardbush_page_not_visible', details: { pageId: guest.id, sessionId: this.actionSession(scopeId), inputDispatched: false } });
      }
      if (command.startsWith('Input.') || command === 'Page.handleJavaScriptDialog') {
        const [presentation] = await this.inspect(scopeId, scope, [entry], signal);
        if (!this.page(entry, scope, presentation).visible) throw Object.assign(new Error(
          'The selected CardBush tab is hidden and cannot receive native input. No input was sent. Ask the user to show the existing tab before interacting; do not open a replacement or bring it forward automatically.'),
          { code: 'cardbush_page_not_interactive', details: { pageId: guest.id, sessionId: this.actionSession(scopeId), inputDispatched: false } });
      }
      const pendingAttachment = this.attachmentReady.get(guest.id);
      if (pendingAttachment) await abortable(pendingAttachment, signal, () => this.detach(guest.id));
      if (!guest.debugger.isAttached()) {
        guest.debugger.attach('1.3'); this.attached.add(guest.id);
        // An input command may stay pending until a modal is resolved. Let the
        // caller handle it explicitly without detaching or replaying the input.
        this.dialogInterrupt.set(guest.id, new AbortController());
        const onMessage = (_event: Electron.Event, method: string, params: {type?: string}, sessionId?: string) => {
          if (sessionId) return;
          if (method === 'Page.javascriptDialogOpening') this.dialogInterrupt.get(guest.id)?.abort(
            Object.assign(new Error('A page dialog is open. Use handle_dialog when authorized. Do not repeat the triggering action.'),
              { code: 'browser_dialog_open', details: { dialogType: params.type } }));
          if (method === 'Page.javascriptDialogClosed') this.dialogInterrupt.set(guest.id, new AbortController());
        };
        guest.debugger.on('message', onMessage);
        guest.debugger.once('detach', () => {
          guest.debugger.removeListener('message', onMessage);
          this.dialogInterrupt.delete(guest.id);
          this.attached.delete(guest.id);
        });
        // Renderer focus emulation keeps background page work live; it does not
        // change inspector selection or focus the app. Input still checks visibility.
        const ready = guest.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
          .then(() => guest.debugger.sendCommand('Page.enable'));
        this.attachmentReady.set(guest.id, ready);
        try { await abortable(ready, signal, () => this.detach(guest.id)); }
        catch (error) { this.detach(guest.id); throw error; }
        finally { if (this.attachmentReady.get(guest.id) === ready) this.attachmentReady.delete(guest.id); }
      }
      else if (!this.attached.has(guest.id)) unavailable('This tab is being debugged elsewhere. Close its developer tools before controlling it.', 'cardbush_debugger_busy');
      signal?.throwIfAborted();
      verifyExpectedUrl();
      const dialog = command === 'Page.handleJavaScriptDialog' ? undefined : this.dialogInterrupt.get(guest.id)?.signal;
      dialog?.throwIfAborted();
      const watcher = observe ? this.clickDownloads.observe(scopeId, guest, entry.targetKey) : undefined;
      try {
        const operation = abortable(guest.debugger.sendCommand(command, commandParams), dialog, () => {});
        const response = await abortable(operation, signal, () => this.detach(guest.id));
        return watcher?.receipt ?? response;
      } catch (error) { watcher?.stop(); throw error; }
    }
    unavailable('This operation is not available in the CardBush browser. The request was not redirected to Chrome or Edge.', 'cardbush_browser_unsupported_method');
  }
}
