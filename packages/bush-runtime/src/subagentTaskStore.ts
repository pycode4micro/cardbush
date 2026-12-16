import { memoryCacheEntry, type CacheEntry } from './cacheMaintenance.js';
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { TaskResultDelivery } from './taskResultDelivery.js';

import {
  BUSH_SUBAGENT_EVENT_PROTOCOL,
  BUSH_SUBAGENT_TASK_PROTOCOL,
  remoteObservationSchema,
  subagentEventSchema,
  subagentTaskSchema,
  type SubagentEvent,
  type SubagentTask,
} from "@cardbush/bush-protocol";

export interface SubagentTaskPersistence {
  cacheEntries?(): Promise<CacheEntry[]>;
  load(parentSessionId: string): SubagentEvent[];
  append(event: SubagentEvent): void;
}

type ParentTasks = {
  latest: Map<string, SubagentTask>;
  running: Map<string, Set<string>>;
  eventIds: Set<string>;
  cacheRows?: SubagentEvent[];
};

// A replay can come from JSON persistence (no undefined fields) or a remote
// worker (different property order). Compare the actual persisted values.
function settlementDetails(receipt: Pick<SubagentTask, 'usage' | 'submission' | 'diagnostics'>) {
  const { usage, submission, diagnostics } = receipt;
  return JSON.parse(JSON.stringify({ usage, submission, diagnostics }));
}

export class SubagentTaskStore {
  /** Local child usage is already observed on the provider dispatch path. */
  onRemoteCompletion?: (task: SubagentTask) => void;
  readonly delivery = new TaskResultDelivery({
    watch: (sessionId, task) => this.#setResultWatch(sessionId, task.taskId, true),
    forget: sessionId => { for (const task of this.list(sessionId)) if (task.resultWatched) this.#setResultWatch(sessionId, task.taskId, false); },
  });
  readonly #persistence?: SubagentTaskPersistence;
  readonly #createEventId: () => string;
  readonly #now: () => string;
  readonly #parents = new Map<string, ParentTasks>();
  readonly #listeners = new Map<string, Set<(task: SubagentTask) => void>>();
  // Only this host's in-flight dispatches own execution. Journal replay restores history.
  readonly #liveByParent = new Map<string, Map<string, { sessionId: string; turnId: string } | undefined>>();

  startedHere(parentSessionId: string, taskId: string): boolean {
    return this.#liveByParent.get(parentSessionId)?.has(taskId) ?? false;
  }

  #setResultWatch(sessionId: string, taskId: string, watched: boolean) {
    const task = this.get(sessionId, taskId);
    if (!task || Boolean(task.resultWatched) === watched) return;
    this.#append(sessionId, subagentTaskSchema.parse({ ...task, resultWatched: watched,
      updatedAt: this.#now(), revision: task.revision + 1 }));
  }

  waitForCompletion(parentSessionId: string, taskId: string, signal: AbortSignal): Promise<void> {
    return this.#wait(parentSessionId, taskId, task => task?.status !== 'running', signal);
  }

