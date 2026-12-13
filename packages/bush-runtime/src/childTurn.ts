import {
  BUSH_SESSION_TURN_REQUEST_PROTOCOL,
  PERSONAL_ASSISTANT_SESSION,
  REPORT_DELIVERY_INSTRUCTIONS,
  SOURCE_BINDING_INSTRUCTIONS,
  individuationPreferenceText,
  DEFAULT_CHILD_AGENT_DISABLED_TOOLS,
  modelMessageSchema,
  withWebCitations,
  runtimeProviderBindingRefSchema,
  reasoningEffortSchema,
  capPermissionMode,
  permissionModeSchema,
  type ModelMessage,
  type ModelRequest,
  type RuntimeEvent,
  type RuntimePermissionMode,
  type RuntimeSessionTurnRequest,
  type SessionSnapshot,
} from "@cardbush/bush-protocol";

import type { ToolHandlerContext, ToolRegistry } from "./toolRegistry.js";
import { assertParentAgent, CHILD_AGENT_ASSIGNMENT_PREFIX } from './childAgentPolicy.js';
import { decodeCleanAgentSettings, type CleanAgentSettings, type SubagentModelSelection } from './cleanAgentSettings.js';
import { childSubmission, childExecutionFacts } from './teamSubmission.js';
import { hasReportDeliveryPolicy } from './deliveryGuidance.js';
import type { ForkContextPool } from './forkContext.js';
import { localServiceScope } from './hostAgentContext.js';

export interface ChildTurnResult {
  terminal: RuntimeEvent;
  session: SessionSnapshot | undefined;
}

export type ChildTurnRunner = (
  request: RuntimeSessionTurnRequest,
  signal?: AbortSignal,
) => Promise<ChildTurnResult>;

export interface ChildTurnIds {
  requestId: string;
  sessionId: string;
  turnId: string;
  messageId: string;
}

export interface SubagentPermissionPolicy {
  permissionRouting: "user" | "parent";
  childPermissionMode: RuntimePermissionMode;
  model?: { mode: "inherit" };
  disabledTools?: string[];
}

export const DEFAULT_SUBAGENT_DISABLED_TOOLS = DEFAULT_CHILD_AGENT_DISABLED_TOOLS;

export const DEFAULT_SUBAGENT_PERMISSION_POLICY: SubagentPermissionPolicy = {
  permissionRouting: "user",
  childPermissionMode: "ask_for_approval",
  model: { mode: "inherit" },
  disabledTools: [...DEFAULT_SUBAGENT_DISABLED_TOOLS],
};

export function resolveSubagentPermissions(parent: ModelRequest, configured = DEFAULT_SUBAGENT_PERMISSION_POLICY,
  roleRouting?: SubagentPermissionPolicy['permissionRouting']) {
  const requested = parent.metadata.subagentPermissionRouting;
  const explicit = requested === 'user' || requested === 'parent' ? requested : undefined;
  const policy = childAgentPolicy(parent.metadata.childAgentPolicy);
  const defaultRouting = explicit ?? policy.permissionRouting ?? configured.permissionRouting;
  const permissionRouting = explicit ?? roleRouting ?? defaultRouting;
  // Assistant model approval keeps the child's workspace boundary even when
  // the parent is authorized for full access.
  const permissionCeiling = parent.sessionId === PERSONAL_ASSISTANT_SESSION && permissionRouting === 'parent'
    ? 'ask_for_approval'
    : parent.permissionMode === 'all_free' || defaultRouting === 'user'
      ? parent.permissionMode ?? 'ask_for_approval'
      : policy.childPermissionMode ?? configured.childPermissionMode;
  return { permissionRouting, permissionCeiling };
}

export function inheritedChildMessages(
  context: ToolHandlerContext<unknown>,
  inheritContext: boolean,
  forks?: ForkContextPool,
): ModelMessage[] {
  if (!context.turn || !inheritContext) return [];
  // Preserve the exact pre-dispatch prefix, including system and developer messages.
  return forks ? forks.share(context.turn.contextMessages) : structuredClone(context.turn.contextMessages);
}

