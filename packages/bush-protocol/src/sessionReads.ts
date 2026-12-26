import { z } from 'zod';
import { sessionSnapshotSchema, sessionTurnStatusSchema, type SessionMessage, type SessionSnapshot } from './session.js';
import { taskPlanWaitingSchema } from './turn.js';
import { runtimeEventSchema } from './runtimeHost.js';
import { toolExecutionSummarySchema } from './tool.js';
import { authoredPromptContent } from './userPrompt.js';

export const LIST_RUNTIME_SESSION_SUMMARIES_COMMAND = 'runtime.list_session_summaries' as const;
export const GET_RUNTIME_SESSION_HISTORY_COMMAND = 'runtime.get_session_history' as const;
export const SESSION_HISTORY_PAGE_SIZE = 20;

/** Keep stored source snapshots out of list/index rows, including those in older databases. */
export function sessionSummaryMetadata(metadata: Record<string, unknown>) {
  const { sourceActiveTurn: _active, sourceModelMessages: _model, ...summary } = metadata;
  return summary;
}

export const sessionSummarySchema = z.object({
  sessionId: z.string().min(1), revision: z.number().int().nonnegative(),
  createdAt: z.string().min(1), updatedAt: z.string().min(1),
  metadata: z.record(z.string(), z.unknown()).transform(sessionSummaryMetadata).optional(),
  turnCount: z.number().int().nonnegative(), firstUserText: z.string().max(4000), preview: z.string().max(512),
  latestTurn: z.object({ turnId: z.string(), turnSequence: z.number().int().positive(),
    status: sessionTurnStatusSchema, reason: z.string(), completedAt: z.string(),
    planWaiting: taskPlanWaitingSchema.optional() }).optional(),
});
export type SessionSummary = z.infer<typeof sessionSummarySchema>;

// A separate command prevents older hosts from treating a trash request as a permanent deletion.
export const SESSION_TRASH_COMMAND = 'runtime.session_trash' as const;
export const SESSION_RETENTION_DAYS = 30;
export const sessionTrashRequestSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('list') }).strict(),
  z.object({ action: z.literal('move'), sessionId: z.string().trim().min(1) }).strict(),
  z.object({ action: z.enum(['restore', 'purge']), sessionId: z.string().trim().min(1), ticket: z.string().uuid() }).strict(),
]);
export const trashedSessionsSchema = z.array(z.object({
  summary: sessionSummarySchema, ticket: z.string().uuid(), expiresAt: z.number().int().positive(),
}));

export const sessionHistoryCursorSchema = z.object({
  beforeTurnSequence: z.number().int().positive(), historyRevision: z.number().int().nonnegative(),
});
export type SessionHistoryCursor = z.infer<typeof sessionHistoryCursorSchema>;
export const sessionHistoryRequestSchema = z.object({
  sessionId: z.string().min(1), limit: z.number().int().min(1).max(100).default(SESSION_HISTORY_PAGE_SIZE),
  cursor: sessionHistoryCursorSchema.optional(),
  includeTurnIndex: z.boolean().optional(),
  messageProjection: z.enum(['conversation', 'final_replies']).optional(),
});
export type SessionHistoryRequest = z.infer<typeof sessionHistoryRequestSchema>;
export const sessionHistoryPageSchema = z.object({
  summary: sessionSummarySchema, snapshot: sessionSnapshotSchema,
  nextCursor: sessionHistoryCursorSchema.nullable(), historyRevision: z.number().int().nonnegative(),
  beforeCreatedAt: z.string().optional(),
  // Optional addresses only for prompts before the initial transcript page.
  turnIndex: z.array(z.object({ id: z.string().min(1), turnId: z.string().min(1),
    turnSequence: z.number().int().positive() })).optional(),
  toolExecutions: z.array(toolExecutionSummarySchema), contextCompactions: z.array(runtimeEventSchema),
});
export type SessionHistoryPage = z.infer<typeof sessionHistoryPageSchema>;

