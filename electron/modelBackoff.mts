import { setTimeout as sleep } from 'node:timers/promises';
import { modelRetryScope, modelRetryDelayMs, type ModelFailureFacts, type ModelRetryScope } from '@cardbush/bush-runtime';

type Failure = ModelFailureFacts & { retryAfterMs?: number; diagnostics?: { causeCodes?: string[] } };
export type NetworkScope = Record<ModelRetryScope, string>;

const limits = {
  failureWindowMs: 30_000, minFailures: 3, routeRefreshMs: 2_000, recoverySpreadMs: 500,
  cleanupThreshold: 128, idleExpiryMs: 300_000,
} as const;

interface Circuit {
  failures: number[];
  until: number;
  rounds: number;
  probe?: symbol;
  changed: Set<() => void>;
}

function circuitKeys(scope: NetworkScope) {
  return { route: 'route/' + scope.route, service: 'service/' + scope.service, quota: 'quota/' + scope.quota };
}

function release(state: Circuit) {
  state.probe = undefined;
  for (const notify of [...state.changed]) notify();
}

/** Admission only. Runtime retains the retry budget, cancellation and tool boundaries. */
export class ModelBackoff {
  readonly #circuits = new Map<string, Circuit>();
  readonly #shutdown = new AbortController();
  constructor(private readonly random = Math.random) {}

  close() {
    this.#shutdown.abort();
    this.#circuits.clear();
  }

  // Exact counting is optional. Never spend the recovery probe on a preflight.
  blocked(scope: NetworkScope) {
    return Object.values(circuitKeys(scope)).some(key => this.#circuits.get(key)?.rounds);
  }

  async enter<T extends NetworkScope>(resolve: (active: AbortSignal) => Promise<T>, signal?: AbortSignal) {
    const active = signal ? AbortSignal.any([signal, this.#shutdown.signal]) : this.#shutdown.signal;
    let waited = false;
    for (;;) {
      active.throwIfAborted();
      const scope = await resolve(active);
      active.throwIfAborted();
      const scopes = circuitKeys(scope), keys = Object.values(scopes);
      const now = Date.now();
      const states = keys.map(key => this.#circuits.get(key));
      const blocker = states.find(c => c && (c.probe || c.until > now));
      if (blocker) {
        waited = true;
        // Re-resolve the effective proxy while offline, even without a settings event.
        await this.#wait(blocker, blocker.probe ? limits.routeRefreshMs : Math.min(limits.routeRefreshMs, blocker.until - now), active);
        continue;
      }
      if (waited && !states.some(c => c?.rounds)) {
        waited = false;
        await sleep(Math.floor(this.random() * limits.recoverySpreadMs), undefined, { signal: active });
        continue;
      }
      return this.#admit(scope, scopes);
    }
  }

  #admit<T extends NetworkScope>(scope: T, scopes: NetworkScope) {
    const keys = Object.values(scopes);
    const ticket = Symbol();
    for (const key of keys) {
      const state = this.#circuits.get(key);
      if (state?.rounds) state.probe = ticket;
    }
    let settled = false;
    const progress = () => {
      if (settled) return;
      for (const key of keys) {
        const state = this.#circuits.get(key);
        if (state?.probe !== ticket) continue;
        this.#circuits.delete(key);
        release(state);
      }
    };
    const finish = (result?: 'success' | Failure) => {
      if (settled || this.#shutdown.signal.aborted) return;
      settled = true;
      const fault = result && result !== 'success' ? modelRetryScope(result) : undefined;
      for (const key of keys) {
        const existing = this.#circuits.get(key);
        // A response from before the outage cannot release a newer probe.
        if (existing?.rounds && existing.probe !== ticket) continue;
        if (fault && key === scopes[fault] && result && result !== 'success') {
          this.#failed(key, fault, result.retryAfterMs);
        } else if (existing && result === 'success') {
          this.#circuits.delete(key);
        }
        if (existing?.probe === ticket) release(existing);
      }
    };
    return { scope, progress, finish };
  }

  #failed(key: string, fault: ModelRetryScope, retryAfterMs?: number) {
    const time = Date.now();
    const state: Circuit = this.#circuits.get(key) ?? { failures: [], until: 0, rounds: 0, changed: new Set() };
    state.failures = state.failures.filter(at => time - at < limits.failureWindowMs);
    state.failures.push(time);
    if (state.rounds || state.failures.length >= limits.minFailures || fault === 'quota' || retryAfterMs) {
      state.until = time + modelRetryDelayMs(state.rounds, retryAfterMs, this.random());
      state.rounds++;
      state.failures = [];
    }
    this.#circuits.set(key, state);
    if (this.#circuits.size > limits.cleanupThreshold) {
      for (const [id, c] of this.#circuits) {
        if (!c.probe && !c.changed.size && time - Math.max(c.until, ...c.failures) > limits.idleExpiryMs) this.#circuits.delete(id);
      }
    }
  }

  #wait(state: Circuit, delay: number, signal: AbortSignal) {
    return new Promise<void>(resolve => {
      const release = () => {
        clearTimeout(timer);
        state.changed.delete(release);
        signal.removeEventListener('abort', release);
        resolve();
      };
      const timer = setTimeout(release, delay);
      state.changed.add(release);
      signal.addEventListener('abort', release, { once: true });
    });
  }
}
