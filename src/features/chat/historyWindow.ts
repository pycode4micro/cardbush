import type { ChatMessage } from '../../types';
import type { ConversationHistoryPage } from '../../shared/conversationHistoryPage';
import { normalizeChatMessagesForDisplay } from '../chatMessages/transcript/messageProjection';

// The live tail remains owned by the conversation. Historical pages have
// stable cursor addresses, numbered outwards from that tail.
export const historyPageSize = 6;
const residentPages = 3;
export type HistoryMark = NonNullable<ConversationHistoryPage['turnIndex']>[number];
export type TurnPreview = { prompt: string; reply: string };

// Copy the bounded excerpt: a substring can otherwise pin a large parent string in V8.
function excerpt(text: string, length: number) {
  return Array.from(text.slice(0, length)).join('');
}

export class HistoryWindow {
  private resident = new Map<number, ChatMessage[]>();
  private previews = new Map<string, TurnPreview>();
  private firstPage?: number;
  constructor(readonly marks: HistoryMark[]) {}

  get older() { return this.resident.size ? Math.max(...this.resident.keys()) + 1 : 0; }
  get newer() { return this.resident.size ? Math.min(...this.resident.keys()) - 1 : -1; }
  get hasBodies() { return this.resident.size > 0; }
  contains(index: number) { return this.resident.has(index); }

  // Committed sequences are dense, even when some turns have no visible prompt.
  // Arbitrary jumps and the two scroll directions must use the same page grid.
  cursor(index: number, tail: ConversationHistoryPage) {
    if (!tail.nextCursor || index < 0 || (this.firstPage !== undefined && index > this.firstPage)) return null;
    const beforeTurnSequence = tail.nextCursor.beforeTurnSequence - index * historyPageSize;
    return beforeTurnSequence > 1 ? { beforeTurnSequence, historyRevision: tail.historyRevision } : null;
  }
  pageOf(id: string, tail: ConversationHistoryPage) {
    const mark = this.marks.find(item => item.id === id);
    return mark ? Math.floor((tail.firstTurnSequence - mark.turnSequence - 1) / historyPageSize) : -1;
  }

  preview(id: string) { return this.previews.get(id); }
  rememberPreview(id: string, prompt: string, reply: string) {
    const value = { prompt: excerpt(prompt, 320), reply: excerpt(reply, 600) };
    this.previews.set(id, value);
    if (this.previews.size > 32) this.previews.delete(this.previews.keys().next().value!);
    return value;
  }

  // A journal page contains whole turns. Reuse the existing projection cache
  // while its records are unchanged, including during updates to the live tail.
  display = (messages: ChatMessage[]) => {
    if (!this.hasBodies) return normalizeChatMessagesForDisplay(messages);
    let offset = 0;
    const groups: ChatMessage[][] = [];
    for (const index of [...this.resident.keys()].sort((a, b) => b - a)) {
      const page = this.resident.get(index)!;
      if (!page.every((message, i) => messages[offset + i] === message)) return normalizeChatMessagesForDisplay(messages);
      groups.push(normalizeChatMessagesForDisplay(page));
      offset += page.length;
    }
    groups.push(normalizeChatMessagesForDisplay(messages.slice(offset)));
    return groups.flat();
  };

  move(index: number | null, incoming: ChatMessage[] = [], oldest = false) {
    if (oldest && index !== null) this.firstPage = index;
    const removed = new Set<string>();
    const adjacent = index !== null && (this.resident.has(index) || this.resident.has(index + 1) || this.resident.has(index - 1));
    for (const [page, messages] of this.resident) {
      if (index !== null && adjacent && index !== page && Math.abs(page - index) < residentPages) continue;
      for (const message of messages) removed.add(message.id);
      this.resident.delete(page);
    }
    if (index !== null) this.resident.set(index, incoming);
    const older = new Set([...this.resident].flatMap(([page, rows]) => index !== null && page > index ? rows.map(row => row.id) : []));
    return (messages: ChatMessage[]) => {
      const kept = messages.filter(message => !removed.has(message.id));
      if (index === null) return kept;
      const ids = new Set(kept.map(message => message.id));
      const insert = incoming.filter(message => !ids.has(message.id));
      const boundary = kept.findIndex(message => !older.has(message.id));
      const at = boundary < 0 ? kept.length : boundary;
      return [...kept.slice(0, at), ...insert, ...kept.slice(at)];
    };
  }
}
