import OpenAI from "openai";
import { wellFormedJson } from './wellFormedJson.js';
import { createHash } from "node:crypto";
import type {
  Response,
  ResponseCreateParamsStreaming,
  ResponseInputItem,
  ResponseStreamEvent,
} from "openai/resources/responses/responses";
import type { InputTokenCountParams } from "openai/resources/responses/input-tokens";

import {
  BUSH_MODEL_EVENT_PROTOCOL,
  DEFAULT_MAX_OUTPUT_TOKENS,
  modelRequestHeaders,
  modelApiBaseURL,
  type ModelEvent,
  type ModelMessage,
  type ModelRequest,
  type ProviderCompatibilityDiagnostic,
} from "@cardbush/bush-protocol";
import type {
  ModelInputTokenCount,
  ModelProvider,
  ModelStreamOptions,
} from "@cardbush/bush-runtime";
import { isToolCallValidationFailure, modelReplayMatches, ModelRequestAttempts, providerToolCallId } from "@cardbush/bush-runtime";
import { providerFailureEvent, providerErrorPayload, ProviderToolCallError } from "./providerFailure.js";
import type { ModelProviderConfig } from './providerConfig.js';
import { siwcFailure, siwcFetch, siwcResponsesParams } from './siwc.js';
import { SIWC } from '@cardbush/bush-protocol';
import { namedMessageContent, resolveLocalImageInputs } from './modelInputs.js';
import { assertRequestBodyBudget, DEFAULT_REQUEST_BODY_MAX_BYTES, requestBodyBudget } from "./requestBodyBudget.js";
import { canProjectResponsesReasoningText, historicalCompatibilityMode, historicalStoredImageRecovery, historicalWebSearchRejection, isClientToolSearchCall, portableResponsesReplay, replayResponsesOutput, responsesReplayData, type ResponsesToolSearchMode, type StoredImageRecovery } from "./responsesReplay.js";
import { ResponseToolCalls } from "./responsesToolCalls.js";
import { HostedWebSearch, WEB_SEARCH_CAPABILITY } from './responsesWebSearch.js';
import { ResponseText, ResponseTextError } from "./responsesText.js";
import { ResponseOutputIndex, ResponseOutputIdentityError } from "./responsesOutputIndex.js";
import { readOnlyDeclarations, rejectedToolChoice } from "./readOnlyTools.js";
import { isOpenAIEndpoint } from "./toolSchemas.js";
import { discoveryInputProjection, hasMcpDiscovery, historicalToolSearchMode, responseTools, TOOL_SEARCH_CAPABILITY } from "./responsesToolSearch.js";
import { compatibleToolImageProjection, responsesCompatibilityRejection, webSearchRejected, RESPONSES_COMPATIBILITY_CAPABILITY } from "./responsesCompatibility.js";
import { imageContinuationScope, responseImageBlock, responsesContinuationMissing, responsesStoredImageRejected, storedInlineImageDigests } from "./responsesContinuation.js";
import { providerToolAliases, providerToolName } from "./toolNames.js";
import { uniqueToolDeclarations } from "./responsesToolDeclarations.js";
import { responsesInputFingerprint } from "./responsesInputFingerprint.js";
import { cacheEndpoint, sessionPromptCacheKey } from './promptCache.js';
import {
  InMemoryProviderCapabilityStore,
  modelProviderCapabilityScope,
  type ProviderCapabilityStatus,
  type ProviderCapabilityStore,
} from "./providerCapabilities.js";

export interface ResponseCreateProjectionOptions {
  readOnlyTools?: ModelStreamOptions['readOnlyTools'];
  chatGpt?: boolean;
  baseURL?: string;
  disableProviderState?: boolean;
  toolSearchMode?: ResponsesToolSearchMode;
  compatibilityMode?: boolean;
  disableWebSearch?: boolean;
}

interface ResponsesProjection {
  request: ModelRequest;
  params: ResponseCreateParamsStreaming;
  readOnlyTools?: ModelStreamOptions['readOnlyTools'];
  usesProviderState: boolean;
  toolSearchMode: ResponsesToolSearchMode;
  compatibilityMode: boolean;
  disableWebSearch: boolean;
}

const INPUT_TOKEN_COUNT_CAPABILITY = "input_token_count";
// Providers in the same registry share capability observations. Keep only the
// in-flight identity here, never a prompt, token count, or caller's abort signal.
const counterProbes = new WeakMap<ProviderCapabilityStore, Set<string>>();
const OPENAI_API_ORIGIN = new URL(modelApiBaseURL("openai_responses")).origin;

export interface ResponseNormalizationState {
  requestId: string;
  sequence: number;
  started: boolean;
  terminal?: boolean;
  toolSearchMode?: ResponsesToolSearchMode;
  compatibilityMode?: boolean;
  storedImageRecovery?: StoredImageRecovery;
  toolAliases?: Map<string, string>;
  toolCalls?: ResponseToolCalls;
  text?: ResponseText;
  outputIndex?: ResponseOutputIndex;
  hostedSearch?: HostedWebSearch;
  disableWebSearch?: boolean;
}

