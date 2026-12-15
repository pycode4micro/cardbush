import { z } from "zod";
import { teamSubmissionSchema, childExecutionFactsSchema } from './teamSubmission.js';

import { sessionUsageSchema } from "./session.js";
import { remoteObservationSchema } from './remoteInteraction.js';
import type { RuntimePermissionMode } from './permissionMode.js';

export const BUSH_SUBAGENT_TASK_PROTOCOL = "bush.subagent_task.v1" as const;
export const BUSH_SUBAGENT_EVENT_PROTOCOL = "bush.subagent_event.v1" as const;
export const remoteWorkerSchema = z.object({
  id: z.string().min(1), revision: z.number().int().positive(), name: z.string().min(1).max(160), instructions: z.string().min(1).max(40000),
}).strict();
export const GET_RUNTIME_SUBAGENT_TASK_COMMAND = "runtime.get_subagent_task" as const;
export const LIST_RUNTIME_SUBAGENT_TASKS_COMMAND = "runtime.list_subagent_tasks" as const;

export const roomRelayIssueSchema = z.enum([
  'service_disabled', 'plugin_unavailable', 'runtime_unavailable', 'protocol_unavailable',
  'link_capacity', 'link_rejected', 'reply_missing', 'transport_failed',
]);
export type RoomRelayIssue = z.infer<typeof roomRelayIssueSchema>;
export const roomRelayAvailabilitySchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('ready') }),
  z.object({ status: z.literal('unavailable'), code: roomRelayIssueSchema }),
]);
export type RoomRelayAvailability = z.infer<typeof roomRelayAvailabilitySchema>;

export const subagentTaskStatusSchema = z.enum([
  "running",
  "completed",
  "failed",
  "stopped",
  "unavailable",
]);

export const subagentAgentConfigurationSchema = z.object({
  id: z.string().min(1), name: z.string().min(1), revision: z.number().int().positive(),
});

export const taskRecoveryModeSchema = z.enum(['resume', 'rebase', 'restart']);
export type TaskRecoveryMode = z.infer<typeof taskRecoveryModeSchema>;

export const subagentTaskSchema = z.object({
  protocol: z.literal(BUSH_SUBAGENT_TASK_PROTOCOL),
  taskId: z.string().min(1),
  parentSessionId: z.string().min(1),
  parentTurnId: z.string().min(1),
  originMessageIds: z.array(z.string().min(1).max(220)).max(256).optional(),
  childSessionId: z.string().min(1),
  childTurnId: z.string().min(1),
  prompt: z.string().min(1),
  inheritContext: z.boolean(),
  background: z.boolean().optional(),
  inheritedMessageCount: z.number().int().nonnegative(),
  origin: z.enum(["subagent", "team"]).optional(),
  teamId: z.string().min(1).optional(),
  teamMemberId: z.string().min(1).optional(),
  agentProfileId: z.string().min(1).optional(),
  agentConfiguration: subagentAgentConfigurationSchema.optional(),
  agentName: z.string().min(1).optional(),
  resumedFromTaskId: z.string().min(1).optional(),
  recoveredFromTaskId: z.string().min(1).optional(),
  // For summary presentation only. This does not grant thread or mailbox continuity.
  restartedFromTaskId: z.string().min(1).optional(),
  queuedAfterTaskId: z.string().min(1).optional(),
  executionStartedAt: z.string().min(1).optional(),
  remoteAcceptedAt: z.string().datetime().optional(),
  roomRelayIssue: roomRelayIssueSchema.optional(),
  // Host-owned subscription intent. Consumption remains owned by committed parent context.
  resultWatched: z.boolean().optional(),
  remote: z.object({ connectionId: z.string().min(1), agentId: z.string().optional(), worker: remoteWorkerSchema.optional() }).optional(),
  observation: remoteObservationSchema.optional(),
  observationError: z.string().optional(),
  phase: z.enum(["discussion", "execution"]).optional(),
  status: subagentTaskStatusSchema,
  finalResponse: z.string(),
  submission: teamSubmissionSchema.optional(),
  diagnostics: childExecutionFactsSchema.optional(),
  errorMessage: z.string(),
  usage: sessionUsageSchema,
  revision: z.number().int().positive(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
  completedAt: z.string().min(1).optional(),
});

export type SubagentTask = z.infer<typeof subagentTaskSchema>;

/** Shared execution projection for native receipts and UI task snapshots. Admission is not execution. */
export function subagentExecutionQueued(task: { status: unknown; queuedAfterTaskId?: unknown; executionStartedAt?: unknown; observation?: unknown; delivery?: unknown; executionStarted?: unknown }): boolean {
  if (task.status !== 'running' || task.executionStartedAt) return false;
  const observation = task.observation;
  if (observation && typeof observation === 'object' && 'state' in observation) return observation.state === 'queued';
  return Boolean(task.queuedAfterTaskId) || task.delivery === 'queue' && task.executionStarted === false;
}

export interface RemoteSubagentRequest {
  connectionId: string; agentId?: string; taskId: string;
  parentSessionId: string; parentTurnId: string; sessionId: string; turnId: string;
  prompt: string; permissionMode: RuntimePermissionMode; language: string;
  permissionRouting?: 'user' | 'parent';
  worker?: z.infer<typeof remoteWorkerSchema>;
  queue?: boolean;
  outputOnly?: true;
  files?: string[];
}
export type RemoteSubagentAcceptance = { roomRelayIssue?: RoomRelayIssue };
export type RemoteSubagentAccepted = (acceptance?: RemoteSubagentAcceptance) => void;

export interface RemoteSubagentResult extends RemoteSubagentAcceptance {
  status: 'completed' | 'failed' | 'stopped' | 'unavailable'; finalResponse: string; errorMessage: string; usage: SubagentTask['usage'];
  submission?: SubagentTask['submission']; diagnostics?: SubagentTask['diagnostics'];
}

export const subagentEventSchema = z.object({
  protocol: z.literal(BUSH_SUBAGENT_EVENT_PROTOCOL),
  eventId: z.string().min(1),
  sequence: z.number().int().positive(),
  parentSessionId: z.string().min(1),
  taskId: z.string().min(1),
  createdAt: z.string().min(1),
  task: subagentTaskSchema,
});

export type SubagentEvent = z.infer<typeof subagentEventSchema>;

export const subagentTaskIdentitySchema = z.object({
  parentSessionId: z.string().min(1),
  taskId: z.string().min(1),
});

export const subagentTaskReadSchema = subagentTaskIdentitySchema.extend({
  waitMs: z.number().int().min(0).max(30_000).optional(),
});

export const subagentTaskListRequestSchema = z.object({
  parentSessionId: z.string().min(1),
  parentTurnId: z.string().min(1).optional(),
});
