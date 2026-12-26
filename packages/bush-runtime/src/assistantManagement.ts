import { ASSISTANT_MANAGEMENT_TOOLS, PERSONAL_ASSISTANT_SESSION, type AssistantManagementSnapshot, type ModelRequest,
  type RuntimeSessionTurnRequest, type RuntimePermissionAnswer, type ToolCall, type ToolDefinition } from '@cardbush/bush-protocol';
import type { ToolRegistry } from './toolRegistry.js';
import { ToolExecutionCoordinator, type RuntimeCapabilityStore, type ToolExecutionIdentity, type ToolExecutionHooks, type ToolExecutionOutcome } from './toolExecutionCoordinator.js';
import { resultDelivery } from './taskResultDelivery.js';
import { RuntimePermissionBroker } from './runtimePermissionBroker.js';
import type { ToolExecutionStore } from './toolExecutionStore.js';
import type { CoordinationStore } from './coordinationStore.js';
import { pluginSearchPage, synchronizeMcpDiscovery } from './mcpToolDiscovery.js';
import { projectBuiltinDefinitions } from './builtinToolDisclosure.js';
import { stripToolDisplayTitle } from './toolDisplay.js';
import { createToolNameScope } from './toolReferenceNames.js';
import { pluginCommandDeniesTool } from './pluginCommandTools.js';
import { isDirectManagementMcp } from './registeredAgentPresets.js';

const allowed = new Set<string>(ASSISTANT_MANAGEMENT_TOOLS);
const disclosureNames = ['get_tool_schema', 'call_tool'] as const;
const disclosureDescriptions = {
  get_tool_schema: 'Read Assistant-owned tool contracts. Use name with optional action, names for default definitions, or requests for up to 16 {name, action} pairs in one call. Actions have separate schemas. MCP entries marked catalog_only are not callable here.',
  call_tool: 'Invoke an Assistant-owned management tool or advanced action using its exact name and the arguments returned by the complete definition. Load that definition in an earlier round. All existing permissions and receipts apply.',
} satisfies Record<(typeof disclosureNames)[number], string>;

