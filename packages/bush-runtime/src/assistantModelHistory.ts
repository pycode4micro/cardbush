import { appendFileSync, createReadStream, existsSync, mkdirSync, readFileSync, rmSync, truncateSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { z } from 'zod';
import { modelFailureCategorySchema, modelMessageSchema, type IndividuationSettings, type ModelFailureCategory, type ModelMessage } from '@cardbush/bush-protocol';
import { taskResultKey, taskResultReferenceSchema, type TaskResultReference } from './taskResultDelivery.js';
import { modelToolCallIds } from './modelReplay.js';
import { assistantHistoryLocator, checkpointEvidence, omittedEnvironment, type AssistantHistoryEvidence, type ReceiptProjection } from './assistantHistoryProjection.js';
import { visibleHistoryMessage, type HistoryReadInput } from './conversationHistory.js';
import { historyMemoryScope, isMemoryHistoryCall, memoryScope, projectMemoryEvidence, projectMemoryHistory } from './memoryHistoryProjection.js';

const eventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('append'), messages: z.array(modelMessageSchema), entryIds: z.array(z.string()), taskResults: z.array(taskResultReferenceSchema).default([]), replyInputs: z.array(z.string()).optional(), reportId: z.string().optional(), mainHistory: z.literal(true).optional(),
    imageOrigins: z.array(z.string()).optional() }),
  z.object({ type: z.literal('report_state'), id: z.string(), state: z.enum(['empty_reply', 'round_limit', 'failed', 'interrupted', 'closed']),
    at: z.string().datetime().optional(), category: modelFailureCategorySchema.optional() }),
  z.object({ type: z.literal('report_partition'), id: z.string(), reports: z.array(z.object({
    id: z.string(), inputIds: z.array(z.string()).min(1),
  })).min(2) }),
  z.object({ type: z.literal('checkpoint'), through: z.number().int().nonnegative(), summary: z.string(), entryIds: z.array(z.string()).default([]),
    generation: z.string().uuid().optional(), memoryScope: z.number().int().min(0).max(3).optional(),
    evidence: z.array(z.object({ index: z.number().int().nonnegative(),
      role: z.enum(['user', 'tool']), text: z.string(), excerpt: z.literal(true).optional() })).optional() }),
  z.object({ type: z.literal('project'), generation: z.string().uuid(), environmentIndices: z.array(z.number().int().nonnegative()).optional(), updates: z.array(z.object({
    index: z.number().int().nonnegative(), callId: z.string(), content: z.string() })) }),
  z.object({ type: z.literal('idle_checkpoint_failed'), sourceDigest: z.string().regex(/^[a-f0-9]{64}$/) }),
]);
type HistoryEvent = z.infer<typeof eventSchema>;
export type AssistantReportFailure = Exclude<Extract<HistoryEvent, { type: 'report_state' }>['state'], 'closed'>;
type Report = { id: string; inputIds: string[]; messages: ModelMessage[]; mainHistory?: true; failure?: AssistantReportFailure; failureCategory?: ModelFailureCategory; issueAt?: string };

export function assistantPublishedReportContent(content: string): ModelMessage {
  return { role: 'user', name: 'published_report_content', visibility: 'internal', content };
}

function publishedReportHistory(messages: ModelMessage[]): ModelMessage[] {
  const [reference, reply] = messages;
  // Old journals represented the copied report as a synthetic assistant turn.
  // Project it as a fact at the same index so archived ranges stay valid.
  if (messages.length === 2 && reference?.role === 'user' && reference.name === 'published_report_reference' &&
      reference.visibility === 'internal' && reply?.role === 'assistant' && reply.toolCalls.length === 0 &&
      !reply.providerReplay && !reply.reasoningContent) {
    return [reference, assistantPublishedReportContent(reply.content)];
  }
  return messages;
}

