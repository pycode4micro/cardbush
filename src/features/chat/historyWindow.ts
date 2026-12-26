import type { ChatMessage } from '../../types';
import type { ConversationHistoryPage } from '../../shared/conversationHistoryPage';
import { normalizeChatMessagesForDisplay } from '../chatMessages/transcript/messageProjection';
import { indexContextTurns } from './quickContextIndex';

// The live tail remains owned by the conversation. Historical pages have
// stable cursor addresses, numbered outwards from that tail.
export const historyPageSize = 6;
const residentPages = 3;
export type HistoryMark = { prompt: ChatMessage; reply: string };
type Cursor = NonNullable<ConversationHistoryPage['nextCursor']>;
type Page = { cursor: Cursor; next: Cursor | null; marks: HistoryMark[] };

// Copy the bounded excerpt: a substring can otherwise pin a large parent string in V8.
function excerpt(text: string, length: number) {
  return Array.from(text.slice(0, length)).join('');
}

export class HistoryWindow {
  private pages: Page[] = [];
  private resident = new Map<number, ChatMessage[]>();
  marks: HistoryMark[] = [];
  get older() { return this.resident.size ? Math.max(...this.resident.keys()) + 1 : 0; }
  get newer() { return this.resident.size ? Math.min(...this.resident.keys()) - 1 : -1; }
  get indexed() { return this.pages.length; }
  get hasBodies() { return this.resident.size > 0; }
  contains(index: number) { return this.resident.has(index); }
  cursor(index: number, tail: ConversationHistoryPage) {
    if (this.pages[index]) return this.pages[index].cursor;
    if (!index) return tail.nextCursor;
    return this.pages[index - 1]?.next;
  }
  pageOf(id: string) {
    return this.pages.findIndex(page => page.marks.some(mark => mark.prompt.id === id));
  }
  remember(index: number, cursor: Cursor, next: Cursor | null, messages: ChatMessage[]) {
    if (index !== this.pages.length) return;
    const { turns, replyFor } = indexContextTurns(normalizeChatMessagesForDisplay(messages));
    const marks = turns.map(message => ({
      prompt: { id: message.id, role: 'user' as const, turnId: message.turnId,
        turnSequence: message.turnSequence, content: excerpt(message.content, 320) },
      reply: excerpt(replyFor(message), 600),
    }));
    this.pages.push({ cursor, next, marks });
    this.marks = [...marks, ...this.marks];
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

  move(index: number | null, incoming: ChatMessage[] = []) {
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