export function buildChildTurnRequest(input: {
  context: ToolHandlerContext<unknown>;
  registry: ToolRegistry;
  ids: ChildTurnIds;
  prompt: string;
  /** Explicit clean-mode system message. Never combine with inherited history. */
  cleanSystemPrompt?: string;
  cleanSettings?: CleanAgentSettings;
  cleanModel?: SubagentModelSelection;
  inherited: ModelMessage[];
  metadata: Record<string, unknown>;
  additionalPrefixMessages?: ModelMessage[];
  allowedToolNames?: string[];
  /** Parent-selected clean-mode constraint, also enforced after plugin setup. */
  toolAllowlist?: string[];
  permissionPolicy?: SubagentPermissionPolicy;
  nested?: true;
}): RuntimeSessionTurnRequest {
  if (!input.context.turn) throw new Error("Child dispatch requires the parent Turn context.");
  const parentRequest = input.context.turn.request;
  if (!input.nested) assertParentAgent(parentRequest);
  const settings = input.cleanSettings === undefined ? {} : decodeCleanAgentSettings(input.cleanSettings);
  if ((input.cleanSettings || input.cleanModel) && input.inherited.length) throw new Error('Clean settings cannot be combined with inherited conversation history.');
  if (settings.model_id && input.cleanModel?.id !== settings.model_id) throw new Error('The requested clean model has not been resolved by the host.');
  if (input.cleanSystemPrompt !== undefined && (!input.cleanSystemPrompt.trim() || input.inherited.length > 0)) {
    throw new Error('A clean system prompt must be non-empty and cannot be combined with inherited conversation history.');
  }
  const parentVisibleNames = new Set(parentRequest.tools.map((tool) => tool.name));
  const childVisible = new Map(
    input.registry.childDefinitions().map((definition) => [definition.name, definition]),
  );
  const configuredPolicy = input.permissionPolicy ?? DEFAULT_SUBAGENT_PERMISSION_POLICY;
  const turnPolicy = childAgentPolicy(parentRequest.metadata.childAgentPolicy);
  const disabledTools = new Set(
    turnPolicy.disabledTools ??
      configuredPolicy.disabledTools ??
      DEFAULT_SUBAGENT_DISABLED_TOOLS,
  );
  if (input.nested && Array.isArray(parentRequest.metadata.disabledTools)) {
    for (const name of parentRequest.metadata.disabledTools) if (typeof name === 'string') disabledTools.add(name);
  }
  for (const name of settings.disabled_tools ?? []) disabledTools.add(name);
  const unfilteredRequestedNames = input.allowedToolNames
    ? [...new Set(input.allowedToolNames)]
    : parentRequest.tools.map((tool) => tool.name);
  const unavailable = [...(input.allowedToolNames ?? []), ...(input.toolAllowlist ?? [])].filter(
        (name) => name === 'request_subagent' ? Boolean(input.nested) || !childVisible.has(name) :
          !parentVisibleNames.has(name) || !childVisible.has(name),
      );
  if (unavailable.length > 0) {
    throw new Error(`Child Tools are not exposed by the parent Turn: ${unavailable.join(", ")}.`);
  }
  const requestedNames = new Set(unfilteredRequestedNames);
  // Reuse the parent's frozen definitions and order. Explicit role allowlists may
  // narrow the catalog; default child restrictions are enforced at execution.
  const toolAllowlist = input.toolAllowlist === undefined ? undefined : new Set(input.toolAllowlist);
  const childTools = structuredClone(parentRequest.tools.filter((tool) => (!input.nested || tool.name !== 'request_subagent') &&
    requestedNames.has(tool.name) && (!toolAllowlist || toolAllowlist.has(tool.name))));
  const requestSubagent = childVisible.get('request_subagent');
  if (requestSubagent && !input.nested && !disabledTools.has(requestSubagent.name) &&
      (!input.allowedToolNames || requestedNames.has(requestSubagent.name)) &&
      (!toolAllowlist || toolAllowlist.has(requestSubagent.name)) && !childTools.some(tool => tool.name === requestSubagent.name)) {
    childTools.push(requestSubagent);
  }
  // Team submission is an assignment lifecycle capability, not access to a file,
  // plugin or workspace. Explicit user-disabled tools still take precedence.
  const submissionTool = input.metadata.teamRunId && !disabledTools.has('team_submit') ? childVisible.get('team_submit') : undefined;
  if (submissionTool && !childTools.some(tool => tool.name === submissionTool.name)) childTools.push(structuredClone(submissionTool));
  const { permissionRouting, permissionCeiling: configuredCeiling } = resolveSubagentPermissions(parentRequest, configuredPolicy, settings.permission_routing);
  const permissionCeiling = input.nested ? capPermissionMode(configuredCeiling, parentRequest.permissionMode) : configuredCeiling;
  const permissionMode = settings.permission_mode ?? permissionCeiling;
  if (capPermissionMode(permissionMode, permissionCeiling) !== permissionMode) throw new Error('Clean permission_mode exceeds the configured child permission ceiling.');
  const permissionScopeSessionId = permissionRouting === "user"
    ? input.context.sessionId
    : input.ids.sessionId;
  const subagentTaskId = String(
    input.metadata.subagentTaskId ?? input.metadata.teamTaskId ?? "",
  ).trim();
  const modelPolicy = resolvedChildModel(input.cleanModel ? {
    ...input.cleanModel, mode: 'fixed', modelId: input.cleanModel.id,
  } : turnPolicy.model);
  const outputLimit = modelPolicy?.maxOutputTokens ?? parentRequest.maxOutputTokens;
  const contextLimit = modelPolicy?.maxContextTokens ?? parentRequest.metadata.contextWindowTokens;
  if (settings.max_output_tokens !== undefined && typeof outputLimit === 'number' && settings.max_output_tokens > outputLimit) throw new Error('max_output_tokens exceeds the selected model configuration.');
  if (settings.max_context_tokens !== undefined && typeof contextLimit === 'number' && settings.max_context_tokens > contextLimit) throw new Error('max_context_tokens exceeds the selected model configuration.');
  const maxOutputTokens = settings.max_output_tokens ?? outputLimit;
  const maxContextTokens = settings.max_context_tokens ?? contextLimit;
  if ((settings.max_context_tokens !== undefined || settings.max_output_tokens !== undefined) && typeof maxContextTokens === 'number' && maxOutputTokens !== undefined && maxOutputTokens >= maxContextTokens) throw new Error('max_output_tokens must be smaller than max_context_tokens.');
  const inheritedSkills = Array.isArray(parentRequest.metadata.allowedSkills) ? parentRequest.metadata.allowedSkills : undefined;
  const maxTurns = settings.max_turns === undefined ? undefined : Math.min(settings.max_turns,
    typeof input.metadata.pluginAgentMaxTurns === 'number' ? input.metadata.pluginAgentMaxTurns : Infinity);
  const prefixMessages: ModelMessage[] = [
    ...(input.cleanSystemPrompt !== undefined
      ? [{ role: 'system' as const, content: input.cleanSystemPrompt }]
      : input.inherited.length ? input.inherited : childPrefixMessages(parentRequest.metadata)),
    ...(input.additionalPrefixMessages ?? []),
  ];
  const guidance = [
    ...(hasReportDeliveryPolicy(prefixMessages) ? [] : [REPORT_DELIVERY_INSTRUCTIONS]),
    SOURCE_BINDING_INSTRUCTIONS,
  ];
  return {
    protocol: BUSH_SESSION_TURN_REQUEST_PROTOCOL,
    requestId: input.ids.requestId,
    sessionId: input.ids.sessionId,
    turnId: input.ids.turnId,
    model: modelPolicy?.model ?? parentRequest.model,
    providerBinding: modelPolicy?.providerBinding ?? parentRequest.providerBinding,
    prefixMessages,
    inputMessages: [{
      messageId: `${input.ids.messageId}:delivery-guidance`,
      message: { role: 'user', name: 'delivery_guidance', visibility: 'internal',
        content: guidance.join('\n\n') },
    }, {
      messageId: `${input.ids.messageId}:individuation-preference`,
      message: { role: 'user', name: 'individuation_preference', visibility: 'internal',
        content: individuationPreferenceText(input.metadata.individuation ?? parentRequest.metadata.individuation) },
    }, {
      messageId: input.ids.messageId,
      message: { role: "user", content: `${CHILD_AGENT_ASSIGNMENT_PREFIX}\n\n${input.prompt}` },
      metadata: { subagentAuthor: 'parent' },
    }],
    sessionMetadata: {
      parentSessionId: input.context.sessionId,
      parentTurnId: input.context.turnId,
      agentRole: "child",
    },
    tools: childTools,
    maxOutputTokens,
    temperature: settings.temperature ?? parentRequest.temperature,
    topP: settings.top_p ?? parentRequest.topP,
    reasoningEffort: settings.reasoning_effort ?? (modelPolicy ? modelPolicy.reasoningEffort : parentRequest.reasoningEffort),
    requestCapabilities: {
      vision: parentRequest.requestCapabilities?.vision ?? false,
      ...(parentRequest.requestCapabilities?.webSearch === false ? { webSearch: false } : {}),
      interactiveRequests: false,
    },
    permissionMode,
    metadata: {
      ...parentRequest.metadata,
      ...input.metadata,
      subagentDepth: input.nested ? 2 : 1,
      agentRole: "child",
      inheritedPluginDiscovery: !input.allowedToolNames && !input.toolAllowlist && !input.metadata.pluginAgentId &&
        parentRequest.metadata.mcpCatalogUpdates === 'additions' && parentRequest.metadata.mcpPluginDiscovery !== false,
      localServiceScope: localServiceScope(parentRequest),
      parentSessionId: input.context.sessionId,
      parentTurnId: input.context.turnId,
      permissionRouting,
      childAgentModelMode: modelPolicy ? "fixed" : "inherit",
      childAgentModelId: modelPolicy?.modelId ?? "",
      contextWindowTokens: maxContextTokens,
      disabledTools: [...disabledTools],
      ...(toolAllowlist ? { childToolAllowlist: childTools.map(tool => tool.name) } : {}),
      ...(settings.allowed_skills !== undefined ? { allowedSkills: settings.allowed_skills.filter(name => !inheritedSkills || inheritedSkills.includes(name)) } : {}),
      ...(settings.disabled_skills !== undefined ? { disabledSkills: [...new Set([...(Array.isArray(parentRequest.metadata.disabledSkills) ? parentRequest.metadata.disabledSkills : []), ...settings.disabled_skills])] } : {}),
      ...(maxTurns !== undefined ? { pluginAgentMaxTurns: maxTurns } : {}),
      permissionScopeSessionId,
      permissionEventRequestId: parentRequest.requestId,
      permissionEventSessionId: input.context.sessionId,
      permissionEventTurnId: input.context.turnId,
      ...(subagentTaskId ? { subagentTaskId } : {}),
    },
  };
}

