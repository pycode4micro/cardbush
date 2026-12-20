import { hasFixedChildCatalog } from './hostAgentContext.js';
import { isEventRead } from './teamEvent.js';
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from 'node:util';
import { collectAssetOutputs } from './assetTools.js';

import { mcpSchemaRequiredError, mcpToolWasDiscovered } from './mcpToolDiscovery.js';
import { builtinSchemaRequiredError, nativeToolSchemaIsCurrent } from './builtinToolDisclosure.js';
import {
  BUSH_ACTION_MANIFEST_PROTOCOL,
  toolActionSchema,
  returnedToolError,
  type ActionManifest,
  type RuntimePermissionAnswer,
  type ToolCall,
  type ToolDisplay,
  type ToolErrorKind,
  type RuntimeToolError,
  type WorkspaceChange,
  type ToolExecutionFacts,
  type ModelMessage,
} from "@cardbush/bush-protocol";

import type { PermissionResolver, ToolPermissionRequest, ToolRegistry } from "./toolRegistry.js";
import type { ToolHandlerContext, ToolPermissionWaitObserver } from "./toolRegistry.js";
import { BUSH_TOOL_CALL_PROTOCOL } from "@cardbush/bush-protocol";
import { settleAtAbort } from "./abortSettlement.js";
import type { PluginHookResult } from './pluginExtensions.js';
import { pluginCommandDeniesTool } from './pluginCommandTools.js';
import { childAgentToolDenial, isChildDelegationApproval } from './childAgentPolicy.js';
import { presetAllows } from './registeredAgentPresets.js';
import { displayTitleCallHint, extensionTitleField, stripToolDisplayTitle } from './toolDisplay.js';
import { boundModelTools } from './toolPresentation.js';
import { resolveUiLanguage, uiText } from '@cardbush/platform/i18n';
import { webToolDenial } from './webToolPolicy.js';
import { ToolResourceScheduler, toolResourceScheduler } from './toolResourceScheduler.js';
import { resolveExecutionFacts, toolFailureFacts, withToolFailureFacts } from './toolFailureFacts.js';
import { resolveToolReferenceName, toolNotExposedFacts } from './toolReferenceNames.js';
import { annotateToolRouteRecovery } from './toolRouteRecovery.js';
import { mcpSchedulingResources } from './toolScheduling.js';
import { resultDelivery, transferResultDelivery, type ResultDelivery } from './taskResultDelivery.js';
import { transferChildApproval } from './childApproval.js';

interface ExecutionTrace {
  inputRewritten?: true;
  action?: ToolExecutionFacts['action'];
  dispatched: boolean;
  nestedDispatched: boolean;
  nestedEffects: ToolExecutionFacts['effects'];
  nestedUncertain: boolean;
  denied: boolean;
  failureFacts?: ReturnType<typeof toolFailureFacts>;
  releaseAdmission?: () => void;
}

export interface ToolExecutionHooks {
  before: (context: { toolCall: ToolCall; input: unknown; turn?: ToolHandlerContext['turn']; signal?: AbortSignal }) => Promise<PluginHookResult>;
  permission?: (context: { toolCall: ToolCall; input: unknown; reason: string; signal?: AbortSignal }) => Promise<PluginHookResult>;
  after: (context: { toolCall: ToolCall; input: unknown; turn?: ToolHandlerContext['turn']; signal?: AbortSignal; outcome: ToolExecutionOutcome }) => Promise<PluginHookResult>;
}

export interface ToolExecutionIdentity {
  requestId: string;
  sessionId: string;
  turnId: string;
  round: number;
  ordinal: number;
  assistantMessageId?: string;
  display?: ToolDisplay;
}

export interface ToolExecutionObserver {
  running?: (toolCall: ToolCall, identity: ToolExecutionIdentity, executingCall: ToolCall, action?: ToolExecutionFacts['action']) => void;
  completed?: (toolCall: ToolCall, identity: ToolExecutionIdentity, outcome: ToolExecutionOutcome) => void;
}

export type ToolExecutionOutcome = { execution?: ToolExecutionFacts; inputRewritten?: true; hookMessages?: string[]; hookFeedback?: string; hookStopTurn?: string; rejectToolResult?: boolean } & (
  | {
      kind: "returned";
      activity?: import('./toolActivity.js').ToolActivity;
      result: unknown;
      resultError?: RuntimeToolError;
      workspaceChanges: WorkspaceChange[];
      actionManifest?: ActionManifest;
    }
  | {
      kind: "failed" | "cancelled";
      error: RuntimeToolError;
      workspaceChanges: WorkspaceChange[];
      actionManifest?: ActionManifest;
    });

export interface ToolExecutionCoordinatorOptions {
  registry: ToolRegistry;
  permissions: PermissionResolver;
  observer?: ToolExecutionObserver;
  capabilities?: RuntimeCapabilityStore;
  capabilitySessionId?: string;
  hooks?: ToolExecutionHooks;
  isTurnAttachment?: ToolHandlerContext['isTurnAttachment'];
  parentWorkspaceAuthority?: ToolHandlerContext['parentWorkspaceAuthority'];
}

export interface RuntimeCapabilityStore {
  hasAll(sessionId: string, capabilityIds: string[]): boolean;
  grant(sessionId: string, capabilityIds: string[]): void;
}

/** Append Hook context only after the complete tool-result batch. */
export function toolHookMessages(outcomes: Iterable<Pick<ToolExecutionOutcome, 'hookMessages'>>): ModelMessage[] {
  return [...outcomes].flatMap(outcome => (outcome.hookMessages ?? []).map(content => ({
    role: 'developer' as const, name: 'plugin_hook_feedback', content,
  })));
}