  async waitForTerminal(parent: string, taskId: string, waitMs: number, signal?: AbortSignal) {
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), waitMs);
    try {
      await this.waitForCompletion(parent, taskId, signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal);
    } catch (error) {
      if (!timeout.signal.aborted) throw error;
    } finally { clearTimeout(timer); }
    signal?.throwIfAborted();
  }

  waitForChange(parentSessionId: string, taskId: string, revision: number, signal: AbortSignal): Promise<void> {
    return this.#wait(parentSessionId, taskId, task => task?.revision !== revision, signal);
  }

  #wait(parentSessionId: string, taskId: string, done: (task: SubagentTask | undefined) => boolean, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const key = JSON.stringify([parentSessionId, taskId]);
      const listeners = this.#listeners.get(key) ?? new Set<(task: SubagentTask) => void>();
      const cleanup = () => {
        listeners.delete(check);
        if (!listeners.size) this.#listeners.delete(key);
        signal.removeEventListener('abort', abort);
      };
      const abort = () => { cleanup(); reject(signal.reason ?? new DOMException('Wait stopped', 'AbortError')); };
      const check = (task?: SubagentTask) => { if (done(task)) { cleanup(); resolve(); } };
      if (signal.aborted) { abort(); return; }
      const current = this.#load(parentSessionId).latest.get(taskId);
      this.#listeners.set(key, listeners);
      listeners.add(check); signal.addEventListener('abort', abort, { once: true }); check(current);
    });
  }

  constructor(options: {
    persistence?: SubagentTaskPersistence;
    createEventId?: () => string;
    now?: () => string;
  } = {}) {
    this.#persistence = options.persistence;
    this.#createEventId = options.createEventId ?? (() => `subagent_event_${randomUUID()}`);
    this.#now = options.now ?? (() => new Date().toISOString());
  }

  async cacheEntries(): Promise<CacheEntry[]> {
    return [...await this.#persistence?.cacheEntries?.() ?? [], ...[...this.#parents].map(([id, state]) =>
      memoryCacheEntry('subagents', id, state.cacheRows ?? [], () => this.#parents.delete(id)))];
  }

  start(input: {
    taskId: string;
    parentSessionId: string;
    parentTurnId: string;
    originMessageIds?: string[];
    childSessionId: string;
    childTurnId: string;
    prompt: string;
    inheritContext: boolean;
    background?: boolean;
    inheritedMessageCount: number;
    origin?: "subagent" | "team";
    teamId?: string;
    teamMemberId?: string;
    agentProfileId?: string;
    agentConfiguration?: SubagentTask['agentConfiguration'];
    agentName?: string;
    resumedFromTaskId?: string;
    recoveredFromTaskId?: string;
    restartedFromTaskId?: string;
    queuedAfterTaskId?: string;
    remote?: SubagentTask['remote'];
    phase?: "discussion" | "execution";
  }): SubagentTask {
    const existing = this.get(input.parentSessionId, input.taskId);
    if (existing) throw new Error(`Subagent task ${input.taskId} already exists.`);
    const now = this.#now();
    if (input.queuedAfterTaskId) {
      const predecessor = this.get(input.parentSessionId, input.queuedAfterTaskId);
      if (!predecessor || predecessor.childSessionId !== input.childSessionId || JSON.stringify(predecessor.remote) !== JSON.stringify(input.remote))
        throw new Error('A queued turn must follow an owned task on the same host and child conversation.');
    }
    const task = subagentTaskSchema.parse({
      protocol: BUSH_SUBAGENT_TASK_PROTOCOL,
      ...input,
      origin: input.origin ?? "subagent",
      phase: input.phase ?? "execution",
      status: "running",
      finalResponse: "",
      errorMessage: "",
      usage: {},
      revision: 1,
      createdAt: now,
      updatedAt: now,
    });
    this.#append(input.parentSessionId, task);
    let live = this.#liveByParent.get(input.parentSessionId);
    if (!live) this.#liveByParent.set(input.parentSessionId, live = new Map());
    live.set(input.taskId, task.remote ? undefined : { sessionId: task.childSessionId, turnId: task.childTurnId });
    return structuredClone(task);
  }

  acceptRemote(parentSessionId: string, taskId: string, roomRelayIssue?: SubagentTask['roomRelayIssue']): void {
    const task = this.get(parentSessionId, taskId);
    if (!task?.remote || task.status !== 'running' || task.remoteAcceptedAt) return;
    const now = this.#now();
    this.#append(parentSessionId, subagentTaskSchema.parse({ ...task, roomRelayIssue, remoteAcceptedAt: now, updatedAt: now, revision: task.revision + 1 }));
  }

  beginExecution(parentSessionId: string, taskId: string): void {
    const task = this.get(parentSessionId, taskId);
    if (!task || task.status !== 'running') throw new Error('stale_target');
    if (!task.queuedAfterTaskId || task.executionStartedAt) return;
    if (this.get(parentSessionId, task.queuedAfterTaskId)?.status === 'running') throw new Error('The preceding child turn is still running.');
    const now = this.#now();
    this.#append(parentSessionId, subagentTaskSchema.parse({ ...task, executionStartedAt: now, updatedAt: now, revision: task.revision + 1 }));
  }

  finish(input: {
    parentSessionId: string;
    taskId: string;
    status: "completed" | "failed" | "stopped" | "unavailable";
    finalResponse: string;
    errorMessage: string;
    usage: SubagentTask["usage"];
    submission?: SubagentTask['submission']; diagnostics?: SubagentTask['diagnostics']; roomRelayIssue?: SubagentTask['roomRelayIssue'];
  }): SubagentTask {
    const before = this.get(input.parentSessionId, input.taskId);
    if (!before) throw new Error(`Subagent task ${input.taskId} does not exist.`);
    const roomRelayIssue = input.roomRelayIssue ?? before.roomRelayIssue;
    if (before.status !== "running") {
      const expected = { ...before };
      if (
        before.status === input.status &&
        before.finalResponse === input.finalResponse &&
        before.errorMessage === input.errorMessage &&
        isDeepStrictEqual(settlementDetails(before), settlementDetails(input)) &&
        before.roomRelayIssue === roomRelayIssue
      ) {
        return expected;
      }
      throw new Error(`Subagent task ${input.taskId} is already terminal.`);
    }
    const now = this.#now();
    const task = subagentTaskSchema.parse({
      ...before,
      status: input.status,
      finalResponse: input.finalResponse,
      errorMessage: input.errorMessage,
      usage: input.usage,
      submission: input.submission, diagnostics: input.diagnostics, roomRelayIssue,
      revision: before.revision + 1,
      updatedAt: now,
      completedAt: now,
    });
    this.#append(input.parentSessionId, task);
    const live = this.#liveByParent.get(input.parentSessionId);
    live?.delete(input.taskId);
    if (!live?.size) this.#liveByParent.delete(input.parentSessionId);
    if (task.remote) this.onRemoteCompletion?.(task);
    return structuredClone(task);
  }

  observe(parentSessionId: string, taskId: string, observation: SubagentTask['observation'], error?: string): void {
    const state = this.#load(parentSessionId), before = state.latest.get(taskId);
    if (!before || before.status !== 'running') return;
    if (observation && (observation.contextId !== before.childSessionId || observation.taskId !== taskId)) throw new Error('Child observation identity mismatch.');
    if (observation && (!Number.isSafeInteger(observation.cursor) || observation.cursor < 0)) throw new Error('Invalid child observation cursor.');
    if (observation && before.observation && observation.cursor < before.observation.cursor) throw new Error('Child observation cursor moved backwards.');
    const remoteStarted = before.remote && !before.executionStartedAt && observation &&
      ['working', 'input_required'].includes(observation.state);
    if (before.observationError === error && !remoteStarted) {
      if (!observation && !before.observation) return;
      if (observation && before.observation?.state === observation.state &&
          JSON.stringify(before.observation.interactions) === JSON.stringify(observation.interactions)) {
        // Progress is derived from the child's event stream. Durable revisions track
        // lifecycle, admission, interaction and observation-error changes.
        state.latest.set(taskId, { ...before, observation: remoteObservationSchema.parse(observation) });
        return;
      }
    }
    this.#append(parentSessionId, subagentTaskSchema.parse({ ...before, observation, observationError: error,
      ...(remoteStarted ? { executionStartedAt: this.#now() } : {}),
      updatedAt: this.#now(), revision: before.revision + 1 }));
  }

  get(parentSessionId: string, taskId: string): SubagentTask | undefined {
    const task = this.#load(parentSessionId).latest.get(taskId);
    return task ? structuredClone(task) : undefined;
  }

  /** Admission order within one conversation, including queued and replayed turns. */
  runningForChild(parentSessionId: string, childSessionId: string): SubagentTask[] {
    const state = this.#load(parentSessionId);
    return Array.from(state.running.get(childSessionId) ?? [], id => structuredClone(state.latest.get(id)!));
  }

  list(parentSessionId: string, parentTurnId?: string): SubagentTask[] {
    return [...this.#load(parentSessionId).latest.values()]
      .filter((task) => !parentTurnId || task.parentTurnId === parentTurnId)
      .map((task) => structuredClone(task));
  }

  *childSessionIds(parentSessionId: string) {
    for (const task of this.#load(parentSessionId).latest.values()) yield task.childSessionId;
  }

  runningCount(parentSessionId: string): number {
    return this.#liveByParent.get(parentSessionId)?.size ?? 0;
  }
  *liveLocalTurns(parentSessionId: string) {
    const live = this.#liveByParent.get(parentSessionId);
    if (live) for (const child of live.values()) if (child) yield child;
  }

  restoredLocalRuns(parentSessionId: string, taskId?: string): SubagentTask[] {
    const latest = this.#load(parentSessionId).latest;
    const candidates = taskId ? [latest.get(taskId)] : latest.values();
    const restored: SubagentTask[] = [];
    for (const task of candidates) {
      if (task?.status === 'running' && !task.remote && task.origin !== 'team' &&
          !this.startedHere(parentSessionId, task.taskId)) restored.push(structuredClone(task));
    }
    return restored;
  }

  #load(parentSessionId: string): ParentTasks {
    const cached = this.#parents.get(parentSessionId);
    if (cached) return cached;
    const loaded = replay(parentSessionId, this.#persistence?.load(parentSessionId) ?? [], !this.#persistence?.cacheEntries);
    this.#parents.set(parentSessionId, loaded);
    return loaded;
  }

  #append(parentSessionId: string, task: SubagentTask): void {
    const state = this.#load(parentSessionId);
    const event = subagentEventSchema.parse({
      protocol: BUSH_SUBAGENT_EVENT_PROTOCOL,
      eventId: this.#createEventId(),
      sequence: state.eventIds.size + 1,
      parentSessionId,
      taskId: task.taskId,
      createdAt: this.#now(),
      task,
    });
    validateTransition(parentSessionId, state, event);
    this.#persistence?.append(event);
    apply(state, event);
    this.delivery.observe(parentSessionId, task);
    const listeners = this.#listeners.get(JSON.stringify([parentSessionId, task.taskId]));
    if (listeners) for (const listener of listeners) listener(task);
  }
}

export function projectSubagentTasks(
  parentSessionId: string,
  candidates: SubagentEvent[],
): Map<string, SubagentTask> {
  return replay(parentSessionId, candidates, false).latest;
}

function replay(parentSessionId: string, events: SubagentEvent[], keepCacheRows: boolean): ParentTasks {
  const state: ParentTasks = { latest: new Map(), running: new Map(), eventIds: new Set(), cacheRows: keepCacheRows ? [] : undefined };
  for (const candidate of events) {
    const event = subagentEventSchema.parse(candidate);
    validateTransition(parentSessionId, state, event);
    apply(state, event);
  }
  return state;
}

function apply(state: ParentTasks, event: SubagentEvent) {
  state.latest.set(event.taskId, event.task);
  const child = event.task.childSessionId;
  if (event.task.status === 'running') {
    let ids = state.running.get(child);
    if (!ids) state.running.set(child, ids = new Set());
    ids.add(event.taskId);
  } else {
    const ids = state.running.get(child);
    ids?.delete(event.taskId);
    if (!ids?.size) state.running.delete(child);
  }
  state.eventIds.add(event.eventId);
  state.cacheRows?.push(event);
}

function validateTransition(parentSessionId: string, state: ParentTasks, event: SubagentEvent) {
  if (event.parentSessionId !== parentSessionId || event.task.parentSessionId !== parentSessionId) {
    throw new Error("Subagent parent Session identity mismatch.");
  }
  if (event.sequence !== state.eventIds.size + 1) throw new Error("Subagent event sequence is not contiguous.");
  if (state.eventIds.has(event.eventId)) throw new Error(`Duplicate Subagent event ${event.eventId}.`);
  if (event.taskId !== event.task.taskId) throw new Error("Subagent task identity mismatch.");
  const before = state.latest.get(event.taskId);
  if (!before) {
    if (event.task.revision !== 1 || event.task.status !== "running") {
      throw new Error("A Subagent task must begin with running revision 1.");
    }
  } else {
    if (event.task.revision !== before.revision + 1) {
      throw new Error("Subagent task revision is not contiguous.");
    }
    if (JSON.stringify(event.task.remote) !== JSON.stringify(before.remote)) throw new Error('Subagent remote binding changed.');
    for (const key of [
      "parentTurnId",
      "childSessionId",
      "childTurnId",
      "prompt",
      "inheritContext",
      "inheritedMessageCount",
      "origin",
      "teamId",
      "teamMemberId",
      "agentProfileId",
      "agentName",
      "resumedFromTaskId",
      "recoveredFromTaskId",
      "restartedFromTaskId",
      "queuedAfterTaskId",
      "phase",
      "createdAt",
    ] as const) {
      if (event.task[key] !== before[key]) {
        throw new Error(`Subagent immutable fact ${key} changed.`);
      }
    }
    if (before.status !== "running") {
      const { resultWatched: oldWatch, revision: oldRevision, updatedAt: oldUpdated, ...oldExecution } = before;
      const { resultWatched: newWatch, revision: newRevision, updatedAt: newUpdated, ...newExecution } = event.task;
      if (oldWatch === newWatch || JSON.stringify(oldExecution) !== JSON.stringify(newExecution))
        throw new Error("Subagent terminal task was updated.");
    }
    if (before.executionStartedAt && event.task.executionStartedAt !== before.executionStartedAt) throw new Error('Child execution admission changed.');
  }
}
