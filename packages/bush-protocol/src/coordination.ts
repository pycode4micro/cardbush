import { z } from "zod";

import { taskPlanSchema } from "./turn.js";

export const BUSH_PLAN_STATE_PROTOCOL = "bush.plan_state.v1" as const;
export const BUSH_GOAL_PROTOCOL = "bush.goal.v1" as const;
export const BUSH_COORDINATION_EVENT_PROTOCOL =
  "bush.coordination_event.v1" as const;

export const GET_RUNTIME_PLAN_COMMAND = "runtime.get_plan" as const;
export const SET_RUNTIME_PLAN_COMMAND = "runtime.set_plan" as const;

export const planStateSchema = z.object({
  protocol: z.literal(BUSH_PLAN_STATE_PROTOCOL),
  sessionId: z.string().min(1),
  revision: z.number().int().positive(),
  plan: taskPlanSchema,
  updatedAt: z.string().min(1),
});

export type PlanState = z.infer<typeof planStateSchema>;

export const setRuntimePlanRequestSchema = z.object({
  sessionId: z.string().min(1),
  expectedRevision: z.number().int().nonnegative(),
  plan: taskPlanSchema,
  scopeChangeReason: z.string().default(""),
});

export const runtimeCoordinationSessionSchema = z.object({
  sessionId: z.string().min(1),
});

// Read-only journal format. Old goal_set records share the Plan event sequence.
const goalStatusSchema = z.enum([
  "active",
  "complete",
  "blocked",
  "cancelled",
]);

export const goalStateSchema = z.object({
  protocol: z.literal(BUSH_GOAL_PROTOCOL),
  goalId: z.string().min(1),
  sessionId: z.string().min(1),
  objective: z.string().min(1),
  status: goalStatusSchema,
  statusReason: z.string(),
  // Older v1 records may omit ownership and metering fields.
  origin: z.enum(['user', 'agent']).optional(),
  ownerTurnId: z.string().min(1).optional(),
  continuationTurnId: z.string().min(1).optional(),
  idleTurns: z.number().int().nonnegative().optional(),
  unmeteredRequests: z.number().int().nonnegative().optional(),
  stopCode: z.enum(['budget_exhausted', 'usage_missing', 'no_progress', 'execution_failed', 'turn_failed', 'interrupted']).optional(),
  tokenBudget: z.number().int().positive().optional(),
  consumedTokens: z.number().int().nonnegative(),
  revision: z.number().int().positive(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
  completedAt: z.string().min(1).optional(),
});

export type GoalState = z.infer<typeof goalStateSchema>;

const coordinationEventEnvelopeSchema = z.object({
  protocol: z.literal(BUSH_COORDINATION_EVENT_PROTOCOL),
  eventId: z.string().min(1),
  sequence: z.number().int().positive(),
  sessionId: z.string().min(1),
  createdAt: z.string().min(1),
});

export const coordinationEventSchema = z.discriminatedUnion("kind", [
  coordinationEventEnvelopeSchema.extend({ kind: z.literal('plan_cleared'), payload: z.object({}) }),
  coordinationEventEnvelopeSchema.extend({
    kind: z.literal("plan_set"),
    payload: planStateSchema,
  }),
  coordinationEventEnvelopeSchema.extend({
    kind: z.literal("goal_set"),
    usageId: z.string().min(1).optional(),
    payload: goalStateSchema,
  }),
]);

export type CoordinationEvent = z.infer<typeof coordinationEventSchema>;