export class ToolExecutionCoordinator {
  readonly #registry: ToolRegistry;
  readonly #permissions: PermissionResolver;
  readonly #observer: ToolExecutionObserver;
  readonly #capabilities?: RuntimeCapabilityStore;
  readonly #capabilitySessionId?: string;
  readonly #hooks?: ToolExecutionHooks;
  readonly #isTurnAttachment?: ToolHandlerContext['isTurnAttachment'];
  readonly #parentWorkspaceAuthority?: ToolHandlerContext['parentWorkspaceAuthority'];
  readonly #turnGrants = new Set<string>();
  readonly #admissions = new ToolResourceScheduler();

  constructor(options: ToolExecutionCoordinatorOptions) {
    this.#registry = options.registry;
    this.#permissions = options.permissions;
    this.#observer = options.observer ?? {};
    this.#capabilities = options.capabilities;
    this.#capabilitySessionId = options.capabilitySessionId?.trim() || undefined;
    this.#hooks = options.hooks;
    this.#isTurnAttachment = options.isTurnAttachment;
    this.#parentWorkspaceAuthority = options.parentWorkspaceAuthority;
  }

  async execute(
    toolCall: ToolCall, identity: ToolExecutionIdentity, signal?: AbortSignal,
    turn?: ToolHandlerContext['turn'], parentLifecycle?: { toolCall: ToolCall; identity: ToolExecutionIdentity },
    dispatchStop?: () => string | undefined,
    onPermissionWait?: ToolPermissionWaitObserver,
    nestedInput = false,
  ): Promise<ToolExecutionOutcome> {
    const trace: ExecutionTrace = { dispatched: false, nestedDispatched: false, nestedEffects: 'none', nestedUncertain: false, denied: false };
    let outcome: ToolExecutionOutcome;
    try { outcome = await this.executeAttempt(toolCall, identity, signal, turn, parentLifecycle, trace, dispatchStop, onPermissionWait, nestedInput); }
    finally { trace.releaseAdmission?.(); }
    const error = outcome.kind === 'returned' ? outcome.resultError : outcome.error;
    const mutating = outcome.actionManifest?.mutating ?? this.#registry.resolve(toolCall.name)?.manifest.mutating ?? true;
    const execution = resolveExecutionFacts(outcome.kind, error, trace, mutating, outcome.workspaceChanges.length > 0);
    if (error) {
      if (execution.effects === 'none' && execution.dispatch === 'not_started') {
        if (error.code === 'tool_not_exposed') error.details = { ...error.details, ...toolNotExposedFacts };
        if (outcome.kind === 'returned' && outcome.result && typeof outcome.result === 'object') {
          withToolFailureFacts(outcome.result, { ...execution, dispatch: 'not_started' });
        }
        annotateToolRouteRecovery(error, toolCall, turn?.contextMessages ?? []);
      }
    }
    return { ...outcome, ...(trace.inputRewritten && { inputRewritten: true }), execution };
  }

