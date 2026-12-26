import { projectMcpDiscoveryResult } from "./mcpToolDiscovery.js";
import { modelPluginSearchResult } from './pluginSearch.js';
import { resultDelivery, type ResultDelivery, type TaskResultReference } from './taskResultDelivery.js';
import { projectArchivedToolResult } from './archivedToolResultProjection.js';
import { withFileSourceLocator } from './fileSourceReceipt.js';
import { archivedResultBudget, DEFAULT_TOOL_RESULT_MAX_CHARS } from './toolResultBudget.js';
import { diagnosticExcerpt, DIAGNOSTIC_CHARS, failurePreview, projectFailure } from './toolResultProjection.js';
import { displayTitleGuidance, extensionTitleField, TOOL_DISPLAY_GUIDANCE, TOOL_DISPLAY_TITLE, toolCallPresentation } from './toolDisplay.js';
import { boundModelTools } from './toolPresentation.js';
import { silentChildApproval } from './childApproval.js';
import { isChildDelegationApproval } from './childAgentPolicy.js';
import { modelMcpAppReference } from './mcpAppReference.js';
import { createToolNameScope, executionToolCall, type ToolNameScope } from './toolReferenceNames.js';
import { scheduledToolName as resolveScheduledToolName, toolExecutionPhases } from './toolScheduling.js';
import {
  terminalToolOutcome,
  type ToolExecutionFacts,
  type ModelMessage,
  type ModelRequest,
  type AssistantManagementSnapshot,
  type RuntimeEvent,
  type RuntimePermissionAnswer,
  type ToolCall,
} from "@cardbush/bush-protocol";

import type {
  InMemoryRuntimeEventLog,
  RuntimeEventIdentity,
} from "./runtimeEventLog.js";
import { RuntimePermissionBroker } from "./runtimePermissionBroker.js";
import {
  ToolExecutionCoordinator,
  toolHookMessages,
  type ToolExecutionIdentity,
  type ToolExecutionOutcome,
  type RuntimeCapabilityStore,
  type ToolExecutionHooks,
} from "./toolExecutionCoordinator.js";
import type { ToolRegistry, PermissionResolver, ToolHandlerContext } from "./toolRegistry.js";
import type { ToolExecutionStore } from "./toolExecutionStore.js";
import { ModelImageInputError, ModelImageStore } from "./modelImageStore.js";
import { snapshotMcpImages, omitToolImageData, omitToolImageDataFromText, type ToolImageObservation } from './toolImageContent.js';

export interface RuntimeToolLoopOptions {
  /** Already emitted messages of this turn only, for checkpoint recovery. */
  resumedMessages?: readonly ModelMessage[];
  externalPermissions?: PermissionResolver & { handles?(input: Parameters<PermissionResolver['request']>[0]): boolean };
  eventLog: InMemoryRuntimeEventLog;
  identity: RuntimeEventIdentity;
  registry: ToolRegistry;
  createPermissionId?: () => string;
  executionStore?: ToolExecutionStore;
  modelImages?: ModelImageStore;
  capabilities?: RuntimeCapabilityStore;
  capabilitySessionId?: string;
  isTurnAttachment?: ToolHandlerContext['isTurnAttachment'];
  parentWorkspaceAuthority?: ToolHandlerContext['parentWorkspaceAuthority'];
  hooks?: ToolExecutionHooks;
  permissionEventIdentity?: RuntimeEventIdentity;
  permissionSource?: {
    sourceSessionId: string;
    sourceTurnId: string;
    parentSessionId: string;
    parentTurnId: string;
    subagentTaskId?: string;
    permissionRouting: "user" | "parent";
    permissionEscalationReason?: 'remote_policy_requires_human';
  };
}

export interface RuntimeToolRoundResult {
  messages: ModelMessage[];
  successfulTools: string[];
  requiresDeliveryCheckpoint?: boolean;
  commitDeliveries?: () => Promise<void>;
  releaseDeliveries?: () => void;
  taskResultReferences?: TaskResultReference[][];
  recordedExecutions?: (ToolExecutionFacts | undefined)[];
  hookStopTurn?: string;
  childApprovals?: string[];
}

const TOOL_MESSAGE_OVERHEAD_TOKENS = 64;
const MODEL_IMAGE_INPUT_ESTIMATED_TOKENS = 1_024;

interface ModelToolResult {
  previewBudget?: number;
  failure?: ReturnType<typeof projectFailure>;
  content: string;
  format: "json" | "text" | "mcp_discovery" | "archive_read";
  appReference?: string;
  projectPreview?: (maxChars: number) => string | undefined;
  projectPage?: (maxChars: number) => string | undefined;
}

export class RuntimeToolLoop {
  readonly #eventLog: InMemoryRuntimeEventLog;
  readonly #identity: RuntimeEventIdentity;
  readonly #permissions: RuntimePermissionBroker;
  readonly #coordinator: ToolExecutionCoordinator;
  readonly #executionStore?: ToolExecutionStore;
  readonly #registry: ToolRegistry;
  readonly #modelImages: ModelImageStore;
  readonly #permissionEventIdentity: RuntimeEventIdentity;
  readonly #permissionSource?: RuntimeToolLoopOptions["permissionSource"];
  readonly #humanPermissions = new Set<string>();
  readonly #displayReminders = new Set<string>();
  readonly #delegationApprovals = new Set<string>();
  readonly #nestedExecutingCalls = new Map<string, ToolCall>();
  readonly #activeToolControllers = new Map<
    string,
    { controller: AbortController; toolName: string; executedCall?: ToolCall }
  >();

