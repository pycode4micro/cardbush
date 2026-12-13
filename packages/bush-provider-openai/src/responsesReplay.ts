import type { Response, ResponseInputItem } from "openai/resources/responses/responses";
import type { ModelMessage, ModelReplayData, ModelRequest } from "@cardbush/bush-protocol";
import { modelReplayMatches, providerToolCallId } from "@cardbush/bush-runtime";
import { storedInlineImageDigests } from './responsesContinuation.js';
import { providerToolName } from "./toolNames.js";

const REPLAY_FORMAT = "openai.responses.output.v1";
export type ResponsesToolSearchMode = "native" | "function";
export interface StoredImageRecovery {
  scope: string;
  digests: string[];
}

/** Store output items and replay evidence without response anchors or credentials. */
export function responsesReplayData(response: Response, toolSearchMode?: ResponsesToolSearchMode,
  compatibilityMode = false, hasStreamedReasoning = false, storedImageRecovery?: StoredImageRecovery, webSearchRejected = false): ModelReplayData | undefined {
  const items = Array.isArray(response.output) && response.output.every(isReplayItem) ? response.output : [];
  // Retain provenance even when a compatible stream sends reasoning before an
  // empty or unsupported terminal snapshot. There are no items to replay then.
  if (!items.length && !toolSearchMode && !compatibilityMode && !hasStreamedReasoning && !storedImageRecovery && !webSearchRejected) return undefined;
  return { format: REPLAY_FORMAT, data: { items: structuredClone(items),
    ...(compatibilityMode ? { compatibilityMode: true } : {}),
    ...(webSearchRejected ? { webSearchRejected: true } : {}),
    ...(storedImageRecovery ? { storedImageRecovery } : {}),
    ...(toolSearchMode ? { toolSearchMode } : {}) } };
}

/** Reuse corroborated recovery only while that conversation and provider
 * binding still carry one of the implicated images in the stored prefix. */
export function historicalStoredImageRecovery(request: ModelRequest, scope: string): boolean {
  const blocked = new Set<string>();
  for (const message of request.messages) {
    if (message.role !== 'assistant' || message.providerReplay?.format !== REPLAY_FORMAT) continue;
    const recovery = message.providerReplay.data.storedImageRecovery as Partial<StoredImageRecovery> | undefined;
    if (recovery?.scope !== scope || !Array.isArray(recovery.digests) || !modelReplayMatches(message, request)) continue;
    for (const digest of recovery.digests) if (typeof digest === 'string') blocked.add(digest);
  }
  return blocked.size > 0 && storedInlineImageDigests(request).some(digest => blocked.has(digest));
}

/** A successful compatible response pins subsequent projections after store expiry. */
export function historicalCompatibilityMode(request: ModelRequest): boolean {
  return request.messages.some(message => message.role === "assistant" &&
    message.providerReplay?.format === REPLAY_FORMAT && modelReplayMatches(message, request) &&
    message.providerReplay.data.compatibilityMode === true);
}

export function historicalWebSearchRejection(request: ModelRequest): boolean {
  return request.messages.some(message => message.role === 'assistant' && message.providerReplay?.format === REPLAY_FORMAT &&
    message.providerReplay.data.webSearchRejected === true && modelReplayMatches(message, request));
}

export function canProjectResponsesReasoningText(
  message: Extract<ModelMessage, { role: "assistant" }>,
  request: Pick<ModelRequest, "model" | "providerBinding">,
): boolean {
  const replay = message.providerReplay;
  return replay?.format === REPLAY_FORMAT && modelReplayMatches(message, request);
}

/** Translate the wire view only; keep reasoning and persisted provider output intact. */
export function portableResponsesReplay(items: ResponseInputItem[]): ResponseInputItem[] {
  return items.map(item => isClientToolSearchCall(item) ? {
    type: "function_call", call_id: item.call_id, name: "mcp_search",
    arguments: clientToolSearchArguments(item),
  } : item);
}

