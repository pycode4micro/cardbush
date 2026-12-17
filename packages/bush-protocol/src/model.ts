import { z } from "zod";
import { webCitationSchema } from './webSearch.js';

import { MESSAGE_ATTACHMENT_LIMIT } from "./fileTransfer.js";
import { toolDefinitionSchema } from "./tool.js";
import { permissionModeSchema } from './permissionMode.js';
import { runtimeProviderBindingRefSchema, type ModelApiProtocol } from "./providerBinding.js";

export const BUSH_MODEL_REQUEST_PROTOCOL = "bush.model_request.v1" as const;
export const BUSH_MODEL_EVENT_PROTOCOL = "bush.model_event.v1" as const;

export const modelImageInputSchema = z.object({
  url: z.string().min(1),
  detail: z.enum(["auto", "low", "high"]).optional(),
});

export type ModelImageInput = z.infer<typeof modelImageInputSchema>;

const instructionModelMessageSchema = z.object({
  role: z.enum(["system", "developer"]),
  content: z.string(),
  name: z.string().optional(),
  // An in-band runtime notice can stay at its chronological position on
  // providers without a developer role. Ordinary policy keeps its default.
  fallbackRole: z.literal("user").optional(),
});

const userModelMessageSchema = z.object({
  role: z.literal("user"),
  content: z.string(),
  name: z.string().optional(),
  visibility: z.enum(["conversation", "internal"]).optional(),
  images: z.array(modelImageInputSchema).max(MESSAGE_ATTACHMENT_LIMIT).optional(),
});

// Provider-owned output for lossless replay. Runtime carries this data without
// interpreting model-specific phases, reasoning items, or completion semantics.
export const modelReplayDataSchema = z.object({
  format: z.string().min(1),
  data: z.record(z.string(), z.unknown()),
});
export type ModelReplayData = z.infer<typeof modelReplayDataSchema>;

export const modelReplayStateSchema = modelReplayDataSchema.extend({
  model: z.string().min(1),
  providerBinding: runtimeProviderBindingRefSchema.optional(),
  messageHash: z.string().regex(/^[a-f0-9]{64}$/),
  toolCallIds: z.record(z.string().min(1), z.string().min(1)).optional(),
});
export type ModelReplayState = z.infer<typeof modelReplayStateSchema>;

const assistantModelMessageSchema = z.object({
  role: z.literal("assistant"),
  content: z.string(),
  reasoningContent: z.string().optional(),
  providerReplay: modelReplayStateSchema.optional(),
  webCitations: z.array(webCitationSchema).optional(),
  toolCalls: z
    .array(
      z.object({
        id: z.string().min(1),
        name: z.string().min(1),
        argumentsText: z.string(),
      }),
    )
    .default([]),
});

const toolModelMessageSchema = z.object({
  role: z.literal("tool"),
  content: z.string(),
  toolCallId: z.string().min(1),
  images: z.array(modelImageInputSchema).max(4).optional(),
});

export const modelMessageSchema = z.union([
  instructionModelMessageSchema,
  userModelMessageSchema,
  assistantModelMessageSchema,
  toolModelMessageSchema,
]);

export type ModelMessage = z.infer<typeof modelMessageSchema>;

export const requestCapabilitiesSchema = z.object({
  vision: z.boolean().default(false),
  interactiveRequests: z.boolean().default(false),
  webSearch: z.boolean().optional(),
});

export type RequestCapabilities = z.infer<typeof requestCapabilitiesSchema>;