  constructor(options: RuntimeToolLoopOptions) {
    for (const message of options.resumedMessages ?? []) {
      if (message.role === 'developer' && message.name === TOOL_DISPLAY_GUIDANCE) this.#displayReminders.add(message.content);
    }
    this.#eventLog = options.eventLog;
    this.#identity = options.identity;
    this.#registry = options.registry;
    this.#modelImages = options.modelImages ?? new ModelImageStore();
    this.#permissionEventIdentity = options.permissionEventIdentity ?? options.identity;
    this.#permissionSource = options.permissionSource;
    this.#permissions = new RuntimePermissionBroker({
      createPermissionId: options.createPermissionId,
      onRequested: (permission) => {
        this.#cancelActiveDesktopControls(permission.toolCallId);
        if (isChildDelegationApproval(permission)) this.#delegationApprovals.add(permission.permissionId);
        this.#eventLog.append(this.#permissionIdentity(permission.permissionId), {
          kind: "permission_requested",
          payload: {
            permissionId: permission.permissionId,
            toolCallId: permission.toolCallId,
            reason: permission.reason,
            actions: permission.actions,
            targets: permission.targets,
            requestedCapabilityIds: permission.capabilityIds,
            scope: permission.scope,
            ...this.#permissionEventSource(permission.permissionId),
            ...(permission.requiresHuman ? { permissionRouting: 'user' as const } : {}),
          },
        });
        if (permission.requiresHuman) this.#humanPermissions.add(permission.permissionId);
      },
      onAnswered: (answer) => {
        this.#appendPermissionAnswer(answer);
        this.#humanPermissions.delete(answer.permissionId);
        this.#delegationApprovals.delete(answer.permissionId);
      },
      onCancelled: (permission) => {
        this.#eventLog.append(this.#permissionIdentity(permission.permissionId), {
          kind: "permission_cancelled",
          payload: { ...permission, ...this.#permissionEventSource(permission.permissionId) },
        });
        this.#humanPermissions.delete(permission.permissionId);
        this.#delegationApprovals.delete(permission.permissionId);
      },
    });
    this.#coordinator = new ToolExecutionCoordinator({
      registry: options.registry,
      permissions: { request: (input, signal) => {
        const external = options.externalPermissions;
        return !isChildDelegationApproval(input) && external && external.handles?.(input) !== false
          ? external.request(input, signal) : this.#permissions.request(input, signal);
      } },
      observer: {
        completed: (call, identity, outcome) => {
          const executedCall = this.#nestedExecutingCalls.get(call.id) ?? call;
          this.#nestedExecutingCalls.delete(call.id);
          this.#executionStore?.record(executedCall, identity, outcome);
          // Background cancellation may settle after the turn's terminal event.
          if (!this.#eventLog.isTerminal(identity.sessionId, identity.turnId)) {
            this.#appendToolOutcome(executedCall, identity, outcome);
          }
        },
        running: (toolCall, executionIdentity, executingCall, action) => {
          if (this.#eventLog.isTerminal(executionIdentity.sessionId, executionIdentity.turnId)) return;
          const active = this.#activeToolControllers.get(toolCall.id);
          if (executingCall.id === toolCall.id) {
            if (active) { active.executedCall = executingCall; active.toolName = executingCall.name; }
            else this.#nestedExecutingCalls.set(toolCall.id, executingCall);
          }
          this.#eventLog.append(this.#identity, {
            kind: "tool_running",
            payload: { ...toolIdentity(executingCall.id === toolCall.id ? executingCall : toolCall, executionIdentity),
              ...(action && { action }) },
          });
          if (
            this.#permissions.pendingIds().length > 0 &&
            this.#registry.resolve(executingCall.name)?.manifest.effect_kind === "desktop_control"
          ) {
            this.cancelTool(toolCall.id);
          }
        },
      },
      capabilities: options.capabilities,
      capabilitySessionId: options.capabilitySessionId,
      isTurnAttachment: options.isTurnAttachment,
      parentWorkspaceAuthority: options.parentWorkspaceAuthority,
      hooks: options.hooks,
    });
    this.#executionStore = options.executionStore;
  }

  hasPendingPermission(permissionId: string): boolean {
    return this.#permissions.pendingIds().includes(permissionId);
  }

  hasPendingPermissions(): boolean {
    return this.#permissions.pendingIds().length > 0;
  }

  permissionWaitPhase(): 'waiting_user' | 'waiting_parent' | undefined {
    const requests = this.#permissions.pendingRequests();
    if (!requests.length) return;
    return requests.every(request => isChildDelegationApproval(request) ||
      this.#permissionSource?.permissionRouting === 'parent' && !this.#permissionSource.permissionEscalationReason && !request.requiresHuman)
      ? 'waiting_parent' : 'waiting_user';
  }

  pendingChildPermissions(parentSessionId: string): AssistantManagementSnapshot['permissions'] {
    const source = this.#permissionSource;
    if (source?.parentSessionId !== parentSessionId) return [];
    return this.#permissions.pendingRequests().flatMap(permission => {
      if (isChildDelegationApproval(permission)) return [];
      if (!permission.requiresHuman && source.permissionRouting !== 'user' && !source.permissionEscalationReason) return [];
      return [{
        permissionId: permission.permissionId, toolCallId: permission.toolCallId,
        sessionId: this.#permissionEventIdentity.sessionId, turnId: this.#permissionEventIdentity.turnId,
        sourceSessionId: source.sourceSessionId, sourceTurnId: source.sourceTurnId, subagentTaskId: source.subagentTaskId,
        request: { reason: permission.reason, actions: permission.actions, targets: permission.targets,
          requestedCapabilityIds: permission.capabilityIds, scope: permission.scope },
      }];
    });
  }

  answerPermission(answer: RuntimePermissionAnswer, parentDecision = false): RuntimePermissionAnswer {
    if (this.#delegationApprovals.has(answer.permissionId) &&
        (!parentDecision || answer.answeredBy !== 'parent' || answer.decision === 'allow_session')) {
      throw Object.assign(new Error('This delegation request requires a one-time decision from the owning parent Agent.'), { code: 'parent_approval_required' });
    }
    return this.#permissions.answer(answer);
  }

  matches(sessionId: string, turnId: string): boolean {
    return this.#identity.sessionId === sessionId && this.#identity.turnId === turnId;
  }

  cancelTool(toolCallId: string): boolean {
    const active = this.#activeToolControllers.get(toolCallId);
    if (!active || active.controller.signal.aborted) return false;
    active.controller.abort(new DOMException("Tool control was cancelled.", "AbortError"));
    return true;
  }

  #cancelActiveDesktopControls(excludedToolCallId: string): void {
    for (const [toolCallId, active] of this.#activeToolControllers) {
      if (toolCallId === excludedToolCallId) continue;
      if (this.#registry.resolve(active.toolName)?.manifest.effect_kind !== "desktop_control") {
        continue;
      }
      this.cancelTool(toolCallId);
    }
  }

  async execute(
    toolCalls: ToolCall[],
    input: {
      round: number;
      modelAttempt?: Omit<NonNullable<ToolExecutionIdentity['modelCall']>, 'id' | 'name'>;
      assistantMessageId: string;
      signal?: AbortSignal;
      request?: ModelRequest;
      contextMessages?: ModelMessage[];
      memoryUserInput?: string;
      toolNameScope?: ToolNameScope;
      modelContextIngressBudgetTokens?: number;
    },
  ): Promise<RuntimeToolRoundResult> {
    const pendingDeliveries = new Set<ResultDelivery>();
    try {
    const scope = input.toolNameScope ?? (input.request && createToolNameScope({ ...input.request,
      messages: input.contextMessages ?? input.request.messages ?? [], tools: boundModelTools(input.request) },
      name => !!this.#registry.resolve(name), this.#registry));
    const corrections = scope && scope.sessionId === input.request?.sessionId && scope.turnId === input.request.turnId
      ? scope.corrections : undefined;
    const requested = toolCalls;
    toolCalls = toolCalls.map(call => !this.#registry.resolve(call.name)
      ? executionToolCall(call, corrections) : call);
    const schedulingTurn = input.request ? { request: input.request, contextMessages: input.contextMessages ?? [], toolNameScope: scope } : undefined;
    const targetFor = (call: ToolCall) => scheduledToolName(call, schedulingTurn);
    const reminders = new Map<string, ModelMessage>();
    const executedCalls: ToolCall[] = [...toolCalls];
    const executionIdentities = toolCalls.map((toolCall, ordinal) => {
      const tool = this.#registry.resolve(toolCall.name);
      const bound = input.request && boundModelTools(input.request).find(entry => this.#registry.hostToolName(entry.name) === toolCall.name);
      const { display, missing, executionCall } = toolCallPresentation(toolCall, tool?.definition, tool?.displayTitleAliases,
        extensionTitleField(tool, bound, input.request?.metadata.mcpToolDiscovery === true));
      if (executionCall) executedCalls[ordinal] = executionCall;
      if (missing && tool?.displayTitleAliases?.length && input.request) {
        const schema = bound?.inputSchema;
        if (Array.isArray(schema?.required) && schema.required.includes(TOOL_DISPLAY_TITLE)) {
          const guidance = displayTitleGuidance(bound?.name ?? toolCall.name);
          if (!this.#displayReminders.has(guidance.content)) reminders.set(guidance.content, guidance);
        }
      }
      const { id, name } = requested[ordinal]!;
      return { ...this.#executionIdentity(input, ordinal), display,
        modelCall: { id, name, ...(input.modelAttempt ?? { attempt: 1 }) } };
    });
    toolCalls.forEach((toolCall, ordinal) => {
      this.#eventLog.append(this.#identity, {
        kind: "tool_queued",
        payload: toolIdentity(toolCall, executionIdentities[ordinal]!),
      });
    });
    const toolMessages: ModelMessage[] = [];
    const imageObservations: ToolImageObservation[][] = [];
    const renderedResults: Array<string | undefined> = [];
    const appReferences: Array<string | undefined> = [];
    let hookStopTurn: string | undefined;
    const executeOne = async (toolCall: ToolCall, ordinal: number) => {
      const executionIdentity = executionIdentities[ordinal]!;
      const controller = new AbortController();
      const detachAbort = forwardAbort(input.signal, controller);
      if (hookStopTurn) controller.abort(new DOMException(hookStopTurn, 'AbortError'));
      if (this.#activeToolControllers.has(toolCall.id)) {
        detachAbort();
        throw new Error(`Tool call ${toolCall.id} is already active.`);
      }
      this.#activeToolControllers.set(toolCall.id, {
        controller,
        toolName: targetFor(toolCall),
      });
      if (this.#hasConcurrentPermissionAdmission(toolCall, toolCalls, targetFor)) {
        controller.abort(new DOMException(
          "Desktop control was deferred because another concurrent Tool may request permission.",
          "AbortError",
        ));
      }
      try {
        const outcome = await this.#coordinator.execute(
          executedCalls[ordinal]!,
          executionIdentity,
          controller.signal,
          input.request
            ? { request: input.request, contextMessages: input.contextMessages ?? [], memoryUserInput: input.memoryUserInput,
              signal: input.signal, toolNameScope: scope }
            : undefined,
          undefined,
          () => hookStopTurn,
        );
        if (outcome.kind === 'returned') {
          const delivery = resultDelivery(outcome.result);
          if (delivery) pendingDeliveries.add(delivery);
        }
        hookStopTurn ??= outcome.hookStopTurn;
        // Forwarded calls keep their wire identity; result handling and journals
        // use the native executor, including Team activity and bounded previews.
        const executedCall = this.#activeToolControllers.get(toolCall.id)?.executedCall ?? executedCalls[ordinal]!;
        executedCalls[ordinal] = executedCall;
        // Snapshot before the next sequential Tool can remove or overwrite the source.
        // Keep the native Tool outcome untouched: image delivery is a separate observation.
        imageObservations[ordinal] = outcome.kind === "returned" && outcome.hookFeedback === undefined
          ? await snapshotToolImages(outcome.result, toolCall.id, this.#modelImages, controller.signal)
          : [];
        renderedResults[ordinal] = outcome.kind === "returned"
          ? outcome.hookFeedback ?? this.#registry.renderModelResult(executedCall.name, outcome.result) : undefined;
        if (outcome.kind === 'returned' && outcome.hookFeedback !== undefined &&
          ['read_file', 'run_skill'].includes(executedCall.name)) {
          // The replacement is visible feedback, not evidence that the original
          // file bytes were delivered. Keep the native outcome in the journal.
          renderedResults[ordinal] = JSON.stringify({ source_replaced: true }) + '\n\n[instructions]\n' + outcome.hookFeedback;
        }
        if (renderedResults[ordinal] !== undefined) renderedResults[ordinal] = omitToolImageDataFromText(renderedResults[ordinal]!);
        if (outcome.kind === 'returned' && !outcome.resultError && outcome.hookFeedback === undefined &&
          ['read_file', 'run_skill'].includes(executedCall.name)) {
          const locator = `tool-result://${encodeURIComponent(this.#identity.sessionId)}/${encodeURIComponent(this.#identity.turnId)}/${encodeURIComponent(toolCall.id)}`;
          renderedResults[ordinal] = withFileSourceLocator(renderedResults[ordinal] ?? serializeNativeToolResult(outcome.result), locator);
        }
        if (outcome.kind === 'returned' && outcome.resultError && outcome.hookFeedback === undefined) {
          // Keep recovery facts at the front of budgeted output; the native
          // response remains unchanged in its execution record.
          renderedResults[ordinal] = JSON.stringify({ runtimeError: projectFailure(outcome.resultError, outcome.execution) }) + '\n\n' +
            (renderedResults[ordinal] ?? serializeNativeToolResult(modelFacingNativeToolResult(outcome.result, executedCall.name)));
        }
        const receipts = imageObservations[ordinal]!.flatMap(observation => observation.receipt ? [observation.receipt] : []);
        if (receipts.length && outcome.kind === 'returned') {
          renderedResults[ordinal] = (renderedResults[ordinal] ?? JSON.stringify(omitToolImageData(outcome.result))) +
            '\n\n' + JSON.stringify({ runtime_image_files: receipts });
        }
        // Assistant messages retain the requested call; execution facts retain the
        // arguments actually admitted and run after trusted PreToolUse rewrites.
        appReferences[ordinal] = this.#executionStore && outcome.kind === 'returned' && outcome.hookFeedback === undefined
          ? modelMcpAppReference(this.#registry, executedCall.name, outcome.result, { ...this.#identity, toolCallId: executedCall.id }) : undefined;
        const modelText = appReferences[ordinal]
          ? `${renderedResults[ordinal] ?? serializeNativeToolResult(modelFacingNativeToolResult(outcome.kind === 'returned' ? outcome.result : null, executedCall.name))}\n\n${appReferences[ordinal]}`
          : renderedResults[ordinal];
        this.#executionStore?.record(executedCall, executionIdentity, outcome, modelText);
        this.#appendToolOutcome(executedCall, executionIdentity, outcome);
        return outcome;
      } finally {
        this.#activeToolControllers.delete(toolCall.id);
        detachAbort();
      }
    };
    // Commands can activate turn-scoped restrictions across execution channels.
    const sequential = toolCalls.some(call => ['run_plugin_command', 'run_skill'].includes(targetFor(call)));
    const outcomes: ToolExecutionOutcome[] = new Array(toolCalls.length);
    for (const phase of toolExecutionPhases(toolCalls, targetFor, name => this.#registry.resolve(name)?.deliveryBoundary === true)) {
      const execute = (ordinal: number) => executeOne(toolCalls[ordinal]!, ordinal);
      const results = sequential ? await executeSequentially(phase, execute) : await executeByChannel(
        phase, execute,
        ordinal => this.#registry.executionChannel(targetFor(toolCalls[ordinal]!)),
        ordinal => this.#registry.isParallelSafe(targetFor(toolCalls[ordinal]!)),
      );
      phase.forEach((ordinal, index) => { outcomes[ordinal] = results[index]!; });
    }
    const nativeResults = outcomes.map((outcome) =>
      outcome.kind === "returned" ? outcome.result : { runtimeError: outcome.error }
    );
    const modelResults = nativeResults.map((result, ordinal): ModelToolResult => {
      const name = executedCalls[ordinal]!.name;
      const text = renderedResults[ordinal];
      const outcome = outcomes[ordinal]!;
      if (outcome.kind !== 'returned') {
        return { content: serializeNativeToolResult(modelFacingNativeToolResult(result, name)), format: 'json',
          failure: projectFailure(outcome.error, outcome.execution) };
      }
      if (outcome.resultError && outcome.hookFeedback === undefined && text !== undefined) {
        const failure = projectFailure(outcome.resultError, outcome.execution);
        const prefix = JSON.stringify({ runtimeError: failure }) + '\n\n';
        return { content: text, format: 'text', failure, appReference: appReferences[ordinal],
          projectPreview: maxChars => {
            const budget = Math.max(0, maxChars - prefix.length);
            const preview = !imageObservations[ordinal]?.length ? this.#registry.projectModelResult(name, result, budget) : undefined;
            return prefix + (preview ?? diagnosticExcerpt(text.slice(prefix.length), budget));
          } };
      }
      if ((name === "mcp_search" || name === 'get_tool_schema') && outcome.hookFeedback === undefined) {
        return { content: serializeNativeToolResult(result), format: "mcp_discovery" };
      }
      if (name === 'read_archived_tool_result' && outcome.hookFeedback === undefined) {
        return { content: serializeNativeToolResult(result), format: 'archive_read' };
      }
      if (outcome.hookFeedback === undefined && !outcome.resultError &&
          !imageObservations[ordinal]?.length && this.#registry.resolve(name)?.projectModelPage) {
        const page = name === 'search_plugins' && input.request && input.contextMessages
          ? modelPluginSearchResult(result, input.request, input.contextMessages) : result;
        return { content: text ?? serializeNativeToolResult(modelFacingNativeToolResult(result, name)),
          format: text === undefined ? 'json' : 'text', appReference: appReferences[ordinal],
          projectPage: maxChars => this.#registry.projectModelPage(name, page, maxChars, executedCalls[ordinal]) };
      }
      return text === undefined
        ? { content: serializeNativeToolResult(modelFacingNativeToolResult(result, name)), format: "json", appReference: appReferences[ordinal] }
        : { content: text, format: "text", appReference: appReferences[ordinal],
          ...(outcome.hookFeedback === undefined &&
              !imageObservations[ordinal]?.length && this.#registry.resolve(name)?.projectModelResult
            ? { previewBudget: this.#executionStore ? archivedResultBudget(name, result) : undefined,
                projectPreview: (maxChars: number) => this.#registry.projectModelResult(name, result, maxChars) } : {}) };
    });
    const ingressBudget = Number.isInteger(input.modelContextIngressBudgetTokens) &&
        Number(input.modelContextIngressBudgetTokens) >= 0
      ? Number(input.modelContextIngressBudgetTokens)
      : undefined;
    const minimumResultChars = modelResults.reduce<number>((total, result, ordinal) =>
      total + projectNativeToolResult(
        result,
        this.#identity.sessionId,
        this.#identity.turnId,
        toolCalls[ordinal]!.id,
        0,
      ).length, 0);
    // Deduplicate within each result: even identical images from different calls
    // belong to their respective call and each attachment consumes image budget.
    const imageCandidateCount = Math.min(4, imageObservations.reduce((total, observations) =>
      total + new Set(observations.flatMap(item => 'image' in item ? [item.image.url] : [])).size, 0));
    const structuralTokenReserve = toolCalls.length * TOOL_MESSAGE_OVERHEAD_TOKENS;
    const availablePayloadTokens = ingressBudget === undefined
      ? undefined
      : Math.max(0, ingressBudget - structuralTokenReserve);
    const visionEnabled = input.request?.requestCapabilities?.vision !== false;
    const maxModelImages = !visionEnabled ? 0 : availablePayloadTokens === undefined
      ? 4
      : Math.min(
          imageCandidateCount,
          Math.floor(
            Math.max(0, availablePayloadTokens - minimumResultChars) /
              MODEL_IMAGE_INPUT_ESTIMATED_TOKENS,
          ),
        );
    const maxTotalResultChars = availablePayloadTokens === undefined
      ? undefined
      : Math.max(
          minimumResultChars,
          availablePayloadTokens - maxModelImages * MODEL_IMAGE_INPUT_ESTIMATED_TOKENS,
        );
    const projectedResults = projectNativeToolResults(
      modelResults,
      toolCalls,
      this.#identity.sessionId,
      this.#identity.turnId,
      maxTotalResultChars,
    );
    let remainingImages = maxModelImages;
    for (const [ordinal, projectedResult] of projectedResults.entries()) {
      const toolCall = toolCalls[ordinal]!;
      const delivery = toolImageDelivery(imageObservations[ordinal] ?? [], remainingImages, visionEnabled);
      remainingImages -= delivery.images.length;
      toolMessages.push({
        role: "tool",
        toolCallId: toolCall.id,
        content: delivery.receipt ? `${projectedResult}\n\n${delivery.receipt}` : projectedResult,
        ...(delivery.images.length ? { images: delivery.images } : {}),
      });
    }
    const hookMessages = toolHookMessages(outcomes);
    const successful = outcomes.map(outcome => outcome.kind === 'returned' && !outcome.resultError &&
      !outcome.rejectToolResult && outcome.hookFeedback === undefined ? outcome : undefined);
    const approvals = successful.map((outcome, index) => outcome && executedCalls[index]?.name === 'subagent'
      ? silentChildApproval(outcome.result) : undefined);
    const delivered = successful.map(outcome => outcome ? resultDelivery(outcome.result) : undefined);
    for (const content of reminders.keys()) this.#displayReminders.add(content);
    return {
      messages: [...toolMessages, ...hookMessages, ...reminders.values()],
      successfulTools: successful.flatMap((outcome, index) => outcome ? [executedCalls[index]!.name] : []),
      // Only native, direct, unchanged and settled calls qualify for shortening
      // arguments in a future checkpoint. No changes to today's model messages.
      recordedExecutions: successful.map((outcome, index) => {
        const facts = outcome?.execution;
        const name = toolCalls[index]!.name;
        if (!outcome || outcome.inputRewritten || name !== executedCalls[index]!.name ||
            !facts?.action || facts.dispatch !== 'returned' || facts.result !== 'known') return;
        if (facts.action.kind === 'command')
          return terminalToolOutcome(name, outcome.result) === 'succeeded' ? facts : undefined;
        return facts.effects === 'recorded' ? facts : undefined;
      }),
      ...(approvals.length && !hookMessages.length && approvals.every((id): id is string => id !== undefined) ? { childApprovals: approvals } : {}),
      taskResultReferences: delivered.map((delivery, index) => delivery?.references(String(toolMessages[index]?.content ?? '')) ?? []),
      requiresDeliveryCheckpoint: delivered.some(delivery => delivery?.requiresCheckpoint === true),
      releaseDeliveries: () => { for (const delivery of pendingDeliveries) delivery.release(); },
      commitDeliveries: async () => {
        try {
          await Promise.all(delivered.map((delivery, index) => delivery?.commit(String(toolMessages[index]?.content ?? ''))));
        } finally { for (const delivery of pendingDeliveries) delivery.release(); }
      },
      hookStopTurn: outcomes.find(outcome => outcome.hookStopTurn)?.hookStopTurn,
    };
    } catch (error) {
      for (const delivery of pendingDeliveries) delivery.release();
      throw error;
    }
  }

  #hasConcurrentPermissionAdmission(toolCall: ToolCall, toolCalls: ToolCall[], targetFor: (call: ToolCall) => string): boolean {
    const registration = this.#registry.resolve(targetFor(toolCall));
    if (registration?.manifest.effect_kind !== "desktop_control") return false;
    return toolCalls.some((candidate) => {
      if (candidate.id === toolCall.id) return false;
      const candidateRegistration = this.#registry.resolve(targetFor(candidate));
      if (!candidateRegistration?.authorize) return false;
      const sameChannel = this.#registry.executionChannel(targetFor(candidate)) ===
        this.#registry.executionChannel(targetFor(toolCall));
      return !sameChannel || (
        this.#registry.isParallelSafe(targetFor(candidate)) &&
        this.#registry.isParallelSafe(targetFor(toolCall))
      );
    });
  }

  #executionIdentity(
    input: { round: number; assistantMessageId: string },
    ordinal: number,
  ): ToolExecutionIdentity {
    return {
      ...this.#identity,
      round: input.round,
      ordinal,
      assistantMessageId: input.assistantMessageId,
    };
  }

  #appendPermissionAnswer(
    answer: RuntimePermissionAnswer & { toolCallId: string },
  ): RuntimeEvent {
    const source = this.#permissionEventSource(answer.permissionId);
    const answeredBy = answer.answeredBy ?? 'user';
    if (answer.decision === "deny") {
      return this.#eventLog.append(this.#permissionIdentity(answer.permissionId), {
        kind: "permission_rejected",
        payload: {
          permissionId: answer.permissionId,
          toolCallId: answer.toolCallId,
          reason: `${answeredBy}_rejected`,
          answeredBy,
          ...source,
        },
      });
    }
    if (answer.decision === "cancel") {
      return this.#eventLog.append(this.#permissionIdentity(answer.permissionId), {
        kind: "permission_cancelled",
        payload: {
          permissionId: answer.permissionId,
          toolCallId: answer.toolCallId,
          reason: `${answeredBy}_cancelled`,
          answeredBy,
          ...source,
        },
      });
    }
    return this.#eventLog.append(this.#permissionIdentity(answer.permissionId), {
      kind: "permission_answered",
      payload: {
        permissionId: answer.permissionId,
        toolCallId: answer.toolCallId,
        answerId: answer.answerId,
        answeredBy,
        grantedCapabilityIds: answer.grantedCapabilityIds,
        ...source,
      },
    });
  }

  #permissionEventSource(permissionId: string) {
    if (this.#delegationApprovals.has(permissionId)) return { ...this.#permissionSource, permissionRouting: 'parent' as const };
    return this.#humanPermissions.has(permissionId)
      ? { ...this.#permissionSource, permissionRouting: 'user' as const } : this.#permissionSource;
  }

  #permissionIdentity(permissionId: string) {
    return this.#delegationApprovals.has(permissionId) ? this.#identity : this.#permissionEventIdentity;
  }

  #appendToolOutcome(
    toolCall: ToolCall,
    executionIdentity: ToolExecutionIdentity,
    outcome: ToolExecutionOutcome,
  ): RuntimeEvent {
    const action = outcome.execution?.action;
    const payload = { ...toolIdentity(toolCall, executionIdentity), ...(action && { action }) };
    if (outcome.kind === "cancelled") {
      return this.#eventLog.append(this.#identity, {
        kind: "tool_cancelled",
        payload: { ...payload, reason: outcome.error.code },
      });
    }
    if (outcome.kind === "returned") {
      return this.#eventLog.append(this.#identity, {
        kind: "tool_returned",
        payload: { ...payload, ...(outcome.resultError ? { resultError: outcome.resultError } : {}) },
      });
    }
    return this.#eventLog.append(this.#identity, {
      kind: "tool_failed",
      payload: {
        ...payload,
        error: outcome.error,
      },
    });
  }
}

