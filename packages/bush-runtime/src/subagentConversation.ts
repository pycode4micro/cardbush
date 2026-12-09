import type { RuntimeSessionTurnRequest, SessionSnapshot, SessionMessage, ChildExecutionFacts } from '@cardbush/bush-protocol';
import { childExecutionFacts } from './teamSubmission.js';
import { capPermissionMode, childAgentAssignmentText } from '@cardbush/bush-protocol';

/** Intersect with live capabilities while keeping the original provider order. */
export function continuedChildTools(saved: RuntimeSessionTurnRequest, current: RuntimeSessionTurnRequest['tools']) {
  const live = new Map(current.map(tool => [tool.name, tool]));
  return saved.tools.flatMap(tool => {
    const definition = live.get(tool.name);
    return definition ? [definition] : [];
  });
}

export function childConversationReadHint(taskId?: string): string {
  const target = taskId ? JSON.stringify(taskId) : 'task_id';
  return `Use tasks(action="conversation", task_ids=[${target}]) and conversation.nextCursor for ordered child inputs and final replies. If conversation is absent from the declared actions, load get_tool_schema(name="tasks") and use call_tool with the current schema.`;
}

/** A human continuation stays in the child identity and its original execution boundary. */
export function continueChildConversation(input: RuntimeSessionTurnRequest, saved: RuntimeSessionTurnRequest): RuntimeSessionTurnRequest {
  if (saved.sessionId !== input.sessionId || saved.metadata.agentRole !== 'child') throw new Error('The original child execution configuration is unavailable.');
  return { ...saved, requestId: input.requestId, turnId: input.turnId,
    model: input.model, providerBinding: input.providerBinding, reasoningEffort: input.reasoningEffort,
    inputMessages: input.inputMessages.map(entry => ({ ...entry, metadata: { ...entry.metadata, subagentAuthor: 'user' } })),
    supersession: input.supersession,
    tools: continuedChildTools(saved, input.tools),
    permissionMode: capPermissionMode(input.permissionMode, saved.permissionMode),
    sessionMetadata: { ...saved.sessionMetadata, agentRole: 'child' },
    metadata: { ...saved.metadata, individuation: input.metadata.individuation, subagentUserContinuation: true,
      // A human follow-up belongs to this new turn; never publish approval events
      // into the original (possibly already terminal) parent turn.
      permissionRouting: 'user', permissionScopeSessionId: input.sessionId,
      permissionEventRequestId: input.requestId, permissionEventSessionId: input.sessionId, permissionEventTurnId: input.turnId,
      disabledTools: [...new Set([...(saved.metadata.disabledTools as string[] ?? []), ...(input.metadata.disabledTools as string[] ?? [])])],
      disabledSkills: [...new Set([...(saved.metadata.disabledSkills as string[] ?? []), ...(input.metadata.disabledSkills as string[] ?? [])])],
    },
  };
}

export type ChildConversationSource = { sessionId: string; messages: SessionMessage[]; supersededMessageIds: string[]; finalMessageIds: string[]; execution?: ChildExecutionFacts[] };

/** Parent-facing output is one terminal answer per completed turn, never loop activity. */
export function childFinalMessageIds(session: SessionSnapshot): string[] {
  return session.turns.flatMap(turn => {
    if (turn.status !== 'completed') return [];
    const last = [...turn.messages].reverse().find(entry => entry.message.role === 'assistant' && entry.metadata?.runtimeMaintenance !== 'context_compaction');
    return last?.message.role === 'assistant' && !last.message.toolCalls.length && last.message.content.trim() ? [last.messageId] : [];
  });
}
export function childConversationPage(session: SessionSnapshot | ChildConversationSource | undefined, cursor = '0:0') {
  if (!/^\d+:\d+$/.test(cursor)) throw new Error('Invalid conversation cursor.');
  let [index, offset] = cursor.split(':').map(Number);
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(offset)) throw new Error('Invalid conversation cursor.');
  const hidden = new Set(session?.supersededMessageIds ?? []);
  const finals = new Set(session ? ('turns' in session ? childFinalMessageIds(session) : session.finalMessageIds) : []);
  const source = (session ? ('turns' in session ? session.turns.flatMap(turn => turn.messages) : session.messages) : []).filter(entry =>
    !hidden.has(entry.messageId) && (entry.message.role === 'user' || (entry.message.role === 'assistant' && finals.has(entry.messageId))) &&
    !(entry.message.role === 'user' && (entry.message.visibility === 'internal' || entry.message.name === 'subagent_result')) &&
    entry.metadata?.runtimeMaintenance !== 'context_compaction') ?? [];
  const messages = [];
  let budget = 16000;
  while (index < source.length && budget > 0 && messages.length < 40) {
    const entry = source[index];
    const assignment = entry.message.role === 'user' ? childAgentAssignmentText(entry.message.content) : undefined;
    const content = assignment ?? entry.message.content;
    const part = content.slice(offset, offset + budget);
    messages.push({ messageId: entry.messageId, turnId: entry.turnId, role: entry.message.role,
      author: entry.message.role === 'user' ? (entry.metadata?.subagentAuthor === 'parent' || assignment !== undefined ? 'parent_agent' : 'user') : 'child_agent',
      createdAt: entry.createdAt, content: part, contentOffset: offset, complete: offset + part.length >= content.length,
    });
    budget -= part.length;
    if (offset + part.length < content.length) { offset += part.length; break; }
    index++; offset = 0;
  }
  const execution = session ? ('turns' in session ? session.turns.map(childExecutionFacts).filter(fact => fact !== undefined) : session.execution ?? []) : [];
  return { sessionId: session?.sessionId, messages, nextCursor: index < source.length ? `${index}:${offset}` : null,
    projection: { includesToolMessages: false, includesIntermediateReplies: false }, execution: execution.slice(-50) };
}
