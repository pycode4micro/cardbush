import { z } from "zod";
import { agentToolActivitySchema } from './agentToolActivity.js';
import { terminalCommandOutcomeSchema } from './terminalControl.js';
import { userMessagePredictionSchema } from './userMessagePrediction.js';

export const BUSH_TOOL_CALL_PROTOCOL = "bush.tool_call.v1" as const;
export const BUSH_ACTION_MANIFEST_PROTOCOL =
  "bush.tool.action_manifest.v1" as const;
export const BUSH_TOOL_EXECUTION_RECORD_PROTOCOL =
  "bush.tool.execution_record.v2" as const;
export const BUSH_TOOL_EXECUTION_SUMMARY_PROTOCOL =
  "bush.tool_execution_summary.v1" as const;
export const GET_RUNTIME_TOOL_EXECUTION_COMMAND =
  "runtime.get_tool_execution" as const;
export const READ_RUNTIME_TOOL_RESULT_REFERENCE_COMMAND = 'runtime.read_tool_result_reference';
export function parseToolResultReference(locator: string) {
  if (locator.length > 4096) return;
  const history = /^tool-result:\/\/history\/([a-f0-9]{64})$/.exec(locator);
  if (history) return { kind: 'history' as const, id: history[1]! };
  const result = /^tool-result:\/\/([^/?#]+)\/([^/?#]+)\/([^/?#]+)$/.exec(locator);
  if (!result) return;
  try {
    const [sessionId, turnId, toolCallId] = result.slice(1).map(decodeURIComponent);
    if ([sessionId, turnId, toolCallId].some(value => !value || /[\x00-\x1f]/.test(value))) return;
    return { kind: 'execution' as const, sessionId: sessionId!, turnId: turnId!, toolCallId: toolCallId! };
  } catch { return; }
}
export const toolResultReferenceRequestSchema = z.object({ sessionId: z.string().min(1), locator: z.string().max(4096),
  offset: z.int().min(0).default(0) }).strict();
export const toolResultReferencePageSchema = z.object({ text: z.string(), nextOffset: z.int().min(1).nullable() });
export const HAS_RUNTIME_TOOL_IMAGE_ARTIFACT_COMMAND =
  "runtime.has_tool_image_artifact" as const;
export const toolImageArtifactRequestSchema = z.object({
  sessionId: z.string().min(1),
  path: z.string().min(1),
});
// Host file transport only; this is not a model-visible tool or a directory grant.
export const RESOLVE_RUNTIME_FILE_RECEIPT_COMMAND = "runtime.resolve_file_receipt" as const;
export const runtimeFileReceiptRequestSchema = toolImageArtifactRequestSchema.extend({ snapshotId: z.string().min(1).max(160).optional() });
export type RuntimeFileReceipt =
  | { kind: 'model_image'; path: string }
  | { kind: 'file_memo'; path: string; size: number; mtimeMs: number }
  | { kind: 'capture' };
export const LIST_RUNTIME_TURN_TOOL_EXECUTIONS_COMMAND =
  "runtime.list_turn_tool_executions" as const;
export const GET_RUNTIME_TOOL_CATALOG_COMMAND = "runtime.get_tool_catalog" as const;
export const GET_RUNTIME_TOOL_CATALOG_DETAILS_COMMAND =
  "runtime.get_tool_catalog_details" as const;
export const REVERT_RUNTIME_WORKSPACE_CHANGES_COMMAND =
  "runtime.revert_workspace_changes" as const;
export const RESTORE_RUNTIME_WORKSPACE_CHANGES_COMMAND =
  "runtime.restore_workspace_changes" as const;
export const RUNTIME_REVERTED_WORKSPACE_CHANGE_IDS_METADATA_KEY =
  "revertedWorkspaceChangeIds" as const;
export const revertRuntimeWorkspaceChangesSchema = z.object({
  sessionId: z.string().min(1),
  turnIds: z.array(z.string().min(1)).min(1),
});

export const revertRuntimeWorkspaceChangesResultSchema = z.object({
  sessionId: z.string().min(1),
  turnIds: z.array(z.string().min(1)).min(1),
  revertedFiles: z.number().int().nonnegative(),
  revertedChangeIds: z.array(z.string().min(1)),
  revertedAt: z.string().min(1),
});

export type RevertRuntimeWorkspaceChangesResult = z.infer<
  typeof revertRuntimeWorkspaceChangesResultSchema
>;

export const restoreRuntimeWorkspaceChangesSchema = revertRuntimeWorkspaceChangesSchema;
export const restoreRuntimeWorkspaceChangesResultSchema = z.object({
  sessionId: z.string().min(1),
  turnIds: z.array(z.string().min(1)).min(1),
  restoredFiles: z.number().int().nonnegative(),
  restoredChangeIds: z.array(z.string().min(1)),
  restoredAt: z.string().min(1),
});
export type RestoreRuntimeWorkspaceChangesResult = z.infer<typeof restoreRuntimeWorkspaceChangesResultSchema>;

export const toolDefinitionSchema = z.object({
  name: z.string().min(1),
  description: z.string().default(""),
  inputSchema: z.record(z.string(), z.unknown()),
});

export type ToolDefinition = z.infer<typeof toolDefinitionSchema>;

export const toolCallSchema = z.object({
  protocol: z.literal(BUSH_TOOL_CALL_PROTOCOL),
  id: z.string().min(1),
  name: z.string().min(1),
  argumentsText: z.string(),
});

export type ToolCall = z.infer<typeof toolCallSchema>;

export const actionManifestSchema = z.object({
  protocol: z.literal(BUSH_ACTION_MANIFEST_PROTOCOL),
  manifest_id: z.string().min(1),
  effect_kind: z.string().min(1),
  operation: z.string().min(1),
  risk: z.string(),
  owner: z.string().min(1),
  dispatch_scope: z.string().min(1),
  mutating: z.boolean(),
});

export type ActionManifest = z.infer<typeof actionManifestSchema>;

export const actionManifestTemplateSchema = actionManifestSchema.omit({
  protocol: true,
  manifest_id: true,
});

export type ActionManifestTemplate = z.infer<
  typeof actionManifestTemplateSchema
>;

export const toolCatalogEntrySchema = z.object({
  definition: toolDefinitionSchema,
  manifest: actionManifestTemplateSchema,
  parallelSafe: z.boolean(),
  executionChannel: z.string().min(1).optional(),
  visibleToChild: z.boolean(),
  registrationOwner: z.string().min(1).optional(),
});

export type ToolCatalogEntry = z.infer<typeof toolCatalogEntrySchema>;

export const toolErrorKindSchema = z.enum([
  "tool",
  "protocol",
  "transport",
  "permission",
  "cancelled",
  "runtime",
]);

export type ToolErrorKind = z.infer<typeof toolErrorKindSchema>;

export const workspaceChangeSchema = z.object({
  change_id: z.string().min(1),
  path: z.string().min(1),
  status: z.enum(["added", "modified", "deleted", "renamed"]),
  previous_path: z.string().min(1).optional(),
  additions: z.number().int().nonnegative().optional(),
  deletions: z.number().int().nonnegative().optional(),
  before_hash: z.string().min(1).optional(),
  after_hash: z.string().min(1).optional(),
  metadata: z.record(z.string(), z.unknown()).default({}),
});

export type WorkspaceChange = z.infer<typeof workspaceChangeSchema>;

/**
 * Lossless identity and counters needed by transcript change summaries. Large
 * evidence such as a unified diff remains on the canonical Workspace Change
 * and is read through the full execution/review path when requested.
 */
export const workspaceChangeSummarySchema = workspaceChangeSchema
  .omit({ metadata: true })
  .extend({ detailAvailable: z.boolean() });

export type WorkspaceChangeSummary = z.infer<
  typeof workspaceChangeSummarySchema
>;

export const toolExecutionIdentitySchema = z.object({
  sessionId: z.string().min(1),
  turnId: z.string().min(1),
  toolCallId: z.string().min(1),
});

export const turnToolExecutionsIdentitySchema = z.object({
  sessionId: z.string().min(1),
  turnId: z.string().min(1),
});

export const turnToolExecutionsRequestSchema = turnToolExecutionsIdentitySchema.extend({
  detail: z.enum(["full", "summary"]).default("full"),
});

export const runtimeToolErrorSchema = z.object({
  kind: toolErrorKindSchema.default("tool"),
  code: z.string().min(1),
  message: z.string(),
  details: z.record(z.string(), z.unknown()).default({}),
});

export type RuntimeToolError = z.infer<typeof runtimeToolErrorSchema>;

// An action describes the input admitted for dispatch. Only the receipt and
// recorded changes establish the result. Never put raw commands or bodies here.
const actionFileName = z.string().min(1).max(128).regex(/^[^\\/\p{Cc}\p{Cf}]+$/u);
export const toolActionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('file'), file: actionFileName,
    startLine: z.number().int().positive().optional(), lineCount: z.number().int().positive().optional() }),
  z.object({ kind: z.literal('patch'), files: z.array(z.object({
    kind: z.enum(['add', 'update', 'delete']), file: actionFileName, moveTo: actionFileName.optional(),
  })).min(1).max(64) }),
  z.object({ kind: z.literal('command'), program: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_+.-]{0,47}$/) }),
]);
export type ToolAction = z.infer<typeof toolActionSchema>;

