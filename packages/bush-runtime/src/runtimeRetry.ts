export interface RuntimeRetryContext {
  nextAttempt: number;
  maxAttempts: number | null;
  code: string;
  retryAfterMs?: number;
}

/** Zero-based retry index. Jitter delays shared probes without extending Retry-After. */
export function modelRetryDelayMs(index: number, retryAfterMs?: number, jitter = 0): number {
  const backoff = Math.min(30_000, 1000 * 2 ** Math.min(5, Math.max(0, index)));
  const retryAfter = Number.isFinite(retryAfterMs) ? Math.max(0, retryAfterMs!) : 0;
  return Math.round(Math.max(backoff + Math.floor(jitter * backoff / 4), Math.min(retryAfter, 300_000)));
}

export function defaultRuntimeRetryDelayMs(context: RuntimeRetryContext): number {
  return modelRetryDelayMs(context.nextAttempt - 2, context.retryAfterMs);
}