/** Scheduling hint only; the coordinator validates the envelope and target. */
function scheduledToolName(call: ToolCall, turn?: Parameters<typeof resolveScheduledToolName>[2]): string {
  try { return resolveScheduledToolName(call.name, JSON.parse(call.argumentsText), turn); }
  catch { return call.name; /* Malformed arguments are rejected by normal admission. */ }
}

function projectNativeToolResult(
  result: ModelToolResult,
  sessionId: string,
  turnId: string,
  toolCallId: string,
  maxChars = result.previewBudget ?? DEFAULT_TOOL_RESULT_MAX_CHARS,
): string {
  const suffix = result.appReference ? `\n\n${result.appReference}` : '';
  const body = projectNativeToolResultBody(result, sessionId, turnId, toolCallId, Math.max(0, maxChars - suffix.length));
  return body + suffix;
}

function projectNativeToolResultBody(
  result: ModelToolResult,
  sessionId: string,
  turnId: string,
  toolCallId: string,
  maxChars?: number,
): string {
  if (result.format === 'archive_read') {
    const projected = projectArchivedToolResult(result.content, maxChars ?? DEFAULT_TOOL_RESULT_MAX_CHARS);
    if (projected !== undefined) return projected;
  }
  if (result.format === 'mcp_discovery') {
    const projected = projectMcpDiscoveryResult(result.content, maxChars);
    if (projected !== undefined) return projected;
  }
  maxChars ??= DEFAULT_TOOL_RESULT_MAX_CHARS;
  if (result.failure) maxChars = Math.min(maxChars, DIAGNOSTIC_CHARS);
  const page = result.projectPage?.(maxChars);
  if (page !== undefined) return page;
  const serialized = result.content;
  if (serialized.length <= maxChars) return serialized;
  const locator = `tool-result://${encodeURIComponent(sessionId)}/${encodeURIComponent(turnId)}/${encodeURIComponent(toolCallId)}`;
  const receipt = {
    archived: true,
    locator,
    originalChars: serialized.length + (result.appReference ? result.appReference.length + 2 : 0),
    preview: "",
  };
  if (result.failure && result.format === 'json') {
    const projected = JSON.stringify(failurePreview({ ...receipt, runtimeError: result.failure }, serialized, maxChars));
    return projected.length < serialized.length ? projected : serialized;
  }
  const renderReceipt = (preview: string) => result.format === "text"
    ? `${JSON.stringify({ archived: true, locator, originalChars: receipt.originalChars, format: "text" })}\n\n${preview}`
    : serializeNativeToolResult({ ...receipt, preview });
  const minimumPreview = result.projectPreview?.(0) ?? '';
  const receiptChars = renderReceipt(minimumPreview).length;
  if (receiptChars >= serialized.length) return serialized;
  if (maxChars <= receiptChars) return renderReceipt(minimumPreview);
  const preview = result.projectPreview?.(maxChars - renderReceipt('').length);
  if (preview !== undefined) return renderReceipt(preview);
  let lower = 0;
  let upper = Math.min(serialized.length, maxChars - receiptChars);
  while (lower < upper) {
    const middle = Math.ceil((lower + upper) / 2);
    if (renderReceipt(serialized.slice(0, middle)).length <= maxChars) lower = middle;
    else upper = middle - 1;
  }
  return renderReceipt(serialized.slice(0, lower));
}

