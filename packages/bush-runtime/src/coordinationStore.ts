import { memoryCacheEntry, type CacheEntry } from './cacheMaintenance.js';
import { randomUUID } from "node:crypto";
import { RuntimeUiError } from './runtimeUiError.js';

import {
  BUSH_COORDINATION_EVENT_PROTOCOL,
  BUSH_GOAL_PROTOCOL,
  BUSH_PLAN_STATE_PROTOCOL,
  coordinationEventSchema,
  createRuntimeGoalRequestSchema,
  goalStateSchema,
  setRuntimePlanRequestSchema,
  updateRuntimeGoalRequestSchema,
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
  readonly #goals = new Map<string, { state: GoalState; receipts: Set<string>; turns: Set<string> }>();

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
        this.#goals.delete(id);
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

  getGoal(sessionId: string): GoalState | undefined {
    this.#load(sessionId);
    const goal = this.#goals.get(sessionId)?.state;
    return goal ? structuredClone(goal) : undefined;
  }

  /** Late worker receipts belong to the goal that owned the dispatch, even across a handoff. */
  goalForTurn(sessionId: string, turnId: string) {
    this.#load(sessionId);
    const goal = this.#goals.get(sessionId);
    return goal?.turns.has(turnId) ? structuredClone(goal.state) : undefined;
  }

  createGoal(input: unknown, agentTurnId?: string): GoalState {
    const request = createRuntimeGoalRequestSchema.parse(input);
    const existing = this.getGoal(request.sessionId);
    if (existing?.goalId === request.goalId) {
      const equivalent =
        existing.objective === request.objective &&
        existing.tokenBudget === request.tokenBudget;
      if (equivalent) return existing;
      throw new Error(`Goal ${request.goalId} already exists with different facts.`);
    }
    if (existing?.status === 'active') throw new RuntimeUiError('goalRuntime.conflict');
    if (this.#load(request.sessionId).some(e => e.kind === 'goal_set' && e.payload.goalId === request.goalId))
      throw new Error('Goal identity cannot be reused.');
    const now = this.#now();
    const state = goalStateSchema.parse({
      protocol: BUSH_GOAL_PROTOCOL,
      goalId: request.goalId,
      sessionId: request.sessionId,
      objective: request.objective,
      origin: agentTurnId ? 'agent' : 'user',
      ...(agentTurnId ? { ownerTurnId: agentTurnId } : {}),
      status: "active",
      statusReason: "",
      ...(request.tokenBudget === undefined
        ? {}
        : { tokenBudget: request.tokenBudget }),
      consumedTokens: 0,
      revision: 1,
      createdAt: now,
      updatedAt: now,
    });
    this.#append(request.sessionId, "goal_set", state);
    return structuredClone(state);
  }

  updateGoal(input: unknown): GoalState {
    const request = updateRuntimeGoalRequestSchema.parse(input);
    const before = this.getGoal(request.sessionId);
    if (!before) throw new Error(`Session ${request.sessionId} has no Goal.`);
    if (before.goalId !== request.goalId) throw new Error("Goal identity mismatch.");
    if (before.revision !== request.expectedRevision) {
      throw new Error(
        `Goal revision conflict: expected ${request.expectedRevision}, current ${before.revision}.`,
      );
    }
    if (before.status !== 'active') throw new Error('Stopped Goals cannot be reactivated or overwritten.');
    // consumedTokens remains accepted on the v1 command for compatibility.
    return this.recordGoal(before, { status: request.status, statusReason: request.statusReason });
  }

  /** Runtime-only CAS. The caller cannot change identity, objective or budget. */
  recordGoal(before: GoalState, patch: Partial<Pick<GoalState, 'ownerTurnId' | 'continuationTurnId' |
    'status' | 'statusReason' | 'stopCode' | 'idleTurns' | 'unmeteredRequests' | 'consumedTokens'>>,
    usageId?: string): GoalState {
    const current = this.getGoal(before.sessionId);
    if (!current || current.goalId !== before.goalId) throw new Error('Goal identity mismatch.');
    if (usageId && this.#goals.get(before.sessionId)?.receipts.has(usageId)) return current;
    if (current.revision !== before.revision) throw new Error('Goal revision conflict.');
    if (current.status !== 'active' && patch.status && patch.status !== current.status) throw new Error('Stopped Goal.');
    const now = this.#now();
    const status = patch.status ?? current.status;
    // Optional keys cleared by a transition must be absent in native JSON tool receipts.
    const next = {
      ...current, ...patch,
      origin: current.origin ?? 'user',
      consumedTokens: Math.max(current.consumedTokens, patch.consumedTokens ?? 0),
      revision: before.revision + 1,
      updatedAt: now,
      ...(status === 'active' ? {} : { completedAt: current.completedAt ?? now, continuationTurnId: undefined }),
    };
    const state = goalStateSchema.parse(Object.fromEntries(Object.entries(next).filter(([, value]) => value !== undefined)));
    this.#append(before.sessionId, "goal_set", state, usageId);
    return structuredClone(state);
  }

  #index(event: CoordinationEvent) {
    const id = event.sessionId;
    if (event.kind === 'plan_cleared') { this.#plans.delete(id); return; }
    if (event.kind === 'plan_set') { this.#plans.set(id, event.payload); return; }
    let goal = this.#goals.get(id);
    if (goal?.state.goalId !== event.payload.goalId) {
      goal = { state: event.payload, receipts: new Set(), turns: new Set() };
      this.#goals.set(id, goal);
    }
    goal.state = event.payload;
    if (event.payload.ownerTurnId) goal.turns.add(event.payload.ownerTurnId);
    if (event.usageId) goal.receipts.add(event.usageId);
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
    kind: CoordinationEvent["kind"],
    payload: CoordinationEvent['payload'],
    usageId?: string,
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
      ...(usageId ? { usageId } : {}),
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
