import {
  BUSH_MODEL_EVENT_PROTOCOL,
  DEFAULT_MAX_OUTPUT_TOKENS,
  modelEventSchema,
  modelRequestSchema,
  type ModelEvent,
  type ModelRequest,
  type ModelReplayData,
  type ModelReplayState,
  type ToolCall,
  type WebCitation,
} from "@cardbush/bush-protocol";

import { createHash } from 'node:crypto';
import type { ModelProvider, ModelStreamOptions } from "./modelProvider.js";
import { ToolCallAccumulator } from "./toolCallAccumulator.js";
import { modelReplayMessageHash, modelToolCallIds } from "./modelReplay.js";
import { modelFailureAction } from './modelFailurePolicy.js';
import { ModelRequestAttempts } from './modelRequestAttempts.js';
export { isToolCallValidationFailure } from './modelFailurePolicy.js';

export interface ModelRoundUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  cacheWriteTokens?: number;
}

// Providers can send partial cumulative snapshots. Never erase a counter when
// a later event omits it, or sum two updates from the same dispatch.
export function updateRoundUsage(usage: ModelRoundUsage, event: Extract<ModelEvent, { kind: 'usage' }>): void {
  for (const key of ['inputTokens', 'outputTokens', 'cachedInputTokens', 'cacheWriteTokens'] as const) {
    if (event[key] !== undefined) usage[key] = event[key];
  }
}

export interface CompletedModelRound {
  status: "completed";
  providerResponseId?: string;
  text: string;
  reasoning: string;
  toolCalls: ToolCall[];
  finishReason?: string;
  usage: ModelRoundUsage;
  providerReplay?: ModelReplayState;
  webCitations?: WebCitation[];
}

export interface FailedModelRound {
  status: "failed";
  finishReason?: string;
  providerResponseId?: string;
  text: string;
  reasoning: string;
  toolCalls: ToolCall[];
  usage: ModelRoundUsage;
  error: Extract<ModelEvent, { kind: "response_failed" }>;
}

export type ModelRoundResult = CompletedModelRound | FailedModelRound;

export interface ModelRoundOptions extends ModelStreamOptions {
  onDispatch?: (request: ModelRequest) => void;
  onEvent?: (event: ModelEvent) => void | Promise<void>;
  /** Calls in durable history that are outside this request's projected context. */
  reservedToolCallIds?: Iterable<string>;
}

function localFailure(
  requestId: string,
  sequence: number,
  code: string,
  message: string,
  retryable = false,
): Extract<ModelEvent, { kind: "response_failed" }> {
  return {
    protocol: BUSH_MODEL_EVENT_PROTOCOL,
    requestId,
    sequence,
    createdAt: new Date().toISOString(),
    kind: "response_failed",
    code,
    message,
    retryable,
  };
}