function projectNativeToolResults(
  results: ModelToolResult[],
  toolCalls: ToolCall[],
  sessionId: string,
  turnId: string,
  maxTotalChars?: number,
): string[] {
  const desired = results.map((result, index) => projectNativeToolResult(
    result,
    sessionId,
    turnId,
    toolCalls[index]!.id,
  ));
  if (maxTotalChars === undefined) return desired;
  const desiredChars = desired.map((result) => result.length);
  if (desiredChars.reduce((total, chars) => total + chars, 0) <= maxTotalChars) {
    return desired;
  }
  const minimum = results.map((result, index) => projectNativeToolResult(
    result,
    sessionId,
    turnId,
    toolCalls[index]!.id,
    0,
  ));
  const allocations = minimum.map((result) => result.length);
  let remaining = Math.max(
    0,
    maxTotalChars - allocations.reduce((total, chars) => total + chars, 0),
  );
  while (remaining > 0) {
    const active = allocations
      .map((allocated, index) => ({ index, needed: desiredChars[index]! - allocated }))
      .filter((entry) => entry.needed > 0);
    if (active.length === 0) break;
    const share = Math.max(1, Math.floor(remaining / active.length));
    let distributed = 0;
    for (const entry of active) {
      const added = Math.min(entry.needed, share, remaining - distributed);
      allocations[entry.index] += added;
      distributed += added;
      if (distributed >= remaining) break;
    }
    if (distributed === 0) break;
    remaining -= distributed;
  }
  return results.map((result, index) => projectNativeToolResult(
    result,
    sessionId,
    turnId,
    toolCalls[index]!.id,
    allocations[index],
  ));
}