const internalUserNames = new Set(['runtime_context', 'tool_image_observation', 'task_plan_continuation', 'empty_stop_recovery', 'subagent_result']);
const internalDeveloperNames = new Set(['output_limit_continuation', 'context_pressure', 'context_compaction_correction', 'tool_display_guidance']);
export function isInternalSessionMessage(entry: Pick<SessionMessage, 'message'>): boolean {
  const message = entry.message;
  return message.role === 'developer' ? !!message.name && internalDeveloperNames.has(message.name)
    : message.role === 'user' && (message.visibility === 'internal' || !!message.name && internalUserNames.has(message.name));
}

/** Bounded presentation excerpts, never model context or an alternative journal. */
export function sessionMessageExcerpt(entry: SessionMessage) {
  if (isInternalSessionMessage(entry) || entry.metadata?.runtimeMaintenance === 'context_compaction') return [];
  if (entry.message.role !== 'user' && entry.message.role !== 'assistant') return [];
  return [{ id: entry.messageId, role: entry.message.role, text: (entry.message.role === 'user'
    ? authoredPromptContent(entry.message.content, entry.metadata) : entry.message.content).slice(0, entry.message.role === 'user' ? 4000 : 512) }];
}

/** A compact transcript, not model context. Never promote tool commentary to a
 * final reply when a turn failed or stopped during execution. */
export function finalReplySessionSnapshot(snapshot: SessionSnapshot): SessionSnapshot {
  const superseded = new Set(snapshot.supersededMessageIds);
  return { ...snapshot, turns: snapshot.turns.flatMap(turn => {
    const visible = turn.messages.filter(entry => !superseded.has(entry.messageId) &&
      !isInternalSessionMessage(entry) && entry.metadata?.runtimeMaintenance !== 'context_compaction');
    const last = [...visible].reverse().find(entry => entry.message.role === 'assistant');
    const finalId = last?.message.role === 'assistant' && !last.message.toolCalls.length && last.message.content.trim()
      ? last.messageId : undefined;
    const messages = visible.flatMap(entry => {
      const message = entry.message;
      if (message.role !== 'user' && entry.messageId !== finalId) return [];
      // Do not transport hidden context, replay payloads, tool arguments or images.
      return [{ ...entry, metadata: undefined, message: message.role === 'user'
        ? { role: 'user' as const, content: authoredPromptContent(message.content, entry.metadata) }
        : { role: 'assistant' as const, content: message.content, toolCalls: [] } }];
    });
    return messages.length ? [{ turnId: turn.turnId, turnSequence: turn.turnSequence, createdAt: turn.createdAt,
      completedAt: turn.completedAt, status: turn.status, reason: turn.reason, messages, usage: {} }] : [];
  }) };
}

export function latestAssistantExcerpt(excerpts: readonly { role: string; text: string }[]): string {
  for (let i = excerpts.length - 1; i >= 0; i--) {
    const entry = excerpts[i]!;
    if (entry.role === 'assistant' && entry.text.trim()) return entry.text;
  }
  return '';
}

export function summarizeSession(snapshot: SessionSnapshot): SessionSummary {
  const superseded = new Set(snapshot.supersededMessageIds);
  const excerpts = snapshot.turns.flatMap(turn => turn.messages.flatMap(entry => superseded.has(entry.messageId) ? [] : sessionMessageExcerpt(entry)));
  const last = snapshot.turns.at(-1);
  return { sessionId: snapshot.sessionId, revision: snapshot.revision, createdAt: snapshot.createdAt, updatedAt: snapshot.updatedAt,
    ...(snapshot.metadata ? { metadata: sessionSummaryMetadata(snapshot.metadata) } : {}), turnCount: snapshot.turns.length,
    firstUserText: excerpts.find(entry => entry.role === 'user')?.text ?? '',
    preview: latestAssistantExcerpt(excerpts),
    ...(last ? { latestTurn: { turnId: last.turnId, turnSequence: last.turnSequence, status: last.status,
      reason: last.reason, completedAt: last.completedAt, ...(last.planWaiting ? { planWaiting: last.planWaiting } : {}) } } : {}) };
}
