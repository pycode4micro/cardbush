import { renderPromptTemplate } from '@cardbush/platform/prompts';
import { z } from "zod";

import { cacheChainStateSchema, providerInputProjectionSchema } from "./cacheChain.js";
import { modelMessageSchema, modelRequestSchema } from "./model.js";
import { workspaceSetupSchema } from "./workspace.js";
import { taskPlanWaitingSchema } from './turn.js';
import { toolDefinitionSchema, toolExecutionFactsSchema } from './tool.js';
import { childExecutionReceiptSchema } from './childExecutionReceipt.js';

export const BUSH_SESSION_EVENT_PROTOCOL = "bush.session_event.v1" as const;
export const BUSH_SESSION_SNAPSHOT_PROTOCOL = "bush.session_snapshot.v1" as const;
export const BUSH_CONTEXT_SNAPSHOT_PROTOCOL = "bush.context_snapshot.v1" as const;
export const BUSH_SESSION_TURN_REQUEST_PROTOCOL =
  "bush.session_turn_request.v1" as const;
export const GET_RUNTIME_SESSION_COMMAND = "runtime.get_session" as const;
export const GET_RUNTIME_USER_MESSAGE_COMMAND = "runtime.get_user_message" as const;
export const LIST_RUNTIME_USER_PROMPTS_COMMAND = "runtime.list_user_prompts" as const;
/** Small, read-only projection of authored history for local discovery UIs. */
export const runtimeUserPromptsRequestSchema = z.object({
  since: z.string().datetime(),
  until: z.string().datetime(),
  limit: z.number().int().min(1).max(2000).default(1200),
}).refine(value => Date.parse(value.since) <= Date.parse(value.until), 'Invalid history interval');
export const runtimeUserPromptSchema = z.object({
  sessionId: z.string().min(1),
  messageId: z.string().min(1),
  createdAt: z.string().min(1),
  content: z.string().max(4000),
  truncated: z.boolean(),
});
export type RuntimeUserPromptsRequest = z.infer<typeof runtimeUserPromptsRequestSchema>;
export type RuntimeUserPrompt = z.infer<typeof runtimeUserPromptSchema>;
export const runtimeUserMessageIdentitySchema = z.object({ sessionId: z.string().min(1), turnId: z.string().min(1), messageId: z.string().min(1) });
export const CREATE_RUNTIME_SESSION_COMMAND = "runtime.create_session" as const;
export const DELETE_RUNTIME_SESSION_COMMAND = "runtime.delete_session" as const;
export const CLEAR_RUNTIME_SESSIONS_COMMAND = "runtime.clear_sessions" as const;
export const COLLECT_RUNTIME_CACHE_COMMAND = "runtime.collect_cache" as const;
export const LIST_RUNTIME_SESSIONS_COMMAND = "runtime.list_sessions" as const;
export const UPDATE_RUNTIME_SESSION_METADATA_COMMAND =
  "runtime.update_session_metadata" as const;
export const SUPERSEDE_RUNTIME_SESSION_MESSAGES_COMMAND =
  "runtime.supersede_session_messages" as const;
export const RUN_RUNTIME_SESSION_TURN_COMMAND = "runtime.run_session_turn" as const;
export const ASSEMBLE_RUNTIME_SESSION_CONTEXT_COMMAND =
  "runtime.assemble_session_context" as const;

export const sessionTurnStatusSchema = z.enum([
  "completed",
  "failed",
  "stopped",
  "awaiting_user_action",
]);

export const sessionUsageSchema = z.object({
  model: z.string().min(1).optional(),
  contextWindowTokens: z.number().int().positive().optional(),
  maxOutputTokens: z.number().int().positive().optional(),
  inputTokens: z.number().int().nonnegative().optional(),
  outputTokens: z.number().int().nonnegative().optional(),
  cachedInputTokens: z.number().int().nonnegative().optional(),
  // Occupancy of the foreground conversation. A maintenance dispatch measures a different input.
  conversationInputTokens: z.number().int().nonnegative().optional(),
  lastRequestInputTokens: z.number().int().nonnegative().optional(),
  lastRequestOutputTokens: z.number().int().nonnegative().optional(),
  lastRequestCachedInputTokens: z.number().int().nonnegative().optional(),
  lastRequestInputBasis: z.object({
    requestShapeDigest: z.string().min(1),
    inputShapeDigest: z.string().min(1).optional(),
    messageCount: z.number().int().nonnegative(),
    messagePrefixDigest: z.string().min(1),
    projection: providerInputProjectionSchema.optional(),
    // Estimated repeats inside a hosted-tool dispatch. Never discount billed usage.
    hostedCachedRepeatTokens: z.number().int().positive().optional(),
  }).optional(),
});

