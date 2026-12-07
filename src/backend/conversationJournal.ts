import { readUserPrompt, promptContextMetadata } from '@cardbush/bush-protocol';
import { ASSISTANT_CONVERSATION_COMMAND, type ConversationEntry, type UserMessagePrediction, type AssistantManagementSnapshot, type AssistantActivitySnapshot, type AssistantReportIssue } from '@cardbush/bush-protocol';
import { createDesktopRuntimeSession } from '../runtime-client/ElectronRuntimeSession';
import type { ChatMessage } from '../types';

export interface ConversationJournalSnapshot extends Partial<AssistantActivitySnapshot> { entries: ConversationEntry[]; cursor: number; busy: boolean; error: string; canRetry?: boolean; workingTasks?: number; generation?: number;
  reportIssues?: AssistantReportIssue[];
  pendingInputs?: Array<{ id: string; text: string; createdAt: string; delivery: 'insert' | 'queue' }>;
  reactions?: Record<string, import('@cardbush/bush-protocol').AssistantReaction>;
  eventNeedsResponse?: boolean;
  management?: AssistantManagementSnapshot;
  userMessagePrediction?: UserMessagePrediction;
  retry?: { attempt: number; maxAttempts: number; nextRetryMs: number; code: string; createdAt: string } | null }
export async function conversationJournalCommand<T = unknown>(payload: unknown): Promise<T> {
  const runtime = createDesktopRuntimeSession();
  try { return await runtime.client.command({ kind: ASSISTANT_CONVERSATION_COMMAND, payload }, value => value as T); }
  finally { runtime.dispose(); }
}
export const readConversationJournal = (sessionId: string, after = 0, language = typeof document === 'undefined' ? undefined : document.documentElement.lang) =>
  conversationJournalCommand<ConversationJournalSnapshot>({ action: 'read', sessionId, after, language });
export async function appendConversationEntry(sessionId: string, entry: ConversationEntry, generation?: number) {
  await conversationJournalCommand({ action: 'append', sessionId, entry, generation });
  window.dispatchEvent(new CustomEvent('cardbush:conversation-entry', { detail: { sessionId, entry } }));
}
export function journalMessages(entries: ConversationEntry[], sessionId: string, streaming = false): ChatMessage[] {
  return entries.filter(entry => entry.visibility !== 'internal').map(entry => ({ ...entry, conversationId: sessionId,
    content: entry.role === 'user' ? readUserPrompt(entry.content).text : entry.content,
    status: streaming ? 'streaming' : entry.status === 'interrupted' ? 'stopped' : 'completed', metadata: { ...(entry.role === 'user' ? promptContextMetadata(entry.promptContext
      ? { text: entry.content, context: entry.promptContext } : readUserPrompt(entry.content)) : {}),
      // Journal replies address the user even while speech is still playing.
      // Display intent is separate from playback/turn completion.
      ...(entry.role === 'assistant' ? { transcript_kind: 'assistant_final' } : {}),
      conversation_journal: true, cardbush_terminal_snapshot: !streaming && entry.role === 'assistant', voice_transcript: entry.source === 'voice', ...(entry.voiceMode ? { voice_mode: entry.voiceMode } : {}) } }));
}

export function assistantVoiceMessages(entries: ConversationEntry[], sessionId: string) {
  const historyMessages = journalMessages(entries.filter(entry => entry.source !== 'task' && (entry.source === 'voice' || entry.visibility === 'conversation'))
    .map(entry => ({ ...entry, visibility: 'conversation' })), sessionId);
  const publishedPageIds = new Set(entries.filter(entry => entry.source === 'page').map(entry => entry.id));
  return { historyMessages, messages: historyMessages.filter(message => !publishedPageIds.has(message.id)) };
}
