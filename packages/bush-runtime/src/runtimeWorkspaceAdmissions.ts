import { RuntimeUiError } from './runtimeUiError.js';
import type { SessionMetadataEntry } from './sessionStore.js';
import type { SubagentTaskStore } from './subagentTaskStore.js';

export type WorkspaceAction =
  | { kind: 'exclusive' }
  | { kind: 'delete'; scope: ReadonlySet<string> }
  | { kind: 'switch'; scope: ReadonlySet<string>; sessionId: string };

/** Index the metadata snapshot once. Include local dispatches that have not
 * persisted their child session yet, without cloning task results or journals. */
export function workspaceSessionScope(
  kind: 'delete' | 'switch', sessionId: string, sessions: readonly SessionMetadataEntry[],
  tasks: Pick<SubagentTaskStore, 'childSessionIds' | 'liveLocalTurns'>,
): Set<string> {
  const children = new Map<string, string[]>();
  const parents = new Map<string, string>();
  let shadow = false;
  for (const session of sessions) {
    const metadata = session.metadata;
    const parent = metadata?.parentSessionId;
    if (typeof parent !== 'string') continue;
    parents.set(session.sessionId, parent);
    const siblings = children.get(parent);
    if (siblings) siblings.push(session.sessionId);
    else children.set(parent, [session.sessionId]);
    if (session.sessionId === sessionId) {
      shadow = metadata.temporary === true && typeof metadata.shadowConversationId === 'string' &&
        metadata.shadowOfSessionId === parent && ['readonly', 'fork'].includes(String(metadata.shadowMode));
    }
  }
  // Closing a temporary shadow never acquires its source or siblings. Ordinary
  // deletion protects the whole parent workflow. Switching only follows children.
  const related = new Set([sessionId]);
  for (const id of related) {
    const parent = parents.get(id);
    if (kind === 'delete' && !shadow && parent !== undefined) related.add(parent);
    for (const child of children.get(id) ?? []) related.add(child);
    if (kind === 'delete') {
      for (const child of tasks.childSessionIds(id)) related.add(child);
    } else {
      for (const child of tasks.liveLocalTurns(id)) related.add(child.sessionId);
    }
  }
  return related;
}

/** Admissions cover the asynchronous gap before a Turn has a controller.
 * Action checks and acquisition must occur in the same synchronous tick. */
export class RuntimeWorkspaceAdmissions {
  readonly #turns = new Map<string, number>();
  #action?: WorkspaceAction;

  constructor(private readonly hooks: {
    protect(sessionId: string, active: boolean): void;
    settled(sessionId?: string): void;
    active(scope?: ReadonlySet<string>): boolean;
  }) {}

  get hasTurns() { return this.#turns.size > 0; }
  get acting() { return !!this.#action; }
  get switching() { return this.#action?.kind === 'switch' ? this.#action.sessionId : undefined; }
  count(id: string) { return this.#turns.get(id) ?? 0; }
  blocks(id: string) {
    // A switch replaces the workspace binding. Keep new turns out until it
    // commits, while unrelated turns already in progress may finish normally.
    return this.#action?.kind === 'delete' ? this.#action.scope.has(id) : this.acting;
  }

  async runTurn<T>(id: string, operation: () => Promise<T>): Promise<T> {
    if (this.blocks(id)) {
      throw Object.assign(new RuntimeUiError('workspace.busy.turn'), { code: 'runtime_workspace_busy' });
    }
    const count = this.count(id);
    if (!count) this.hooks.protect(id, true);
    this.#turns.set(id, count + 1);
    try { return await operation(); }
    finally {
      const remaining = this.count(id) - 1;
      if (remaining) this.#turns.set(id, remaining);
      else {
        this.#turns.delete(id);
        this.hooks.protect(id, false);
      }
      this.hooks.settled(id);
    }
  }

  async runAction<T>(action: WorkspaceAction, operation: () => Promise<T>): Promise<T> {
    const scope = action.kind === 'exclusive' ? undefined : action.scope;
    if (this.acting || (scope ? [...scope].some(id => this.#turns.has(id)) : this.hasTurns) ||
        this.hooks.active(scope)) throw new RuntimeUiError(`workspace.busy.${action.kind}`);
    this.#action = action;
    try { return await operation(); }
    finally {
      this.#action = undefined;
      this.hooks.settled();
    }
  }
}
