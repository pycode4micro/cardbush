import type { SubagentTask } from '@cardbush/bush-protocol';
import { renderPromptTemplate } from '@cardbush/platform/prompts';
import { z } from 'zod';

export const taskResultReferenceSchema = z.object({ sessionId: z.string(), taskId: z.string(), attempt: z.string() });
export type TaskResultReference = z.infer<typeof taskResultReferenceSchema>;

export interface ResultDelivery {
  requiresCheckpoint?: boolean;
  references(presented: string): TaskResultReference[];
  commit(presented: string): void | Promise<void>;
  release(): void;
}

// Internal ownership travels alongside a native result, never in model arguments.
const deliveries = new WeakMap<object, ResultDelivery>();
export function bindResultDelivery<T extends object>(result: T, delivery: ResultDelivery): T {
  deliveries.set(result, delivery);
  return result;
}
export function resultDelivery(result: unknown): ResultDelivery | undefined {
  return result && typeof result === 'object' ? deliveries.get(result) : undefined;
}
export function transferResultDelivery(source: unknown, target: unknown) {
  const delivery = resultDelivery(source);
  if (delivery && target && typeof target === 'object') deliveries.set(target, delivery);
}

export function withTaskDelivery<T extends object>(receipt: T, route: 'automatic' | 'active_turn' | 'manual', assistant = false) {
  const result = { ...receipt, result_delivery: route, ...(route === 'automatic' && { instructions: renderPromptTemplate(
    assistant ? 'assistant-subagent-result-delivery' : 'subagent-result-delivery').trim() }) };
  transferResultDelivery(receipt, result);
  return result;
}

export interface ResultLease {
  reference: TaskResultReference;
  active(): boolean;
  commit(): void;
  release(): void;
}
export interface TaskResultLease extends ResultLease { task: SubagentTask }
type State = {
  task: SubagentTask;
  attempt: string;
  watched: boolean;
};

export const taskResultKey = (reference: TaskResultReference) => JSON.stringify([reference.sessionId, reference.taskId, reference.attempt]);
export const childResultReference = (task: SubagentTask): TaskResultReference => ({
  sessionId: task.parentSessionId, taskId: task.taskId, attempt: JSON.stringify([task.childSessionId, task.childTurnId, task.createdAt]),
});

/** Execution and delivery are separate lifecycles. Only a committed parent
 * context owns a delivered result; failed reads return ownership to the queue. */