/** Uses the ordinary validators, permission grants and receipts, without a child or a second scheduler. */
export class AssistantManagement {
  private pending = new Map<string, AssistantManagementSnapshot['permissions'][number]>();
  private identities = new Map<string, ToolExecutionIdentity>();
  private executions = new Map<string, string>();
  private permissions: RuntimePermissionBroker;
  constructor(private options: {
    registry: ToolRegistry; executions: ToolExecutionStore; capabilities: RuntimeCapabilityStore;
    coordination: () => CoordinationStore;
    childPermissions?: () => AssistantManagementSnapshot['permissions'];
    hooks?: (request: ModelRequest) => ToolExecutionHooks;
    onPermissionState?: (sessionId: string, executionId: string, waiting: boolean) => void;
  }) {
    this.permissions = new RuntimePermissionBroker({
      onRequested: request => {
        const identity = this.identities.get(request.toolCallId)!;
        this.pending.set(request.permissionId, { permissionId: request.permissionId, toolCallId: request.toolCallId,
          sessionId: identity.sessionId, turnId: identity.turnId,
          request: { reason: request.reason, actions: request.actions, targets: request.targets,
            requestedCapabilityIds: request.capabilityIds, scope: request.scope } });
        this.permissionState(identity, request.toolCallId);
      },
      onAnswered: answer => this.clearPermission(answer.permissionId),
      onCancelled: request => this.clearPermission(request.permissionId),
    });
  }
  private clearPermission(permissionId: string) {
    const pending = this.pending.get(permissionId);
    this.pending.delete(permissionId);
    if (pending) this.permissionState(pending, pending.toolCallId);
  }
  private permissionState(identity: { sessionId: string }, toolCallId: string) {
    const executionId = this.executions.get(toolCallId);
    if (executionId) this.options.onPermissionState?.(identity.sessionId, executionId,
      [...this.pending.values()].some(item => this.executions.get(item.toolCallId) === executionId));
  }
  toolNameScope(request: ModelRequest) {
    return createToolNameScope(request, name => this.hasRegistration(name), this.options.registry);
  }
  hasRegistration(name: string) { return !!this.options.registry.resolve(name); }
  definitions(parent: RuntimeSessionTurnRequest) {
    if (parent.sessionId !== PERSONAL_ASSISTANT_SESSION || parent.metadata.agentRole === 'child' || parent.metadata.toolExecutionPolicy === 'none') return [];
    const request: ModelRequest = { ...parent, protocol: 'bush.model_request.v1', messages: [] };
    const localOwner = !parent.metadata.botSourceRef && !(Array.isArray(parent.metadata.botSourceRefs) && parent.metadata.botSourceRefs.length);
    const catalog = this.options.registry.definitions().filter(tool => allowed.has(tool.name) ||
      (localOwner && !parent.metadata.assistantReportId && tool.name === 'read_conversation_history') ||
      parent.metadata.toolExecutionPolicy !== 'web_restricted' && (this.isManagementMcp(tool.name) ||
        localOwner && tool.name === 'search_plugins'));
    return catalog.filter(tool => parent.tools.some(item => item.name === tool.name) &&
      this.options.registry.resolve(tool.name)?.modelAvailable?.(request) !== false);
  }
  private isManagementMcp(name: string) {
    const registration = this.options.registry.resolve(name);
    if (isDirectManagementMcp(registration)) return true;
    return registration?.registrationOwner === `bridge:${PERSONAL_ASSISTANT_SESSION}` &&
      registration.manifest?.operation === 'bridge.plugin.call' && registration.mcpHook?.modelVisible !== false;
  }
  projectModelDefinitions(parent: RuntimeSessionTurnRequest, tools: ToolDefinition[], fallbackTools: ReadonlySet<ToolDefinition>) {
    const request: ModelRequest = { ...parent, protocol: 'bush.model_request.v1', messages: [], tools };
    // Discover product MCP tools through the gateway without changing the provider's top-level catalog.
    const declared = tools.filter(tool => !isDirectManagementMcp(this.options.registry.resolve(tool.name)));
    return projectBuiltinDefinitions(this.options.registry, request, declared, fallbackTools);
  }
  private disclosureDefinitions(parent: RuntimeSessionTurnRequest) {
    if (parent.sessionId !== PERSONAL_ASSISTANT_SESSION || parent.metadata.agentRole === 'child' ||
        ['none', 'web_restricted'].includes(String(parent.metadata.toolExecutionPolicy))) return [];
    const request: ModelRequest = { ...parent, protocol: 'bush.model_request.v1', messages: [] };
    const definitions = disclosureNames.flatMap(name => {
      const registration = this.options.registry.resolve(name);
      return registration && parent.tools.some(tool => tool.name === name) && registration.modelAvailable?.(request) !== false
        ? [{ ...registration.definition, description: disclosureDescriptions[name] }] : [];
    });
    return definitions.length === disclosureNames.length ? definitions : [];
  }
  delegationWithDisclosure(parent: RuntimeSessionTurnRequest, nativeTools: ToolDefinition[]) {
    const hasManagementSchemas = this.definitions(parent).some(tool => {
      const registration = this.options.registry.resolve(tool.name);
      return registration?.deferredSchema || registration?.projectModelDefinition || this.isManagementMcp(tool.name);
    });
    return nativeTools.length || hasManagementSchemas ? [...nativeTools, ...this.disclosureDefinitions(parent)] : nativeTools;
  }
  private disclosureRequest(parent: RuntimeSessionTurnRequest, request: ModelRequest, nativeTools: ToolDefinition[]): ModelRequest {
    const candidates = [...nativeTools, ...this.definitions(parent), ...this.disclosureDefinitions(parent)];
    const hasTool = (name: string) => request.tools.some(item => this.options.registry.hostToolName(item.name) === name);
    const scope = { hasTool, canRecall: disclosureNames.every(hasTool) };
    const tools = candidates.flatMap(tool => {
      const registration = this.options.registry.resolve(tool.name);
      return registration && (!registration.mcpHook || this.isManagementMcp(tool.name)) && parent.tools.some(item => item.name === tool.name) &&
        registration.modelAvailable?.(request) !== false && (hasTool(tool.name) ||
          scope.canRecall && (isDirectManagementMcp(registration) || registration.deferredSchema || registration.projectModelDefinition?.(registration.definition, scope) === null))
        ? [registration.definition] : [];
    });
    return { ...request, tools, metadata: { ...request.metadata, mcpModelToolSnapshot: {
      identity: JSON.stringify([request.sessionId, request.turnId]), tools: request.tools } } };
  }
  /** The child catalog is evaluated against the full parent turn. Annotate only
   * its visible page with the Assistant's narrower direct and recallable scope. */
  projectSubagentOptions(value: unknown, parent: RuntimeSessionTurnRequest, request: ModelRequest, nativeTools: ToolDefinition[]) {
    if (!value || typeof value !== 'object') return value;
    const page = value as Record<string, unknown>;
    if (!Array.isArray(page.tools) && !('skill_discovery' in page)) return value;
    const direct = new Set(request.tools.map(tool => tool.name));
    for (const tool of this.disclosureRequest(parent, request, nativeTools).tools) direct.add(tool.name);
    const projected = { ...page };
    if (!direct.has('search_plugins')) delete projected.skill_discovery;
    if (Array.isArray(page.tools)) projected.tools = page.tools.map(row =>
      typeof row?.name === 'string' ? { ...row, assistant_available: direct.has(row.name) } : row);
    return projected;
  }
  /** Resolve only the envelope with the ordinary decoder/revision gate. The
   * selected tool still runs through its existing dispatcher and coordinator. */
  resolveInvocation(call: ToolCall, parent: RuntimeSessionTurnRequest, request: ModelRequest, nativeTools: ToolDefinition[]) {
    if (isDirectManagementMcp(this.options.registry.resolve(call.name))) throw Object.assign(
      Error('Invoke this MCP tool through call_tool after loading its schema.'), { code: 'tool_not_exposed' });
    if (call.name !== 'call_tool' && !nativeTools.some(tool => tool.name === call.name)) return call;
    const scoped = this.disclosureRequest(parent, request, nativeTools);
    if (!scoped.tools.some(tool => tool.name === call.name)) throw Object.assign(Error('This tool is not available to the assistant.'), { code: 'tool_not_exposed' });
    if (call.name !== 'call_tool') return call;
    if (pluginCommandDeniesTool(scoped, call.name)) throw Object.assign(Error('Invocation is disabled by the active plugin Command.'), { code: 'plugin_command_tool_disallowed' });
    const registration = this.options.registry.resolve(call.name)!;
    const input = registration.decodeInput(stripToolDisplayTitle(JSON.parse(call.argumentsText), registration.definition));
    const target = registration.forwardToolCall!({ input, sessionId: request.sessionId,
      turn: { request: scoped, contextMessages: request.messages,
        toolNameScope: this.toolNameScope(request) } });
    return { ...call, name: target.name, argumentsText: JSON.stringify(target.input) };
  }
  snapshot(planScope?: string): AssistantManagementSnapshot {
    return { plan: this.options.coordination().getPlan(planScope ?? PERSONAL_ASSISTANT_SESSION),
      permissions: [...this.pending.values(), ...(this.options.childPermissions?.() ?? [])] };
  }
  get awaitingPermission() { return this.pending.size > 0; }
  hasPermission(id: string) { return this.permissions.pendingIds().includes(id); }
  answerPermission(answer: RuntimePermissionAnswer) { return this.permissions.answer(answer); }
  reset(planScopes: Iterable<string | undefined> = []) {
    for (const scope of new Set([PERSONAL_ASSISTANT_SESSION, ...planScopes])) if (scope) this.options.coordination().clearPlan(scope);
  }
  async execute(call: ToolCall, parent: RuntimeSessionTurnRequest, request: ModelRequest, round: number, ordinal: number, signal: AbortSignal, nativeTools: ToolDefinition[] = [], onOutcome?: (outcome: ToolExecutionOutcome) => void,
    modelCall?: ToolExecutionIdentity['modelCall']) {
    signal.throwIfAborted();
    const disclosure = call.name === 'get_tool_schema';
    if (!(disclosure ? this.disclosureDefinitions(parent).some(tool => tool.name === call.name) && request.tools.some(tool => tool.name === call.name)
      : this.definitions(parent).some(tool => tool.name === call.name))) throw Object.assign(Error('This tool is not available to the assistant.'), { code: 'tool_not_exposed' });
    const executionRequest: ModelRequest = disclosure ? this.disclosureRequest(parent, request, nativeTools)
      : { ...request, tools: [...parent.tools, ...this.definitions(parent).filter(tool => !parent.tools.some(item => item.name === tool.name))], requestCapabilities: parent.requestCapabilities };
    if (call.name === 'search_plugins' || this.isManagementMcp(call.name)) synchronizeMcpDiscovery(this.options.registry, executionRequest, request.messages);
    const identity = { requestId: request.requestId, sessionId: parent.sessionId, turnId: parent.turnId, round: round + 1, ordinal, modelCall };
    this.identities.set(call.id, identity);
    if (typeof parent.metadata.environmentExecutionId === 'string') this.executions.set(call.id, parent.metadata.environmentExecutionId);
    try {
      const coordinator = new ToolExecutionCoordinator({ registry: this.options.registry, permissions: this.permissions, capabilities: this.options.capabilities,
        hooks: this.options.hooks?.(executionRequest), observer: { completed: (call, identity, result) => this.options.executions.record(call, identity, result) } });
      const outcome = await coordinator.execute(call, identity, signal, { request: executionRequest, contextMessages: request.messages, signal,
        ...(disclosure && { toolNameScope: this.toolNameScope(request) }) });
      this.options.executions.record(call, identity, outcome);
      signal.throwIfAborted();
      onOutcome?.(outcome);
      if (outcome.kind === 'returned' && (outcome.hookStopTurn || outcome.hookFeedback !== undefined || outcome.rejectToolResult)) resultDelivery(outcome.result)?.release();
      if (outcome.hookStopTurn) throw Object.assign(Error(outcome.hookStopTurn), { code: 'assistant_management_stopped' });
      if (outcome.rejectToolResult) throw Object.assign(Error(`The tool ran, but its result was withheld by policy. Do not repeat the action. ${outcome.hookFeedback ?? ''}`), { code: 'plugin_hook_result_blocked' });
      if (outcome.kind !== 'returned') throw Object.assign(Error(outcome.error.message), { code: outcome.error.code });
      if (outcome.hookFeedback !== undefined) return outcome.hookFeedback;
      if (call.name === 'search_plugins' && !outcome.resultError) this.retainDiscoveredTools(parent, executionRequest, outcome.result);
      // Complete schemas are prerequisites, not pageable search summaries.
      if (disclosure) return outcome.result;
      // Page-aware tools keep continuation cursors instead of dumping catalogues.
      const page = call.name === 'search_plugins' && !outcome.resultError
        ? pluginSearchPage(this.options.registry, outcome.result, executionRequest, request.messages, {
          canInvoke: name => this.isManagementMcp(name), scope: () => this.disclosureRequest(parent, request, nativeTools),
        }) : outcome.result;
      const rendered = this.options.registry.projectModelPage(call.name, page, 12000, call);
      return rendered ? JSON.parse(rendered) : outcome.result;
    } finally { this.identities.delete(call.id); this.executions.delete(call.id); }
  }
  private retainDiscoveredTools(parent: RuntimeSessionTurnRequest, request: ModelRequest, result: unknown) {
    const receipt = result as { server?: string; matches?: Array<{ kind: string; name: string; server: string }> } | undefined;
    const server = receipt?.server;
    if (typeof server !== 'string' || !Array.isArray(request.metadata.openedPluginServers) ||
        !request.metadata.openedPluginServers.includes(server)) return;
    const names = new Set(parent.tools.map(tool => tool.name));
    const reported = new Set(receipt?.matches?.filter(item => item.kind === 'mcp' && item.server === server).map(item => item.name));
    const disabled = new Set([parent.metadata.disabledTools, parent.metadata.excludedPluginTools]
      .flatMap(list => Array.isArray(list) ? list : []));
    const discovered = request.tools.filter(tool => {
      const registration = this.options.registry.resolve(tool.name);
      return reported.has(tool.name) && !names.has(tool.name) && !disabled.has(tool.name) && registration?.mcpHook?.server === server &&
        registration.mcpHook.modelVisible !== false && (!registration.sessionScope || registration.sessionScope === parent.sessionId) &&
        registration.modelAvailable?.(request) !== false;
    });
    parent.tools = [...parent.tools, ...discovered];
  }
}
