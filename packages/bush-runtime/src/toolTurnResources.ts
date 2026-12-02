import { DesktopControl } from './desktopControl.js';
import type { ToolRegistry } from './toolRegistry.js';

const scopes = new WeakMap<ToolRegistry, ToolTurnResources>();

/** The Runtime and transport adapters share the scope for their execution catalog.
 * Agent-scoped catalogs keep their own leases and desktop-control state. */
export function toolTurnResources(registry: ToolRegistry): ToolTurnResources {
  let scope = scopes.get(registry);
  if (!scope) { scope = new ToolTurnResources(); scopes.set(registry, scope); }
  return scope;
}

class ToolTurnResources {
  readonly desktopControl = new DesktopControl();
  readonly #leases = new Map<string, Map<object, () => Promise<void>>>();

  /** Retain the exact connection that dispatched work, even across replacement. */
  retain(sessionId: string, turnId: string, owner: object, release: () => Promise<void>): void {
    const key = JSON.stringify([sessionId, turnId]);
    const leases = this.#leases.get(key) ?? new Map<object, () => Promise<void>>();
    if (!leases.has(owner)) leases.set(owner, release);
    this.#leases.set(key, leases);
  }

  async release(sessionId: string, turnId: string): Promise<void> {
    const key = JSON.stringify([sessionId, turnId]), leases = this.#leases.get(key);
    this.#leases.delete(key);
    // Each adapter owns its bounded release and diagnostics. One broken adapter
    // must not prevent another lease from being released or mask a turn result.
    await Promise.allSettled([...leases?.values() ?? []].map(release => Promise.resolve().then(release)));
    this.desktopControl.endTurn(sessionId, turnId);
  }
}
