import { DEFAULT_CHILD_AGENT_DISABLED_TOOLS, type ModelRequest } from '@cardbush/bush-protocol';
import type { ToolPermissionRequest, ToolRegistration } from './toolRegistry.js';

export { CHILD_AGENT_ASSIGNMENT_PREFIX } from '@cardbush/bush-protocol';

export const CHILD_DELEGATION_ACTION = 'agent.delegate_child';

export function isChildDelegationApproval(request: Pick<ToolPermissionRequest, 'actions'>) {
  return request.actions.includes(CHILD_DELEGATION_ACTION);
}

/** Static eligibility only. Ownership and capacity are live and never shape the provider prefix. */
export function nestedDelegationRestriction(metadata: ModelRequest['metadata']) {
  if (metadata.agentRole !== 'child') return 'Nested delegation requires a child assignment.';
  if (typeof metadata.subagentDepth === 'number' && metadata.subagentDepth >= 2) return 'This assignment has reached the maximum delegation depth.';
  if (metadata.subagentDepth !== 1) return 'Only a first-level child assignment can request nested delegation.';
  if (metadata.remoteDelegation) return 'Remote assignments cannot request nested delegation.';
  if (metadata.pluginHookEvaluation) return 'Plugin hook evaluations cannot request nested delegation.';
  if (metadata.registeredAgentReadOnly) return 'Read-only Agents cannot request nested delegation.';
  if (['none', 'web_restricted'].includes(String(metadata.toolExecutionPolicy))) return 'This service policy prevents nested delegation.';
}

export function childAgentDispatchDenial(request?: Pick<ModelRequest, 'metadata'>, recovery?: () => string) {
  if (request?.metadata.agentRole !== 'child') return undefined;
  const reason = nestedDelegationRestriction(request.metadata);
  let guidance = 'Report any unmet dependency to your parent Agent.';
  if (reason) guidance = `${reason} ${guidance}`;
  else if (recovery) {
    // Missing task history must never turn a denied call into an execution error.
    try { guidance = recovery(); } catch { /* retain the safe fallback */ }
  }
  return {
    code: 'child_agent_dispatch_unavailable',
    message: `You are currently a child Agent. Direct dispatch is unavailable. ${guidance}`,
  };
}

export function assertParentAgent(request?: Pick<ModelRequest, 'metadata'>): void {
  const denial = childAgentDispatchDenial(request);
  if (denial) throw Object.assign(new Error(denial.message), { code: denial.code });
}

/** Child restrictions affect admission, never the cached tool declarations. */
export function childAgentToolDenial(request: ModelRequest | undefined, registration: ToolRegistration,
  execution?: Pick<ModelRequest, 'sessionId' | 'turnId'>) {
  if (request?.metadata.agentRole !== 'child') return undefined;
  const name = registration.definition.name;
  if (request.metadata.registeredAgentReadOnly === true && registration.manifest.mutating !== false) {
    return { code: 'registered_agent_read_only', message: 'This registered Agent has a read_only guard. This tool can mutate resources and is unavailable.' };
  }
  if (name === 'subagent' || name === 'team_delegate') {
    const recover = registration.childDispatchRecovery;
    return childAgentDispatchDenial(request, execution && recover ? () => recover(request, execution) : undefined);
  }
  const disabled: readonly unknown[] = Array.isArray(request.metadata.disabledTools)
    ? request.metadata.disabledTools : DEFAULT_CHILD_AGENT_DISABLED_TOOLS;
  const allowlist = request.metadata.childToolAllowlist;
  if (registration.visibleToChild === false || disabled.includes(name) ||
    (Array.isArray(allowlist) && !allowlist.includes(name))) {
    return {
      code: 'child_agent_tool_unavailable',
      message: `You are currently a child Agent. Tool ${name} is unavailable under this child task's policy. Continue with the permitted tools and report any remaining dependency to the parent Agent.`,
    };
  }
  return undefined;
}
