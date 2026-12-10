import { PERSONAL_ASSISTANT_SESSION, type ModelRequest, type RegisteredAgent } from '@cardbush/bush-protocol';
import { renderPromptTemplate } from '@cardbush/platform/prompts';
import type { ToolRegistration } from './toolRegistry.js';
import { isSshExecution } from './workspaceExecutionMode.js';

export const CARDBUSH_AGENT_ID = 'builtin.cardbush';
export const CARDBUSH_MANAGEMENT_SERVER = 'cardbush_management';
const description = 'Manage the local asset library, Home components, plugins, MCP connections, managed runtimes and saved Worker connections.';

const assetTools = ['asset_search', 'asset_submit', 'asset_checkout', 'asset_assign_project'];
const managementTools = [
  'read_home_component', 'edit_home_component', 'preview_home_component',
  'list_plugin_marketplaces', 'inspect_plugin', 'install_plugin', 'uninstall_plugin',
  'list_plugin_connections', 'configure_plugin_connection', 'request_plugin_credentials',
  'list_mcp_servers', 'reconnect_mcp_server', 'configure_mcp_server', 'remove_mcp_server',
];
const runtimeTools = ['list_managed_runtimes', 'ensure_managed_runtime'];
const nativeTools = new Set([...assetTools, 'read_file', 'worker_connection', 'list_installed_plugins']);
const desktopTools = new Set([...managementTools, ...runtimeTools]);

export function cardBushAgentDefinition(): RegisteredAgent {
  return {
    id: CARDBUSH_AGENT_ID, name: 'CardBush', enabled: true, hooks: [], guards: [],
    description,
    system_prompt: renderPromptTemplate('cardbush-agent'),
    allowed_tools: [...nativeTools, ...[...desktopTools].map(name => `mcp__${CARDBUSH_MANAGEMENT_SERVER}__${name}`)],
    settings: { allowed_skills: [] },
  };
}

type AgentRequest = Pick<ModelRequest, 'sessionId' | 'metadata' | 'tools'>;

function isLocalRequest({ metadata }: AgentRequest) {
  return !metadata.remoteDelegation && !metadata.shadowMode && !metadata.pluginHookEvaluation && !metadata.automationRunId && !metadata.botSourceRef &&
    !(Array.isArray(metadata.botSourceRefs) && metadata.botSourceRefs.length) &&
    !['none', 'web_restricted'].includes(String(metadata.toolExecutionPolicy)) && !isSshExecution(metadata);
}

export function canDispatchCardBushAgent(request: AgentRequest) {
  return request.metadata.agentRole !== 'child' &&
    (request.sessionId === PERSONAL_ASSISTANT_SESSION && isLocalRequest(request) ||
      isLocalDesktopConversation(request) && request.tools.some(tool => tool.name === 'subagent'));
}

export function isLocalDesktopConversation(request: AgentRequest) {
  return request.metadata.desktopConversation === true && request.metadata.agentRole !== 'child' && isLocalRequest(request);
}

export function cardBushAgentOption(request: AgentRequest) {
  if (!request.tools.some(tool => tool.name === 'subagent') || !canDispatchCardBushAgent(request)) return;
  return { id: CARDBUSH_AGENT_ID, name: 'CardBush', mode: 'clean' as const, server: CARDBUSH_MANAGEMENT_SERVER, description,
    invocation: { tool: 'subagent', arguments: { agent_id: CARDBUSH_AGENT_ID }, required: ['prompt'] } };
}

export function isCardBushManagedConversation(request: AgentRequest) {
  return request.sessionId === PERSONAL_ASSISTANT_SESSION || request.metadata.cardBushManagedConversation === true || canDispatchCardBushAgent(request);
}

export function isCardBushAgent(request?: AgentRequest) {
  return !!request && (request.metadata.parentSessionId === PERSONAL_ASSISTANT_SESSION || request.metadata.cardBushManagedConversation === true) &&
    request.metadata.agentRole === 'child' && request.metadata.subagentMode === 'clean' &&
    request.metadata.registeredAgentId === CARDBUSH_AGENT_ID && isLocalRequest(request);
}

type ScopedTool = Pick<ToolRegistration<unknown>, 'definition' | 'mcpHook' | 'registrationOwner'>;

export function cardBushToolScope(tool: ScopedTool) {
  if (assetTools.includes(tool.definition.name)) return 'asset';
  if (tool.definition.name === 'list_installed_plugins') return 'agent';
  if (tool.registrationOwner === 'runtime_mcp' && tool.mcpHook?.server === CARDBUSH_MANAGEMENT_SERVER &&
    managementTools.includes(tool.mcpHook.tool)) return 'desktop';
}

export function cardBushToolAvailable(request: AgentRequest, tool: ScopedTool) {
  if (isCardBushAgent(request)) {
    const mcp = tool.mcpHook;
    return mcp ? tool.registrationOwner === 'runtime_mcp' && mcp.server === CARDBUSH_MANAGEMENT_SERVER &&
      desktopTools.has(mcp.tool) && tool.definition.name === `mcp__${CARDBUSH_MANAGEMENT_SERVER}__${mcp.tool}` : nativeTools.has(tool.definition.name);
  }
  const scope = cardBushToolScope(tool);
  if (!scope) return true;
  if (scope === 'agent') return false;
  if (scope === 'asset') {
    if (tool.definition.name === 'asset_assign_project') return false;
    if (!canDispatchCardBushAgent(request)) return true;
    return request.sessionId !== PERSONAL_ASSISTANT_SESSION && tool.definition.name !== 'asset_submit';
  }
  return request.metadata.parentSessionId !== PERSONAL_ASSISTANT_SESSION && !isCardBushManagedConversation(request);
}

export function cardBushToolRoute(request: AgentRequest, tool: ScopedTool) {
  return cardBushToolScope(tool) && !cardBushToolAvailable(request, tool) ? cardBushAgentOption(request) : undefined;
}