type EventBaseKeys = "protocol" | "requestId" | "sequence" | "createdAt";
type ModelEventPayload = ModelEvent extends infer Event
  ? Event extends ModelEvent
    ? Omit<Event, EventBaseKeys>
    : never
  : never;

export function normalizeResponseStreamEvent(
  event: ResponseStreamEvent,
  state: ResponseNormalizationState,
): ModelEvent[] {
  if (state.terminal) return [];
  const events: ModelEvent[] = [];
  const createdAt = responseEventTimestamp(event);
  const append = (payload: ModelEventPayload): void => {
    events.push({ protocol: BUSH_MODEL_EVENT_PROTOCOL, requestId: state.requestId,
      sequence: state.sequence++, createdAt, ...payload } as ModelEvent);
  };
  const response = responseFromEvent(event);
  if (!state.started) {
    state.started = true;
    append({ kind: "response_started", providerResponseId: response ? responseContinuationId(response) : undefined });
  }
  const outputIndex = state.outputIndex ??= new ResponseOutputIndex();
  const toolCalls = state.toolCalls ??= new ResponseToolCalls(outputIndex);
  const text = state.text ??= new ResponseText(outputIndex);
  try {
    (state.hostedSearch ??= new HostedWebSearch(outputIndex)).observe(event, append);
    switch (event.type) {
      case 'response.output_text.annotation.added':
        outputIndex.observe(event.output_index, event.item_id, 'message');
        text.annotation(event.output_index, event.content_index, event.annotation_index, event.annotation);
        break;
      case "response.output_text.delta":
      case "response.output_text.done":
      case "response.refusal.delta":
      case "response.refusal.done":
      case "response.reasoning_text.delta":
      case "response.reasoning_text.done":
      case "response.reasoning_summary_text.delta":
      case "response.reasoning_summary_text.done":
        text.event(event, append);
        break;
      case "response.output_item.added":
      case "response.output_item.done":
        toolCalls.item({ ...event.item }, event.output_index, event.type === "response.output_item.done", state.toolSearchMode, state.toolAliases, append);
        text.item(event.item, event.output_index, event.type === "response.output_item.done", append);
        break;
      case "response.function_call_arguments.delta":
      case "response.function_call_arguments.done":
        toolCalls.arguments(event, state.toolAliases, append);
        break;
      case "response.completed":
      case "response.incomplete": {
        const truncated = event.type === 'response.incomplete' && incompleteFinishReason(event.response) === 'length';
        let completedToolCallIndices: number[] | undefined;
        if (event.type === "response.completed") {
          const indices = toolCalls.snapshotIndices(event.response.output.map(item => ({ ...item })));
          for (const [position, item] of event.response.output.entries()) {
            toolCalls.item({ ...item }, indices[position]!, true, state.toolSearchMode, state.toolAliases, append);
            text.item(item, position, true, append, true);
          }
          toolCalls.finish();
        } else {
          if (truncated) completedToolCallIndices = toolCalls.truncatedSnapshot(
            event.response.output.map(item => ({ ...item })), state.toolSearchMode, state.toolAliases, append,
          );
          for (const [position, item] of event.response.output.entries()) text.item(item, position, true, append, true);
        }
        appendResponseUsage(event.response, append);
        const citations = text.citations();
        append({ kind: "response_completed",
          ...(citations.length ? { webCitations: citations } : {}),
          finishReason: event.type === "response.incomplete" ? incompleteFinishReason(event.response)
            : toolCalls.hasCalls ? "tool_calls" : responseFinishReason(event.response),
          ...(completedToolCallIndices ? { completedToolCallIndices } : {}),
          // Keep projection mode pinned, but never replay an incomplete item or
          // bind its original batch to the accepted subset of calls.
          providerReplay: responsesReplayData(truncated ? { ...event.response, output: [] } : event.response,
            state.toolSearchMode, state.compatibilityMode, !truncated && text.hasReasoning, state.storedImageRecovery, state.disableWebSearch) });
        state.terminal = true;
        break;
      }
      case "response.failed":
        append(responseFailurePayload(event.response));
        state.terminal = true;
        break;
      case "error":
        append(providerErrorPayload(event));
        state.terminal = true;
        break;
    }
  } catch (error) {
    if (!(error instanceof ProviderToolCallError) && !(error instanceof ResponseTextError) && !(error instanceof ResponseOutputIdentityError)) throw error;
    append({ kind: "response_failed", code: error.code, message: error.message, retryable: false });
    state.terminal = true;
  }
  return events;
}

function responseEventTimestamp(event: ResponseStreamEvent): string {
  const response = responseFromEvent(event);
  return response && Number.isFinite(response.created_at)
    ? new Date(response.created_at * 1000).toISOString()
    : new Date().toISOString();
}

