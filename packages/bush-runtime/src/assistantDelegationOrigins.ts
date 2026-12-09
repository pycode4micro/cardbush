import { createHash } from 'node:crypto';
import { PERSONAL_ASSISTANT_SESSION, type ConversationEntry, type ModelMessage, type ModelRequest } from '@cardbush/bush-protocol';
import { withToolFailureFacts } from './toolFailureFacts.js';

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
  const identity = entry.delivery === 'insert' ? entry.id : entry.originTurnId ?? entry.id;
  return 'assistant-assignment-' + createHash('sha256').update(identity).digest('hex');
}

export function isAssistantAssignmentScope(value: unknown): value is string {
  return typeof value === 'string' && /^assistant-assignment-[a-f0-9]{64}$/.test(value);
}

function isSameSender(left: ConversationEntry, right: ConversationEntry) {
  return left.botRecipientKey ? left.botRecipientKey === right.botRecipientKey : left.botSourceRef === right.botSourceRef;
}
/** Bind one dispatch to the journal references authorized for the current request. */
export function assistantDelegationOrigins(request?: ModelRequest, selected?: string[], previous?: string[]) {
  const reject = (code: string, message: string): never => {
    throw withToolFailureFacts(Object.assign(new Error(message), { code }),
      { dispatch: 'not_started', effects: 'none', result: 'known', recovery: 'correct_input' });
  };
  const evidence = request?.sessionId === PERSONAL_ASSISTANT_SESSION ? request.metadata.assistantEventEvidence : undefined;
  const ids = new Set<string>(Array.isArray(evidence) ? evidence.flatMap(item =>
    typeof item?.id === 'string' && item.id.length > 0 && item.id.length <= 220 ? [item.id] : []) : []);
  if (selected?.some(id => !ids.has(id))) reject('assistant_origin_invalid', 'origin_message_ids must reference user messages available to this assignment.');
  if (request?.sessionId !== PERSONAL_ASSISTANT_SESSION) return {};
  if (previous?.length && request.metadata.assistantReportId) {
    if (previous.some(id => !ids.has(id)) || selected && (selected.length !== previous.length || previous.some(id => !selected.includes(id)))) {
      reject('assistant_origin_mismatch', 'A background follow-up must keep its existing assignment.');
    }
    return { originMessageIds: [...previous] };
  }
  if (selected) return { originMessageIds: [...ids].filter(id => selected.includes(id)) };
  if (ids.size > 1) {
    if (previous?.length) return { originMessageIds: [...previous] };
    reject('assistant_origin_required', 'Select origin_message_ids for this assignment from the user messages in the current turn.');
  }
  return Array.isArray(evidence) ? { originMessageIds: [...ids] } : {};
}

export function delegatedRequestContext(origins: ConversationEntry[], journal: ConversationEntry[]): ModelMessage {
  const reference = (entry: ConversationEntry) => ({
    role: entry.role, messageId: entry.id, createdAt: entry.createdAt, text: entry.content.slice(0, 2000), truncated: entry.content.length > 2000,
    ...(entry.replyTo ? { replyTo: entry.replyTo } : {}),
    ...(entry.attachments?.length ? { attachments: entry.attachments.map(({ name, path, type, execution }) => ({ name, path, type, execution })) } : {}),
  });
  const sender = origins[0];
  const originalIds = new Set(origins.map(item => item.id));
  const ids = new Set(origins.map(item => item.id));
  const entries = new Map(journal.map(entry => [entry.id, entry]));
  const later = sender ? journal.filter(item => {
    if (!item.replyTo || originalIds.has(item.id) || item.role !== 'user' ||
        !['text', 'voice'].includes(item.source) || !isSameSender(sender, item)) return false;
    const quoted = entries.get(item.replyTo.messageId);
    const related = quoted && (ids.has(quoted.id) || quoted.role === 'assistant' && quoted.responseTo?.length &&
      quoted.responseTo.every(id => ids.has(id)));
    if (related) ids.add(item.id);
    return related;
  }) : [];
  const published = journal.filter(item => item.role === 'assistant' && item.visibility === 'conversation' &&
    item.responseTo?.length && item.responseTo.every(id => ids.has(id)));
  const included = new Set([...origins.slice(-8), ...later.slice(-8), ...published.slice(-4)].map(item => item.id));
  return { role: 'user', name: 'delegated_user_request', visibility: 'internal', content: JSON.stringify({
    kind: 'historical_assignment',
    conversation: journal.filter(item => included.has(item.id)).map(reference),
  }) };
}