export const reasoningEffortSchema = z.enum([
  "none",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

export type ReasoningEffort = z.infer<typeof reasoningEffortSchema>;

/** An explicit provider default clears the effort; an absent override uses this model's setting. */
export function resolveModelReasoningEffort(config: { reasoningEffort?: ReasoningEffort | null; apiProtocol?: ModelApiProtocol },
  override?: ReasoningEffort | 'default' | null): ReasoningEffort | undefined {
  const value = override === undefined ? config.reasoningEffort : override;
  return value == null || value === 'default' ? undefined : protocolReasoningEffort(config.apiProtocol, value);
}

/** Product-supported levels; wire protocols need not expose identical controls. */
export function reasoningEffortsForProtocol(protocol?: ModelApiProtocol): ReasoningEffort[] {
  return protocol === 'openai_chat_completions'
    ? ['low', 'medium', 'high'] : [...reasoningEffortSchema.options];
}

/** Keep saved conversations, remote clients and the picker on the same mapping. */
export function protocolReasoningEffort(protocol: 'openai_chat_completions', effort: ReasoningEffort): 'low' | 'medium' | 'high';
export function protocolReasoningEffort(protocol: ModelApiProtocol | undefined, effort: ReasoningEffort): ReasoningEffort;
export function protocolReasoningEffort(protocol: ModelApiProtocol | undefined, effort: ReasoningEffort): ReasoningEffort {
  if (protocol !== 'openai_chat_completions') return effort;
  return effort === 'max' || effort === 'xhigh' ? 'high' : effort === 'none' ? 'low' : effort;
}

/**
 * Ephemeral provider-side continuation for consecutive model rounds in one
 * active Turn. Runtime checkpoints intentionally omit this state and rebuild
 * the next request from the authoritative message history after recovery.
 */
export const modelProviderStateSchema = z.object({
  strategy: z.literal("response_chain"),
  previousResponseId: z.string().min(1).optional(),
  inputMessageOffset: z.number().int().nonnegative().optional(),
}).superRefine((state, context) => {
  if (state.previousResponseId && state.inputMessageOffset === undefined) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["inputMessageOffset"],
      message: "inputMessageOffset is required with previousResponseId.",
    });
  }
  if (!state.previousResponseId && state.inputMessageOffset !== undefined) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["previousResponseId"],
      message: "previousResponseId is required with inputMessageOffset.",
    });
  }
});

export type ModelProviderState = z.infer<typeof modelProviderStateSchema>;

/** Generation options shared by live requests and persisted launch contexts. */
export const modelGenerationParametersSchema = z.object({
  maxOutputTokens: z.number().int().positive().optional(),
  temperature: z.number().finite().optional(),
  topP: z.number().finite().optional(),
  reasoningEffort: reasoningEffortSchema.optional(),
});

export const modelRequestSchema = z.object({
  protocol: z.literal(BUSH_MODEL_REQUEST_PROTOCOL),
  requestId: z.string().min(1),
  sessionId: z.string().min(1),
  turnId: z.string().min(1),
  model: z.string().min(1),
  providerBinding: runtimeProviderBindingRefSchema.optional(),
  messages: z.array(modelMessageSchema),
  tools: z.array(toolDefinitionSchema).default([]),
  ...modelGenerationParametersSchema.shape,
  providerState: modelProviderStateSchema.optional(),
  requestCapabilities: requestCapabilitiesSchema.default({
    vision: false,
    interactiveRequests: false,
  }),
  permissionMode: permissionModeSchema.default("ask_for_approval"),
  metadata: z.record(z.string(), z.unknown()).default({}),
});

export type ModelRequest = z.infer<typeof modelRequestSchema>;

const eventBaseSchema = z.object({
  protocol: z.literal(BUSH_MODEL_EVENT_PROTOCOL),
  requestId: z.string().min(1),
  sequence: z.number().int().nonnegative(),
  createdAt: z.string().min(1),
});

// Safe transport facts only: never persist headers, URLs, raw causes or request bodies.
export const modelFailureDiagnosticsSchema = z.object({
  errorName: z.string().max(80),
  causeNames: z.array(z.string().max(80)).max(8),
  causeCodes: z.array(z.string().max(80)).max(8),
});

export const providerCompatibilityDiagnosticSchema = z.object({
  model: z.string().min(1),
  source: z.enum(["generation", "input_token_count"]),
  action: z.enum(["retry", "local_estimate", "next_request", "recovered", "failed"]),
  providerAttempts: z.number().int().nonnegative().optional(),
  recoveryAttempts: z.number().int().nonnegative().optional(),
  error: z.object({
    code: z.string(),
    message: z.string(),
    status: z.number().int().optional(),
    providerRequestId: z.string().optional(),
    diagnostics: modelFailureDiagnosticsSchema.optional(),
  }).optional(),
});
export type ProviderCompatibilityDiagnostic = z.infer<typeof providerCompatibilityDiagnosticSchema>;