function responseFromEvent(event: ResponseStreamEvent): Response | undefined {
  return "response" in event && event.response && typeof event.response === "object"
    ? event.response
    : undefined;
}

function responseContinuationId(response: Response): string | undefined {
  return responseStore(response) === true ? response.id : undefined;
}

function responseStore(response: Response): boolean | undefined {
  return (response as Response & { store?: boolean }).store;
}

function appendResponseUsage(
  response: Response,
  append: (event: ModelEventPayload) => void,
): void {
  if (!response.usage) return;
  const details = response.usage.input_tokens_details as { cache_write_tokens?: unknown } | undefined;
  const write = details?.cache_write_tokens;
  append({
    kind: "usage",
    inputTokens: response.usage.input_tokens,
    outputTokens: response.usage.output_tokens,
    cachedInputTokens: response.usage.input_tokens_details?.cached_tokens,
    ...(typeof write === 'number' && Number.isSafeInteger(write) && write >= 0 && { cacheWriteTokens: write }),
    ...(typeof response.service_tier === 'string' && response.service_tier.length <= 64 && { serviceTier: response.service_tier }),
  });
}

function responseFinishReason(response: Response): string {
  return response.output.some((item) => item.type === "function_call" || isClientToolSearchCall(item))
    ? "tool_calls"
    : "stop";
}

function incompleteFinishReason(response: Response): string {
  const reason = response.incomplete_details?.reason ?? "incomplete";
  return reason === "max_output_tokens" ? "length" : reason;
}

function responseFailurePayload(response: Response): ModelEventPayload {
  return providerErrorPayload(response.error, { code: 'provider_response_failed', providerRequestId: response.id });
}

function allowSearchHistory(request: ModelRequest) {
  return request.requestCapabilities?.webSearch === true ||
    (!request.tools.length && request.metadata?.replayWebSearch === true && request.requestCapabilities?.webSearch !== false);
}

export function toResponsesCreateParams(
  request: ModelRequest,
  options: ResponseCreateProjectionOptions = {},
): ResponseCreateParamsStreaming {
  const compatibilityMode = options.compatibilityMode ?? historicalCompatibilityMode(request);
  // A read-only round can replay an earlier hosted result without advertising
  // a hosted tool. Keep explicit opt-outs and compatibility fallbacks intact.
  const replayWebSearch = allowSearchHistory(request) && !options.chatGpt && !compatibilityMode &&
    !options.disableWebSearch && !historicalWebSearchRejection(request) &&
    !request.tools.some(tool => tool.name === 'web_search') && !['none', 'web_restricted'].includes(String(request.metadata?.toolExecutionPolicy));
  const providerState = options.chatGpt || options.disableProviderState || compatibilityMode
    ? undefined
    : request.providerState;
  const toolSearchMode = options.chatGpt || compatibilityMode ? "function" : options.toolSearchMode ?? historicalToolSearchMode(request) ?? "function";
  const inputMessageOffset = providerState?.previousResponseId
    ? providerState.inputMessageOffset!
    : 0;
  if (inputMessageOffset > request.messages.length) {
    throw new Error(
      `Provider continuation offset ${inputMessageOffset} exceeds ${request.messages.length} messages.`,
    );
  }
  const projectDiscovery = discoveryInputProjection(request, toolSearchMode);
  const projectImages = compatibilityMode ? compatibleToolImageProjection() : (items: ResponseInputItem[]) => items;
  const allowSynthesizedReasoning = !options.chatGpt &&
    (URL.parse(options.baseURL ?? OPENAI_API_ORIGIN)?.origin ?? OPENAI_API_ORIGIN) !== OPENAI_API_ORIGIN;
  const retained = !options.chatGpt && !compatibilityMode && readOnlyDeclarations(request, options, options.baseURL);
  // With Ark Responses, tool_choice=none drops the entire function prefix
  // from the model input. A stateless request with only client functions can
  // keep its exact prefix. Never inherit hosted tools from a stored response.
  const clientOnly = retained && cacheEndpoint(options.baseURL) === 'ark' && !request.providerState;
  const tools = responseTools(retained ? { ...request, tools: retained } : request,
    retained ? 'function' : toolSearchMode, !options.chatGpt && !compatibilityMode && isOpenAIEndpoint(options.baseURL));
  if (replayWebSearch && request.tools.length && request.requestCapabilities?.webSearch === true) tools?.push({ type: 'web_search' });
  const projected = uniqueToolDeclarations(request.messages.map((message, messageIndex) => ({
    messageIndex,
    items: projectImages(projectDiscovery(messageIndex,
      toResponseInputItems(message, messageIndex, request, toolSearchMode, allowSynthesizedReasoning, replayWebSearch))),
  })), tools, inputMessageOffset);
  const anchor = inputMessageOffset && !projected.replayFromStart ? request.messages[inputMessageOffset - 1] : undefined;
  // For a stored response the provider already owns the original call IDs.
  // Translate only the receipts for that anchor, never a full local replay.
  const input = anchor?.role === 'assistant' && anchor.providerReplay?.toolCallIds && modelReplayMatches(anchor, request)
    ? projected.input.map(item => (item.type === 'function_call_output' || item.type === 'tool_search_output') && item.call_id
      ? { ...item, call_id: providerToolCallId(anchor.providerReplay, item.call_id) } : item)
    : projected.input;
  const cacheKey = options.chatGpt ? undefined : sessionPromptCacheKey(request, options.baseURL);
  const params = {
    model: request.model,
    ...(cacheKey ? { prompt_cache_key: cacheKey } : {}),
    input,
    tools: projected.tools,
    ...(retained && !clientOnly && { tool_choice: 'none' as const }),
    max_output_tokens: request.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
    temperature: request.temperature,
    top_p: request.topP,
    reasoning: request.reasoningEffort
      ? { effort: request.reasoningEffort }
      : undefined,
    ...(providerState?.previousResponseId && !projected.replayFromStart
      ? { previous_response_id: providerState.previousResponseId }
      : {}),
    store: Boolean(providerState),
    stream: true,
  } as ResponseCreateParamsStreaming;
  return wellFormedJson(options.chatGpt ? siwcResponsesParams(params) : params);
}

