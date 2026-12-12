import { createHash } from "node:crypto";
import { OpenAIChatCompletionsProvider } from './chatCompletions.js';
import { AnthropicMessagesProvider } from './anthropicMessages.js';

import {
  BUSH_MODEL_EVENT_PROTOCOL,
  BUSH_PROVIDER_BINDING_RESULT_PROTOCOL,
  runtimeProviderBindingConfigSchema,
  runtimeProviderBindingIdentitySchema,
  type ModelEvent,
  type ModelRequest,
  type RuntimeProviderBindingConfig,
  type RuntimeProviderBindingResult,
} from "@cardbush/bush-protocol";
import type {
  ModelInputTokenCount,
  ModelProvider,
  ModelStreamOptions,
} from "@cardbush/bush-runtime";

import { OpenAIResponsesProvider } from "./responses.js";
import type { ModelProviderConfig } from './providerConfig.js';
import type { ChatGptAccess } from './siwc.js';
import {
  InMemoryProviderCapabilityStore,
  modelProviderCapabilityScope,
  type ProviderCapabilityStore,
} from "./providerCapabilities.js";

/** Select only the wire adapter. Execution and continuation stay in the Runtime. */
export function createModelProvider(config: ModelProviderConfig): ModelProvider {
  switch (config.adapter ?? 'openai_responses') {
    case 'openai_chat_completions': return new OpenAIChatCompletionsProvider(config);
    case 'anthropic_messages': return new AnthropicMessagesProvider(config);
    case 'openai_responses': return new OpenAIResponsesProvider(config);
  }
}

export interface ModelProviderRegistryOptions {
  chatGptAccess?: ChatGptAccess;
  fallbackProvider?: ModelProvider;
  createRevision?: (config: RuntimeProviderBindingConfig) => string;
  createProvider?: (config: ModelProviderConfig) => ModelProvider;
  capabilityStore?: ProviderCapabilityStore;
}

/**
 * Resolves an immutable provider binding for each model request.
 *
 * Secrets stay in this process-local registry. Model requests, checkpoints and
 * Runtime events carry only a binding ID and revision. Updating the same
 * binding ID creates a new revision while older revisions remain usable by
 * already-running Turns.
 */