export type SessionUsage = z.infer<typeof sessionUsageSchema>;

export const sessionMessageSchema = z.object({
  messageId: z.string().min(1),
  turnId: z.string().min(1),
  turnSequence: z.number().int().positive(),
  messageIndex: z.number().int().nonnegative(),
  createdAt: z.string().min(1),
  message: modelMessageSchema,
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export type SessionMessage = z.infer<typeof sessionMessageSchema>;

const legacyTurnContextCheckpointSchema = z.object({
  throughMessageId: z.string().min(1),
  summary: z.string().min(1),
  inputMessageCount: z.number().int().positive(),
  projectionVersion: z.literal("stable_v1").optional(),
});

export const turnContextCheckpointSchema = z.union([
  legacyTurnContextCheckpointSchema,
  // Frozen host selections. Arguments, receipts and read evidence remain in
  // the canonical journal, including the original provider replay.
  z.object({
    projectionVersion: z.literal('local_tools_v1'),
    sessionId: z.string().min(1),
    throughMessageId: z.string().min(1),
    inputMessageCount: z.number().int().positive(),
    exchanges: z.array(z.object({
      assistantId: z.string().min(1),
      calls: z.array(z.object({
        callId: z.string().min(1),
        execution: toolExecutionFactsSchema,
        archiveStdout: z.literal(true).optional(),
      })).min(1),
    })).min(1),
  }),
  z.object({
    projectionVersion: z.literal("exchange_v1"),
    throughMessageId: z.string().min(1),
    inputMessageCount: z.number().int().positive(),
    // References into the canonical Turn journal, never a second message copy.
    exchangeMessageIds: z.tuple([z.string().min(1), z.string().min(1)]),
    coveredTurnIds: z.array(z.string().min(1)),
    // Partial preceding-source coverage and recent current-Turn facts refer to
    // the immutable journal. These are host facts, not model tool parameters.
    coveredMessageIds: z.array(z.string().min(1)).optional(),
    retainedMessageIds: z.array(z.string().min(1)).optional(),
  }),
]);

export type TurnContextCheckpoint = z.infer<typeof turnContextCheckpointSchema>;

// Applied projections reference immutable facts. Merely finishing a Turn never
// changes the active context. Keep the model-authored format for old journals.
const preparedTurnToolHandoffSchema = z.object({
  summaryMessageId: z.string().min(1),
  receiptMessageId: z.string().min(1),
  finalMessageIds: z.array(z.string().min(1)).min(1),
});
export const recordedTurnToolHandoffSchema = z.object({
  projectionVersion: z.enum(['recorded_v1', 'recorded_v2', 'recorded_v3']),
  sourceDigest: z.string().regex(/^[a-f0-9]{64}$/),
  finalMessageIds: z.array(z.string().min(1)).min(1),
}).strict();
export const turnToolHandoffSchema = z.union([recordedTurnToolHandoffSchema, preparedTurnToolHandoffSchema]);
export type PreparedTurnToolHandoff = z.infer<typeof preparedTurnToolHandoffSchema>;
export type RecordedTurnToolHandoff = z.infer<typeof recordedTurnToolHandoffSchema>;
export type TurnToolHandoff = z.infer<typeof turnToolHandoffSchema>;
export const turnContextSummaryUpdateSchema = z.union([
  z.object({ turnId: z.string().trim().min(1), summary: z.string().trim().min(1) }).strict(),
  z.object({ turnId: z.string().trim().min(1), toolHandoff: turnToolHandoffSchema }).strict(),
]);
export type TurnContextSummaryUpdate = z.infer<typeof turnContextSummaryUpdateSchema>;

export const sessionSupersessionSchema = z.object({
  messageIds: z.array(z.string().min(1)).min(1),
  reason: z.string().min(1),
});

export type SessionSupersession = z.infer<typeof sessionSupersessionSchema>;

export const committedTurnSchema = z.object({
  turnId: z.string().min(1),
  turnSequence: z.number().int().positive(),
  createdAt: z.string().min(1),
  completedAt: z.string().min(1),
  status: sessionTurnStatusSchema,
  reason: z.string().min(1),
  planWaiting: taskPlanWaitingSchema.optional(),
  childReceipt: childExecutionReceiptSchema.optional(),
  messages: z.array(sessionMessageSchema).min(1),
  usage: sessionUsageSchema.default({}),
  cacheChainState: cacheChainStateSchema.optional(),
  contextSummary: z.string().min(1).optional(),
  contextCheckpoint: turnContextCheckpointSchema.optional(),
  contextToolHandoff: turnToolHandoffSchema.optional(),
  // The replacement and its supersession share one durable journal record.
  supersession: sessionSupersessionSchema.optional(),
});

export type CommittedTurn = z.infer<typeof committedTurnSchema>;

// Runtime-owned presentation snapshot. Tool execution still uses the live catalog.
export const sessionModelContractSchema = z.object({
  policyId: z.string().min(1),
  version: z.string().min(1),
  system: modelMessageSchema.refine(message => message.role === 'system', 'A system message is required.'),
  tools: z.array(toolDefinitionSchema),
});
export type SessionModelContract = z.infer<typeof sessionModelContractSchema>;

const sessionEventEnvelopeSchema = z.object({
  protocol: z.literal(BUSH_SESSION_EVENT_PROTOCOL),
  eventId: z.string().min(1),
  sequence: z.number().int().positive(),
  sessionId: z.string().min(1),
  createdAt: z.string().min(1),
});

export const sessionEventSchema = z.discriminatedUnion("kind", [
  sessionEventEnvelopeSchema.extend({
    kind: z.literal("session_created"),
    payload: z.object({
      metadata: z.record(z.string(), z.unknown()).optional(),
    }),
  }),
  sessionEventEnvelopeSchema.extend({
    kind: z.literal("turn_committed"),
    payload: committedTurnSchema,
  }),
  sessionEventEnvelopeSchema.extend({
    kind: z.literal('model_contract_bound'),
    payload: sessionModelContractSchema,
  }),
  sessionEventEnvelopeSchema.extend({
    kind: z.literal("messages_superseded"),
    payload: z.object({
      messageIds: z.array(z.string().min(1)).min(1),
      reason: z.string().min(1),
      replacementTurnId: z.string().min(1).optional(),
    }),
  }),
  sessionEventEnvelopeSchema.extend({
    kind: z.literal("turn_context_summarized"),
    payload: z.object({
      expectedRevision: z.number().int().positive(),
      summaries: z.array(turnContextSummaryUpdateSchema).min(1),
    }),
  }),
  sessionEventEnvelopeSchema.extend({
    kind: z.literal("session_metadata_updated"),
    payload: z.object({
      expectedRevision: z.number().int().positive(),
      metadata: z.record(z.string(), z.unknown()),
    }),
  }),
]);

export type SessionEvent = z.infer<typeof sessionEventSchema>;

/** A read-only checkpoint of an unfinished Turn, never a committed history row. */
export const activeSessionTurnSchema = z.object({
  turnId: z.string().min(1),
  turnSequence: z.number().int().positive(),
  createdAt: z.string().min(1),
  messages: z.array(sessionMessageSchema),
  supersededMessageIds: z.array(z.string().min(1)),
});

export const sessionSnapshotSchema = z.object({
  protocol: z.literal(BUSH_SESSION_SNAPSHOT_PROTOCOL),
  sessionId: z.string().min(1),
  revision: z.number().int().nonnegative(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
  turns: z.array(committedTurnSchema),
  activeTurn: activeSessionTurnSchema.optional(),
  // Opt-in frozen projection, computed by the Runtime; never a journal row.
  modelContext: z.array(modelMessageSchema).optional(),
  supersededMessageIds: z.array(z.string().min(1)),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export type SessionSnapshot = z.infer<typeof sessionSnapshotSchema>;

export function decodeSessionSnapshot(input: unknown): SessionSnapshot {
  return sessionSnapshotSchema.parse(input);
}

export const contextSnapshotSchema = z.object({
  protocol: z.literal(BUSH_CONTEXT_SNAPSHOT_PROTOCOL),
  sessionId: z.string().min(1),
  sessionRevision: z.number().int().nonnegative(),
  throughTurnSequence: z.number().int().nonnegative(),
  sourceMessageIds: z.array(z.string().min(1)),
  messages: z.array(modelMessageSchema),
  estimatedTokens: z.number().int().nonnegative().default(0),
  truncated: z.boolean().default(false),
});

export type ContextSnapshot = z.infer<typeof contextSnapshotSchema>;

export function decodeContextSnapshot(input: unknown): ContextSnapshot {
  return contextSnapshotSchema.parse(input);
}

export const runtimeSessionIdentitySchema = z.object({
  sessionId: z.string().min(1),
});

/**
 * `conversation` is a transport projection for transcript UIs. Runtime keeps
 * the canonical append-only snapshot; the host may omit model-only Tool rows
 * and private reasoning payloads from this read without mutating that source.
 */
export const runtimeSessionReadRequestSchema = runtimeSessionIdentitySchema.extend({
  webHistory: z.object({ limit: z.number().int().min(1).max(40), before: z.string().min(1).max(160).optional(), turnId: z.string().min(1).max(160).optional() }).strict().optional(),
  messageProjection: z.enum(["full", "conversation"]).default("full"),
  includeActiveTurn: z.boolean().default(false),
  throughTurnId: z.string().min(1).optional(),
});

export type RuntimeSessionReadRequest = z.infer<
  typeof runtimeSessionReadRequestSchema
>;

export const createRuntimeSessionRequestSchema = z.object({
  sessionId: z.string().min(1),
  metadata: z.record(z.string(), z.unknown()).default({}),
  workspace: workspaceSetupSchema.optional(),
});

export const runtimeSessionListRequestSchema = z.object({});

export const updateRuntimeSessionMetadataRequestSchema = z.object({
  sessionId: z.string().min(1),
  expectedRevision: z.number().int().positive(),
  metadata: z.record(z.string(), z.unknown()),
});

export const supersedeRuntimeSessionMessagesRequestSchema = z.object({
  sessionId: z.string().min(1),
  messageIds: z.array(z.string().min(1)).min(1),
  reason: z.string().min(1),
  replacementTurnId: z.string().min(1).optional(),
});

export const runtimeSessionInputMessageSchema = z.object({
  messageId: z.string().min(1),
  createdAt: z.string().min(1).optional(),
  message: modelMessageSchema,
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export const runtimeSessionCheckpointMessageSchema = z.object({
  messageId: z.string().min(1),
  createdAt: z.string().min(1),
  message: modelMessageSchema,
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export const runtimeSessionCommitCheckpointSchema = z.object({
  turnSequence: z.number().int().positive(),
  createdAt: z.string().min(1),
  initialMessageCount: z.number().int().positive(),
  prefixMessages: z.array(modelMessageSchema).default([]),
  inputMessages: z.array(runtimeSessionCheckpointMessageSchema).min(1),
  generatedMessages: z.array(runtimeSessionCheckpointMessageSchema).default([]),
  usage: sessionUsageSchema.default({}),
  activeContextCheckpoint: turnContextCheckpointSchema.optional(),
  // Retained for reading old checkpoints; new zero-progress truncations stop
  // immediately, and productive truncated batches use ordinary tool receipts.
  outputLimitContinuations: z.number().int().nonnegative().max(2).optional(),
  // Execution retry state survives semantic compaction.
  toolCallRepairAttempts: z.number().int().nonnegative().max(1).optional(),
  // Task execution limits exclude Runtime maintenance such as compaction.
  taskModelRounds: z.number().int().nonnegative().optional(),
  supersession: sessionSupersessionSchema.optional(),
});

export type RuntimeSessionCommitCheckpoint = z.infer<
  typeof runtimeSessionCommitCheckpointSchema
>;

export const runtimeSessionTurnRequestSchema = modelRequestSchema
  .omit({ protocol: true, messages: true })
  .extend({
    protocol: z.literal(BUSH_SESSION_TURN_REQUEST_PROTOCOL),
    prefixMessages: z.array(modelMessageSchema).default([]),
    inputMessages: z.array(runtimeSessionInputMessageSchema).min(1),
    /** Append only if this is still the failed tail. Never forwarded to the provider. */
    retryFailedTurnId: z.string().trim().min(1).optional(),
    sessionMetadata: z.record(z.string(), z.unknown()).default({}),
    supersession: sessionSupersessionSchema.extend({
      expectedRevision: z.number().int().positive(),
    }).optional(),
  });

export type RuntimeSessionTurnRequest = z.infer<
  typeof runtimeSessionTurnRequestSchema
>;

export const assembleRuntimeSessionContextRequestSchema = z.object({
  sessionId: z.string().min(1),
  prefixMessages: z.array(modelMessageSchema).default([]),
  currentMessages: z.array(modelMessageSchema).default([]),
  throughTurnSequence: z.number().int().nonnegative().optional(),
  maxChars: z.number().int().positive().optional(),
  maxSummaryTurns: z.number().int().nonnegative().optional(),
});

export const CHECKPOINT_CONTINUATION_INSTRUCTIONS = renderPromptTemplate('checkpoint-continuation-instructions');