export function resolveChildTurn(
  result: ChildTurnResult,
  childTurnId: string,
): {
  status: "completed" | "failed" | "stopped";
  finalResponse: string;
  errorMessage: string;
  usage: SessionSnapshot["turns"][number]["usage"];
  submission?: ReturnType<typeof childSubmission>;
  diagnostics?: ReturnType<typeof childExecutionFacts>;
} {
  if (result.terminal.kind !== "turn_terminal") {
    throw new Error("Child runner returned a non-terminal Runtime event.");
  }
  let status: "completed" | "failed" | "stopped" =
    result.terminal.payload.status === "completed"
      ? "completed"
      : result.terminal.payload.status === "stopped"
        ? "stopped"
        : "failed";
  const committed = result.session?.turns.find((turn) => turn.turnId === childTurnId);
  const usage = committed?.usage ?? {};
  const finalMessageId = result.terminal.payload.finalMessageId;
  const finalMessage = committed?.messages.find(
    (message) => message.messageId === finalMessageId,
  )?.message;
  const finalResponse = finalMessage?.role === "assistant"
    ? withWebCitations(finalMessage.content, finalMessage.webCitations) : "";
  let errorMessage = status === "completed"
    ? ""
    : String(result.terminal.payload.reason || "child_turn_failed");
  const submission = childSubmission(committed, result.session?.sessionId ?? '');
  if (status === "completed" && !finalResponse.trim() && !submission) {
    status = "failed";
    errorMessage = "child_turn_produced_no_terminal_response";
  }
  const diagnostics = childExecutionFacts(committed);
  const details = result.terminal.payload.details;
  if (diagnostics && typeof details?.finishReason === 'string') diagnostics.finishReason = details.finishReason;
  if (diagnostics && typeof details?.rounds === 'number') diagnostics.rounds = details.rounds;
  return { status, finalResponse, errorMessage, usage, submission, diagnostics };
}