export function toResponsesInputTokenCountParams(
  params: ResponseCreateParamsStreaming,
): InputTokenCountParams {
  return {
    model: params.model,
    input: params.input,
    tools: params.tools,
    ...(params.tool_choice === 'none' && { tool_choice: 'none' as const }),
    reasoning: params.reasoning,
    ...(params.previous_response_id
      ? { previous_response_id: params.previous_response_id }
      : {}),
  };
}

function toResponseInputItems(
  message: ModelMessage,
  messageIndex: number,
  request: ModelRequest,
  mode: ResponsesToolSearchMode,
  allowSynthesizedReasoning: boolean,
  webSearch: boolean,
): ResponseInputItem[] {
  if (message.role === "tool") {
    return [{
      type: "function_call_output",
      call_id: message.toolCallId,
      output: message.images?.length ? [
        { type: "input_text", text: message.content },
        ...message.images.map(responseImageBlock),
      ] : message.content,
    }];
  }
  if (message.role === "assistant") {
    const replay = replayResponsesOutput(message, request);
    if (replay) {
      const items = webSearch ? replay : replay.filter(item => item.type !== 'web_search_call');
      return mode === "function" ? portableResponsesReplay(items) : items;
    }
    const items: ResponseInputItem[] = [];
    // Native OpenAI replays provider items. Compatible endpoints can rebuild
    // a missing reasoning item only from text bound to this model and connection.
    if (allowSynthesizedReasoning && message.reasoningContent && canProjectResponsesReasoningText(message, request)) {
      items.push({
        type: "reasoning",
        id: reasoningItemId(message, messageIndex),
        summary: [],
        content: [{ type: "reasoning_text", text: message.reasoningContent }],
      });
    }
    if (message.content) {
      items.push({ type: "message", role: "assistant", content: message.content });
    }
    items.push(...message.toolCalls.map((call): ResponseInputItem => mode === "native" && call.name === "mcp_search" ? {
      type: "tool_search_call", call_id: call.id, execution: "client", status: "completed",
      arguments: JSON.parse(call.argumentsText),
    } : ({
      type: "function_call" as const,
      call_id: call.id,
      name: providerToolName(call.name),
      arguments: call.argumentsText,
    })));
    return items;
  }
  const content = namedMessageContent(message.name, message.content);
  if (message.role === "user" && message.images?.length) {
    return [{
      type: "message",
      role: "user",
      content: [
        { type: "input_text", text: content },
        ...message.images.map(responseImageBlock),
      ],
    }];
  }
  return [{
    type: "message",
    role: message.role,
    content,
  }];
}

function reasoningItemId(message: Extract<ModelMessage, { role: "assistant" }>, index: number) {
  const identity = JSON.stringify([
    index,
    message.content,
    message.reasoningContent,
    message.toolCalls.map((call) => call.id),
  ]);
  return `rs_${createHash("sha256").update(identity).digest("hex").slice(0, 24)}`;
}

export class OpenAIResponsesProvider implements ModelProvider {
  readonly #config: ModelProviderConfig;
  readonly #client: OpenAI;
  readonly #capabilityStore: ProviderCapabilityStore;
  readonly #capabilityScope: string;
  readonly #maxRequestBodyBytes: number;
  readonly #diagnosticSecrets: string[];

