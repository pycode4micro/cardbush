import { isAbsolute } from 'node:path';
import { realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { BUSH_ACTION_MANIFEST_PROTOCOL, BUSH_TOOL_CALL_PROTOCOL, PERSONAL_ASSISTANT_SESSION, type RegisteredEventGrant,
  type ModelRequest, type TeamEventGrant, type TeamEventTarget, type TeamRun, type TeamWorkflow } from '@cardbush/bush-protocol';
import { isLocalDesktopConversation } from './hostAgentContext.js';
import type { ToolHandlerContext, ToolRegistry } from './toolRegistry.js';

export interface EventOccurrence {
  id: string;
  source: string;
  route: string;
  eventId: string;
  text: string;
}

export const eventHash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const eventRunId = (key: string) => 'team-run-' + eventHash(key).slice(0, 32);
export const eventFault = (code: string) => Object.assign(Error(code), { code });

/** A member route is a dedicated assignment, not a resume of an old DAG.
 * No siblings, past runs or prerequisites are included in its input. */
export function eventWorkflow(definition: TeamWorkflow, target: TeamEventTarget): TeamWorkflow {
  if (target.target === 'team') return definition;
  const employee = definition.nodes.find(node => node.id === target.node_id);
  if (!employee) throw eventFault('event_member_unavailable');
  const nodes = [{ ...employee, depends_on: [] as string[] }];
  if (target.report_to) {
    const supervisor = definition.nodes.find(node => node.id === target.report_to);
    if (!supervisor?.depends_on.includes(employee.id)) throw eventFault('event_supervisor_unavailable');
    nodes.push({ ...supervisor, depends_on: [employee.id] });
  }
  return { ...definition, nodes };
}

// Only explicit, host-owned read operations. A remote read-only hint, dynamic
// tool wrapper or service payload is not an authorization.
export function isEventRead(registry: ToolRegistry, name: string, parent?: ModelRequest) {
  const tool = registry.resolve(name);
  return !!tool?.eventRead && !!tool.visibleToChild && !tool.manifest.mutating &&
    ['observation', 'read_only'].includes(tool.manifest.effect_kind) && tool.manifest.risk === 'low' &&
    (!parent || (parent.tools.some(t => t.name === name) && tool.modelAvailable?.(parent) !== false &&
      (!Array.isArray(parent.metadata.disabledTools) || !parent.metadata.disabledTools.includes(name)) &&
      !disabledForChild(parent, name) && parent.metadata.toolExecutionPolicy !== 'none'));
}
export function disabledForChild(parent: Pick<ModelRequest, 'metadata'>, name: string) {
  const policy = parent.metadata.childAgentPolicy;
  return !!policy && typeof policy === 'object' && 'disabledTools' in policy &&
    Array.isArray(policy.disabledTools) && policy.disabledTools.includes(name);
}
export function eventTools(registry: ToolRegistry, target: { allowed_tools?: string[] }, parent?: ModelRequest) {
  return [...new Set(target.allowed_tools ?? [])].map(name => {
    const tool = registry.resolve(name);
    if (!tool || !isEventRead(registry, name, parent)) throw eventFault('event_tool_not_allowed');
    return tool.definition;
  });
}

/** Pin just the active local working directory when a caller approves reads.
 * Never fall back to the host process directory or add a root on replay. */
export async function eventReadWorkspace(request: Pick<ModelRequest, 'metadata'>) {
  const root = [request.metadata.workspaceDir, request.metadata.projectDir, request.metadata.sessionWorkspaceDir]
    .find((path): path is string => typeof path === 'string' && Boolean(path.trim()));
  return root && isAbsolute(root) ? realpath(root) : undefined;
}

export function eventContext(registry: ToolRegistry, parent: ModelRequest, grant: TeamEventGrant | RegisteredEventGrant,
  event: EventOccurrence, signal: AbortSignal): ToolHandlerContext<{ action: 'run' }> {
  const name = grant.destination.target === 'agent' ? 'subagent' : 'team';
  const registration = registry.resolve(name);
  if (!registration || (parent.sessionId !== PERSONAL_ASSISTANT_SESSION && !isLocalDesktopConversation(parent))) throw eventFault('event_service_owner_required');
  // The grant pins the owner's working directory, never a path from the
  // occurrence or the current foreground session. Do not inherit additional
  // roots, parent permissions or discovery settings into a background run.
  const workspace = grant.destination.allowed_tools?.length && grant.readWorkspaceDir
    ? { workspaceDir: grant.readWorkspaceDir } : {};
  const request: ModelRequest = { ...parent, requestId: event.id, turnId: 'turn-' + event.id,
    tools: eventTools(registry, grant.destination), messages: [], permissionMode: 'ask_for_approval',
    requestCapabilities: { vision: false, interactiveRequests: false },
    metadata: { ...workspace, allowedSkills: [], mcpCatalogUpdates: false, subagentPermissionRouting: 'user',
      individuation: { habits: false, predictions: false } } };
  return { requestId: event.id, sessionId: request.sessionId, turnId: request.turnId, signal,
    toolCall: { protocol: BUSH_TOOL_CALL_PROTOCOL, id: event.id, name, argumentsText: '{}' },
    actionManifest: { protocol: BUSH_ACTION_MANIFEST_PROTOCOL, manifest_id: event.id, ...registration.manifest },
    input: { action: 'run' }, turn: { request, contextMessages: [], signal }, capabilityIds: [],
    invokeTool: async () => { throw eventFault('event_tool_not_allowed'); }, recordWorkspaceChange: () => {} };
}

export function teamEventReceipt(run: TeamRun) {
  if (!run.event) return;
  const { nodeId, reportTo } = run.event;
  const supervisor = run.nodes.find(node => node.id === reportTo);
  const workers = nodeId ? run.nodes.filter(node => node.id === nodeId) : run.nodes;
  return { ...run.event, run_id: run.id, accepted: true,
    processed: workers.length > 0 && workers.every(node => node.delivery?.status === 'submitted' && node.status === 'completed'),
    ...(reportTo && { supervisor_dispatched: Boolean(supervisor?.taskId), ...(supervisor?.taskId && { supervisor_task_id: supervisor.taskId }),
      supervisor_received: supervisor?.status === 'completed' || Boolean(supervisor?.delivery?.submission || supervisor?.diagnostics?.toolCalls),
      supervisor_submitted: supervisor?.delivery?.status === 'submitted' && supervisor.status === 'completed' }) };
}
