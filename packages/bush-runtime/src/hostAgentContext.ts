import { PERSONAL_ASSISTANT_SESSION, type ModelRequest } from '@cardbush/bush-protocol';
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