function serializeNativeToolResult(result: unknown): string {
  return JSON.stringify(result) ?? "null";
}

export function modelFacingNativeToolResult(result: unknown, toolName: string): unknown {
  const failure = result as { runtimeError?: { details?: { resultValidationFailed?: boolean; rawResult?: unknown } } } | null;
  const details = failure?.runtimeError?.details;
  if (details?.resultValidationFailed === true && details.rawResult && typeof details.rawResult === 'object' && !Array.isArray(details.rawResult)) {
    const { _meta, ...rawResult } = details.rawResult as Record<string, unknown>;
    // Retain the original error/result in the journal; UI-only metadata stays out of model context.
    return omitToolImageData({ ...failure, runtimeError: { ...failure?.runtimeError, details: { ...details, rawResult } } });
  }
  if (toolName !== "inject_image_input" || !result || typeof result !== "object" || Array.isArray(result)) {
    return omitToolImageData(result);
  }
  // In particular, do not replace a failed injection's recoverable runtimeError with an empty receipt.
  if ((result as Record<string, unknown>).queued !== true) return result;
  const attachedImages = nativeImageArtifacts(result).filter(isModelInputImageArtifact).length;
  return {
    queued: (result as Record<string, unknown>).queued === true,
    attached_images: attachedImages,
  };
}

