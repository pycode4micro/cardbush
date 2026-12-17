import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, truncateSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { assistantCacheState } from './assistantCacheDiagnostics.js';
import { conversationEntrySchema, isAssistantPageMessage, assistantReactionsSchema, assistantProfileSchema, runtimeSessionTurnRequestSchema, sessionModelContractSchema,
  type AssistantReaction, type CacheChainState, type ConversationEntry } from '@cardbush/bush-protocol';
import { AssistantModelHistory } from './assistantModelHistory.js';
import { taskResultReferenceSchema, type TaskResultReference } from './taskResultDelivery.js';
import { blobCacheEntries, cacheFiles, temporaryCacheEntries } from './cacheMaintenance.js';

const submissionSchema = z.object({ parent: runtimeSessionTurnRequestSchema, profile: assistantProfileSchema });
const originSchema = runtimeSessionTurnRequestSchema.omit({ tools: true, prefixMessages: true, inputMessages: true })
  .extend({ toolNames: z.array(z.string()), system: sessionModelContractSchema.shape.system.optional() });
const journalEntrySchema = conversationEntrySchema.extend({
  submission: submissionSchema.optional(), origin: originSchema.optional(), taskResultReference: taskResultReferenceSchema.optional(),
});
type JournalEntry = z.infer<typeof journalEntrySchema>;
type QueuedSubmission = z.infer<typeof submissionSchema>;

function visibleEntry({ submission: _submission, origin: _origin, taskResultReference: _reference, ...entry }: JournalEntry): ConversationEntry { return entry; }

