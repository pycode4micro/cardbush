import { FRIENDS_SESSION, PERSONAL_ASSISTANT_SESSION, type ModelRequest } from '@cardbush/bush-protocol';
import { isLocalDesktopConversation, isLocalRequest, type AgentRequest } from './hostAgentContext.js';
import { eventHash } from './teamEvent.js';

export function localEventOwner(request: AgentRequest) {
  const { metadata, sessionId } = request;
  if (Array.isArray(metadata.disabledTools) && metadata.disabledTools.includes('assistant_event')) return false;
  if (metadata.assistantReportId || metadata.agentRole === 'child' || metadata.subagentMode === 'fork' ||
      metadata.agentThreadServiceTurn || metadata.runtimeTask === 'internal' || sessionId === FRIENDS_SESSION) return false;
  return sessionId === PERSONAL_ASSISTANT_SESSION ? isLocalRequest(request) : isLocalDesktopConversation(request);
}

export function projectScope(metadata: ModelRequest['metadata']) {
  return JSON.stringify([metadata.projectId, metadata.projectDir, metadata.workspaceDir, metadata.sessionWorkspaceDir]);
}

// Keep the public endpoint ID and all historical Assistant grants intact. Each
// desktop owner gets a private grant, including cursors, revisions and receipts.
export function eventGrantId(source: string, request: Pick<ModelRequest, 'sessionId' | 'metadata'>) {
  if (request.sessionId === PERSONAL_ASSISTANT_SESSION) return source;
  const key = eventHash([source, request.sessionId, projectScope(request.metadata)]);
  return [key.slice(0, 8), key.slice(8, 12), '8' + key.slice(13, 16), 'a' + key.slice(17, 20), key.slice(20, 32)].join('-');
}

export function eventParent(request: ModelRequest): ModelRequest {
  const keys = ['workspaceDir', 'projectDir', 'sessionWorkspaceDir', 'projectId', 'taskRoots', 'userRoots', 'contextWindowTokens', 'uiLanguage', 'desktopConversation'];
  const { protocol, requestId, sessionId, turnId, model, providerBinding, reasoningEffort, maxOutputTokens } = request;
  return { protocol, requestId, sessionId, turnId, model, providerBinding, reasoningEffort, maxOutputTokens,
    tools: [], messages: [], permissionMode: 'ask_for_approval', requestCapabilities: { vision: false, interactiveRequests: false },
    metadata: { ...Object.fromEntries(keys.filter(key => key in request.metadata).map(key => [key, request.metadata[key]])),
      subagentPermissionRouting: 'user', allowedSkills: [], individuation: { habits: false, predictions: false } } };
}