async function snapshotToolImages(
  result: unknown,
  toolCallId: string,
  store: ModelImageStore,
  signal: AbortSignal,
): Promise<ToolImageObservation[]> {
  const observations = await snapshotMcpImages(result, toolCallId, store, signal);
  for (const artifact of nativeImageArtifacts(result).filter(isModelInputImageArtifact).slice(0, 4)) {
    try {
      const url = await store.snapshot(artifact.modelInputUrl ?? artifact.path ?? artifact.uri!, signal);
      const detail = artifact.detail;
      observations.push({ image: { url, ...(detail === "low" || detail === "high" ? { detail } : {}) } });
    } catch (error) {
      observations.push({ error: {
        toolCallId,
        code: error instanceof ModelImageInputError ? error.code : "image_input_unavailable",
        message: error instanceof Error ? error.message : "Tool image could not be attached. Inject a complete image file again.",
      } });
    }
  }
  return observations;
}

function toolImageDelivery(observations: ToolImageObservation[], maxImages: number, visionEnabled: boolean) {
  const unique = new Map(observations.flatMap(item => 'image' in item ? [[item.image.url, item.image] as const] : []));
  const images = [...unique.values()].slice(0, Math.max(0, maxImages));
  const attached = new Set(images.map(image => image.url));
  const errors = observations.flatMap(item => 'error' in item ? [item.error] : []);
  const receipts = observations.flatMap(item => item.receipt ? [{ ...item.receipt,
    status: 'error' in item ? 'failed' : attached.has(item.image.url) ? 'attached' : !visionEnabled ? 'vision_disabled' : 'attachment_budget',
  }] : []);
  const omittedImages = unique.size - images.length;
  return {
    images,
    receipt: errors.length || receipts.length || omittedImages ? JSON.stringify({
      source: "runtime_image_delivery", attachedImages: images.length,
      ...(errors.length ? { imageInputErrors: errors } : {}),
      ...(receipts.length ? { imageReceipts: receipts } : {}),
      ...(omittedImages ? { omittedImages, reason: !visionEnabled ? "vision_disabled" : "attachment_budget" } : {}),
    }) : undefined,
  };
}