/** Host-only, append-only model exchanges. UI/voice transcripts are a separate projection. */
export class AssistantModelHistory {
  private loaded = false;
  private records: ModelMessage[] = [];
  private omittedSnapshots = new Set<number>();
  private imageInputs = new Map<string, { index: number; observation: boolean }>();
  private consumed = new Set<string>();
  private taskResults = new Map<string, TaskResultReference>();
  private callIds = new Set<string>();
  private failedIdleCheckpoints = new Set<string>();
  private activeReplyInputs?: string[];
  private reports = new Map<string, Report>();
  private through = 0;
  private summary = '';
  private summaryScope = 0;
  private generation: string = randomUUID();
  private hasArchiveLocator = false;
  private evidence: AssistantHistoryEvidence[] = [];
  constructor(private readonly path: string) {}

  read(settings?: IndividuationSettings) {
    if (!this.loaded) {
      this.imageInputs.clear();
      this.omittedSnapshots.clear();
      this.records = []; this.consumed.clear(); this.taskResults.clear(); this.callIds.clear(); this.failedIdleCheckpoints.clear(); this.activeReplyInputs = undefined; this.through = 0; this.summary = '';
      this.hasArchiveLocator = false; this.evidence = []; this.reports.clear();
      this.summaryScope = 0;
      if (existsSync(this.path)) {
        const raw = readFileSync(this.path, 'utf8'), lines = raw.split('\n');
        for (let index = 0; index < lines.length; index++) {
          if (!lines[index]!.trim()) continue;
          let event: HistoryEvent;
          try { event = eventSchema.parse(JSON.parse(lines[index]!)); }
          catch (error) {
            if (index < lines.length - 1) throw error;
            // An interrupted append may lose its last event, never an earlier exchange.
            truncateSync(this.path, Buffer.byteLength(raw.slice(0, raw.lastIndexOf('\n') + 1)));
            break;
          }
          this.apply(event);
          if (index === lines.length - 1) appendFileSync(this.path, '\n');
        }
      }
      this.loaded = true;
      // Older checkpoints already have their original append records. Pin their
      // range on first open without rewriting the summary or calling a model.
      if (this.through && !this.hasArchiveLocator) {
        try { this.write({ type: 'checkpoint', through: this.through, summary: this.summary, entryIds: [], generation: this.generation }); }
        catch (error) { this.loaded = false; throw error; }
      }
    }
    const scope = settings ? memoryScope(settings) : 3;
    const summary = (this.summaryScope & ~scope) === 0 ? this.summary : '';
    return { messages: structuredClone(this.records), entryIds: new Set(this.consumed),
      taskResults: [...this.taskResults.values()],
      through: this.through, summary, summaryScope: summary ? this.summaryScope : 0,
      memory: this.hasArchiveLocator ? this.memoryText(summary, this.through, this.evidence, settings) : summary };
  }
  /** The host compares raw snapshots for deltas. Only the model sees the
   * frozen omissions, including when rebuilding a prefix after restart. */
  readForModel(settings: IndividuationSettings) {
    const state = this.read(settings);
    for (const index of this.omittedSnapshots) state.messages[index - state.through]!.content = omittedEnvironment;
    return state;
  }
  private memoryText(summary: string, through: number, records: AssistantHistoryEvidence[], settings?: IndividuationSettings) {
    if (!through) return summary;
    const evidence = !settings ? records : records.flatMap(item => {
      const text = item.role === 'tool' ? projectMemoryEvidence(item.text, settings) : item.text;
      return text === undefined ? [] : [{ ...item, text }];
    });
    return [summary, 'Original visible records: ' + assistantHistoryLocator(this.generation, 0, through - 1),
      ...(evidence.length ? ['Historical records in original order. To reread one record, use its index for both endpoints: ' +
        JSON.stringify(evidence)] : [])].filter(Boolean).join('\n');
  }
  archiveGeneration() { if (!this.loaded) this.read(); return this.generation; }
  replyInputs(): string[] | undefined {
    if (!this.loaded) this.read();
    return this.activeReplyInputs && [...this.activeReplyInputs];
  }
  inputImages(entryId: string, originalOnly = false) {
    if (!this.loaded) this.read();
    const input = this.imageInputs.get(entryId);
    if (!input || originalOnly && input.observation) return;
    const message = this.records[input.index - this.through];
    return message?.role === 'user' ? structuredClone(message.images) : undefined;
  }
  /** First visual observation of an earlier text-only attachment. Keep the
   * original turn and its reply ownership intact, including across restart. */
  appendImageObservations(inputs: { entryId: string; message: Extract<ModelMessage, { role: 'user' }> }[]) {
    if (!inputs.length) return;
    this.write({ type: 'append', messages: inputs.map(item => item.message), entryIds: [],
      taskResults: [], imageOrigins: inputs.map(item => item.entryId) });
  }
  toolCallIds(): string[] { return [...this.callIds]; }
  hasFailedIdleCheckpoint(sourceDigest: string) {
    if (!this.loaded) this.read();
    return this.failedIdleCheckpoints.has(sourceDigest);
  }
  recordFailedIdleCheckpoint(sourceDigest: string) {
    if (!this.hasFailedIdleCheckpoint(sourceDigest)) this.write({ type: 'idle_checkpoint_failed', sourceDigest });
  }
  pendingReports() {
    if (!this.loaded) this.read();
    return [...this.reports.values()].map(({ id, inputIds, failure, failureCategory, mainHistory, issueAt }) =>
      ({ id, inputIds: [...inputIds], failure, ...(failureCategory ? { failureCategory } : {}), mainHistory, issueAt }));
  }
  reportMessages(id: string): ModelMessage[] {
    if (!this.loaded) this.read();
    return structuredClone(this.reports.get(id)?.messages ?? []);
  }
  settleReport(id: string, state: AssistantReportFailure | 'closed', category?: ModelFailureCategory) {
    if (this.reports.has(id)) this.write({ type: 'report_state', id, state, at: new Date().toISOString(), category });
  }
  partitionReport(id: string, reports: Array<{ id: string; inputIds: string[] }>) {
    this.write({ type: 'report_partition', id, reports });
  }
  append(messages: ModelMessage[], entryIds: string[] = [], taskResults: TaskResultReference[] = [], replyInputs?: string[], reportId?: string, mainHistory?: true) {
    if (messages.length || entryIds.length || taskResults.length || replyInputs !== undefined)
      this.write({ type: 'append', messages, entryIds, taskResults, replyInputs, reportId, mainHistory });
  }
  /** Measure the same archive locator and evidence that the next round will
   * read, without replacing the live history during a refinement attempt. */
  previewCheckpoint(through: number, evidenceBudget: number, settings: IndividuationSettings) {
    const evidence = this.checkpointEvidence(through, evidenceBudget);
    return (summary: string) => this.memoryText(summary, through, evidence, settings);
  }
  private checkpointEvidence(through: number, evidenceBudget: number) {
    if (!this.loaded) this.read();
    return checkpointEvidence(this.evidence, this.records.slice(0, through - this.through), this.through, evidenceBudget);
  }
  checkpoint(through: number, summary: string, entryIds: string[] = [], evidenceBudget = 0, scope?: number) {
    const evidence = this.checkpointEvidence(through, evidenceBudget);
    this.write({ type: 'checkpoint', through, summary, entryIds, generation: this.generation, evidence, memoryScope: scope });
  }
  project(updates: ReceiptProjection[]) { this.write({ type: 'project', generation: this.archiveGeneration(), updates }); }
  freezeEnvironment(through: number, projected: ModelMessage[]) {
    if (through !== this.through) throw Error('Assistant history changed during projection.');
    const environmentIndices = projected.flatMap((message, offset) =>
      message.role === 'user' && message.name === 'runtime_environment' && message.visibility === 'internal' &&
      message.content === omittedEnvironment && !this.omittedSnapshots.has(through + offset) ? [through + offset] : []);
    if (environmentIndices.length) this.write({ type: 'project', generation: this.archiveGeneration(), updates: [], environmentIndices });
  }
  async readOriginal(sessionId: string, input: HistoryReadInput, signal?: AbortSignal, settings?: IndividuationSettings) {
    const generation = this.archiveGeneration();
    const match = /^conversation-history:\/\/turns\/assistant-([\da-f-]+)\.(\d+)\/assistant-([\da-f-]+)\.(\d+)$/.exec(input.locator);
    const first = Number(match?.[2]), last = Number(match?.[4]);
    if (!match || match[1] !== generation || match[3] !== generation || first > last ||
      last >= this.through + this.records.length || input.revision !== undefined && input.revision !== last + 1)
      throw Error('Assistant history range is unavailable.');
    signal?.throwIfAborted();
    const stream = createReadStream(this.path, { encoding: 'utf8', signal });
    const lines = createInterface({ input: stream, crlfDelay: Infinity });
    const memoryCalls = new Map<string, ModelMessage>();
    const project = settings && memoryScope(settings) !== 3 ? settings : undefined;
    let index = 0, size = 0, text = '';
    try {
      for await (const line of lines) {
        if (!line.trim()) continue;
        const event = JSON.parse(line);
        if (event.type !== 'append' || (event.reportId && !event.mainHistory)) continue;
        for (const original of event.messages as ModelMessage[]) {
          const position = index++;
          if (position > last) break;
          const call = project && original.role === 'tool' ? memoryCalls.get(original.toolCallId) : undefined;
          if (call && original.role === 'tool') memoryCalls.delete(original.toolCallId);
          if (project && original.role === 'assistant') for (const item of original.toolCalls) {
            if (isMemoryHistoryCall(item)) memoryCalls.set(item.id, original);
          }
          if (position < first) continue;
          const message = project ? projectMemoryHistory(call ? [call, original] : [original], project).at(-1)! : original;
          if (!['assistant', 'tool', 'user'].includes(message.role) || ('visibility' in message && message.visibility === 'internal')) continue;
          const row = JSON.stringify({ index: position, message: visibleHistoryMessage(message) }) + '\n';
          const offset = Math.max(0, input.offset - size);
          if (text.length < input.maxChars) text += row.slice(offset, offset + input.maxChars - text.length);
          size += row.length;
        }
        if (index > last) break;
      }
      if (generation !== this.generation || index <= last) throw Error('Assistant history changed during the read.');
    } finally { lines.close(); stream.destroy(); }
    const offset = Math.min(size, input.offset), next = offset + text.length;
    return { locator: input.locator, session_id: sessionId, revision: last + 1, offset, text, total_chars: size,
      next_offset: next < size ? next : null };
  }
  private write(event: HistoryEvent) {
    if (!this.loaded) this.read();
    const parsed = eventSchema.parse(event);
    this.validate(parsed);
    mkdirSync(dirname(this.path), { recursive: true });
    appendFileSync(this.path, JSON.stringify(parsed) + '\n', { encoding: 'utf8', mode: 0o600, flush: true });
    this.apply(parsed);
  }
  private validate(event: HistoryEvent) {
    if (event.type === 'checkpoint' && (event.through < this.through || event.through > this.through + this.records.length))
      throw Error('Invalid assistant model history checkpoint.');
    if ('generation' in event && event.generation && this.hasArchiveLocator && event.generation !== this.generation)
      throw Error('Assistant history generation changed.');
    if (event.type === 'project') for (const update of event.updates) {
      const original = this.records[update.index - this.through];
      if (original?.role !== 'tool' || original.toolCallId !== update.callId) throw Error('Invalid Assistant receipt projection.');
    }
    if (event.type === 'project') for (const index of event.environmentIndices ?? []) {
      const original = this.records[index - this.through];
      if (original?.role !== 'user' || original.name !== 'runtime_environment' || original.visibility !== 'internal')
        throw Error('Invalid Assistant environment projection.');
    }
  }
  private apply(event: HistoryEvent) {
    this.validate(event);
    if (event.type === 'idle_checkpoint_failed') { this.failedIdleCheckpoints.add(event.sourceDigest); return; }
    if (event.type === 'report_state') {
      const report = this.reports.get(event.id);
      if (event.state === 'closed') this.reports.delete(event.id);
      else if (report) {
        report.failure = event.state;
        report.failureCategory = event.category;
        report.issueAt = event.at;
      }
      return;
    }
    if (event.type === 'report_partition') {
      const original = this.reports.get(event.id);
      this.reports.delete(event.id);
      // Preserve the historical record on disk. Mixed tool exchanges cannot be
      // attributed to an individual assignment by the original notice IDs.
      for (const report of event.reports) this.reports.set(report.id, {
        ...report, messages: [], failure: (report.id === event.id ? original?.failure : undefined) ?? 'interrupted',
        failureCategory: report.id === event.id ? original?.failureCategory : undefined,
        issueAt: report.id === event.id ? original?.issueAt : undefined,
      });
      return;
    }
    if (event.type === 'append') {
      for (const id of modelToolCallIds(event.messages)) this.callIds.add(id);
      if (event.reportId) {
        const report = this.reports.get(event.reportId) ?? { id: event.reportId, inputIds: [], messages: [], mainHistory: event.mainHistory };
        report.messages.push(...event.messages);
        if (event.replyInputs) report.inputIds = [...event.replyInputs];
        this.reports.set(event.reportId, report);
      }
      if (!event.reportId || event.mainHistory) {
        this.indexImages(event);
        this.records.push(...publishedReportHistory(event.messages));
        if (!event.reportId && event.replyInputs !== undefined) this.activeReplyInputs = [...event.replyInputs];
      }
      for (const reference of event.taskResults) this.taskResults.set(taskResultKey(reference), reference);
    } else if (event.type === 'project') {
      this.generation = event.generation; this.hasArchiveLocator = true;
      for (const index of event.environmentIndices ?? []) this.omittedSnapshots.add(index);
      for (const update of event.updates) {
        const index = update.index - this.through;
        this.records[index] = { ...this.records[index]!, content: update.content };
      }
      return;
    } else {
      // Retain source events on disk without keeping compacted tool output in RAM.
      if (event.through > this.through) this.failedIdleCheckpoints.clear();
      this.summaryScope = event.memoryScope ?? (this.summaryScope | historyMemoryScope(this.records.slice(0, event.through - this.through)));
      this.records = this.records.slice(event.through - this.through);
      this.through = event.through; this.summary = event.summary;
      for (const index of this.omittedSnapshots) if (index < this.through) this.omittedSnapshots.delete(index);
      for (const [id, { index }] of this.imageInputs) if (index < this.through) this.imageInputs.delete(id);
      if (event.generation) { this.generation = event.generation; this.hasArchiveLocator = true; }
      this.evidence = event.evidence ?? [];
    }
    event.entryIds.forEach(id => this.consumed.add(id));
  }
  private indexImages(event: Extract<HistoryEvent, { type: 'append' }>) {
    if (!event.messages.some(message => message.role === 'user' && message.images?.length)) return;
    // An input append contains one entry body per journal ID, interspersed
    // with context and preference records. Never infer identity from prose.
    const bodies = event.messages.flatMap((m, index) => m.role === 'assistant' ||
      (m.role === 'user' && (!m.name || m.name === 'child_interaction' || m.name === 'background_task_result')) ? [index] : []);
    if (!event.imageOrigins && bodies.length !== event.entryIds.length) return;
    const origins = event.imageOrigins ?? event.entryIds;
    origins.forEach((id, offset) => {
      const index = event.imageOrigins ? offset : bodies[offset]!;
      const message = event.messages[index];
      if (message?.role !== 'user' || !message.images?.length) return;
      if (event.imageOrigins) {
        const previous = this.imageInputs.get(id);
        if (!previous || previous.observation) return;
        // This raw attachment reference was never sent with vision enabled.
        // Its former wire projection was text-only and must stay text-only.
        const earlier = this.records[previous.index - this.through];
        if (earlier?.role === 'user') this.records[previous.index - this.through] = { ...earlier, images: undefined };
      }
      this.imageInputs.set(id, { index: this.through + this.records.length + index, observation: !!event.imageOrigins });
    });
  }
  clear() {
    this.imageInputs.clear();
    this.omittedSnapshots.clear();
    rmSync(this.path, { force: true });
    this.generation = randomUUID(); this.hasArchiveLocator = false; this.evidence = []; this.reports.clear();
    this.records = []; this.consumed.clear(); this.taskResults.clear(); this.callIds.clear(); this.failedIdleCheckpoints.clear(); this.activeReplyInputs = undefined; this.through = 0; this.summary = ''; this.summaryScope = 0; this.loaded = true;
  }
}