export async function executeModelRound(
  provider: ModelProvider,
  input: ModelRequest,
  options: ModelRoundOptions = {},
): Promise<ModelRoundResult> {
  const request = modelRequestSchema.parse({ ...input, maxOutputTokens: input.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS });
  const accumulator = new ToolCallAccumulator();
  const usedIds = new Set([...(options.reservedToolCallIds ?? []), ...modelToolCallIds(request.messages)]);
  const localIds = new Map<string, string>();
  const originalIds = new Map<string, string>();
  const localToolId = (original: string) => {
    const existing = localIds.get(original);
    if (existing) return existing;
    let id = original;
    for (let ordinal = 0; usedIds.has(id); ordinal++) {
      const key = JSON.stringify([request.sessionId, request.turnId, original, ordinal]);
      id = `call_${createHash('sha256').update(key).digest('hex').slice(0, 32)}`;
    }
    usedIds.add(id);
    localIds.set(original, id);
    if (id !== original) originalIds.set(id, original);
    return id;
  };
  let text = "";
  let reasoning = "";
  let finishReason: string | undefined;
  let completedToolCallIndices: number[] | undefined;
  let completed = false;
  let providerResponseId: string | undefined;
  let providerReplay: ModelReplayData | undefined;
  let webCitations: WebCitation[] | undefined;
  let failure: Extract<ModelEvent, { kind: "response_failed" }> | undefined;
  let lastSequence = -1;
  const usage: ModelRoundUsage = {};

  const stream = provider.stream(request, {
    signal: options.signal, onInputProjection: options.onInputProjection,
    ...(!request.tools.length && options.readOnlyTools?.length && { readOnlyTools: options.readOnlyTools }),
    readImage: options.readImage,
    attempts: options.attempts ?? new ModelRequestAttempts(),
    onRequestBodyBudget: options.onRequestBodyBudget,
    onCompatibilityDiagnostic: options.onCompatibilityDiagnostic,
    onStreamDiagnostic: options.onStreamDiagnostic,
  });
  options.onDispatch?.(request);
  for await (const candidate of stream) {
    const event = modelEventSchema.parse(candidate);
    if (event.kind === 'response_failed') event.retryable = modelFailureAction(event) === 'retry';
    if (event.requestId !== request.requestId) {
      failure = localFailure(
        request.requestId,
        Math.max(lastSequence + 1, event.sequence),
        "provider_request_identity_mismatch",
        `Provider event belongs to ${event.requestId}, expected ${request.requestId}.`,
      );
      break;
    }
    if (event.sequence <= lastSequence) {
      failure = localFailure(
        request.requestId,
        lastSequence + 1,
        "provider_event_sequence_regression",
        `Provider event sequence ${event.sequence} is not greater than ${lastSequence}.`,
      );
      break;
    }
    lastSequence = event.sequence;

    if (completed && event.kind !== "usage") {
      failure = localFailure(
        request.requestId,
        lastSequence + 1,
        "provider_event_after_completion",
        `Provider emitted ${event.kind} after response completion.`,
      );
      break;
    }
    if (event.kind === 'tool_call_delta' && event.toolCallId) event.toolCallId = localToolId(event.toolCallId);
    await options.onEvent?.(event);
    switch (event.kind) {
      case "text_delta":
        text += event.delta;
        break;
      case "reasoning_delta":
        reasoning += event.delta;
        break;
      case "tool_call_delta":
        accumulator.accept(event);
        break;
      case "usage":
        updateRoundUsage(usage, event);
        break;
      case "response_completed":
        completed = true;
        finishReason = event.finishReason;
        completedToolCallIndices = event.completedToolCallIndices;
        providerReplay = event.providerReplay;
        webCitations = event.webCitations;
        break;
      case "response_failed":
        failure = event;
        break;
      case "response_started":
        providerResponseId = event.providerResponseId;
        break;
    }
    if (failure) {
      break;
    }
  }

  let toolCalls: ToolCall[] = [];
  try {
    toolCalls = accumulator.completed(finishReason === 'length' ? completedToolCallIndices ?? [] : undefined);
    if (new Set(toolCalls.map(call => call.id)).size !== toolCalls.length) throw Error('duplicate tool call ID in the same model response');
  } catch (error) {
    failure ??= localFailure(
      request.requestId,
      lastSequence + 1,
      "incomplete_tool_call",
      error instanceof Error ? error.message : String(error),
      true,
    );
  }

  if (!failure && !completed) {
    failure = localFailure(
      request.requestId,
      lastSequence + 1,
      "provider_terminal_event_missing",
      "Provider stream ended without a completed or failed terminal event.",
      true,
    );
  }
  if (failure) {
    failure.retryable = modelFailureAction(failure) === 'retry';
    return {
      status: "failed",
      finishReason,
      providerResponseId,
      text,
      reasoning,
      toolCalls,
      usage,
      error: failure,
    };
  }
  const remappedIds = toolCalls.flatMap(call => originalIds.has(call.id) ? [[call.id, originalIds.get(call.id)!] as const] : []);
  const replay = providerReplay ?? (remappedIds.length ? { format: 'runtime.tool_call_ids.v1', data: {} } : undefined);
  return {
    status: "completed",
    // The original provider response contains calls we deliberately discarded.
    providerResponseId: finishReason === 'length' ? undefined : providerResponseId,
    text,
    reasoning,
    toolCalls,
    finishReason,
    usage,
    ...(webCitations?.length ? { webCitations } : {}),
    ...(replay ? {
      providerReplay: {
        ...structuredClone(replay),
        model: request.model,
        ...(request.providerBinding ? { providerBinding: request.providerBinding } : {}),
        messageHash: modelReplayMessageHash({
          content: text,
          reasoningContent: reasoning,
          toolCalls,
        }),
        ...(remappedIds.length ? { toolCallIds: Object.fromEntries(remappedIds) } : {}),
      },
    } : {}),
  };
}