function isModelInputImageArtifact(
  artifact: ReturnType<typeof nativeImageArtifacts>[number],
): boolean {
  return artifact.type === "image" &&
    artifact.modelInput === true &&
    (
      typeof artifact.path === "string" && artifact.path.trim().length > 0 ||
      typeof artifact.uri === "string" && artifact.uri.trim().length > 0
    );
}

function nativeImageArtifacts(result: unknown): Array<{
  type: string;
  path?: string;
  uri?: string;
  modelInput?: boolean;
  modelInputUrl?: string;
  detail?: unknown;
}> {
  if (!result || typeof result !== "object" || Array.isArray(result)) return [];
  const value = result as Record<string, unknown>;
  const structured = value.structuredContent && typeof value.structuredContent === "object"
    ? value.structuredContent as Record<string, unknown>
    : value;
  if (!Array.isArray(structured.artifacts)) return [];
  return structured.artifacts.flatMap((candidate) => {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return [];
    const artifact = candidate as Record<string, unknown>;
    const metadata = artifact.metadata && typeof artifact.metadata === "object"
      ? artifact.metadata as Record<string, unknown>
      : {};
    return [{
      type: String(artifact.type ?? ""),
      ...(typeof artifact.path === "string" ? { path: artifact.path } : {}),
      ...(typeof artifact.uri === "string" ? { uri: artifact.uri } : {}),
      modelInput: metadata.model_input === true,
      ...(typeof metadata.model_input_url === "string" ? { modelInputUrl: metadata.model_input_url } : {}),
      detail: metadata.detail,
    }];
  });
}