export class ModelProviderRegistry implements ModelProvider {
  readonly #chatGptAccess?: ChatGptAccess;
  readonly #accountLifetimes = new Map<string, AbortController>();
  readonly #providers = new Map<string, ModelProvider>();
  readonly #bindingKeys = new Map<string, Set<string>>();
  readonly #fallbackProvider?: ModelProvider;
  readonly #createRevision: (config: RuntimeProviderBindingConfig) => string;
  readonly #createProvider: (
    config: ModelProviderConfig,
  ) => ModelProvider;
  readonly #capabilityStore: ProviderCapabilityStore;

  constructor(options: ModelProviderRegistryOptions = {}) {
    this.#chatGptAccess = options.chatGptAccess;
    this.#fallbackProvider = options.fallbackProvider;
    this.#createRevision = options.createRevision ?? bindingRevision;
    this.#createProvider =
      options.createProvider ??
      createModelProvider;
    this.#capabilityStore = options.capabilityStore ?? new InMemoryProviderCapabilityStore();
  }

  upsert(input: unknown): RuntimeProviderBindingResult {
    const config = runtimeProviderBindingConfigSchema.parse(input);
    const accountId = config.authentication?.kind === 'chatgpt' ? config.authentication.accountId : undefined;
    if (accountId && !this.#chatGptAccess) throw new Error('This host does not provide ChatGPT account authorization. Use the local desktop or local CLI with desktop authorization, or configure an API-key model on this host.');
    if (accountId && !this.#accountLifetimes.has(accountId)) this.#accountLifetimes.set(accountId, new AbortController());
    const revision = this.#createRevision(config);
    const key = bindingKey(config.bindingId, revision);
    this.#providers.set(
      key,
      this.#createProvider({ ...toProviderConfig(config, this.#capabilityStore), ...(accountId ? {
        chatGpt: { accountId, access: this.#chatGptAccess!, signal: this.#accountLifetimes.get(accountId)!.signal },
      } : {}) }),
    );
    const revisions = this.#bindingKeys.get(config.bindingId) ?? new Set<string>();
    revisions.add(key);
    this.#bindingKeys.set(config.bindingId, revisions);
    return {
      protocol: BUSH_PROVIDER_BINDING_RESULT_PROTOCOL,
      status: "configured",
      binding: { bindingId: config.bindingId, revision },
    };
  }

  remove(input: unknown): RuntimeProviderBindingResult {
    const { bindingId } = runtimeProviderBindingIdentitySchema.parse(input);
    const revisions = this.#bindingKeys.get(bindingId);
    if (!revisions) {
      return {
        protocol: BUSH_PROVIDER_BINDING_RESULT_PROTOCOL,
        status: "not_found",
        bindingId,
      };
    }
    for (const key of revisions) this.#providers.delete(key);
    this.#bindingKeys.delete(bindingId);
    return {
      protocol: BUSH_PROVIDER_BINDING_RESULT_PROTOCOL,
      status: "removed",
      bindingId,
    };
  }

  invalidateChatGptAccount(accountId: string): void {
    this.#accountLifetimes.get(accountId)?.abort();
    this.#accountLifetimes.delete(accountId);
  }

  async estimateInputTokens(request: ModelRequest, options: ModelStreamOptions = {}): Promise<number | undefined> {
    return this.#resolve(request)?.estimateInputTokens?.(request, options);
  }

  async countInputTokens(
    request: ModelRequest,
    options: ModelStreamOptions = {},
  ): Promise<ModelInputTokenCount | undefined> {
    const provider = this.#resolve(request);
    return provider?.countInputTokens?.(request, options);
  }

  async *stream(
    request: ModelRequest,
    options: ModelStreamOptions = {},
  ): AsyncIterable<ModelEvent> {
    const reference = request.providerBinding;
    const provider = this.#resolve(request);
    if (!provider) {
      yield providerFailure(
        request.requestId,
        reference ? "runtime_provider_binding_not_found" : "runtime_provider_not_configured",
        reference
          ? `Provider binding ${reference.bindingId}@${reference.revision} is unavailable.`
          : "The Electron Runtime Host has no configured model provider.",
      );
      return;
    }
    yield* provider.stream(request, options);
  }

  hasBinding(reference: NonNullable<ModelRequest['providerBinding']>): boolean {
    return this.#providers.has(bindingKey(reference.bindingId, reference.revision));
  }

  #resolve(request: ModelRequest): ModelProvider | undefined {
    const reference = request.providerBinding;
    return reference
      ? this.#providers.get(bindingKey(reference.bindingId, reference.revision))
      : this.#fallbackProvider;
  }
}

function toProviderConfig(
  config: RuntimeProviderBindingConfig,
  capabilityStore: ProviderCapabilityStore,
): ModelProviderConfig {
  return {
    adapter: config.adapter,
    anthropicThinkingMode: config.anthropicThinkingMode,
    apiKey: config.apiKey,
    baseURL: config.baseURL,
    defaultHeaders: config.defaultHeaders,
    timeoutMs: config.timeoutMs,
    capabilityStore,
    capabilityScope: modelProviderCapabilityScope(config) + (config.authentication?.kind === 'chatgpt' ? `:chatgpt:${config.authentication.accountId}` : ''),
  };
}

function bindingKey(bindingId: string, revision: string): string {
  return JSON.stringify([bindingId, revision]);
}

function bindingRevision(config: RuntimeProviderBindingConfig): string {
  const canonical = JSON.stringify({
    ...(config.authentication?.kind === 'chatgpt' ? { authentication: config.authentication } : {}),
    adapter: config.adapter,
    ...(config.anthropicThinkingMode ? { anthropicThinkingMode: config.anthropicThinkingMode } : {}),
    apiKey: config.apiKey,
    baseURL: config.baseURL ?? null,
    defaultHeaders: Object.fromEntries(
      Object.entries(config.defaultHeaders).sort(([left], [right]) =>
        left.localeCompare(right),
      ),
    ),
    timeoutMs: config.timeoutMs ?? null,
  });
  return `sha256:${createHash("sha256").update(canonical).digest("hex")}`;
}

function providerFailure(
  requestId: string,
  code: string,
  message: string,
): ModelEvent {
  return {
    protocol: BUSH_MODEL_EVENT_PROTOCOL,
    requestId,
    sequence: 0,
    createdAt: new Date().toISOString(),
    kind: "response_failed",
    code,
    message,
    retryable: false,
  };
}