  constructor(config: ModelProviderConfig) {
    this.#config = config;
    this.#maxRequestBodyBytes = config.maxRequestBodyBytes ?? DEFAULT_REQUEST_BODY_MAX_BYTES;
    if (!Number.isSafeInteger(this.#maxRequestBodyBytes) || this.#maxRequestBodyBytes <= 0) {
      throw new Error("maxRequestBodyBytes must be a positive safe integer.");
    }
    this.#client = new OpenAI({
      apiKey: config.chatGpt ? 'siwc-host-managed' : config.apiKey,
      baseURL: config.chatGpt ? SIWC.resource : modelApiBaseURL('openai_responses', config.baseURL),
      fetch: config.chatGpt ? siwcFetch(config.chatGpt.accountId, config.chatGpt.access, config.fetch, config.chatGpt.signal)
        : (input, init) => (config.fetch ?? globalThis.fetch)(input, { ...init, redirect: 'error' }),
      timeout: config.timeoutMs,
      maxRetries: 0,
    });
    this.#capabilityStore = config.capabilityStore ?? new InMemoryProviderCapabilityStore();
    this.#capabilityScope = config.capabilityScope ?? modelProviderCapabilityScope(config);
    this.#diagnosticSecrets = [config.apiKey, ...Object.values(config.defaultHeaders ?? {})].filter(Boolean);
  }

  async estimateInputTokens(request: ModelRequest, options: ModelStreamOptions = {}): Promise<number> {
    options.signal?.throwIfAborted();
    const projection = await this.#project(request, options);
    options.signal?.throwIfAborted();
    const full = toResponsesCreateParams(projection.request, { disableProviderState: true,
      readOnlyTools: projection.readOnlyTools, chatGpt: Boolean(this.#config.chatGpt), baseURL: this.#client.baseURL,
      toolSearchMode: projection.toolSearchMode, compatibilityMode: projection.compatibilityMode, disableWebSearch: projection.disableWebSearch });
    const fingerprint = responsesInputFingerprint(full, full, request.providerBinding);
    options.onInputProjection?.(fingerprint);
    const budget = requestBodyBudget(projection.params, this.#maxRequestBodyBytes);
    options.onRequestBodyBudget?.(budget);
    return fingerprint.tokenEstimate!.tokens;
  }

  async countInputTokens(
    request: ModelRequest,
    options: ModelStreamOptions = {},
  ): Promise<ModelInputTokenCount | undefined> {
    options.signal?.throwIfAborted();
    if (this.#config.chatGpt) return undefined;
    const status = this.#readCapability(request.model, INPUT_TOKEN_COUNT_CAPABILITY);
    if (status === "unsupported") return undefined;
    if (status === "supported") return this.#countRequest(request, options);

    // A cold probe is optional. Concurrent turns can immediately use their own
    // local estimate instead of waiting for another session's network request.
    const probes = counterProbes.get(this.#capabilityStore) ?? new Set<string>();
    const key = JSON.stringify([this.#capabilityScope, request.model]);
    if (probes.has(key)) return undefined;
    counterProbes.set(this.#capabilityStore, probes);
    probes.add(key);
    try {
      return await this.#countRequest(request, options);
    } finally {
      probes.delete(key);
    }
  }

  async #countRequest(request: ModelRequest, options: ModelStreamOptions): Promise<ModelInputTokenCount | undefined> {
    const projection = await this.#project(request, options);
    options.signal?.throwIfAborted();
    const budget = requestBodyBudget(projection.params, this.#maxRequestBodyBytes);
    options.onRequestBodyBudget?.(budget);
    // Do not send an oversized body to the counting endpoint either. Runtime
    // can use the local estimate and the independent byte budget to compact.
    if (budget.bytes > budget.maxBytes) return undefined;
    try {
      const result = await this.#client.responses.inputTokens.count(
        toResponsesInputTokenCountParams(projection.params), { signal: options.signal,
          headers: modelRequestHeaders(this.#config.baseURL, this.#config.defaultHeaders, request.sessionId) });
      if (!Number.isSafeInteger(result.input_tokens) || result.input_tokens < 0) {
        throw new Error("The provider returned an invalid input token count.");
      }
      this.#observeCapability(
        request.model,
        INPUT_TOKEN_COUNT_CAPABILITY,
        "supported",
        "provider_count_succeeded",
      );
      return {
        inputTokens: result.input_tokens,
        source: "provider",
      };
    } catch (error) {
      if (options.signal?.aborted || error instanceof OpenAI.APIUserAbortError) throw error;
      const failure = providerFailureEvent(request.requestId, 0, error, false);
      // The counting route has its own capability. Its absence says nothing
      // about generation, native tools, images or response continuation.
      if ([404, 405, 501].includes(failure.status ?? 0)) {
        this.#observeCapability(request.model, INPUT_TOKEN_COUNT_CAPABILITY, "unsupported", `input_token_count_http_${failure.status}`);
      }
      this.#compatibilityDiagnostic(request, options, "input_token_count", "local_estimate", failure);
      return undefined;
    }
  }

  async *stream(
    request: ModelRequest,
    options: ModelStreamOptions = {},
  ): AsyncIterable<ModelEvent> {
    const attempts = options.attempts ?? new ModelRequestAttempts();
    options = { ...options, attempts };
    try {
      const restartingImageContinuation = attempts.hasRecovery('restart_image_continuation');
      let projection = await this.#project(request, options, attempts.hasRecovery('negotiate_capability'),
        restartingImageContinuation || attempts.hasRecovery('restart_continuation'));
      let storedImageRecovery = restartingImageContinuation ? this.#storedImageRecovery(projection.request) : undefined;
      // The shared round budget bounds replays even across outer transport retries.
      // Buffer only response_started: a header/created event is not usable output.
      for (;;) {
        options.signal?.throwIfAborted();
        const { params, request: resolvedRequest } = projection;
        const budget = requestBodyBudget(params, this.#maxRequestBodyBytes);
        options.onRequestBodyBudget?.(budget);
        assertRequestBodyBudget(budget);
        if (options.onInputProjection) {
          const full = toResponsesCreateParams(resolvedRequest, { disableProviderState: true,
            readOnlyTools: projection.readOnlyTools, chatGpt: Boolean(this.#config.chatGpt), baseURL: this.#client.baseURL,
            toolSearchMode: projection.toolSearchMode, compatibilityMode: projection.compatibilityMode, disableWebSearch: projection.disableWebSearch });
          options.onInputProjection(responsesInputFingerprint(full, params, request.providerBinding));
        }
        const state: ResponseNormalizationState = {
          requestId: request.requestId, sequence: 0, started: false,
          ...(hasMcpDiscovery(resolvedRequest) ? { toolSearchMode: projection.toolSearchMode } : {}),
          compatibilityMode: projection.compatibilityMode,
          disableWebSearch: projection.disableWebSearch,
          storedImageRecovery,
          toolAliases: providerToolAliases(resolvedRequest),
        };
        let pendingStart: ModelEvent | undefined;
        let outputExposed = false;
        const offeredWebSearch = params.tools?.some(tool => tool.type === 'web_search');
        try {
          attempts.dispatch();
          const stream = await this.#client.responses.create(params, { signal: options.signal,
            headers: modelRequestHeaders(this.#config.baseURL, this.#config.defaultHeaders, request.sessionId) });
          for await (const providerEvent of stream) {
            options.signal?.throwIfAborted();
            const response = responseFromEvent(providerEvent);
            if (offeredWebSearch &&
                ((providerEvent.type === 'response.output_item.done' && providerEvent.item.type === 'web_search_call') ||
                 response?.output?.some(item => item.type === 'web_search_call')) &&
                this.#readCapability(resolvedRequest.model, WEB_SEARCH_CAPABILITY) !== 'supported') {
              this.#observeCapability(resolvedRequest.model, WEB_SEARCH_CAPABILITY, 'supported', 'hosted_web_search_observed');
            }
            if (projection.toolSearchMode === "native" &&
                (response?.tools?.some(tool => tool.type === "tool_search" && tool.execution === "client") ||
                 (providerEvent.type === "response.output_item.done" && isClientToolSearchCall(providerEvent.item)))) {
              this.#observeCapability(resolvedRequest.model, TOOL_SEARCH_CAPABILITY, "supported", "client_tool_search_observed");
            }
            if (projection.usesProviderState && providerEvent.type === "response.created") {
              const stored = responseStore(providerEvent.response) === true;
              this.#observeCapability(resolvedRequest.model, "response_continuation",
                stored ? "supported" : "unsupported", stored ? "response_stored" : "response_not_stored");
            }
            for (const event of normalizeResponseStreamEvent(providerEvent, state)) {
              options.signal?.throwIfAborted();
              if (event.kind === "response_started") { pendingStart = event; continue; }
              if (event.kind === "response_failed") {
                const error = providerEvent.type === 'error' ? providerEvent : response?.error;
                const param = error && 'param' in error ? error.param : undefined;
                throw new ResponseAttemptFailure(event, typeof param === 'string' ? param : undefined);
              }
              if (pendingStart) { yield pendingStart; pendingStart = undefined; }
              options.signal?.throwIfAborted();
              outputExposed = true;
              if (event.kind === "response_completed" && attempts.snapshot().recoveryAttempts > 0) {
                this.#compatibilityDiagnostic(request, options, "generation", "recovered");
              }
              yield event;
              // Ignore a late socket error after an authoritative completion.
              if (event.kind === "response_completed") return;
            }
          }
          throw new ResponseAttemptFailure({
            protocol: BUSH_MODEL_EVENT_PROTOCOL, requestId: request.requestId,
            sequence: state.sequence++, createdAt: new Date().toISOString(), kind: "response_failed",
            code: "provider_stream_incomplete", message: "The Responses API stream ended without a terminal event.", retryable: true,
          });
        } catch (error) {
          if (options.signal?.aborted || error instanceof OpenAI.APIUserAbortError) {
            yield providerFailureEvent(request.requestId, state.sequence++, error, true);
            return;
          }
          if (this.#config.chatGpt?.signal?.aborted) {
            yield { protocol: BUSH_MODEL_EVENT_PROTOCOL, requestId: request.requestId, sequence: state.sequence++, createdAt: new Date().toISOString(),
              kind: 'response_failed', code: 'chatgpt_account_changed', message: 'This ChatGPT account was signed out or authorized again. Start a new turn after signing in.', retryable: false };
            return;
          }
          const failure = error instanceof ResponseAttemptFailure ? error.failure
            : providerFailureEvent(request.requestId, state.sequence++, error, false);
          // SIWC has a known protocol: entitlement/auth/transport errors must not
          // rewrite the cache prefix or retry as a different API protocol.
          if (this.#config.chatGpt) { yield siwcFailure(failure); return; }
          // A transient outage is not evidence that this endpoint rejects the
          // protocol. Let Runtime retry the frozen request without persisting
          // a compatibility downgrade for this model and other conversations.
          if (failure.retryable) { yield failure; return; }
          const parameter = error instanceof OpenAI.APIError ? error.param :
            error instanceof ResponseAttemptFailure ? error.parameter : undefined;
          if (params.tool_choice === 'none' && rejectedToolChoice(failure, parameter)) {
            const retry = attempts.recover('omit_read_only_tools', { outputExposed, signal: options.signal });
            this.#compatibilityDiagnostic(request, options, 'generation', retry ? 'retry' : 'failed', failure);
            if (!retry) { yield failure; return; }
            projection = await this.#project(resolvedRequest, options);
            continue;
          }
          const missingContinuation = responsesContinuationMissing(failure, params, parameter);
          const rejectedStoredImage = !missingContinuation && !outputExposed && error instanceof OpenAI.APIError &&
            responsesStoredImageRejected(failure, params, parameter) ? this.#storedImageRecovery(resolvedRequest) : undefined;
          if (missingContinuation || rejectedStoredImage) {
            const retry = attempts.recover(rejectedStoredImage ? 'restart_image_continuation' : 'restart_continuation',
              { outputExposed, signal: options.signal });
            this.#compatibilityDiagnostic(request, options, "generation", retry ? "retry" : "failed", failure);
            if (!retry) { yield failure; return; }
            // Replay the already resolved local transcript, including completed
            // tool results, with the same schemas and cache routing. A positive
            // replay result carries the image evidence in its response sidecar.
            storedImageRecovery = rejectedStoredImage;
            projection = await this.#project(resolvedRequest, options, false, true);
            continue;
          }
          if (webSearchRejected(failure, params, parameter)) {
            const retry = attempts.recover('negotiate_web_search', { outputExposed, signal: options.signal });
            this.#observeCapability(request.model, WEB_SEARCH_CAPABILITY, 'unsupported', 'hosted_web_search_rejected');
            this.#compatibilityDiagnostic(request, options, 'generation', retry ? 'retry' : 'next_request', failure);
            if (!retry) { yield failure; return; }
            projection = await this.#project(resolvedRequest, options);
            continue;
          }
          if (isToolCallValidationFailure(failure)) {
            // Runtime repairs the call by appending guidance. An invalid call
            // is not evidence to switch schemas and invalidate the cache prefix.
            this.#compatibilityDiagnostic(request, options, "generation", "failed", failure);
            yield failure;
            return;
          }
          if (!responsesCompatibilityRejection(failure, params, parameter)) {
            this.#compatibilityDiagnostic(request, options, "generation", "failed", failure);
            yield failure;
            return;
          }
          const retry = !projection.compatibilityMode && attempts.recover('negotiate_capability', { outputExposed, signal: options.signal });
          this.#enableCompatibility(request);
          this.#compatibilityDiagnostic(request, options, "generation",
            retry ? "retry" : projection.compatibilityMode ? "failed" : "next_request", failure);
          if (!retry) { yield failure; return; }
          projection = await this.#project(request, options, true);
        }
      }
    } catch (error) {
      // Local projection/size errors and cancellation are not provider capability evidence.
      yield providerFailureEvent(request.requestId, 0, error, options.signal?.aborted === true);
    }
  }

  #compatibilityMode(request: ModelRequest): boolean {
    return historicalCompatibilityMode(request) ||
      this.#readCapability(request.model, RESPONSES_COMPATIBILITY_CAPABILITY) === "supported";
  }

  #enableCompatibility(request: ModelRequest): void {
    if (this.#readCapability(request.model, RESPONSES_COMPATIBILITY_CAPABILITY) !== "supported") {
      this.#observeCapability(request.model, RESPONSES_COMPATIBILITY_CAPABILITY, "supported", "generation_protocol_rejected");
    }
  }

  #compatibilityDiagnostic(request: ModelRequest, options: ModelStreamOptions,
    source: ProviderCompatibilityDiagnostic["source"], action: ProviderCompatibilityDiagnostic["action"],
    failure?: Extract<ModelEvent, { kind: "response_failed" }>): void {
    const diagnostic: ProviderCompatibilityDiagnostic = { model: request.model, source, action,
      ...options.attempts?.snapshot(),
      ...(failure ? { error: { code: failure.code,
        message: this.#diagnosticSecrets.reduce((text, secret) => text.split(secret).join("[redacted]"), failure.message),
        status: failure.status, providerRequestId: failure.providerRequestId, diagnostics: failure.diagnostics } } : {}) };
    options.onCompatibilityDiagnostic?.(diagnostic);
    console.warn("[bush-provider-openai]", JSON.stringify({ type: "provider_compatibility",
      sessionId: request.sessionId, turnId: request.turnId, requestId: request.requestId, ...diagnostic }));
  }

  async #project(request: ModelRequest, options: ModelStreamOptions, forceCompatibility = false, restartContinuation = false): Promise<ResponsesProjection> {
    const resolvedRequest = await resolveLocalImageInputs(request, options);
    const compatibilityMode = forceCompatibility || this.#compatibilityMode(resolvedRequest);
    const restart = resolvedRequest.providerState?.previousResponseId && (restartContinuation ||
      !compatibilityMode && historicalStoredImageRecovery(resolvedRequest, imageContinuationScope(resolvedRequest, this.#capabilityScope)));
    const wireRequest: ModelRequest = restart ? { ...resolvedRequest, providerState: { strategy: 'response_chain' } } : resolvedRequest;
    const continuation = this.#readCapability(
      resolvedRequest.model,
      "response_continuation",
    );
    const hasPreviousResponse = Boolean(
      wireRequest.providerState?.previousResponseId,
    );
    const usesProviderState = Boolean(
      !this.#config.chatGpt && !compatibilityMode && resolvedRequest.providerState &&
      (!hasPreviousResponse || continuation === "supported"),
    );
    const toolSearchMode = this.#config.chatGpt || compatibilityMode ? "function" : (hasMcpDiscovery(resolvedRequest)
      ? historicalToolSearchMode(resolvedRequest) ??
        (this.#readCapability(resolvedRequest.model, TOOL_SEARCH_CAPABILITY) === "unsupported" ? "function" : "native")
      : "function");
    const disableWebSearch = allowSearchHistory(resolvedRequest) &&
      (options.attempts?.hasRecovery('negotiate_web_search') === true ||
       this.#readCapability(resolvedRequest.model, WEB_SEARCH_CAPABILITY) === 'unsupported');
    const projectionOptions: ResponseCreateProjectionOptions = {
      readOnlyTools: options.attempts?.hasRecovery('omit_read_only_tools') ? undefined : options.readOnlyTools,
      chatGpt: Boolean(this.#config.chatGpt), baseURL: this.#client.baseURL,
      disableProviderState: !usesProviderState, disableWebSearch, toolSearchMode, compatibilityMode,
    };
    let params = toResponsesCreateParams(wireRequest, projectionOptions);
    if (projectionOptions.readOnlyTools && params.tools?.length) {
      const budget = requestBodyBudget(params, this.#maxRequestBodyBytes);
      if (budget.bytes > budget.maxBytes) {
        projectionOptions.readOnlyTools = undefined;
        params = toResponsesCreateParams(wireRequest, projectionOptions);
      }
    }
    return {
      request: resolvedRequest,
      disableWebSearch,
      params, readOnlyTools: projectionOptions.readOnlyTools,
      usesProviderState,
      toolSearchMode,
      compatibilityMode,
    };
  }

  #storedImageRecovery(request: ModelRequest): StoredImageRecovery | undefined {
    const digests = storedInlineImageDigests(request);
    return digests.length ? { scope: imageContinuationScope(request, this.#capabilityScope), digests } : undefined;
  }

  #readCapability(model: string, capability: string): ProviderCapabilityStatus {
    return this.#capabilityStore.read({
      scope: this.#capabilityScope,
      model,
      capability,
    }).status;
  }

  #observeCapability(
    model: string,
    capability: string,
    status: "supported" | "unsupported",
    reason: string,
  ): void {
    const identity = { scope: this.#capabilityScope, model, capability };
    const previous = this.#capabilityStore.read(identity);
    if (previous.status === status && previous.reason === reason) return;
    this.#capabilityStore.observe(identity, { status, reason });
    console.warn("[bush-provider-openai]", JSON.stringify({
      type: "provider_capability_observed",
      capability,
      status,
      reason,
    }));
  }
}

class ResponseAttemptFailure extends Error {
  constructor(readonly failure: Extract<ModelEvent, { kind: "response_failed" }>, readonly parameter?: string) {
    super(failure.message);
  }
}