function forwardAbort(
  signal: AbortSignal | undefined,
  controller: AbortController,
): () => void {
  if (!signal) return () => undefined;
  const abort = () => controller.abort(signal.reason);
  if (signal.aborted) abort();
  else signal.addEventListener("abort", abort, { once: true });
  return () => signal.removeEventListener("abort", abort);
}

async function executeSequentially<TInput, TOutput>(values: TInput[], execute: (value: TInput, index: number) => Promise<TOutput>): Promise<TOutput[]> {
  const results: TOutput[] = [];
  for (const [index, value] of values.entries()) results.push(await execute(value, index));
  return results;
}

async function executeByChannel<TInput, TOutput>(
  values: TInput[],
  execute: (value: TInput, index: number) => Promise<TOutput>,
  channelFor: (value: TInput) => string,
  parallelSafe: (value: TInput) => boolean,
): Promise<TOutput[]> {
  const channels = new Map<string, Array<{ value: TInput; index: number }>>();
  values.forEach((value, index) => {
    const channel = channelFor(value);
    const entries = channels.get(channel) ?? [];
    entries.push({ value, index });
    channels.set(channel, entries);
  });
  const output: TOutput[] = new Array(values.length);
  await Promise.all([...channels.values()].map(async (entries) => {
    let batch: Promise<void>[] = [];
    for (const { value, index } of entries) {
      if (parallelSafe(value)) batch.push(execute(value, index).then(result => { output[index] = result; }));
      else { await Promise.all(batch); batch = []; output[index] = await execute(value, index); }
    }
    await Promise.all(batch);
  }));
  return output;
}

function toolIdentity(
  toolCall: ToolCall,
  identity: ToolExecutionIdentity,
): {
  toolCallId: string;
  toolName: string;
  ordinal: number;
  assistantMessageId?: string;
  display?: ToolExecutionIdentity['display'];
} {
  return {
    toolCallId: toolCall.id,
    toolName: toolCall.name,
    ordinal: identity.ordinal,
    assistantMessageId: identity.assistantMessageId,
    display: identity.display,
  };
}