export const toolExecutionFactsSchema = z.object({
  action: toolActionSchema.optional(),
  dispatch: z.enum(['not_started', 'started', 'returned']),
  effects: z.enum(['none', 'possible', 'recorded']),
  result: z.enum(['known', 'unknown']),
  recovery: z.enum(['none', 'retry', 'correct_input', 'inspect_existing', 'do_not_retry']),
});
export type ToolExecutionFacts = z.infer<typeof toolExecutionFactsSchema>;

export const toolDisplaySchema = z.object({
  title: z.string().min(1),
  titles: z.object({ zh: z.string().min(1).optional(), en: z.string().min(1).optional() }).optional(),
  summary: z.string().optional(),
});
export type ToolDisplay = z.infer<typeof toolDisplaySchema>;

/** Local journal attribution. Never part of the model's tool contract or tool results.
 * A nested execution inherits the original model call, not a synthetic call count. */
export const toolModelCallSchema = toolCallSchema.pick({ id: true, name: true }).extend({
  attempt: z.number().int().positive(),
  // Assistant event turns can differ from their owning conversation turn.
  eventTurnId: z.string().min(1).optional(),
  observationSequence: z.number().int().positive().optional(),
  providerInputSequence: z.number().int().positive().optional(),
});
export type ToolModelCall = z.infer<typeof toolModelCallSchema>;