/** External conversation messages never reserve or alter a foreground Turn sequence. */
export class ConversationJournal {
  private cache = new Map<string, JournalEntry[]>();
  private histories = new Map<string, AssistantModelHistory>();
  private reactions = new Map<string, Record<string, AssistantReaction>>();
  private replyPositions = new Map<string, { byId: Map<string, { index: number; at: string }>; latest?: { id: string; at: string } }>();
  constructor(private root: string, private onAppend?: (sessionId: string, entry: ConversationEntry) => void) {}
  async referenceFiles() {
    const files = await cacheFiles(this.root, name => /^[a-f0-9]{64}(?:\.model)?\.jsonl$/.test(name));
    return files.map(file => file.path);
  }
  async cacheEntries() {
    return [
      ...await temporaryCacheEntries(this.root, /^[a-f0-9]{64}\.jsonl\.(?:reactions|cache-chain)\.json\.[a-f0-9-]{36}\.tmp$/),
      ...await blobCacheEntries(this.root, 'events', name => /^[a-f0-9]{64}\.jsonl\.cache-chain\.json$/.test(name)),
    ];
  }
  private file(sessionId: string) { return join(this.root, createHash('sha256').update(sessionId).digest('hex') + '.jsonl'); }
  readCacheChain(sessionId: string) {
    try { return assistantCacheState.parse(JSON.parse(readFileSync(this.file(sessionId) + '.cache-chain.json', 'utf8'))); }
    catch { return undefined; } // Missing or damaged diagnostics cannot stop a reply.
  }
  saveCacheChain(sessionId: string, state: CacheChainState) {
    this.replaceJson(this.file(sessionId) + '.cache-chain.json', state);
  }
  private replaceJson(file: string, value: unknown) {
    const temporary = file + '.' + randomUUID() + '.tmp';
    mkdirSync(this.root, { recursive: true });
    try {
      writeFileSync(temporary, JSON.stringify(value), { encoding: 'utf8', mode: 0o600, flush: true });
      renameSync(temporary, file);
    } finally { rmSync(temporary, { force: true }); }
  }
  modelHistory(sessionId: string) {
    let history = this.histories.get(sessionId);
    if (!history) { history = new AssistantModelHistory(this.file(sessionId).replace(/\.jsonl$/, '.model.jsonl')); this.histories.set(sessionId, history); }
    return history;
  }
  private entries(sessionId: string): JournalEntry[] {
    let entries = this.cache.get(sessionId);
    if (!entries) {
      entries = [];
      const file = this.file(sessionId);
      if (existsSync(file)) {
        const raw = readFileSync(file, 'utf8'), lines = raw.split('\n');
        let repaired = false;
        for (let i = 0; i < lines.length; i++) {
          if (!lines[i].trim()) continue;
          try { entries.push(journalEntrySchema.parse(JSON.parse(lines[i]))); }
          catch (error) {
            if (i < lines.length - 1) throw error;
            truncateSync(file, Buffer.byteLength(raw.slice(0, raw.lastIndexOf('\n') + 1)));
            repaired = true;
          }
        }
        if (!repaired && lines.at(-1)?.trim()) appendFileSync(file, '\n');
      }
      this.cache.set(sessionId, entries);
    }
    return entries;
  }
  read(sessionId: string): ConversationEntry[] {
    return this.entries(sessionId).map(visibleEntry);
  }
  eventDeliveryTime(sessionId: string, turnId: string) {
    const entry = this.entries(sessionId).find(item => item.id === turnId && item.eventId);
    return entry?.eventReceipt?.deliveredAt ?? entry?.createdAt;
  }
  queuedSubmission(sessionId: string, entryId: string): QueuedSubmission | undefined {
    const submission = this.entries(sessionId).find(item => item.id === entryId)?.submission;
    return submission && structuredClone(submission);
  }
  hasQueuedSubmission(sessionId: string, entryId: string): boolean {
    return this.entries(sessionId).some(item => item.id === entryId && item.submission !== undefined);
  }
  reportOrigin(sessionId: string, entryId: string, tools: QueuedSubmission['parent']['tools']) {
    const entry = this.entries(sessionId).find(item => item.id === entryId);
    const saved = entry?.origin ?? (entry?.submission && originSnapshot(entry.submission.parent));
    if (!saved) return;
    const { toolNames, system, ...parent } = structuredClone(saved);
    const names = new Set(toolNames);
    return { ...parent, tools: tools.filter(tool => names.has(tool.name)), prefixMessages: system ? [system] : [], inputMessages: [] };
  }
  private indexReply(sessionId: string, entry: ConversationEntry) {
    const positions = this.replyPositions.get(sessionId);
    if (!positions || entry.role !== 'assistant' || !isAssistantPageMessage(entry)) return;
    positions.byId.set(entry.id, { index: positions.byId.size, at: entry.createdAt });
    positions.latest = { id: entry.id, at: entry.createdAt };
  }
  replyStatus(sessionId: string, after?: { id: string; at: string }) {
    let positions = this.replyPositions.get(sessionId);
    if (!positions) {
      const entries = this.entries(sessionId);
      positions = { byId: new Map() };
      this.replyPositions.set(sessionId, positions);
      for (const entry of entries) this.indexReply(sessionId, entry);
    }
    const { byId, latest } = positions;
    const position = after && byId.get(after.id);
    const unread = !after ? 0 : position ? byId.size - position.index - 1
      : !after.at ? byId.size : Array.from(byId.values()).filter(item => item.at > after.at).length;
    return { unread, ...(!after && latest ? { latest: { ...latest } } : {}) };
  }
  resultReferences(sessionId: string): Map<string, TaskResultReference> {
    return new Map(this.entries(sessionId).flatMap(entry => entry.taskResultReference ? [[entry.id, entry.taskResultReference] as const] : []));
  }
  append(sessionId: string, value: ConversationEntry, submission?: QueuedSubmission, taskResultReference?: TaskResultReference,
    origin?: QueuedSubmission['parent']) {
    const entry = journalEntrySchema.parse({ ...value, submission, taskResultReference,
      origin: origin && originSnapshot(origin) }), entries = this.entries(sessionId);
    if (entry.replyTo) {
      const { messageId, excerpt, paraphrase } = entry.replyTo;
      const source = entries.find(item => item.id === messageId && isAssistantPageMessage(item) && item.source !== 'task');
      if (!source || (entry.role === 'user' ? Boolean(paraphrase) :
        entry.source !== 'text' || entry.visibility !== 'conversation' || source.role !== 'user' ||
        !entry.responseTo?.includes(messageId) || !(excerpt || paraphrase) ||
        (excerpt && !source.content.includes(excerpt)))) throw Error('assistant_quote_unavailable');
    }
    const old = entries.find(item => item.id === entry.id);
    if (old) {
      if (old.content !== entry.content || old.role !== entry.role || old.source !== entry.source || old.visibility !== entry.visibility || old.voiceMode !== entry.voiceMode || JSON.stringify(old.attachments) !== JSON.stringify(entry.attachments) || JSON.stringify(old.promptContext) !== JSON.stringify(entry.promptContext) || JSON.stringify(old.replyTo) !== JSON.stringify(entry.replyTo)) throw Error('Conversation message ID reused with different content.');
      return visibleEntry(old);
    }
    mkdirSync(this.root, { recursive: true });
    appendFileSync(this.file(sessionId), JSON.stringify(entry) + '\n', { encoding: 'utf8', mode: 0o600, flush: true });
    this.cache.set(sessionId, [...entries, entry]);
    this.indexReply(sessionId, entry);
    const visible = visibleEntry(entry);
    this.onAppend?.(sessionId, visible);
    return visible;
  }
  readReactions(sessionId: string): Record<string, AssistantReaction> {
    let state = this.reactions.get(sessionId);
    if (!state) {
      const file = this.file(sessionId) + '.reactions.json';
      state = existsSync(file) ? assistantReactionsSchema.parse(JSON.parse(readFileSync(file, 'utf8'))) : {};
      this.reactions.set(sessionId, state);
    }
    return { ...state };
  }
  setReaction(sessionId: string, messageId: string, reaction: AssistantReaction | null) {
    if (!this.read(sessionId).some(item => item.id === messageId && isAssistantPageMessage(item) && item.source !== 'task')) throw Error('assistant_message_unavailable');
    const state = { ...this.readReactions(sessionId), ...(reaction === null ? {} : { [messageId]: reaction }) };
    if (reaction === null) delete state[messageId];
    this.replaceJson(this.file(sessionId) + '.reactions.json', state);
    this.reactions.set(sessionId, state);
    return this.readReactions(sessionId);
  }
  forget(sessionId: string) {
    this.replyPositions.delete(sessionId);
    this.modelHistory(sessionId).clear(); rmSync(this.file(sessionId), { force: true }); this.cache.delete(sessionId);
    rmSync(this.file(sessionId) + '.reactions.json', { force: true }); this.reactions.delete(sessionId);
    rmSync(this.file(sessionId) + '.cache-chain.json', { force: true });
  }
}

function originSnapshot({ tools, prefixMessages, inputMessages: _inputs, ...identity }: QueuedSubmission['parent']) {
  const childPrefix = identity.metadata.subagentChildPrefixMessages;
  const system = !(Array.isArray(childPrefix) && childPrefix[0]?.role === 'system') && prefixMessages[0]?.role === 'system' ? prefixMessages[0] : undefined;
  return { ...identity, system, toolNames: tools.map(tool => tool.name) };
}