export class TaskResultDelivery {
  private sessions = new Map<string, Map<string, State>>();
  private committed = new Map<string, Set<string>>();
  private claims = new Map<string, Map<string, symbol>>();
  constructor(private persistence?: { watch(sessionId: string, task: SubagentTask): void; forget(sessionId: string): void }) {}
  restore(sessionId: string, references: TaskResultReference[]) {
    for (const reference of references) {
      if (reference.sessionId !== sessionId) continue;
      this.record(reference);
    }
  }
  private state(sessionId: string, task: SubagentTask): State {
    let session = this.sessions.get(sessionId);
    if (!session) this.sessions.set(sessionId, session = new Map());
    const { attempt } = childResultReference(task);
    let state = session.get(task.taskId);
    if (!state || state.attempt !== attempt) {
      if (state) this.claims.get(sessionId)?.delete(taskResultKey(this.reference(sessionId, state)));
      state = { task: structuredClone(task), attempt, watched: false };
      session.set(task.taskId, state);
    } else if (!(state.task.status !== 'running' && task.status === 'running') &&
      !(typeof state.task.revision === 'number' && typeof task.revision === 'number' && task.revision <= state.task.revision)) {
      // Execution revisions are monotonic within an attempt. A late observation
      // cannot reopen a terminal execution or replace its result snapshot.
      state.task = structuredClone(task);
    }
    return state;
  }
  observe(sessionId: string, task: SubagentTask) { this.state(sessionId, task); }
  watch(sessionId: string, task: SubagentTask) {
    const state = this.state(sessionId, task);
    if (this.phaseOf(sessionId, state) !== 'delivered') {
      this.persistence?.watch(sessionId, task);
      state.watched = true;
    }
  }
  restoreWatching(sessionId: string, tasks: SubagentTask[]) {
    for (const task of tasks) if (task.resultWatched) this.watch(sessionId, task);
  }
  ready(sessionId: string): SubagentTask[] {
    return [...this.sessions.get(sessionId)?.values() ?? []]
      .filter(state => state.watched && this.phaseOf(sessionId, state) === 'ready').map(state => structuredClone(state.task));
  }
  *watchedTasks(sessionId: string) {
    for (const state of this.sessions.get(sessionId)?.values() ?? []) {
      if (state.watched) yield { taskId: state.task.taskId, running: state.task.status === 'running' };
    }
  }
  watching(sessionId: string) {
    return [...this.sessions.get(sessionId)?.values() ?? []].some(state => state.watched);
  }
  private reference(sessionId: string, state: State): TaskResultReference {
    return { sessionId, taskId: state.task.taskId, attempt: state.attempt };
  }
  private phaseOf(sessionId: string, state: State) {
    const reference = this.reference(sessionId, state);
    if (this.isDelivered(reference)) return 'delivered';
    if (state.task.status === 'running') return 'running';
    return this.claims.get(sessionId)?.has(taskResultKey(reference)) ? 'delivering' : 'ready';
  }
  phase(sessionId: string, task: SubagentTask) { return this.phaseOf(sessionId, this.state(sessionId, task)); }
  reserve(sessionId: string, task: SubagentTask): TaskResultLease | undefined {
    const state = this.state(sessionId, task);
    if (state.task.status === 'running') return;
    const lease = this.reserveReference(this.reference(sessionId, state));
    if (!lease) return;
    return { ...lease, task: structuredClone(state.task) };
  }
  isDelivered(reference: TaskResultReference) {
    return this.committed.get(reference.sessionId)?.has(taskResultKey(reference)) ?? false;
  }
  private record(reference: TaskResultReference) {
    const { sessionId } = reference, key = taskResultKey(reference);
    let committed = this.committed.get(sessionId);
    if (!committed) this.committed.set(sessionId, committed = new Set());
    committed.add(key);
    // Journal replay, live tool receipts and restored notices settle the same attempt.
    const state = this.sessions.get(sessionId)?.get(reference.taskId);
    if (state?.attempt === reference.attempt) state.watched = false;
    this.claims.get(sessionId)?.delete(key);
  }
  reserveReference(reference: TaskResultReference): ResultLease | undefined {
    const { sessionId } = reference, key = taskResultKey(reference);
    if (this.isDelivered(reference) || this.claims.get(sessionId)?.has(key)) return;
    const owner = Symbol('task result delivery');
    let claims = this.claims.get(sessionId);
    if (!claims) this.claims.set(sessionId, claims = new Map());
    claims.set(key, owner);
    const active = () => this.claims.get(sessionId)?.get(key) === owner;
    return { reference, active, commit: () => { if (active()) this.record(reference); },
      release: () => { if (active()) claims.delete(key); } };
  }
  forget(sessionId: string) {
    this.persistence?.forget(sessionId);
    this.sessions.delete(sessionId);
    this.committed.delete(sessionId);
    this.claims.delete(sessionId);
  }
}

/** Commit only rows that survived model projection in full. A list, archive
 * preview, unchanged revision or failed read cannot acknowledge a result. */
type ReceiptRow = { value: unknown; taskId?: string } & ({ lease: ResultLease } | { reserveResult: () => ResultLease | undefined });

export function taskReceiptDelivery<T extends object>(result: T, rows: ReceiptRow[], signal?: AbortSignal): T {
  if (!rows.length) return result;
  const candidates = rows.map(row => ({ ...row, lease: 'lease' in row ? row.lease : undefined, attempted: false }));
  let closed = false;
  const presentedRows = (presented: string) => {
    if (closed) return [];
    let output: Record<string, unknown> | undefined;
    try { const value: unknown = JSON.parse(presented); if (value && typeof value === 'object' && !Array.isArray(value)) output = value as Record<string, unknown>; }
    catch { /* An archive preview has no result ownership. */ }
    return candidates.flatMap(row => {
      const delivered = row.taskId && Array.isArray(output?.tasks)
        ? output.tasks.find((task: unknown) => task && typeof task === 'object' && 'task_id' in task && task.task_id === row.taskId)
        : row.taskId ? undefined : output;
      if (!delivered || JSON.stringify(delivered) !== JSON.stringify(row.value)) return [];
      // Only projecting a complete row can acquire ownership. Native callers
      // may inspect raw results without ever appending a model receipt.
      if (!row.attempted && 'reserveResult' in row) {
        row.attempted = true;
        row.lease = row.reserveResult();
      }
      return row.lease?.active() ? [row.lease] : [];
    });
  };
  const release = () => {
    closed = true;
    signal?.removeEventListener('abort', release);
    candidates.forEach(row => row.lease?.release());
  };
  if (signal?.aborted) release();
  else signal?.addEventListener('abort', release, { once: true });
  return bindResultDelivery(result, {
    references: presented => presentedRows(presented).map(lease => lease.reference),
    commit(presented) {
      try { for (const lease of presentedRows(presented)) lease.commit(); }
      finally { release(); }
    },
    release,
  });
}
