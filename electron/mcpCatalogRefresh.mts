export type CatalogSource = 'startup' | 'directory' | 'watch' | 'explicit' | 'update' | 'uninstall';
export interface CatalogRefreshTrace {
  source: CatalogSource;
  sources: CatalogSource[];
  queueMs: number;
  elapsedMs: number;
  outcome: 'submitted' | 'failed' | 'cancelled';
}

interface Batch {
  controller: AbortController;
  sources: Set<CatalogSource>;
  consumers: number;
  started: boolean;
  result: Promise<unknown>;
}

/** Only share observations within one host generation. Never memoize a catalog:
 * plugin files can change without a change to the MCP configuration revision. */
export class McpCatalogRefresh {
  readonly #stop = new AbortController();
  #latest?: Batch;

  constructor(private readonly trace?: (entry: CatalogRefreshTrace) => void) {}

  close() {
    this.#latest = undefined;
    this.#stop.abort();
  }

  async request(source: CatalogSource, signal: AbortSignal | undefined, submit: (signal: AbortSignal) => Promise<unknown>) {
    this.#stop.signal.throwIfAborted();
    signal?.throwIfAborted();
    const previous = this.#latest;
    const shared = source === 'directory' || source === 'watch' || source === 'startup';
    // An edit after the scan started needs a fresh read. All edits waiting for
    // that scan share one trailing read. Writes/removals keep their own IPC.
    const join = shared && previous && !previous.controller.signal.aborted &&
      !(source === 'watch' && previous.started);
    let batch: Batch;
    if (join) {
      batch = previous;
      batch.sources.add(source);
    } else {
      const controller = new AbortController();
      const abort = AbortSignal.any([this.#stop.signal, controller.signal]);
      const queuedAt = performance.now();
      const sources = new Set([source]);
      const execute = async () => {
        let startedAt: number | undefined;
        let outcome: CatalogRefreshTrace['outcome'] = 'failed';
        try {
          if (shared && previous && (!previous.started || !previous.controller.signal.aborted)) {
            await previous.result.catch(() => undefined);
          }
          abort.throwIfAborted();
          batch.started = true;
          startedAt = performance.now();
          const value = await submit(abort);
          abort.throwIfAborted();
          outcome = 'submitted';
          return value;
        } finally {
          if (this.#latest === batch) this.#latest = undefined;
          const now = performance.now();
          try {
            this.trace?.({ source, sources: [...sources], queueMs: Math.round((startedAt ?? now) - queuedAt),
              elapsedMs: Math.round(now - (startedAt ?? now)), outcome: abort.aborted ? 'cancelled' : outcome });
          } catch { /* Diagnostics must not change submission results. */ }
        }
      };
      batch = { controller, sources, consumers: 0, started: false, result: Promise.resolve().then(execute) };
      this.#latest = shared ? batch : undefined;
    }
    batch.consumers++;
    if (!signal) return batch.result;
    return new Promise<unknown>((resolve, reject) => {
      const cancel = () => {
        // Preserve the transport's cancellation receipt for the last caller.
        if (--batch.consumers === 0) {
          batch.controller.abort(signal.reason);
          if (batch.started) return;
        }
        reject(signal.reason);
      };
      signal.addEventListener('abort', cancel, { once: true });
      batch.result.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel));
    });
  }
}
