import { createHash } from 'node:crypto';
import { PERSONAL_ASSISTANT_SESSION, type ConversationEntry, type ModelMessage, type ModelRequest } from '@cardbush/bush-protocol';

export function assistantAssignmentScope(entry: ConversationEntry | undefined, journal: ConversationEntry[]) {
  if (!entry) return;
  const seen = new Set<string>();
  while (entry.replyTo && !seen.has(entry.id)) {
    seen.add(entry.id);
    const quoted = journal.find(item => item.id === entry?.replyTo?.messageId);
    const origin = quoted?.role === 'user' ? quoted : quoted?.responseTo?.length === 1
      ? journal.find(item => item.id === quoted.responseTo![0]) : undefined;
    if (!origin || !isSameSender(origin, entry)) break;
    entry = origin;
  }
  return 'assistant-assignment-' + createHash('sha256').update(entry.originTurnId ?? entry.id).digest('hex');
}

export function isAssistantAssignmentScope(value: unknown): value is string {
  return typeof value === 'string' && /^assistant-assignment-[a-f0-9]{64}$/.test(value);
}

function isSameSender(left: ConversationEntry, right: ConversationEntry) {
  return left.botRecipientKey ? left.botRecipientKey === right.botRecipientKey : left.botSourceRef === right.botSourceRef;
}
/** Snapshot the journal references at dispatch, before another turn can change the active request. */
export function assistantDelegationOrigins(request?: ModelRequest) {
  if (request?.sessionId !== PERSONAL_ASSISTANT_SESSION) return {};
  const evidence = request.metadata.assistantEventEvidence;
  if (!Array.isArray(evidence)) return {};
  const ids = evidence.flatMap(item => typeof item?.id === 'string' && item.id.length > 0 && item.id.length <= 220 ? [item.id as string] : []);
  return { originMessageIds: [...new Set(ids)].slice(-256) };
}

export function delegatedRequestContext(origins: ConversationEntry[], journal: ConversationEntry[], includePublished = false): ModelMessage {
  const reference = (entry: ConversationEntry) => ({
    messageId: entry.id, createdAt: entry.createdAt, text: entry.content.slice(0, 2000), truncated: entry.content.length > 2000,
    ...(entry.replyTo ? { replyTo: entry.replyTo } : {}),
    ...(entry.attachments?.length ? { attachments: entry.attachments.map(({ name, path, type, execution }) => ({ name, path, type, execution })) } : {}),
  });
  const last = origins.at(-1);
  const ids = new Set(origins.map(item => item.id));
  const turns = new Set(origins.flatMap(item => item.originTurnId ? [item.originTurnId] : []));
  const later = last ? journal.slice(journal.findIndex(item => item.id === last.id) + 1).filter(item => {
    if (item.role !== 'user' || !['text', 'voice'].includes(item.source)) return false;
    if (!isSameSender(last, item)) return false;
    const quoted = item.replyTo && journal.find(entry => entry.id === item.replyTo!.messageId);
    const related = Boolean(item.originTurnId && turns.has(item.originTurnId)) ||
      Boolean(quoted && (ids.has(quoted.id) || quoted.responseTo?.some(id => ids.has(id))));
    if (related) ids.add(item.id);
    return related;
  }) : [];
  return { role: 'user', name: 'delegated_user_request', visibility: 'internal', content: JSON.stringify({
    kind: 'historical_assignment', requests: origins.slice(-8).map(reference),
    laterUserMessages: later.slice(-8).map(reference),
    ...(includePublished ? { publishedReplies: journal.filter(item => item.role === 'assistant' && item.visibility === 'conversation' &&
      item.responseTo?.length && item.responseTo.every(id => ids.has(id))).slice(-4).map(reference) } : {}),
  }) };
}
