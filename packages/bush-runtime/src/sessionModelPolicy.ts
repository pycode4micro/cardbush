import {
  modelMessageSchema,
  type RuntimeSessionTurnRequest,
  type SessionModelContract,
} from '@cardbush/bush-protocol';

// Never reinterpret a retired window request or checkpoint as an unrestricted child.
export function isRetiredSessionMode({ sessionId, metadata }: Pick<RuntimeSessionTurnRequest, 'sessionId' | 'metadata'>): boolean {
  return sessionId.startsWith('shadow:') || metadata?.shadowMode !== undefined ||
    metadata?.shadowReadOnly !== undefined || metadata?.shadowConversationId !== undefined;
}

// Only the current turn can identify a retired self-check. Independent jobs can carry old metadata or history.
export function isRetiredContinuation(inputs: RuntimeSessionTurnRequest['inputMessages']): boolean {
  return Array.isArray(inputs) && inputs.some(entry =>
    entry?.message?.role === 'user' && entry.message.name === 'goal_continuation');
}

export function systemPolicyIdentity(value: unknown): { id: string; version: string } | undefined {
  if (!value || typeof value !== 'object') return;
  const policy = value as Record<string, unknown>;
  return typeof policy.id === 'string' && policy.id && typeof policy.version === 'string' && policy.version
    ? { id: policy.id, version: policy.version } : undefined;
}

/** Restore only a matching durable contract; obsolete tool catalogs are not migrated. */
export function restoreSessionModelPolicy(
  request: RuntimeSessionTurnRequest,
  saved: SessionModelContract | undefined,
) {
  const originalSystem = request.prefixMessages[0];
  const restore = (system: SessionModelContract['system']) => {
    request.prefixMessages[0] = structuredClone(system);
    const childPrefix = request.metadata.subagentChildPrefixMessages;
    const childSystem = Array.isArray(childPrefix) ? modelMessageSchema.safeParse(childPrefix[0]) : undefined;
    if (Array.isArray(childPrefix) && childSystem?.success && JSON.stringify(childSystem.data) === JSON.stringify(originalSystem)) {
      childPrefix[0] = structuredClone(system);
    }
  };
  if (saved) {
    const policy = systemPolicyIdentity(request.metadata.systemPolicy);
    if (policy && (policy.id !== saved.policyId || policy.version !== saved.version)) {
      throw Object.assign(new Error('This session uses an incompatible tool contract. Start a new session; old calls will not be translated or replayed.'), { code: 'session_tool_contract_incompatible' });
    }
    restore(saved.system);
    request.metadata.systemPolicy = { id: saved.policyId, version: saved.version };
    return;
  }
  const policy = systemPolicyIdentity(request.metadata.systemPolicy);
  if (!policy) return;
  const system = request.prefixMessages[0];
  if (system?.role !== 'system') throw new Error('A versioned system policy requires a leading system message.');
  request.metadata.systemPolicy = policy;
}
