import { PERSONAL_ASSISTANT_SESSION, type ModelRequest } from '@cardbush/bush-protocol';
import { CLAUDE_TOOL_NAMES } from './pluginExtensions.js';
import { isSshExecution } from './workspaceExecutionMode.js';

export type AgentRequest = Pick<ModelRequest, 'sessionId' | 'metadata' | 'tools'>;

export function isLocalRequest({ metadata }: AgentRequest) {
  return !metadata.remoteDelegation && !metadata.shadowMode && !metadata.pluginHookEvaluation && !metadata.automationRunId && !metadata.botSourceRef &&
    !(Array.isArray(metadata.botSourceRefs) && metadata.botSourceRefs.length) &&
    !['none', 'web_restricted'].includes(String(metadata.toolExecutionPolicy)) && !isSshExecution(metadata);
}

export function isLocalDesktopConversation(request: AgentRequest) {
  return request.metadata.desktopConversation === true && request.metadata.agentRole !== 'child' && isLocalRequest(request);
}

export function canDelegateLocalService(request: AgentRequest) {
  return request.metadata.agentRole !== 'child' &&
    (request.sessionId === PERSONAL_ASSISTANT_SESSION && isLocalRequest(request) ||
      isLocalDesktopConversation(request) && request.tools.some(tool => tool.name === 'subagent'));
}

export function localServiceScope(request: AgentRequest) {
  // The previous key is retained only for reading already persisted child turns.
  return request.sessionId === PERSONAL_ASSISTANT_SESSION || request.metadata.localServiceScope === true ||
    request.metadata.cardBushManagedConversation === true || canDelegateLocalService(request);
}

export function hasFixedChildCatalog(request: AgentRequest) {
  return request.metadata.agentRole === 'child' && request.metadata.childToolCatalog === 'fixed';
}

const webSearchDependencies = new Set(['web_search', 'web_fetch', 'mcp_search', 'search_plugins', 'call_tool']);
function deniesWebSearch(list: unknown) {
  return Array.isArray(list) && list.some(rule => typeof rule === 'string' &&
    (Object.hasOwn(CLAUDE_TOOL_NAMES, rule) ? CLAUDE_TOOL_NAMES[rule]! : [rule]).some(name => webSearchDependencies.has(name)));
}

function hasDiscovery(tools: ModelRequest['tools']) {
  return tools.some(t => t.name === 'call_tool') && tools.some(t => t.name === 'search_plugins' || t.name === 'mcp_search');
}

/** Hosted tools run before local tool admission. Authorize from the live work
 * scope as well as the projected catalog; a cached schema cannot grant access. */
export function roundCapabilities(request: AgentRequest & Pick<ModelRequest, 'requestCapabilities'>,
  projected: ModelRequest['tools'], maintenance = false): ModelRequest['requestCapabilities'] {
  const { webSearch, ...base } = request.requestCapabilities ?? { vision: false, interactiveRequests: false };
  const meta = request.metadata;
  if (webSearch === false) return { ...base, webSearch: false };
  if (maintenance || !isLocalRequest(request) || meta.runtimeTask === 'internal' ||
      meta.runtimeMaintenance || meta.assistantOutputMode === 'voice' || meta.mcpPluginDiscovery === false ||
      meta.pluginAgentId || meta.childToolAllowlist || hasFixedChildCatalog(request) ||
      (meta.agentRole === 'child' && meta.inheritedPluginDiscovery !== true) ||
      (Array.isArray(meta.pluginSearchModes) && !meta.pluginSearchModes.includes('mcp'))) return base;
  if (deniesWebSearch(meta.disabledTools) || deniesWebSearch(meta.pluginCommandDisallowedTools)) return base;
  return hasDiscovery(request.tools) && hasDiscovery(projected) && !projected.some(t => t.name === 'web_search')
    ? { ...base, webSearch: true } : base;
}
