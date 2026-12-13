import type { WebContents } from 'electron';

type DocumentState = {
  initialUrl: string;
  url: string;
  sameDocument?: boolean;
  phase: 'navigating' | 'committed' | 'dom_ready' | 'loaded' | 'failed';
  failure?: Error;
};
type Dispatch = () => Promise<void> | void;

function changed() {
  return Object.assign(new Error('The main document changed during navigation. List pages before retrying.'),
    { code: 'browser_target_changed' });
}

/** One observer per registered guest. A new main-frame navigation replaces the
 * document object even when the URL and WebContents id are unchanged. */
class BrowserNavigation {
  private current: DocumentState;
  private readonly observers = new Set<() => void>();

  constructor(private readonly guest: WebContents) {
    // The inspector first registers a guest from its own dom-ready event.
    const url = guest.getURL();
    this.current = { initialUrl: url, url, phase: guest.isLoadingMainFrame() ? 'dom_ready' : 'loaded' };
    const notify = () => { for (const observe of this.observers) observe(); };
    const fail = (cause: Error) => {
      this.current.phase = 'failed';
      this.current.failure = cause;
      notify();
    };
    guest.on('did-start-navigation', event => {
      if (!event.isMainFrame) return;
      // replaceState during parsing keeps the document. It cannot make the
      // pending DOM ready, nor should it supersede its own navigation.
      if (event.isSameDocument && this.current.phase === 'committed') return;
      this.current = { initialUrl: event.url, url: event.url, phase: 'navigating', sameDocument: event.isSameDocument };
      notify();
    });
    guest.on('did-redirect-navigation', event => {
      if (event.isMainFrame && this.current.phase === 'navigating') this.current.url = event.url;
    });
    guest.on('did-navigate', (_event, finalUrl) => {
      if (this.current.sameDocument || this.current.url !== finalUrl || this.current.phase !== 'navigating') return fail(changed());
      this.current.phase = 'committed';
    });
    guest.on('did-navigate-in-page', (_event, finalUrl, main) => {
      if (!main) return;
      if (this.current.phase === 'committed') {
        this.current.url = finalUrl;
        return;
      }
      if (!this.current.sameDocument || this.current.url !== finalUrl || this.current.phase !== 'navigating') return fail(changed());
      this.current.phase = guest.isLoadingMainFrame() ? 'dom_ready' : 'loaded';
      notify();
    });
    guest.on('dom-ready', () => {
      if (this.current.phase !== 'committed') return;
      this.current.phase = 'dom_ready';
      notify();
    });
    guest.on('did-finish-load', () => {
      if (this.current.phase !== 'committed' && this.current.phase !== 'dom_ready') return;
      this.current.phase = 'loaded';
      notify();
    });
    guest.on('did-fail-load', (_event, errno, description, failedUrl, main) => {
      if (main && this.current.url === failedUrl) fail(Object.assign(
        new Error(`Failed to load ${failedUrl}: ${description} (${errno})`), { errno }));
    });
    guest.on('render-process-gone', () => fail(new Error('The browser renderer exited.')));
    guest.once('destroyed', () => fail(new Error('The browser tab was closed.')));
  }

  get committed() { return this.current.phase === 'committed'; }

  async open(requestedUrl: string, dispatch: Dispatch | undefined, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const guest = this.guest;
    const previous = this.current;
    const reuse = !dispatch && previous.url === requestedUrl && previous.phase !== 'failed' &&
      previous.phase !== 'navigating' && guest.getURL() === requestedUrl;
    let target: DocumentState | undefined = reuse ? previous : undefined;
    const ready = await new Promise<DocumentState>((resolve, reject) => {
      const cleanup = () => {
        this.observers.delete(observe);
        signal?.removeEventListener('abort', abort);
      };
      const error = (cause: unknown) => { cleanup(); reject(cause); };
      const abort = () => {
        error(signal?.reason);
        // Never stop a replacement navigation or a page we only observed.
        if (!reuse && target === this.current && !guest.isDestroyed()) {
          try { guest.stop(); } catch { /* The guest may be closing. */ }
        }
      };
      const observe = () => {
        if (!target) {
          if (this.current === previous || this.current.initialUrl !== requestedUrl) return error(changed());
          target = this.current;
        }
        if (target !== this.current) return error(changed());
        if (target.phase === 'failed') return error(target.failure);
        if (target.phase === 'dom_ready' || target.phase === 'loaded') {
          cleanup();
          resolve(target);
        }
      };
      this.observers.add(observe);
      signal?.addEventListener('abort', abort, { once: true });
      if (reuse) return observe();
      try {
        // loadURL can reject later when a subsequent navigation interrupts
        // background resources. Consume that rejection without replaying a tool.
        const result = dispatch ? dispatch() : guest.loadURL(requestedUrl);
        result?.catch(error);
      } catch (cause) { error(cause); }
    });
    // Inspecting the renderer is asynchronous. Recheck identity after its reply.
    return () => {
      if (ready !== this.current || ready.phase === 'failed' || guest.isDestroyed() || guest.getURL() !== ready.url) throw changed();
      return reuse && ready.phase === 'loaded' ? 'already_at_url' : ready.phase;
    };
  }
}

const navigations = new WeakMap<WebContents, BrowserNavigation>();
export function browserNavigation(guest: WebContents) {
  let navigation = navigations.get(guest);
  if (!navigation) {
    navigation = new BrowserNavigation(guest);
    navigations.set(guest, navigation);
  }
  return navigation;
}