  private async executeAttempt(
    toolCall: ToolCall,
    identity: ToolExecutionIdentity,
    signal?: AbortSignal,
    turn?: ToolHandlerContext["turn"],
    parentLifecycle?: { toolCall: ToolCall; identity: ToolExecutionIdentity },
    trace: ExecutionTrace = { dispatched: false, nestedDispatched: false, nestedEffects: 'none', nestedUncertain: false, denied: false },
    dispatchStop?: () => string | undefined,
    onPermissionWait?: ToolPermissionWaitObserver,
    nestedInput = false,
  ): Promise<ToolExecutionOutcome> {
    if (signal?.aborted) return cancelledResult('turn_cancelled');
    const requestPermission = async (request: ToolPermissionRequest) => {
      onPermissionWait?.(toolCall.id, true);
      try {
        return await this.#permissions.request({ ...request, toolCallId: parentLifecycle?.toolCall.id ?? toolCall.id, executionToolCallId: toolCall.id }, signal);
      } finally { onPermissionWait?.(toolCall.id, false); }
    };
    const initialStop = dispatchStop?.();
    if (initialStop) return failedResult('plugin_hook_stopped', initialStop, undefined, {}, 'permission');
    if (turn?.request.metadata.toolExecutionPolicy === 'none') {
      return failedResult('tools_disabled', 'All tools are disabled by this service.', undefined, {}, 'permission');
    }
    if (turn?.request.metadata.toolExecutionPolicy === 'web_restricted') {
      try {
        const denial = await webToolDenial(turn.request, toolCall.name, JSON.parse(toolCall.argumentsText));
        if (denial) return failedResult('web_tool_denied', denial, undefined, {}, 'permission');
      } catch { return failedResult('web_tool_denied', 'Invalid restricted tool invocation.', undefined, {}, 'permission'); }
    }
    if (
      turn &&
      !turn.request.tools.some((definition) => definition.name === toolCall.name)
    ) {
      return failedResult(
        "tool_not_exposed",
        displayTitleCallHint(toolCall.name) ?? `Tool ${toolCall.name} is not exposed to this Turn.`,
      );
    }
    const registration = this.#registry.resolve(toolCall.name);
    if (turn?.request.metadata.teamEventTurn) {
      const { teamRunId, childToolAllowlist } = turn.request.metadata;
      if (!teamRunId || !Array.isArray(childToolAllowlist) || !childToolAllowlist.includes(toolCall.name) ||
        (toolCall.name !== 'team_submit' && !isEventRead(this.#registry, toolCall.name)))
        return failedResult('tool_not_exposed', 'Tool outside the approved Team event scope.', undefined, {}, 'permission');
    } else if (turn?.request.metadata.agentThreadServiceTurn && turn.request.metadata.eventChildReadTurn) {
      const allowed = turn.request.metadata.childToolAllowlist;
      if (!Array.isArray(allowed) || !allowed.includes(toolCall.name) || !isEventRead(this.#registry, toolCall.name))
        return failedResult('tool_not_exposed', 'Tool outside the approved event read scope.', undefined, {}, 'permission');
    } else if (turn?.request.metadata.agentThreadServiceTurn &&
        (registration?.registrationOwner !== 'runtime_mcp' || !registration.mcpHook)) {
      return failedResult('tool_not_exposed', 'This service turn only allows its bound MCP actions.', undefined, {}, 'permission');
    }
    if (registration?.sessionScope && registration.sessionScope !== identity.sessionId) return failedResult('tool_not_exposed', 'This tool belongs to another Agent session.');
    if (registration?.mcpHook?.modelVisible === false && turn?.request.metadata.mcpAppInvocation !== true) return failedResult('tool_not_exposed', 'This MCP tool is available only to its app interface.');
    if (!registration) {
      return failedResult(
        "tool_not_registered",
        displayTitleCallHint(toolCall.name) ?? `Tool ${toolCall.name} is not registered in this Runtime host.`,
      );
    }
    if (turn && !presetAllows(turn.request, registration)) {
      return failedResult('tool_not_exposed', 'The current Agent policy does not expose this tool.');
    }
    if (turn && (hasFixedChildCatalog(turn.request) || registration.registrationOwner?.startsWith('extension:')) &&
      !isDeepStrictEqual(turn.request.tools.find(tool => tool.name === toolCall.name), registration.definition)) {
      const message = 'The tool definition changed after the model request started. This call was not dispatched. Use the current definition on the next turn.';
      return failedResult('tool_definition_changed', message, undefined, { inputDispatched: false });
    }

    const childDenial = childAgentToolDenial(turn?.request, registration, identity);
    if (childDenial) return failedResult(childDenial.code, childDenial.message, undefined,
      { agentRole: 'child', toolName: toolCall.name }, 'permission');
    if (turn && !mcpToolWasDiscovered(this.#registry, turn.request, toolCall.name)) {
      const error = mcpSchemaRequiredError(toolCall.name);
      return failedResult(error.code, error.message, undefined, error.details);
    }
    if (turn && !nativeToolSchemaIsCurrent(this.#registry, turn.request, toolCall.name)) {
      const error = builtinSchemaRequiredError(toolCall.name);
      return failedResult(error.code, error.message, undefined, error.details);
    }

    const hooks = registration.delegatesToolExecution ? undefined : this.#hooks;
    let parsedArguments: unknown;
    try {
      const originalArguments = JSON.parse(toolCall.argumentsText);
      const field = parentLifecycle || nestedInput ? null : extensionTitleField(registration,
        turn && boundModelTools(turn.request).find(entry => this.#registry.hostToolName(entry.name) === toolCall.name),
        turn?.request.metadata.mcpToolDiscovery === true);
      parsedArguments = stripToolDisplayTitle(originalArguments, registration.definition, field);
      if (parsedArguments !== originalArguments) toolCall = { ...toolCall, argumentsText: JSON.stringify(parsedArguments) };
    } catch (error) {
      return failedResult(
        "tool_arguments_invalid_json",
        errorMessage(error),
        undefined,
        {},
        "protocol",
      );
    }

    let input: unknown;
    let hookResult: PluginHookResult = { messages: [] };
    const actionManifest: ActionManifest = {
      protocol: BUSH_ACTION_MANIFEST_PROTOCOL,
      manifest_id: manifestId(identity, toolCall.id),
      ...registration.manifest,
    };
    const position = registration.orderAdmissionByResource && registration.resources ? this.#admissions.reserveOrder() : undefined;
    try {
      input = registration.decodeInput(parsedArguments);
      if (registration.forwardToolCall) {
        if (pluginCommandDeniesTool(turn?.request, toolCall.name)) return failedResult('plugin_command_tool_disallowed', `Tool ${toolCall.name} is disabled by the active plugin Command.`, undefined, {}, 'permission');
        const target = registration.forwardToolCall({ input, turn, sessionId: identity.sessionId });
        if (this.#registry.resolve(target.name)?.forwardToolCall) return failedResult('nested_tool_disallowed', 'Invocation envelopes cannot forward to another invocation envelope.');
        // Preserve the wire call/result pair and permission anchor, but run every
        // native gate and journal the target with the same call identity.
        return this.executeAttempt({ ...toolCall, name: target.name, argumentsText: JSON.stringify(target.input) }, identity,
          signal, turn, parentLifecycle ?? { toolCall, identity }, trace, dispatchStop, onPermissionWait);
      }
      if (hooks) {
        hookResult = await hooks.before({ toolCall, input: parsedArguments, turn, signal });
        if (hookResult.blocked) return { ...failedResult('plugin_hook_blocked', hookResult.blocked, undefined, {}, 'permission'), hookMessages: hookResult.messages, hookStopTurn: hookResult.stopTurn };
        if (hookResult.updatedInput !== undefined) {
          trace.inputRewritten = true;
          parsedArguments = hookResult.updatedInput;
          input = registration.decodeInput(parsedArguments);
          toolCall = { ...toolCall, argumentsText: JSON.stringify(parsedArguments) };
        }
      }
      const webDenial = await webToolDenial(turn?.request, toolCall.name, parsedArguments);
      if (webDenial) return failedResult('web_tool_denied', webDenial, undefined, {}, 'permission');
      if (position && registration.resources) {
        // Only siblings wait for an approval here. The shared workspace lease
        // is still acquired after approval and its identity check stays in force.
        try {
          const resources = await registration.resources({ ...identity, toolCall, input, actionManifest, signal, turn, checkWorkspacePath: this.#registry.checkWorkspacePath });
          trace.releaseAdmission = await position.acquire(resources.map(resource => ({
            ...resource, key: JSON.stringify([identity.sessionId, identity.turnId, resource.key]),
          })), signal);
        } catch (error) {
          if (signal?.aborted || isAbortError(error)) return cancelledResult('tool_queue_cancelled', actionManifest);
          return failedResult(errorCode(error, 'tool_admission_exception'), errorMessage(error), actionManifest, errorDetails(error));
        }
        const stopped = dispatchStop?.();
        if (stopped) return failedResult('plugin_hook_stopped', stopped, actionManifest, {}, 'permission');
      }
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) return cancelledResult('plugin_hook_cancelled');
      return failedResult(
        errorCode(error, "tool_arguments_schema_invalid"),
        errorMessage(error),
        undefined,
        errorDetails(error),
        "protocol",
      );
    } finally { position?.skip(); }
    if (pluginCommandDeniesTool(turn?.request, toolCall.name)) return failedResult('plugin_command_tool_disallowed', `Tool ${toolCall.name} is disabled by the active plugin Command.`, actionManifest, {}, 'permission');
    let capabilityIds: string[] = [];
    // Human-opened Shadows have no approval surface. Keep all ordinary
    // gates and grants, but never enqueue an unanswerable broker request.
    const shadow = turn?.request.metadata.shadowMode;
    const noApprovalSurface = shadow === 'readonly' || shadow === 'fork';
    const unavailable = () => failedResult('shadow_permission_unavailable',
      uiText(resolveUiLanguage(turn?.request.metadata.uiLanguage))('shadowRuntime.additionalPermissionUnavailable'),
      actionManifest, {}, 'permission');
    if (hookResult.ask) {
      if (noApprovalSurface) return unavailable();
      try {
        const answer = await requestPermission({ reason: hookResult.ask,
          actions: ['plugin_hook.confirm_tool'], targets: [], capabilityIds: [] });
        if (answer.decision === 'cancel') return cancelledResult('plugin_hook_permission_cancelled', actionManifest);
        if (answer.decision === 'deny') return failedResult('plugin_hook_permission_rejected', hookResult.ask, actionManifest, {}, 'permission');
      } catch (error) {
        if (signal?.aborted || isAbortError(error)) return cancelledResult('plugin_hook_permission_cancelled', actionManifest);
        return failedResult('plugin_hook_permission_failed', errorMessage(error), actionManifest, {}, 'permission');
      }
    }
    if (registration.authorize) {
      let admission;
      try {
        // Session workspace binding narrows ordinary taskRoots to one conversation.
        // Web attachments belong to the account's personal folder across conversations.
        // The immutable web gate above has already canonicalized and checked this read;
        // give the native read admission that same scope without altering the live turn.
        const personalRead = turn?.request.metadata.toolExecutionPolicy === 'web_restricted' &&
          ['read_file', 'inject_image_input'].includes(toolCall.name);
        const admissionTurn = personalRead ? { ...turn!, request: { ...turn!.request,
          metadata: { ...turn!.request.metadata, taskRoots: turn!.request.metadata.webReadRoots } } } : turn;
        admission = await settleAtAbort(
          Promise.resolve(registration.authorize({
            requestId: identity.requestId,
            sessionId: identity.sessionId,
            turnId: identity.turnId,
            toolCall,
            input,
            actionManifest,
            signal,
            turn: admissionTurn,
            checkWorkspacePath: this.#registry.checkWorkspacePath,
            isTurnAttachment: this.#isTurnAttachment,
            parentWorkspaceAuthority: this.#parentWorkspaceAuthority,
          })),
          signal,
          "Tool admission was cancelled.",
        );
      } catch (error) {
        if (isAbortError(error)) {
          return cancelledResult("tool_admission_cancelled", actionManifest);
        }
        return failedResult(
          errorCode(error, "tool_admission_exception"),
          errorMessage(error),
          actionManifest,
          errorDetails(error),
          errorCode(error, "") ? "tool" : "runtime",
        );
      }
      if (admission.kind === "deny") {
        return failedResult(
          admission.code,
          admission.message,
          actionManifest,
          admission.details,
          "permission",
        );
      }
      if (admission.kind === "ask") {
        const request = admission.request;
        const parent = this.#parentWorkspaceAuthority;
        const outsideParentScope = request.outsideParentScope && (!parent || !this.#capabilities?.hasAll(parent.sessionId, permissionGrantKeys(request)));
        const permission = outsideParentScope ? { ...request, requiresHuman: true } : request;
        const humanRequired = permission.requiresHuman === true;
        const parentRequired = isChildDelegationApproval(permission);
        const fullControl = !parentRequired && !humanRequired && turn?.request.permissionMode === "all_free";
        const capabilitySessionId = this.#capabilitySessionId ?? identity.sessionId;
        const grantKeys = permissionGrantKeys(permission);
        const turnGrant = admission.request.reuseApprovalForTurn
          ? JSON.stringify([identity.sessionId, identity.turnId, grantKeys]) : undefined;
        if (fullControl) {
          capabilityIds = [...admission.request.capabilityIds];
        } else if (!parentRequired && (turnGrant ? this.#turnGrants.has(turnGrant) : this.#capabilities?.hasAll(capabilitySessionId, grantKeys))) {
          capabilityIds = [...admission.request.capabilityIds];
        } else {
          if (turn?.request.metadata.pluginAgentDontAsk === true) return failedResult('plugin_agent_permission_denied', 'This Agent is configured to deny requests that need additional permission.', actionManifest, {}, 'permission');
          let answer: Pick<RuntimePermissionAnswer, 'decision' | 'grantedCapabilityIds' | 'answeredBy'>;
          let approvedByHook = false;
          try {
            const hookPermission = await hooks?.permission?.({ toolCall, input: parsedArguments, reason: admission.request.reason, signal });
            if (hookPermission) hookResult.messages.push(...hookPermission.messages);
            if (hookPermission?.permissionDecision === 'deny') return failedResult('plugin_hook_permission_rejected', hookPermission.blocked ?? 'Permission denied by a trusted hook.', actionManifest, {}, 'permission');
            approvedByHook = !parentRequired && !humanRequired && hookPermission?.permissionDecision === 'allow';
            if (!approvedByHook && noApprovalSurface) return unavailable();
            answer = approvedByHook
              ? { decision: 'allow_once', grantedCapabilityIds: [...admission.request.capabilityIds] }
              : await requestPermission(permission);
          } catch (error) {
            if (isAbortError(error)) {
              return cancelledResult(
                "permission_request_cancelled",
                actionManifest,
              );
            }
            return failedResult(
              "permission_request_failed",
              errorMessage(error),
              actionManifest,
              {},
              "permission",
            );
          }
          if (answer.decision === "deny") {
            const answeredBy = answer.answeredBy ?? 'user';
            return failedResult(
              "permission_rejected",
              `The ${answeredBy === 'parent' ? 'parent Agent' : 'user'} rejected this action. Do not retry it through another tool, indirect execution, or a broader permission request. Continue with a materially safer alternative, or report what remains blocked.`,
              actionManifest,
              { answeredBy },
              "permission",
            );
          }
          if (answer.decision === "cancel") {
            return cancelledResult(
              "permission_request_cancelled",
              actionManifest,
            );
          }
          capabilityIds = [...answer.grantedCapabilityIds];
          if (turnGrant) {
            if (!approvedByHook && !signal?.aborted && admission.request.capabilityIds.every(id => capabilityIds.includes(id))) {
              this.#turnGrants.add(turnGrant);
            }
          } else if (answer.decision === "allow_session") {
            this.#capabilities?.grant(capabilitySessionId, grantKeys);
          }
        }
      } else {
        capabilityIds = [...(admission.capabilityIds ?? [])];
      }
    }

    if (signal?.aborted) {
      return cancelledResult("turn_cancelled", actionManifest);
    }
    if ((registration.mcpHook || registration.registrationOwner?.startsWith('extension:')) && this.#registry.resolve(toolCall.name) !== registration) {
      return failedResult('tool_definition_changed', 'The plugin changed while awaiting execution. This call was not dispatched. Use the current tool definition before calling again.', actionManifest, { inputDispatched: false });
    }
    // Ordinary delegation belongs to the caller's receipt. Only explicitly
    // recorded (for example background) calls have an independent lifecycle.
    const lifecycle = parentLifecycle ?? { toolCall, identity };
    let nativeResult: unknown;
    let releaseResources: (() => void) | undefined;
    const nestedHookMessages: string[] = [], nestedHookFeedback: string[] = [];
    let nestedHookStopTurn: string | undefined;
    const workspaceChanges: WorkspaceChange[] = [];
    const nestedDeliveries = new Set<ResultDelivery>();
    try {
      let nestedOrdinal = 0;
      const resources = [...mcpSchedulingResources(registration),
        ...(await registration.resources?.({ ...identity, toolCall, input, actionManifest, signal, turn, checkWorkspacePath: this.#registry.checkWorkspacePath }) ?? [])];
      if (resources.length) {
        releaseResources = await toolResourceScheduler(this.#registry).acquire(resources, signal);
      }
      signal?.throwIfAborted();
      // A resumed machine may resolve an approval before the deadline timer runs.
      const expiresAt = turn?.request.metadata.friendsExpiresAt;
      if (typeof expiresAt === 'string' && Date.now() >= Date.parse(expiresAt)) {
        return failedResult('event_expired', 'The scheduled occurrence expired before dispatch.', actionManifest, { inputDispatched: false });
      }
      const queuedStop = dispatchStop?.();
      if (queuedStop) return failedResult('plugin_hook_stopped', queuedStop, actionManifest, {}, 'permission');
      if ((registration.mcpHook || registration.registrationOwner?.startsWith('extension:')) && this.#registry.resolve(toolCall.name) !== registration) {
        return failedResult('tool_definition_changed', 'The plugin changed while queued. Load its current definition before calling again.', actionManifest, { inputDispatched: false });
      }
      if (registration.describeAction && lifecycle.toolCall.id === toolCall.id) {
        try {
          const action = registration.describeAction(input);
          if (action) trace.action = toolActionSchema.safeParse(action).data;
        } catch { /* An unavailable label must never suppress dispatch. */ }
      }
      this.#observer.running?.(lifecycle.toolCall, lifecycle.identity, toolCall, trace.action);
      trace.dispatched = true;
      const execution = Promise.resolve(registration.execute({
          requestId: identity.requestId,
          sessionId: identity.sessionId,
          turnId: identity.turnId,
          toolCall,
          input,
          actionManifest,
          capabilityIds,
          signal,
          turn,
          checkWorkspacePath: this.#registry.checkWorkspacePath,
          isTurnAttachment: this.#isTurnAttachment,
          parentWorkspaceAuthority: this.#parentWorkspaceAuthority,
          invokeTool: async (name, input, nestedOptions) => {
            if (turn?.request.metadata.teamEventTurn) throw Object.assign(Error('event_tool_not_allowed'), { code: 'tool_not_exposed' });
            name = resolveToolReferenceName(name, turn);
            if (this.#registry.resolve(name)?.nestedCallable === false) throw Object.assign(new Error(`Tool ${name} must be called directly, not nested.`), { code: 'nested_tool_disallowed' });
            if (nestedOrdinal >= 128 || toolCall.id.split(':child:').length > 8) throw Object.assign(new Error('Nested tool call limit exceeded.'), { code: 'nested_tool_limit' });
            if (nestedHookStopTurn) throw Object.assign(new Error(nestedHookStopTurn), { code: 'plugin_hook_blocked' });
            const nestedCall: ToolCall = {
              protocol: BUSH_TOOL_CALL_PROTOCOL,
              id: `${toolCall.id}:child:${nestedOrdinal}`,
              name,
              argumentsText: JSON.stringify(input),
            };
            const nestedIdentity = {
              ...identity,
              ordinal: identity.ordinal * 1000 + (++nestedOrdinal),
            };
            const nestedSignal = nestedOptions?.signal ? AbortSignal.any([...(signal ? [signal] : []), nestedOptions.signal]) : signal;
            let releaseAdmission: (() => void) | undefined;
            try {
              let queuedFailure: ToolExecutionOutcome | undefined;
              if (nestedOptions?.scheduling) {
                try { releaseAdmission = await nestedOptions.scheduling.scheduler.acquire(nestedOptions.scheduling.resources, nestedSignal); }
                catch (error) {
                  queuedFailure = nestedSignal?.aborted || isAbortError(error) ? cancelledResult('tool_queue_cancelled')
                    : failedResult('tool_queue_failed', errorMessage(error));
                }
              }
              // A preceding call's Hook may have stopped this batch while it queued.
              const stopped = nestedHookStopTurn ?? dispatchStop?.();
              if (!queuedFailure && stopped) queuedFailure = failedResult('plugin_hook_stopped', stopped, undefined, {}, 'permission');
              if (queuedFailure) {
                const execution: ToolExecutionFacts = { dispatch: 'not_started', effects: 'none', result: 'known', recovery: 'do_not_retry' };
                queuedFailure.execution = execution;
                if (queuedFailure.kind !== 'returned') queuedFailure.error.details = { ...queuedFailure.error.details, execution };
              }
              const nested = queuedFailure ?? await this.execute(nestedCall, nestedIdentity, nestedSignal, turn,
                nestedOptions?.record ? undefined : lifecycle, () => nestedHookStopTurn ?? dispatchStop?.(),
                nestedOptions?.onPermissionWait ?? onPermissionWait, true);
              trace.nestedDispatched ||= nested.execution?.dispatch !== 'not_started';
              if (nested.kind === 'returned') {
                const delivery = resultDelivery(nested.result);
                if (delivery) nestedDeliveries.add(delivery);
              }
              if (nested.execution?.effects === 'recorded' || trace.nestedEffects === 'none' && nested.execution?.effects === 'possible') trace.nestedEffects = nested.execution.effects;
              trace.nestedUncertain ||= nested.execution?.result === 'unknown';
              trace.denied ||= nested.kind !== 'returned' && nested.error.kind === 'permission';
              if (nestedOptions?.record) this.#observer.completed?.(nestedCall, nestedIdentity, nested);
              if (nested.execution) nestedOptions?.onReceipt?.(nestedCall.id, nested.execution,
                nested.kind === 'returned' ? (nested.hookFeedback === undefined && !nested.rejectToolResult ? nested.resultError : undefined) : nested.error);
              nestedOptions?.onHooks?.(nested.hookMessages ?? [], nested.hookStopTurn);
              nestedHookMessages.push(...(nested.hookMessages ?? []));
              nestedHookStopTurn ??= nested.hookStopTurn;
              if (nestedOptions?.onHooks && nested.hookStopTurn) throw Object.assign(new Error(nested.hookStopTurn), { code: 'plugin_hook_stopped' });
              if (nested.kind === "returned") {
                if (!nestedOptions?.record) workspaceChanges.push(...nested.workspaceChanges);
                if (nested.rejectToolResult) throw Object.assign(new Error(nested.hookFeedback), { code: 'plugin_hook_result_blocked' });
                if (nested.hookFeedback !== undefined) nestedHookFeedback.push(nested.hookFeedback);
                return nested.result;
              }
              const failure = Object.assign(new Error(nested.error.message), {
                ...(nested.kind === 'cancelled' ? { name: 'AbortError' } : {}),
                code: nested.error.code,
                details: nested.error.details,
              });
              // Carry only coordinator-owned facts across delegation, never facts
              // asserted by a remote tool's JSON or error details.
              throw registration.delegatesToolExecution && nested.execution ? withToolFailureFacts(failure, {
                ...(nested.execution.dispatch === 'not_started' ? { dispatch: 'not_started' } : {}),
                effects: nested.execution.effects, result: nested.execution.result, recovery: nested.execution.recovery,
              }) : failure;
            } finally { releaseAdmission?.(); }
          },
          recordWorkspaceChange: (change) => workspaceChanges.push(change),
        }));
      // Cancelling the observer cannot prove that an executor stopped. Keep its
      // resource lease until the actual handler settles, even if it ignores abort.
      const release = releaseResources;
      const releaseAdmission = trace.releaseAdmission;
      releaseResources = undefined;
      trace.releaseAdmission = undefined;
      void execution.then(value => {
        release?.();
        releaseAdmission?.();
        for (const delivery of nestedDeliveries) if (delivery !== resultDelivery(value)) delivery.release();
        if (signal?.aborted) resultDelivery(value)?.release();
      }, () => { release?.(); releaseAdmission?.(); for (const delivery of nestedDeliveries) delivery.release(); });
      nativeResult = await settleAtAbort(
        execution,
        signal,
        "Tool execution was cancelled.",
      );
    } catch (error) {
      trace.failureFacts = toolFailureFacts(error);
      if (isAbortError(error)) {
        return { ...cancelledResult("tool_execution_cancelled", actionManifest), workspaceChanges };
      }
      const failed = failedResult(
        errorCode(error, "tool_execution_exception"),
        errorMessage(error),
        actionManifest,
        errorDetails(error),
        "tool",
      );
      failed.hookStopTurn = nestedHookStopTurn;
      failed.hookMessages = nestedHookMessages;
      if (hooks) {
        try {
          const post = await hooks.after({ toolCall, input: parsedArguments, turn, signal, outcome: failed });
          failed.hookMessages = [...hookResult.messages, ...nestedHookMessages, ...post.messages];
          failed.hookStopTurn = post.stopTurn ?? nestedHookStopTurn;
        } catch (postError) { failed.hookMessages = [...hookResult.messages, ...nestedHookMessages, `Plugin hook failed after tool failure: ${errorMessage(postError)}`]; }
      }
      failed.workspaceChanges = workspaceChanges;
      return failed;
    } finally {
      releaseResources?.();
    }

    let stableResult: unknown;
    let stableWorkspaceChanges: WorkspaceChange[];
    try {
      stableResult = snapshotJsonValue(nativeResult);
      transferResultDelivery(nativeResult, stableResult);
      transferChildApproval(nativeResult, stableResult);
      stableWorkspaceChanges = workspaceChanges.map(
        (change) => snapshotJsonValue(change) as WorkspaceChange,
      );
    } catch (error) {
      resultDelivery(nativeResult)?.release();
      return failedResult(
        "tool_native_result_not_json_serializable",
        errorMessage(error),
        actionManifest,
        {},
        "protocol",
      );
    }

    const resultError = returnedToolError(toolCall.name, stableResult, Boolean(registration.mcpHook));
    if (resultError) trace.failureFacts = toolFailureFacts(nativeResult);
    const outcome: ToolExecutionOutcome = {
      kind: "returned",
      result: stableResult,
      ...(resultError ? { resultError } : {}),
      workspaceChanges: stableWorkspaceChanges,
      actionManifest,
      hookStopTurn: nestedHookStopTurn,
      ...(nestedHookMessages.length ? { hookMessages: nestedHookMessages } : {}),
      ...(nestedHookFeedback.length ? { hookFeedback: nestedHookFeedback.join('\n') } : {}),
    };
    if (hooks) {
      try {
        const post = await hooks.after({ toolCall, input: parsedArguments, turn, signal, outcome });
        outcome.hookMessages = [...hookResult.messages, ...nestedHookMessages, ...post.messages];
        outcome.hookFeedback = post.toolFeedback ?? (nestedHookFeedback.length ? nestedHookFeedback.join('\n') : undefined);
        outcome.rejectToolResult = post.rejectToolResult;
        outcome.hookStopTurn = post.stopTurn ?? nestedHookStopTurn;
      } catch (postError) { outcome.hookMessages = [...hookResult.messages, `Plugin hook failed after tool execution; the tool's completed result remains valid: ${errorMessage(postError)}`]; }
    }
    if (registration.activity && !resultError && !outcome.rejectToolResult && outcome.hookFeedback === undefined && !outcome.hookStopTurn) {
      // Accounting failures must never change a committed tool result.
      try {
        const activity = registration.activity(input, stableResult);
        if (activity) outcome.activity = activity;
      } catch { /* No verified evidence, no extra credit. */ }
    }
    if (registration.mcpHook && !registration.mcpHook.readOnly && registration.manifest.mutating !== false &&
        !resultError && !outcome.rejectToolResult && !signal?.aborted) {
      const assets = await collectAssetOutputs(this.#registry,{turn,sessionId:identity.sessionId},stableResult,parsedArguments,identity.turnId+':'+toolCall.id,signal);
      if (assets && stableResult && typeof stableResult === 'object') Object.assign(stableResult,{ asset_library:assets });
    }
    return outcome;
  }
}

// Capability IDs are tool-owned labels, not proof of the resource the user
// approved. Only the internal grant cache uses these bound keys; native Tool
// inputs, permission events, and handler capability IDs stay unchanged.
function permissionGrantKeys(request: ToolPermissionRequest): string[] {
  const actions = [...new Set(request.actions.map((action) => action.trim()))].sort();
  const targets = [...new Set(request.targets.map((target) =>
    JSON.stringify([target.kind, target.value.trim()]),
  ))].sort();
  return request.capabilityIds.map((id) => `permission:${createHash("sha256")
    .update(JSON.stringify([id.trim(), actions, targets, ...(request.requiresHuman ? ['human'] : [])]))
    .digest("hex")}`);
}

function manifestId(identity: ToolExecutionIdentity, toolCallId: string): string {
  return `attempt:${identity.turnId}:${identity.round}:${toolCallId}`;
}

function failedResult(
  code: string,
  message: string,
  actionManifest?: ActionManifest,
  details: Record<string, unknown> = {},
  kind: ToolErrorKind = "runtime",
): ToolExecutionOutcome {
  const error = runtimeError(kind, code, message, details);
  return {
    kind: "failed",
    actionManifest,
    workspaceChanges: [],
    error,
  };
}

function cancelledResult(
  reason: string,
  actionManifest?: ActionManifest,
): ToolExecutionOutcome {
  return {
    kind: "cancelled",
    actionManifest,
    workspaceChanges: [],
    error: runtimeError("cancelled", reason, "Tool execution was cancelled.", {}),
  };
}

function runtimeError(
  kind: ToolErrorKind,
  code: string,
  message: string,
  details: Record<string, unknown>,
): RuntimeToolError {
  let stableDetails: Record<string, unknown>;
  try {
    stableDetails = snapshotJsonValue(details) as Record<string, unknown>;
  } catch (error) {
    stableDetails = {
      detailsSerializationError: errorMessage(error),
    };
  }
  return { kind, code, message, details: stableDetails };
}

function errorCode(error: unknown, fallback: string): string {
  try {
    if (error && typeof error === "object" && "code" in error) {
      const candidate = String(Reflect.get(error, "code") ?? "").trim();
      if (candidate) return candidate;
    }
  } catch {
    // A thrown value is untrusted. Fall back to the Runtime-owned code.
  }
  return fallback;
}

function errorDetails(error: unknown): Record<string, unknown> {
  if (!error || typeof error !== "object") return {};
  const details: Record<string, unknown> = {};
  try {
    const declared = Reflect.get(error, "details");
    if (declared && typeof declared === "object" && !Array.isArray(declared)) {
      Object.assign(details, snapshotJsonValue(declared));
    }
  } catch (cause) {
    details.detailsSerializationError = errorMessage(cause);
  }
  for (const key of ["name", "path", "syscall", "stage", "phase"] as const) {
    try {
      const value = Reflect.get(error, key);
      if (typeof value === "string") details[key] = value;
    } catch {
      // Ignore hostile accessors on thrown values.
    }
  }
  for (const key of ['status', 'retryable'] as const) {
    try { const value = Reflect.get(error, key); if (key === 'status' ? typeof value === 'number' && Number.isInteger(value) : typeof value === 'boolean') details[key] = value; } catch { /* Hostile accessors are not evidence. */ }
  }
  return details;
}

function errorMessage(error: unknown): string {
  try {
    if (error instanceof Error && typeof error.message === "string") return error.message;
    return String(error);
  } catch {
    return "Unknown Tool error.";
  }
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function assertJsonValue(value: unknown, ancestors = new Set<object>()): void {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    return;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("Tool results require finite numbers.");
    // -0 is valid JSON (and JSON.parse preserves it). The snapshot below
    // canonicalizes it to 0 for model delivery and persistence without mutating
    // tool-owned data. Reject only numbers JSON would silently replace with null.
    return;
  }
  if (typeof value !== "object") {
    throw new Error(`Tool results cannot contain ${typeof value} values.`);
  }
  if (ancestors.has(value)) throw new Error("Tool results cannot contain cycles.");
  ancestors.add(value);
  if (Array.isArray(value)) {
    const keys = Reflect.ownKeys(value);
    if (keys.some((key) => typeof key === "symbol")) {
      throw new Error("Tool result arrays cannot contain symbol properties.");
    }
    for (let index = 0; index < value.length; index += 1) {
      if (!Object.hasOwn(value, index)) {
        throw new Error("Tool result arrays cannot contain sparse entries.");
      }
      assertJsonDataProperty(value, String(index), ancestors);
    }
    if (keys.some((key) => key !== "length" && !isCanonicalArrayIndex(key, value.length))) {
      throw new Error("Tool result arrays cannot contain custom properties.");
    }
  } else {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new Error("Tool results must contain only plain JSON objects.");
    }
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key === "symbol") {
        throw new Error("Tool result objects cannot contain symbol properties.");
      }
      assertJsonDataProperty(value, key, ancestors);
    }
  }
  ancestors.delete(value);
}

function assertJsonDataProperty(
  owner: object,
  key: string,
  ancestors: Set<object>,
): void {
  const descriptor = Object.getOwnPropertyDescriptor(owner, key);
  if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) {
    throw new Error("Tool results require enumerable data properties.");
  }
  assertJsonValue(descriptor.value, ancestors);
}

function isCanonicalArrayIndex(key: string | symbol, length: number): boolean {
  if (typeof key !== "string" || !/^(?:0|[1-9]\d*)$/.test(key)) return false;
  const index = Number(key);
  return Number.isSafeInteger(index) && index >= 0 && index < length && String(index) === key;
}

function snapshotJsonValue(value: unknown): unknown {
  assertJsonValue(value);
  return JSON.parse(JSON.stringify(value));
}
