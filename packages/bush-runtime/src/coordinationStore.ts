import { memoryCacheEntry, type CacheEntry } from './cacheMaintenance.js';
import { randomUUID } from "node:crypto";

import {
  BUSH_COORDINATION_EVENT_PROTOCOL,
  BUSH_PLAN_STATE_PROTOCOL,
  coordinationEventSchema,
  setRuntimePlanRequestSchema,
  type CoordinationEvent,
  type GoalState,
  type PlanState,
  type TaskPlan,
} from "@cardbush/bush-protocol";

export interface CoordinationPersistence {
  cacheEntries?(): Promise<CacheEntry[]>;
  load(sessionId: string): CoordinationEvent[];
  append(event: CoordinationEvent): void;
}

export interface CoordinationStoreOptions {
  persistence?: CoordinationPersistence;
  createEventId?: () => string;
  createNodeId?: () => string;
  now?: () => string;
}

interface CoordinationProjection {
  plan?: PlanState;
  goal?: GoalState;
}

export class CoordinationStore {
  readonly #persistence?: CoordinationPersistence;
  readonly #createEventId: () => string;
  readonly #createNodeId: () => string;
  readonly #now: () => string;
  readonly #events = new Map<string, CoordinationEvent[]>();
  readonly #plans = new Map<string, PlanState>();

  constructor(options: CoordinationStoreOptions = {}) {
    this.#persistence = options.persistence;
    this.#createEventId =
      options.createEventId ?? (() => `coordination_event_${randomUUID()}`);
    this.#createNodeId = options.createNodeId ?? (() => `plan_node_${randomUUID()}`);
    this.#now = options.now ?? (() => new Date().toISOString());
  }

  async cacheEntries(): Promise<CacheEntry[]> {
    return [...await this.#persistence?.cacheEntries?.() ?? [], ...[...this.#events].map(([id, rows]) =>
      memoryCacheEntry('coordination', id, this.#persistence?.cacheEntries ? [] : rows, () => {
        this.#plans.delete(id);
        return this.#events.delete(id);
      }))];
  }

  getPlan(sessionId: string): PlanState | undefined {
    this.#load(sessionId);
    const plan = this.#plans.get(sessionId);
    return plan ? structuredClone(plan) : undefined;
  }

  clearPlan(sessionId: string) { if (this.getPlan(sessionId)) this.#append(sessionId, 'plan_cleared', {}); }

  setPlan(input: unknown): PlanState {
    const request = setRuntimePlanRequestSchema.parse(input);
    const before = this.getPlan(request.sessionId);
    const actualRevision = before?.revision ?? 0;
    if (request.expectedRevision !== actualRevision) {
      throw new Error(
        `Plan revision conflict: expected ${request.expectedRevision}, current ${actualRevision}.`,
      );
    }
    if (request.plan.session_id !== request.sessionId) {
      throw new Error("Plan Session identity mismatch.");
    }
    if (before && request.plan.plan_id !== before.plan.plan_id) {
      throw new Error("Plan identity cannot change within a Plan revision chain.");
    }

    const plan = assignMissingNodeIds(request.plan, this.#createNodeId);
    const previousIds = new Set(
      before?.plan.nodes.flatMap((node) => (node.id ? [node.id] : [])) ?? [],
    );
    const nextIds = new Set(plan.nodes.flatMap((node) => (node.id ? [node.id] : [])));
    const removedIds = [...previousIds].filter((id) => !nextIds.has(id));
    // A recorded completed plan no longer has scope to abandon. A later Tool
    // update may replace it without pretending to remove unfinished work.
    if (before?.plan.active && removedIds.length > 0 && request.scopeChangeReason.trim().length === 0) {
      throw new Error(
        "Removing Plan nodes requires an explicit scopeChangeReason.",
      );
    }

    const state = {
      protocol: BUSH_PLAN_STATE_PROTOCOL,
      sessionId: request.sessionId,
      revision: actualRevision + 1,
      plan,
      updatedAt: this.#now(),
    } satisfies PlanState;
    this.#append(request.sessionId, "plan_set", state);
    return structuredClone(state);
  }

  #index(event: CoordinationEvent) {
    const id = event.sessionId;
    if (event.kind === 'plan_cleared') { this.#plans.delete(id); return; }
    if (event.kind === 'plan_set') { this.#plans.set(id, event.payload); return; }
  }

  #load(sessionId: string): CoordinationEvent[] {
    const cached = this.#events.get(sessionId);
    if (cached) return cached;
    const loaded = (this.#persistence?.load(sessionId) ?? []).map((event) =>
      coordinationEventSchema.parse(event),
    );
    projectCoordination(sessionId, loaded);
    for (const event of loaded) this.#index(event);
    this.#events.set(sessionId, loaded);
    return loaded;
  }

  #append(
    sessionId: string,
    kind: "plan_cleared" | "plan_set",
    payload: PlanState | Record<string, never>,
  ): void {
    const events = this.#load(sessionId);
    const event = coordinationEventSchema.parse({
      protocol: BUSH_COORDINATION_EVENT_PROTOCOL,
      eventId: this.#createEventId(),
      sequence: events.length + 1,
      sessionId,
      createdAt: this.#now(),
      kind,
      payload,
    });
    this.#persistence?.append(event);
    events.push(event);
    this.#index(event);
  }
}

export function projectCoordination(
  sessionId: string,
  candidates: CoordinationEvent[],
): CoordinationProjection {
  let plan: PlanState | undefined;
  let goal: GoalState | undefined;
  const eventIds = new Set<string>();
  for (const [index, candidate] of candidates.entries()) {
    const event = coordinationEventSchema.parse(candidate);
    if (event.sessionId !== sessionId) throw new Error("Coordination Session identity mismatch.");
    if (event.sequence !== index + 1) {
      throw new Error("Coordination event sequence is not contiguous.");
    }
    if (eventIds.has(event.eventId)) {
      throw new Error(`Duplicate Coordination event ${event.eventId}.`);
    }
    eventIds.add(event.eventId);
    if (event.kind === 'plan_cleared') { plan = undefined; continue; }
    if (event.payload.sessionId !== sessionId) {
      throw new Error("Coordination payload Session identity mismatch.");
    }
    if (event.kind === "plan_set") {
      const expected = (plan?.revision ?? 0) + 1;
      if (event.payload.revision !== expected) {
        throw new Error("Plan revision is not contiguous.");
      }
      if (plan && event.payload.plan.plan_id !== plan.plan.plan_id) {
        throw new Error("Persisted Plan identity changed within its revision chain.");
      }
      plan = event.payload;
    } else {
      if (goal?.goalId === event.payload.goalId) {
        if (event.payload.revision !== goal.revision + 1) {
          throw new Error("Goal revision is not contiguous.");
        }
        if (
          event.payload.objective !== goal.objective ||
          event.payload.createdAt !== goal.createdAt
        ) {
          throw new Error("Persisted Goal immutable facts changed.");
        }
      } else if (event.payload.revision !== 1) {
        throw new Error("A new Goal must begin at revision 1.");
      }
      goal = event.payload;
    }
  }
  return { plan, goal };
}

function assignMissingNodeIds(plan: TaskPlan, createNodeId: () => string): TaskPlan {
  return {
    ...plan,
    nodes: plan.nodes.map((node) => ({
      ...node,
      id: node.id || createNodeId(),
    })),
  };
}