function childPrefixMessages(metadata: Record<string, unknown>): ModelMessage[] {
  const candidate = metadata.subagentChildPrefixMessages;
  if (!Array.isArray(candidate)) return [];
  return modelMessageSchema.array().parse(candidate);
}

/** A receipt may delegate again. Carry the bound child policy, never its parent's transcript. */
export function reportDelegationPrefix(parent: Pick<RuntimeSessionTurnRequest, 'metadata' | 'prefixMessages'>): ModelMessage[] {
  const child = parent.metadata.subagentChildPrefixMessages;
  const system = Array.isArray(child) && child[0]?.role === 'system' ? modelMessageSchema.parse(child[0]) : parent.prefixMessages[0];
  return system?.role === 'system' ? [system] : [];
}

interface MetadataChildAgentPolicy {
  permissionRouting?: "user" | "parent";
  childPermissionMode?: RuntimePermissionMode;
  model?: unknown;
  disabledTools?: string[];
}

function childAgentPolicy(input: unknown): MetadataChildAgentPolicy {
  if (input === undefined) return {};
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Child Agent policy must be an object.");
  }
  const value = input as Record<string, unknown>;
  const unexpected = Object.keys(value).filter((key) =>
    !["permissionRouting", "childPermissionMode", "model", "disabledTools"].includes(key)
  );
  if (unexpected.length > 0) {
    throw new Error(`Unsupported Child Agent policy fields: ${unexpected.join(", ")}.`);
  }
  if (
    value.permissionRouting !== undefined &&
    value.permissionRouting !== "user" &&
    value.permissionRouting !== "parent"
  ) {
    throw new Error("Child Agent permissionRouting must be user or parent.");
  }
  const mode = permissionModeSchema.optional().safeParse(value.childPermissionMode);
  if (!mode.success) {
    throw new Error("Child Agent childPermissionMode is invalid.");
  }
  const permissionRouting = value.permissionRouting as "user" | "parent" | undefined;
  const childPermissionMode = mode.data;
  const disabledTools = value.disabledTools === undefined
    ? undefined
    : parseDisabledTools(value.disabledTools);
  return { permissionRouting, childPermissionMode, model: value.model, disabledTools };
}