export const toolExecutionRecordSchema = z.object({
  modelCall: toolModelCallSchema.optional(),
  handlerEntered: z.boolean().optional(),
  execution: toolExecutionFactsSchema.optional(),
  protocol: z.literal(BUSH_TOOL_EXECUTION_RECORD_PROTOCOL),
  requestId: z.string().min(1),
  sessionId: z.string().min(1),
  turnId: z.string().min(1),
  round: z.number().int().positive(),
  ordinal: z.number().int().nonnegative(),
  recordedAt: z.string().min(1),
  toolCall: toolCallSchema,
  display: toolDisplaySchema.optional(),
  outcome: z.enum(["returned", "failed", "cancelled"]),
  actionManifest: actionManifestSchema.optional(),
  result: z.unknown().optional(),
  // Semantic failure declared by a returned tool, separate from transport errors.
  resultError: runtimeToolErrorSchema.optional(),
  resultWithheld: z.literal(true).optional(),
  // Frozen, tool-owned presentation for model input and stable archive offsets.
  // Native result remains authoritative for execution, review and consumers.
  modelText: z.string().optional(),
  workspaceChanges: z.array(workspaceChangeSchema).default([]),
  error: runtimeToolErrorSchema.optional(),
}).superRefine((record, context) => {
  const hasResult = Object.prototype.hasOwnProperty.call(record, "result");
  if (record.outcome === "returned" && (!hasResult || record.result === undefined)) {
    context.addIssue({
      code: "custom",
      path: ["result"],
      message: "A returned Tool execution requires a native result.",
    });
  }
  if (record.outcome !== "returned" && hasResult) {
    context.addIssue({
      code: "custom",
      path: ["result"],
      message: "A failed or cancelled Tool execution cannot contain a native result.",
    });
  }
  if (record.outcome !== "returned" && record.modelText !== undefined) {
    context.addIssue({
      code: "custom",
      path: ["modelText"],
      message: "A failed or cancelled Tool execution cannot contain a returned-result presentation.",
    });
  }
  if (record.outcome !== "returned" && record.resultError) {
    context.addIssue({ code: "custom", path: ["resultError"], message: "Only returned Tool executions can contain a result error." });
  }
  if (record.outcome === "returned" && record.error) {
    context.addIssue({
      code: "custom",
      path: ["error"],
      message: "A returned Tool execution cannot contain a Runtime error.",
    });
  }
  if (record.outcome !== "returned" && !record.error) {
    context.addIssue({
      code: "custom",
      path: ["error"],
      message: "A failed or cancelled Tool execution requires a Runtime error.",
    });
  }
});

/**
 * Read projection used by transcript summaries. The append-only execution
 * record remains native and lossless; large arguments/results are fetched by
 * identity only when the user opens execution details.
 */
export const toolExecutionSummarySchema = z.object({
  execution: toolExecutionFactsSchema.optional(),
  protocol: z.literal(BUSH_TOOL_EXECUTION_SUMMARY_PROTOCOL),
  requestId: z.string().min(1),
  sessionId: z.string().min(1),
  turnId: z.string().min(1),
  round: z.number().int().positive(),
  ordinal: z.number().int().nonnegative(),
  recordedAt: z.string().min(1),
  toolCall: toolCallSchema.pick({ protocol: true, id: true, name: true }),
  agentActivity: agentToolActivitySchema.optional(),
  userMessagePrediction: userMessagePredictionSchema.optional(),
  terminalOutcome: terminalCommandOutcomeSchema.optional(),
  display: toolDisplaySchema.optional(),
  outcome: z.enum(["returned", "failed", "cancelled"]),
  actionManifest: actionManifestSchema.optional(),
  resultAvailable: z.boolean(),
  resultWithheld: z.literal(true).optional(),
  resultError: runtimeToolErrorSchema.optional(),
  workspaceChanges: z.array(workspaceChangeSummarySchema).default([]),
  error: runtimeToolErrorSchema.optional(),
});

export type ToolExecutionSummary = z.infer<typeof toolExecutionSummarySchema>;

export type ToolExecutionRecord = z.infer<typeof toolExecutionRecordSchema>;
