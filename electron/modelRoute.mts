import { createHash } from 'node:crypto';
import type { NetworkScope } from './modelBackoff.mjs';

export type ModelRoute = { key: string; fetch: typeof fetch };
export type RouteResolver = (signal?: AbortSignal) => Promise<ModelRoute>;
export type ModelTarget = { origin: string; service: string; account: string };
const hash = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

/** Circuit keys never contain raw credentials or proxy addresses. */
export function modelTarget(base: string, adapter: string, account: string): ModelTarget {
  return { origin: new URL(base).origin, service: hash(base, adapter), account: hash(base, account) };
}

export async function resolveModelRoute(resolve: RouteResolver, target: ModelTarget, model: string,
  signal?: AbortSignal): Promise<NetworkScope & { transport: ModelRoute }> {
  let transport: ModelRoute;
  try { transport = await resolve(signal); }
  catch (error) {
    signal?.throwIfAborted();
    // Route errors cross the SDK's normal failure boundary. Never fall back to direct fetch.
    transport = { key: 'unresolved', fetch: async () => { throw error; } };
  }
  return { transport, route: hash(target.origin, transport.key), service: target.service, quota: hash(target.account, model) };
}