// Allowlisted stream facts only; never persist text, thinking, tool arguments or headers.
export const providerStreamDiagnosticSchema = z.object({
  format: z.literal('anthropic.messages.v1'),
  stage: z.enum(['request', 'response_headers', 'event', 'progress', 'idle', 'eof', 'error', 'closed']),
  elapsedMs: z.number().int().nonnegative(),
  idleMs: z.number().int().nonnegative(),
  eventCount: z.number().int().nonnegative(),
  lastEventType: z.enum(['message_start', 'content_block_start', 'content_block_delta', 'content_block_stop', 'message_delta', 'message_stop']).optional(),
  activeBlockType: z.enum(['thinking', 'redacted_thinking', 'text', 'tool_use', 'other']).optional(),
  opaqueThinkingChars: z.number().int().nonnegative().optional(),
  maxOutputTokens: z.number().int().positive().optional(),
  thinkingMode: z.enum(['adaptive', 'enabled', 'disabled', 'between_tools']).optional(),
  effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).optional(),
  stopReason: z.enum(['end_turn', 'max_tokens', 'stop_sequence', 'tool_use', 'pause_turn', 'refusal', 'model_context_window_exceeded', 'unknown']).optional(),
  inputTokens: z.number().int().nonnegative().optional(),
  outputTokens: z.number().int().nonnegative().optional(),
  cachedInputTokens: z.number().int().nonnegative().optional(),
  thinkingChars: z.number().int().nonnegative(),
  textChars: z.number().int().nonnegative(),
  toolArgumentChars: z.number().int().nonnegative(),
  messageStopReceived: z.boolean(),
  aborted: z.boolean(),
});
export type ProviderStreamDiagnostic = z.infer<typeof providerStreamDiagnosticSchema>;

export const modelEventSchema = z.discriminatedUnion("kind", [
  eventBaseSchema.extend({
    kind: z.literal("response_started"),
    providerResponseId: z.string().optional(),
  }),
  eventBaseSchema.extend({
    kind: z.literal("text_delta"),
    delta: z.string(),
  }),
  eventBaseSchema.extend({
    kind: z.literal("reasoning_delta"),
    delta: z.string(),
  }),
  eventBaseSchema.extend({
    kind: z.literal("tool_call_delta"),
    index: z.number().int().nonnegative(),
    toolCallId: z.string().optional(),
    nameDelta: z.string().optional(),
    argumentsDelta: z.string().optional(),
  }),
  eventBaseSchema.extend({
    kind: z.literal("hosted_tool"),
    name: z.literal("web_search"),
    index: z.number().int().nonnegative(),
    status: z.enum(["running", "completed", "failed"]),
  }),
  eventBaseSchema.extend({
    kind: z.literal("usage"),
    inputTokens: z.number().int().nonnegative().optional(),
    outputTokens: z.number().int().nonnegative().optional(),
    cachedInputTokens: z.number().int().nonnegative().optional(),
    cacheWriteTokens: z.number().int().nonnegative().optional(),
    serviceTier: z.string().max(64).optional(),
  }),
  eventBaseSchema.extend({
    kind: z.literal("response_completed"),
    finishReason: z.string().optional(),
    // On output truncation, only these protocol-confirmed calls are eligible
    // for execution. Absent evidence means no truncated batch may be run.
    completedToolCallIndices: z.array(z.number().int().nonnegative()).optional(),
    providerReplay: modelReplayDataSchema.optional(),
    webCitations: z.array(webCitationSchema).optional(),
  }),
  eventBaseSchema.extend({
    kind: z.literal("response_failed"),
    // Set by the local adapter only, never copied from a provider's error body.
    stage: z.literal('model_input_preparation').optional(),
    code: z.string().min(1),
    message: z.string(),
    retryable: z.boolean(),
    status: z.number().int().optional(),
    providerRequestId: z.string().optional(),
    retryAfterMs: z.number().int().nonnegative().optional(),
    diagnostics: modelFailureDiagnosticsSchema.optional(),
  }),
]);

export type ModelEvent = z.infer<typeof modelEventSchema>;
