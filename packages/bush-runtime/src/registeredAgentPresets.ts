import { CARDBUSH_AGENT_ID, definitionReferenceMarkdown, PERSONAL_ASSISTANT_SESSION, type AgentDirectoryRecord, type RegisteredAgent } from '@cardbush/bush-protocol';
import { renderPromptTemplate } from '@cardbush/platform/prompts';
import { agentInvocation } from './subagentContract.js';
import type { ToolRegistration } from './toolRegistry.js';
import { localEventOwner } from './eventOwner.js';
import { canDelegateLocalService, isLocalRequest, localServiceScope, type AgentRequest } from './hostAgentContext.js';

const server = 'cardbush_management';
const mcp = (name: string) => `mcp__${server}__${name}`;
const management = ['read_home_component', 'edit_home_component', 'preview_home_component', 'list_plugin_marketplaces',
  'inspect_plugin', 'install_plugin', 'uninstall_plugin', 'list_plugin_connections', 'configure_plugin_connection',
  'request_plugin_credentials', 'list_mcp_servers', 'reconnect_mcp_server', 'configure_mcp_server', 'remove_mcp_server'].map(mcp);
const outsideDelegation = (request: AgentRequest) => !canDelegateLocalService(request);
const projectRead = (request: AgentRequest) => outsideDelegation(request) || request.sessionId !== PERSONAL_ASSISTANT_SESSION;
const outsideDesktop = (request: AgentRequest) => request.metadata.parentSessionId !== PERSONAL_ASSISTANT_SESSION && !localServiceScope(request);
// Existing direct callers keep their project reads and CLI tools. Registration is the only source of child tool grants.
const direct: Record<string, (request: AgentRequest) => boolean> = {
  ...Object.fromEntries(management.map(name => [name, outsideDesktop])),
  [mcp('read_appearance')]: () => false, [mcp('update_appearance')]: () => false,
  asset_search: projectRead, asset_checkout: projectRead, asset_submit: outsideDelegation,
  asset_assign_project: () => false, list_installed_plugins: () => false,
};
const registration: RegisteredAgent = {
  id: CARDBUSH_AGENT_ID, name: 'CardBush', enabled: true, hooks: [], guards: [],
  description: 'Install local plugin source directly with isolated dependencies, manage plugins, check MCP connections and provision managed interpreters. Portable builds are optional for offline distribution. No shell here. Also manages desktop appearance, the local asset library, installed Home components and saved Worker connections.',
  get system_prompt() { return renderPromptTemplate('cardbush-agent'); },
  allowed_tools: ['read_file', 'search_plugins', 'worker_connection', ...Object.keys(direct),
    mcp('list_managed_runtimes'), mcp('ensure_managed_runtime')],
  settings: { allowed_skills: ['cardbush-docs'] },
};

// Built-in rows of RegisteredAgentStore, never written to the user's editable employee directory.
const presets = [{ registration, revision: 8, server, direct, unavailableCode: 'cardbush_agent_unavailable' }];
export const registeredAgentPreset = (id: unknown) => presets.find(preset => preset.registration.id === id);
/** Informational in discovery. Re-evaluate the live definition for every grant and delivery. */
export function teamEventEligible(role: AgentDirectoryRecord['definition']) {
  return role.enabled && !('plugin_id' in role) && !role.remote && !registeredAgentPreset(role.id) && role.hooks?.length === 0;
}
export function teamEventStatus(request: AgentRequest, role: AgentDirectoryRecord['definition']) {
  return localEventOwner(request)
    ? { team_event_eligible: teamEventEligible(role) } : {};
}
export const presetForProfile = (profile?: string) => presets.find(preset => profile === `registered:${preset.registration.id}`);
export function assertPresetDispatch(request: AgentRequest, preset: ReturnType<typeof registeredAgentPreset>) {
  if (preset && !canDelegateLocalService(request)) throw Object.assign(
    new Error(`The built-in ${preset.registration.name} Agent is unavailable in this conversation.`), { code: preset.unavailableCode });
}
export function boundPreset(request?: AgentRequest) {
  if (!request || request.metadata.agentRole !== 'child' || request.metadata.subagentMode !== 'clean' || !isLocalRequest(request) ||
      !(request.metadata.parentSessionId === PERSONAL_ASSISTANT_SESSION || localServiceScope(request))) return;
  const receipt = request.metadata.registeredAgent as { definition?: { id?: string } } | undefined;
  return receipt?.definition?.id === request.metadata.registeredAgentId ? registeredAgentPreset(receipt?.definition?.id) : undefined;
}
export function presetOptions(request: AgentRequest, requireDispatchTool = true) {
  if (!canDelegateLocalService(request) || requireDispatchTool && !request.tools.some(tool => tool.name === 'subagent')) return [];
  return presets.map(({ registration, server }) => {
    const { id, name, description } = registration;
    return { id, name, description, server, ...teamEventStatus(request, registration), mode: 'clean' as const, invocation: agentInvocation('agent_id', id),
      reference: definitionReferenceMarkdown('agent', { id, name }) };
  });
}

type Tool = Pick<ToolRegistration<unknown>, 'definition' | 'mcpHook' | 'registrationOwner'>;
const directOwner = (name: string) => presets.find(preset => Object.hasOwn(preset.direct, name));
export const hasPresetRoute = (tool: Tool) => !!directOwner(tool.definition.name);
export function presetAllows(request: AgentRequest, tool: Tool) {
  const bound = boundPreset(request), name = tool.definition.name;
  if (bound) {
    if (!bound.registration.allowed_tools?.includes(name)) return false;
    return tool.mcpHook ? tool.registrationOwner === 'runtime_mcp' && name === `mcp__${tool.mcpHook.server}__${tool.mcpHook.tool}`
      : !tool.registrationOwner && !name.startsWith('mcp__');
  }
  return directOwner(name)?.direct[name]?.(request) ?? true;
}
export function presetToolRoute(request: AgentRequest, tool: Tool) {
  const owner = directOwner(tool.definition.name);
  return owner && !presetAllows(request, tool) ? presetOptions(request).find(agent => agent.id === owner.registration.id) : undefined;
}