function parseDisabledTools(input: unknown): string[] {
  if (!Array.isArray(input)) throw new Error("Child Agent disabledTools must be an array.");
  const tools = input.map((item) => typeof item === "string" ? item.trim() : "");
  if (tools.some((item) => !item)) {
    throw new Error("Child Agent disabledTools must contain non-empty tool names.");
  }
  return [...new Set(tools)];
}

function resolvedChildModel(input: unknown): {
  modelId: string;
  model: string;
  providerBinding: NonNullable<RuntimeSessionTurnRequest["providerBinding"]>;
  maxContextTokens?: number;
  maxOutputTokens?: number;
  reasoningEffort?: import('@cardbush/bush-protocol').ReasoningEffort;
} | undefined {
  if (input === undefined) return undefined;
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Child Agent model policy must be an object.");
  }
  const value = input as Record<string, unknown>;
  if (value.mode === "inherit") return undefined;
  if (value.mode !== "fixed") {
    throw new Error("Child Agent model mode must be inherit or fixed.");
  }
  const modelId = String(value.modelId ?? "").trim();
  const model = String(value.model ?? "").trim();
  const binding = runtimeProviderBindingRefSchema.safeParse(value.providerBinding);
  if (!modelId || !model || !binding.success) {
    throw new Error("Fixed Subagent model policy is missing modelId, model, or providerBinding.");
  }
  const maxOutputTokens = Number(value.maxOutputTokens);
  const maxContextTokens = Number(value.maxContextTokens);
  return {
    modelId,
    model,
    providerBinding: binding.data,
    reasoningEffort: reasoningEffortSchema.optional().parse(value.reasoningEffort),
    ...(Number.isInteger(maxContextTokens) && maxContextTokens > 0 ? { maxContextTokens } : {}),
    ...(Number.isInteger(maxOutputTokens) && maxOutputTokens > 0 ? { maxOutputTokens } : {}),
  };
}