export function replayResponsesOutput(
  message: Extract<ModelMessage, { role: "assistant" }>,
  request: Pick<ModelRequest, "model" | "providerBinding">,
): ResponseInputItem[] | undefined {
  const replay = message.providerReplay;
  if (replay?.format !== REPLAY_FORMAT || !modelReplayMatches(message, request)) return undefined;
  const items = replay.data.items;
  if (!Array.isArray(items) || items.length === 0 || !items.every(isReplayItem)) return undefined;

  // Some compatible endpoints return incomplete terminal snapshots. Replaying
  // them must not omit streamed text or resurrect an unexecuted function call.
  const text = items.filter((item) => item.type === "message")
    .flatMap((item) => item.content)
    .map((part) => part.type === "output_text" ? part.text : part.refusal)
    .join("");
  const calls = items.flatMap((item) => item.type === "function_call"
    ? [[item.call_id, item.name, item.arguments]]
    : isClientToolSearchCall(item) ? [[item.call_id, "mcp_search", clientToolSearchArguments(item)]] : []);
  const reasoningItems = items.filter(item => item.type === "reasoning");
  const reasoningText = reasoningItems.flatMap(item => [
    ...(Array.isArray(item.content) ? item.content : []).map(part => typeof part?.text === "string" ? part.text : ""),
    ...item.summary.map(part => typeof part?.text === "string" ? part.text : ""),
  ]).join("");
  // A terminal snapshot can omit an entire reasoning item while retaining
  // every call and text item. Do not let that snapshot erase streamed facts.
  // Encrypted reasoning remains opaque and must be replayed intact.
  if (message.reasoningContent && reasoningText.length !== message.reasoningContent.length &&
    !reasoningItems.some(item => item.encrypted_content)) return undefined;
  if (text !== message.content || JSON.stringify(calls) !== JSON.stringify(
    message.toolCalls.map((call) => [providerToolCallId(replay, call.id), providerToolName(call.name), call.argumentsText]),
  )) return undefined;
  const localIds = new Map(message.toolCalls.map(call => [providerToolCallId(replay, call.id), call.id]));
  return structuredClone(items).map((item): ResponseInputItem => {
    if (item.type !== 'function_call' && !isClientToolSearchCall(item)) return item;
    const localId = localIds.get(item.call_id);
    if (!localId || localId === item.call_id) return item;
    // A full transcript needs unique call IDs. Keep the original item in the replay sidecar.
    const { id: _providerItemId, ...call } = item;
    return { ...call, call_id: localId };
  });
}

/** The mode is bound to the same immutable output as the rest of provider replay. */
export function replayToolSearchMode(message: Extract<ModelMessage, { role: "assistant" }>,
  request: Pick<ModelRequest, "model" | "providerBinding">): ResponsesToolSearchMode | undefined {
  if (message.providerReplay?.format !== REPLAY_FORMAT || !modelReplayMatches(message, request)) return undefined;
  const mode = message.providerReplay?.data.toolSearchMode;
  if (mode === "native" || mode === "function") return mode;
  return replayResponsesOutput(message, request)?.some(isClientToolSearchCall) ? "native" : undefined;
}

export function isClientToolSearchCall(value: unknown): value is Extract<Response["output"][number], { type: "tool_search_call" }> & { call_id: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  return item.type === "tool_search_call" && item.execution === "client" && item.status === "completed" &&
    typeof item.call_id === "string" && item.call_id.length > 0 &&
    !!item.arguments && typeof item.arguments === "object" && !Array.isArray(item.arguments);
}

export function clientToolSearchArguments(item: { arguments: unknown }): string {
  const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical)
    : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0).map(([key, child]) => [key, canonical(child)])) : value;
  return JSON.stringify(canonical(item.arguments));
}

type ReplayItem = Extract<Response["output"][number],
  { type: "message" | "reasoning" | "function_call" | "tool_search_call" | "web_search_call" }>;

function isReplayItem(value: unknown): value is ReplayItem {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  if (item.type === 'web_search_call') {
    const action = item.action as { type?: unknown } | undefined;
    return typeof item.id === 'string' && !!item.id && (item.status === 'completed' || item.status === 'failed') &&
      ['search', 'open_page', 'find_in_page'].includes(String(action?.type));
  }
  if (item.type === "tool_search_call") return isClientToolSearchCall(item);
  if (item.type === "reasoning") {
    return typeof item.id === "string" && Array.isArray(item.summary);
  }
  if (item.type === "function_call") {
    return typeof item.call_id === "string" && typeof item.name === "string" &&
      typeof item.arguments === "string";
  }
  return item.type === "message" && item.role === "assistant" &&
    Array.isArray(item.content) && item.content.every((part: unknown) => {
      if (!part || typeof part !== "object") return false;
      const content = part as Record<string, unknown>;
      return (content.type === "output_text" && typeof content.text === "string") ||
        (content.type === "refusal" && typeof content.refusal === "string");
    });
}
