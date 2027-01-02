import { randomUUID } from 'node:crypto';
import { contextMaintenanceInputReserveTokens, type ModelMessage } from '@cardbush/bush-protocol';
import type { CompletedModelRound } from './modelRound.js';
export { isContextLengthFailure } from './modelFailurePolicy.js';
import { validateConversation } from './sessionStore.js';
import { completeContextUnits } from './contextCompactionScope.js';
export { completeContextUnits } from './contextCompactionScope.js';
import { IncrementalCheckpoint } from './incrementalCheckpoint.js';
import { CheckpointSourceFacts, type CheckpointFactSource } from './checkpointSourceFacts.js';
import type { ContextTurnSource } from './contextAssembler.js';
import { checkpointSkillConstraintsIssue, hasActiveCheckpointSkillConstraints,
  hasInheritedCheckpointSkillConstraints } from './checkpointSkillConstraints.js';
import { checkpointSkillContractNotice, checkpointSkillReceiptEvidence, collectCheckpointSkillContract,
  mergeCheckpointSkillExcerpts, packCheckpointSkillEvidence, validateCheckpointSkillEvidence, type CheckpointSkillContract,
  type CheckpointSkillEvidence } from './checkpointSkillEvidence.js';
import { contextCompactionCorrectionMessage, isContextMaintenanceNotice } from './contextMaintenanceMessages.js';
import { bindContextCheckpointInput, ContextCheckpointInputError, contextCheckpointSlots, contextPressureNotice, dispatchedSourceEnd, type ContextCompactionSource,
  type ContextCheckpointFormat, type ContextCompactionState, type ContextPressure } from './contextCompaction.js';

export interface RestoredCompactionFailure {
  failures: number;
  outputTokens: number;
  correctionPartition?: boolean;
  corrections?: string[];
}

interface Fragment {
  turnId: string;
  active: boolean;
  startMessage: number;
  endMessageExclusive: number;
  units: ModelMessage[][];
  unitRanges: Array<{ startMessage: number; endMessageExclusive: number }>;
}

interface Node {
  id: string;
  fragments: Fragment[];
  children?: Node[];
  result?: [ModelMessage, ModelMessage];
  failures: number;
  outputTokens: number;
  corrections: string[];
  loop?: IncrementalCheckpoint;
}

type SourceRange = CompactionJob['sourceRanges'][number];
const CORRECTION_REQUEST_LIMIT = 9;
type CompactionProgress = { kind: 'partition'; job: string; parts: SourceRange[][]; correctionAt?: number }
  | { kind: 'isolate'; job: 'root'; sources: number[] }
  | { kind: 'correction' | 'refinement'; job: string; message: string };

export interface CompactionJob {
  id: string;
  state: ContextCompactionState;
  messages: ModelMessage[];
  outputTokens: number;
  failures: number;
  corrections?: string[];
  sourceRanges: Array<{ turnId: string; startMessage: number; endMessageExclusive: number;
    messageRanges?: Array<{ startMessage: number; endMessageExclusive: number }> }>;
}

/** A maintenance transaction stages real checkpoint exchanges. No intermediate
 * output is added to the running conversation or applied to SessionStore.
 * Oversized sources are split only at complete message/Tool-exchange boundaries;
 * parents then ask the model to consolidate their children's real exchanges.
 */
export class ContextCompactionTransaction {
  readonly toolResultTurnIds = new Map<string, string>();
  readonly #root: Node;
  readonly #prefix: ModelMessage[];
  readonly #messages: ModelMessage[];
  readonly #sources: ContextCompactionSource[];
  readonly #state: ContextCompactionState;
  readonly #pressure: ContextPressure;
  readonly #format: ContextCheckpointFormat;
  readonly #initialOutput: number;
  readonly #maximumOutput: number;
  readonly #restoredFailures: Map<string, RestoredCompactionFailure>;
  readonly #callIds = new Set<string>();
  #current: Node;
  #nodes = 1;
  readonly #maximumNodes: number;
  #attempts: number;
  #correctionLimit?: number;
  readonly incremental?: IncrementalCheckpoint;
  #skillContracts = new Map<number, CheckpointSkillContract>();
  #skillEvidence: CheckpointSkillEvidence[] = [];
  readonly #handoffEvidence: Map<string, NonNullable<ContextTurnSource['handoffEvidence']>>;
  readonly #isolateSources: boolean;
  readonly #historyBatchLimit: number;
  readonly #retryAlone = new Set<number>();
  readonly #currentInput: ModelMessage[];

  get receiptEvidence(): Record<string, unknown> {
    return this.#skillEvidence.length ? { skill_evidence: packCheckpointSkillEvidence(this.#skillEvidence) } : {};
  }

  constructor(input: { messages: ModelMessage[]; prefixMessageCount: number;
    sources: ContextCompactionSource[]; state: ContextCompactionState; pressure: ContextPressure;
    outputTokens: number; maximumOutputTokens: number; inputFormat: ContextCheckpointFormat;
    restoredFailures?: Map<string, RestoredCompactionFailure>; restoredAttempts?: number; continuation?: ModelMessage[];
    handoffEvidence?: Map<string, NonNullable<ContextTurnSource['handoffEvidence']>>; isolateSources?: boolean;
    historyBatchLimit?: number; originalSourceRanges?: CompactionJob['sourceRanges']; currentInputMessages?: ModelMessage[];
    factSources?: CheckpointFactSource[]; turnSequences?: ReadonlyMap<string, number> }) {
    this.#messages = structuredClone(input.messages);
    this.#isolateSources = input.isolateSources === true;
    this.#historyBatchLimit = this.#isolateSources ? Math.min(3, input.historyBatchLimit ?? 1) : 1;
    this.#currentInput = structuredClone(input.currentInputMessages ?? []);
    this.#handoffEvidence = structuredClone(input.handoffEvidence ?? new Map());
    for (const message of this.#messages) {
      if (message.role === 'assistant') for (const call of message.toolCalls) this.#callIds.add(call.id);
    }
    this.#prefix = this.#messages.slice(0, input.prefixMessageCount);
    this.#sources = structuredClone(input.sources);
    for (const source of input.originalSourceRanges ?? input.sources) {
      for (const message of this.#messages.slice(source.startMessage, source.endMessageExclusive)) {
        if (message.role === 'tool') this.toolResultTurnIds.set(message.toolCallId, source.turnId);
      }
    }
    this.#state = structuredClone(input.state);
    this.#pressure = input.pressure;
    this.#format = input.inputFormat;
    this.#initialOutput = input.outputTokens;
    this.#maximumOutput = input.maximumOutputTokens;
    this.#restoredFailures = input.restoredFailures ?? new Map();
    this.#attempts = input.restoredAttempts ?? 0;
    const fragments = input.sources.filter(source => source.target !== 'not_requested').map(source => {
      const units: ModelMessage[][] = [], unitRanges: Fragment['unitRanges'] = [];
      for (const range of source.memberRanges ?? [source]) {
        let cursor = range.startMessage;
        for (const unit of completeContextUnits(this.#messages.slice(range.startMessage, range.endMessageExclusive))) {
          units.push(unit); unitRanges.push({ startMessage: cursor, endMessageExclusive: cursor + unit.length }); cursor += unit.length;
        }
      }
      return { turnId: source.turnId, active: source.turnId === input.state.activeTurn?.turnId,
        startMessage: source.startMessage, endMessageExclusive: source.endMessageExclusive, units, unitRanges };
    });
    if (!fragments.length) throw new Error('No authorized context sources can be compacted.');
    // Each split strictly divides complete source units. Bound work by those
    // units, not by an arbitrary number of preceding Turns (formerly 64 nodes).
    this.#maximumNodes = 2 * fragments.reduce((sum, fragment) => sum + fragment.units.length, 0) + 1;
    if (this.#format === 'incremental') this.incremental = new IncrementalCheckpoint(this.#state,
      contextPressureNotice(this.#state, this.#pressure, this.#format, this.#sources), input.continuation, this.#sources, undefined,
      this.#historyBatchLimit > 1 ? new CheckpointSourceFacts(this.#state, this.#sources, this.#messages,
        input.factSources, input.turnSequences) : undefined);
    this.#root = this.#node('root', fragments);
    this.#current = this.#root;
    if (this.incremental) {
      let recordedAttempts = 0;
      for (const message of this.incremental.history) {
        if (message.role === 'assistant') for (const call of message.toolCalls) this.#callIds.add(call.id);
        if (message.role === 'assistant' || isContextMaintenanceNotice(message, 'context_compaction_correction')) recordedAttempts++;
        if (isContextMaintenanceNotice(message, 'context_compaction_progress')) {
          const progress = JSON.parse(message.content) as CompactionProgress;
          if (progress.kind === 'correction') recordedAttempts++;
          if (progress.kind === 'partition' && progress.correctionAt !== undefined) recordedAttempts = Math.max(recordedAttempts, progress.correctionAt);
        }
      }
      this.#attempts = Math.max(this.#attempts, recordedAttempts);
      this.#restorePartitions();
      // A refinement reopens every source and starts a new projection, but
      // cannot replenish an exhausted repair budget after a process restart.
      const correction = this.incremental.correction;
      if (correction && (!this.#isolateSources || correction.pending.length === 1)) {
        this.#correctionLimit = correction.at - 2 + CORRECTION_REQUEST_LIMIT;
      }
      this.#current = this.#next(this.#root) ?? this.#root;
    }
    // Only older ordered jobs need the event hint. Incremental partitions
    // (including the exact original exchange boundaries) live in the journal.
    if (!this.incremental && this.#restoredFailures.get('root')?.correctionPartition) this.partitionForCorrection();
  }

  get originalState(): ContextCompactionState { return structuredClone(this.#state); }
  get isRoot(): boolean { return this.#current === this.#root; }
  get currentLedger() { return this.#current.loop; }

  /** Some providers return the complete incremental checkpoint as a message.
   * Only an authorized maintenance transaction can adapt that representation.
   * This is never a general text-to-tool parser or an execution path. */
  checkpointResponse(result: CompletedModelRound): { round: CompletedModelRound; malformedEnvelope?: boolean } {
    const original = { round: result };
    if (!this.currentLedger || result.toolCalls.length || result.webCitations?.length ||
        !['stop', 'end_turn', 'completed'].includes(result.finishReason ?? '')) return original;
    const text = result.text.trim();
    if (!text.startsWith('{')) return original;
    let input;
    try { input = JSON.parse(text); } catch {
      // Only a broken checkpoint envelope can benefit from a bounded split.
      // Never extract a substring or try to repair the model's JSON.
      return { ...original, malformedEnvelope: /^\{\s*"updates"\s*:\s*\[/.test(text) };
    }
    if (Object.keys(input).length !== 1 || !Array.isArray(input.updates) || !input.updates.length) return original;
    const sources = new Set<number>();
    for (const item of input.updates) {
      if (!item || Object.keys(item).length !== 2 || !Number.isSafeInteger(item.source) ||
          item.source < 0 || sources.has(item.source) || typeof item.summary !== 'string' || !item.summary.trim()) return original;
      sources.add(item.source);
    }
    // JSON.parse keeps only the last duplicate key. Count field separators
    // outside JSON strings to reject ambiguous envelopes before adapting them.
    if (text.replace(/"(?:[^"\\]|\\.)*"/g, '').split(':').length !== 2 + 2 * sources.size) return original;
    // The real provider message remains in the maintenance event log. Replaying
    // its text item alongside a native tool receipt would orphan the receipt.
    const { providerReplay: _replay, ...round } = result;
    return { round: { ...round, text: '', finishReason: 'tool_calls', toolCalls: [{
      protocol: 'bush.tool_call.v1', id: 'call_checkpoint_' + randomUUID(),
      name: 'checkpoint_context', argumentsText: text,
    }] } };
  }
  /** Durable history always retains the original sources plus real maintenance
   * facts. A smaller dispatch projection must never replace this journal. */
  get canonicalMessages(): ModelMessage[] { return [...this.#messages, ...(this.incremental?.history ?? [])]; }

  /** Malformed-output recovery gets at most nine requests across both small
   * jobs and their final consolidation, including attempts before restart. */
  beginAttempt(): boolean {
    if (this.#correctionLimit !== undefined && this.#attempts >= this.#correctionLimit) return false;
    this.#attempts += 1;
    return true;
  }

  job(): CompactionJob {
    const job = this.#baseJob();
    this.#skillContracts = new Map();
    for (const fragment of this.#current.fragments) {
      if (!job.sourceRanges.some(range => range.turnId === fragment.turnId)) continue;
      const source = this.#sourceNumber(fragment);
      const children = this.#current.children?.filter(child => child.fragments.some(part => part.turnId === fragment.turnId));
      const owner = this.#sources.find(source => source.turnId === fragment.turnId);
      const handoffs = (owner?.memberTurnIds ?? [fragment.turnId]).flatMap(id => {
        const evidence = this.#handoffEvidence.get(id);
        return evidence && fragment.units.flat().some(message => message.role === 'assistant' && message.content === evidence.content) ? [evidence.excerpts] : [];
      });
      const contract = children?.length
        ? { excerpts: mergeCheckpointSkillExcerpts(children.map(child => checkpointSkillReceiptEvidence(child.result![1])
          .filter(item => item.source === source).flatMap(item => item.excerpts))) }
        : collectCheckpointSkillContract(fragment.units.flat(), handoffs);
      this.#skillContracts.set(source, contract);
    }
    const notice = checkpointSkillContractNotice(this.#skillContracts);
    if (!notice) return job;
    // Append only to this dispatch's maintenance notice, never mutate the
    // canonical history, frozen system prefix or top-level Tool definitions.
    const messages = [...job.messages];
    let index = messages.length - 1;
    while (index >= 0 && !isContextMaintenanceNotice(messages[index]!, 'context_pressure')) index--;
    if (index < 0) throw new Error('Missing checkpoint maintenance notice.');
    messages[index] = { ...messages[index]!, content: messages[index]!.content + notice };
    return { ...job, messages };
  }

  #baseJob(): CompactionJob {
    if (this.incremental) return this.#incrementalJob();
    const node = this.#current;
    const state = this.#nodeState(node);
    let messages: ModelMessage[];
    let sources: ContextCompactionSource[];
    if (node === this.#root && !node.children && !this.#sources.some(source => source.memberRanges)) {
      messages = [...this.#messages];
      sources = this.#sources;
    } else {
      messages = [...this.#prefix];
      const slots = contextCheckpointSlots(state, this.#format);
      const stagedRanges = new Map<Node, { start: number; end: number }>();
      for (const child of node.children ?? []) {
        const start = messages.length;
        messages.push(...child.result!);
        stagedRanges.set(child, { start, end: messages.length });
      }
      sources = node.fragments.map((fragment, index) => {
        const history = this.#sources.find(source => source.turnId === fragment.turnId)?.history;
        const children = node.children?.filter(child => child.fragments.some(part => part.turnId === fragment.turnId));
        if (children?.length) {
          // A grouped child exchange is appended once. Each parent slot points
          // to its exact field, preserving call identities and source ownership.
          return { turnId: fragment.turnId, target: slots[index]!.target,
            ...(history ? { history } : {}),
            startMessage: stagedRanges.get(children[0]!)!.start,
            endMessageExclusive: stagedRanges.get(children.at(-1)!)!.end,
            checkpointSummaries: children.map(child => ({ message: stagedRanges.get(child)!.start,
              target: contextCheckpointSlots(this.#nodeState(child), this.#format).find(slot => slot.turnId === fragment.turnId)!.target })) };
        }
        const startMessage = messages.length;
        messages.push(...fragment.units.flat());
        return { turnId: fragment.turnId, target: slots[index]!.target,
          ...(history ? { history } : {}),
          startMessage, endMessageExclusive: messages.length };
      });
    }
    if (this.#sources.some(source => source.memberRanges) && node.fragments.every(fragment => !fragment.active)) messages.push(...this.#currentInput);
    validateConversation(messages);
    const notice = contextPressureNotice(state, this.#pressure, this.#format, sources);
    if (node !== this.#root || node.children) {
      notice.content += '\n' + (node === this.#root
        ? 'These indexed checkpoint exchanges are staged summaries of all requested original source ranges. Consolidate them into the requested final fields. No staged checkpoint has replaced the running conversation.'
        : 'This is one fragment of a staged context-compaction transaction. Summarize only the indexed fragment, not unseen portions of its Turn. Preserve uncertainty and exact identifiers. Runtime will consolidate all fragments before committing any replacement.') +
        '\nOriginal source ranges (zero-based in the frozen source conversation): ' + JSON.stringify(this.#ranges(node));
    }
    messages.push(notice);
    for (const correction of node.corrections) messages.push(contextCompactionCorrectionMessage(correction));
    return { id: node.id, state, messages, outputTokens: node.outputTokens,
      failures: node.failures, sourceRanges: this.#ranges(node),
      ...(node.corrections.length ? { corrections: [...node.corrections] } : {}) };
  }

  /** At most two short corrections append after the fixed notice, retaining
   * the measured prefix. Partial model output never enters the source request.
   * Increasing output does not change the normal Turn cap.
   */
  retry(message: string, increaseOutput = false, malformedEnvelope = false): boolean {
    const node = this.#current;
    if (node.loop) {
      if (this.isRoot && !node.children && this.#historyBatchLimit > 1) this.#isolateRemaining(this.job());
      if (increaseOutput) node.outputTokens = Math.min(this.#maximumOutput, node.outputTokens * 2);
      const retry = node.loop.retry(message, increaseOutput || malformedEnvelope);
      if (retry && node !== this.#root) this.#recordProgress({ kind: 'correction', job: node.id, message });
      return retry;
    }
    node.failures += 1;
    if (node.failures < 3) node.corrections.push(message);
    if (increaseOutput) node.outputTokens = Math.min(this.#maximumOutput, node.outputTokens * 2);
    return node.failures < 3;
  }

  /** Reopen only an uncommitted final candidate. Original sources and every
   * receipt stay in the journal; earlier partition jobs are not reused as facts
   * accepted under the new, tighter output target. */
  refine(message: string): boolean {
    if (!this.isRoot) return false;
    if (!this.incremental) return this.retry(message);
    if (!this.incremental.refine(message)) return false;
    this.#root.children = undefined;
    this.#retryAlone.clear();
    this.#nodes = 1;
    this.#restoredFailures.clear();
    return true;
  }

  /** One bounded fallback, keeping existing source ownership and full Tool
   * exchanges. Current and historical work no longer compete in one job. */
  partitionForCorrection(): boolean {
    const node = this.#current;
    if (!this.isRoot || node.children || this.#correctionLimit !== undefined) return false;
    if (this.incremental) {
      if (!this.incremental.canPartitionForCorrection) return false;
      const pending = node.fragments.filter(part => !this.incremental!.hasAccepted(this.#sourceNumber(part)));
      // Never widen an isolated request to include future, unseen sources.
      return this.#split(this.#isolateSources ? pending.slice(0, 1) : pending, true);
    }
    if (node.fragments.length < 2) return false;
    const active = node.fragments.filter(fragment => fragment.active);
    const historical = node.fragments.filter(fragment => !fragment.active);
    const boundary = Math.ceil(node.fragments.length / 2);
    const parts = active.length && historical.length ? [historical, active]
      : [node.fragments.slice(0, boundary), node.fragments.slice(boundary)];
    if (!this.#partition(parts)) return false;
    this.#correctionLimit = CORRECTION_REQUEST_LIMIT;
    return true;
  }

  /** Return false rather than slice an indivisible message or a Tool exchange.
   * A failed merge cannot recursively summarize its own output forever.
   */
  partition(): boolean {
    const node = this.#current;
    if (node.children) return false;
    // A batch is only a dispatch optimization. Retry its original sources
    // separately before considering a split into fragments and consolidation.
    if (this.isRoot && this.incremental && this.#historyBatchLimit > 1) {
      const job = this.job();
      if (this.#isolateRemaining(job)) return true;
      // The singleton may itself be too large. Do not stage unrelated
      // pending sources or the active loop as part of its consolidation.
      const pending = node.fragments.find(part => part.turnId === job.sourceRanges[0]?.turnId);
      return pending ? this.#split([pending], false) : false;
    }
    const fragments = node === this.#root && this.incremental
      ? node.fragments.filter(fragment => !this.incremental!.hasAccepted(this.#sourceNumber(fragment))) : node.fragments;
    return this.#split(fragments, false);
  }

  #split(fragments: Fragment[], correction: boolean): boolean {
    if (!fragments.length) return false;
    let parts: Fragment[][];
    if (fragments.length > 1 || (!correction && this.#historyBatchLimit === 1 && this.#current.fragments.length > 1)) {
      // Split by serialized volume, then let the provider's actual preflight
      // decide whether each batch needs another split. Many small sources share
      // one request, while a large source can still split at exchange boundaries.
      const boundary = balancedBoundary(fragments.map(fragment => JSON.stringify(fragment.units).length));
      parts = fragments.length === 1 ? [fragments] : [fragments.slice(0, boundary), fragments.slice(boundary)];
    }
    else {
      const fragment = fragments[0]!;
      if (fragment.units.length < 2) return false;
      const lengths = fragment.units.map(unit => JSON.stringify(unit).length);
      const boundary = balancedBoundary(lengths);
      parts = [
        [sliceFragment(fragment, 0, boundary)],
        [sliceFragment(fragment, boundary, fragment.units.length)],
      ];
    }
    return this.#partition(parts, correction ? Math.max(2, this.#attempts) : undefined);
  }

  #partition(parts: Fragment[][], correctionAt?: number): boolean {
    const node = this.#current;
    if (this.#nodes + parts.length > this.#maximumNodes) return false;
    if (this.incremental) this.#recordProgress({ kind: 'partition', job: node.id,
      ...(correctionAt !== undefined ? { correctionAt } : {}),
      parts: parts.map(fragments => this.#ranges({ fragments })) });
    this.#installPartition(node, parts, correctionAt);
    this.#current = this.#next(this.#root) ?? this.#root;
    return true;
  }

  #installPartition(node: Node, parts: Fragment[][], correctionAt?: number): void {
    if (correctionAt !== undefined) {
      const repair = this.incremental?.correction;
      if (node !== this.#root || this.#correctionLimit !== undefined || !repair || parts.length !== 2) {
        throw new Error('Invalid saved checkpoint correction.');
      }
      // Two failed requests already spent. Previous, successful sources
      // do not consume the remaining seven fragment/merge requests.
      this.#correctionLimit = correctionAt - 2 + CORRECTION_REQUEST_LIMIT;
    }
    this.#nodes += parts.length;
    const prefix = correctionAt === undefined ? node.id : node.id + '/repair';
    node.children = parts.map((fragments, index) => this.#node(`${prefix}/${index}`, fragments));
  }

  /** Validate against this job's authorization before staging its genuine pair.
   * Only a root result may be committed by the Runtime.
   */
  accept(result: CompletedModelRound): boolean {
    if (result.finishReason === 'length' || result.toolCalls.length !== 1 || result.toolCalls[0]!.name !== 'checkpoint_context') {
      throw new Error('A staged checkpoint requires one complete checkpoint_context call.');
    }
    const call = result.toolCalls[0]!;
    if (this.#callIds.has(call.id)) {
      throw new ContextCheckpointInputError('tool_call_id', 'a unique identity for this checkpoint exchange', call.id);
    }
    const job = this.job(); // Also supports callers that submit before inspecting job().
    const requiredSkillConstraints = this.#requiredSkillConstraintSources();
    if (this.#current.loop) {
      const node = this.#current;
      const batch = this.isRoot && !node.children && this.#historyBatchLimit > 1 && job.sourceRanges.length > 1;
      const complete = node.loop!.submit(result, requiredSkillConstraints, this.#skillContracts,
        new Set(job.sourceRanges.map(range => this.#sourceNumber(range))), batch ? 'history_batch' : 'default');
      this.#callIds.add(call.id);
      if (this.isRoot) {
        if (!node.children && this.#historyBatchLimit > 1 && !complete) this.#isolateRemaining(job);
        if (!complete) this.#resumeIsolatedSources();
        return complete;
      }
      const pair = node.loop!.history.slice(-2) as [ModelMessage, ModelMessage];
      this.incremental!.history.push(...structuredClone(pair));
      if (complete) {
        node.result = structuredClone(pair);
        this.#current = this.#next(this.#root)!;
      }
      return false;
    }
    const checkpoint = bindContextCheckpointInput(JSON.parse(call.argumentsText), this.#nodeState(this.#current), this.#format);
    const skillEvidence: CheckpointSkillEvidence[] = [];
    for (const item of [...checkpoint.summaries, ...(checkpoint.activeTurn ? [checkpoint.activeTurn] : [])]) {
      const source = this.#sourceNumber(item);
      const issue = checkpointSkillConstraintsIssue(item.summary, requiredSkillConstraints.has(source));
      if (issue) throw new ContextCheckpointInputError(`source ${source}.summary`, issue, item.summary);
      const contract = this.#skillContracts.get(source);
      if (contract?.excerpts.length) {
        const checked = validateCheckpointSkillEvidence(item.summary, contract);
        if (checked.issue) throw new ContextCheckpointInputError(`source ${source}.summary`, checked.issue, item.summary);
        skillEvidence.push({ source, excerpts: checked.excerpts });
      }
    }
    this.#skillEvidence = skillEvidence;
    if (this.isRoot) return true;
    this.#callIds.add(call.id);
    this.#current.result = [{ role: 'assistant', content: result.text,
      ...(result.reasoning ? { reasoningContent: result.reasoning } : {}),
      ...(result.providerReplay ? { providerReplay: result.providerReplay } : {}),
      toolCalls: [{ id: call.id, name: call.name, argumentsText: call.argumentsText }],
    }, { role: 'tool', toolCallId: call.id, content: JSON.stringify({
      staged: true, applied: false, job: this.#current.id, sourceRanges: this.#ranges(this.#current),
      ...this.receiptEvidence,
      note: 'This fragment is staged for consolidation. The original conversation remains authoritative until the complete checkpoint is committed.',
    }) }];
    this.#current = this.#next(this.#root)!;
    return false;
  }

  /** Require an explicit review only where an actual prior checkpoint carried
   * active constraints. No cross-source inheritance from background fragments,
   * no semantic completion check and no extra persistence or generated files. */
  #requiredSkillConstraintSources(): Set<number> {
    const required = new Set<number>();
    for (const fragment of this.#current.fragments) {
      if (hasInheritedCheckpointSkillConstraints(fragment.units.flat())) required.add(this.#sourceNumber(fragment));
    }
    for (const child of this.#current.children ?? []) {
      if (!child.result) continue;
      const assistant = child.result[0];
      if (assistant.role !== 'assistant') throw new Error('A staged checkpoint must retain its assistant call.');
      const checkpoint = child.loop
        ? undefined : bindContextCheckpointInput(JSON.parse(assistant.toolCalls[0]!.argumentsText), this.#nodeState(child), this.#format);
      const summaries: Array<{ turnId: string; summary: string }> = child.loop
        ? (JSON.parse(child.result[1].content).summaries as Array<{ turn_id: string; summary: string }>)
          .map(item => ({ turnId: item.turn_id, summary: item.summary }))
        : [...checkpoint!.summaries, ...(checkpoint!.activeTurn ? [checkpoint!.activeTurn] : [])];
      for (const item of summaries) {
        if (hasActiveCheckpointSkillConstraints(item.summary)) required.add(this.#sourceNumber(item));
      }
    }
    return required;
  }

  #next(node: Node): Node | undefined {
    if (node.result) return undefined;
    for (const child of node.children ?? []) {
      const next = this.#next(child);
      if (next) return next;
    }
    return node;
  }

  #node(id: string, fragments: Fragment[]): Node {
    const restored = this.#restoredFailures.get(id);
    const node: Node = { id, fragments, corrections: [...(restored?.corrections ?? [])], failures: restored?.failures ?? 0,
      // Retry facts survive upgrades, but an old maintenance-only cap must not
      // lower today's conversation allowance when resuming an interrupted job.
      outputTokens: Math.min(this.#maximumOutput, Math.max(this.#initialOutput, restored?.outputTokens ?? this.#initialOutput)) };
    if (this.incremental) {
      node.loop = id === 'root' ? this.incremental : new IncrementalCheckpoint(this.#state,
        { role: 'developer', name: 'context_pressure', content: 'Staged context checkpoint.' },
        [], this.#sources, { sources: fragments.map(fragment => this.#sourceNumber(fragment)),
          stage: { job: id, sourceRanges: this.#ranges(node) } });
    }
    return node;
  }

  #sourceNumber(fragment: Pick<Fragment, 'turnId'>): number {
    return contextCheckpointSlots(this.#state).findIndex(slot => slot.turnId === fragment.turnId);
  }

  #isolateRemaining(job: CompactionJob): boolean {
    if (job.sourceRanges.length < 2) return false;
    const sources = job.sourceRanges.map(range => this.#sourceNumber(range))
      .filter(source => !this.incremental!.hasAccepted(source));
    if (!sources.length) return false;
    this.#recordProgress({ kind: 'isolate', job: 'root', sources });
    for (const source of sources) this.#retryAlone.add(source);
    return true;
  }

  /** Batch only adjacent, self-contained historical sources. The normal
   * provider preflight still enforces the complete input and byte budgets. */
  #historyBatch(first: Fragment, background: ModelMessage[]): Fragment[] {
    const node = this.#root;
    // Preserve the dispatch grouping of resumable jobs. This estimate only
    // selects batch width; a source can use the entire available output.
    const estimatedTokensPerSource = 6_256;
    const limit = Math.min(this.#historyBatchLimit, Math.floor(node.outputTokens / estimatedTokensPerSource));
    if (limit < 2 || first.active || node.loop!.failures) return [first];
    const selected: Fragment[] = [];
    const capacity = this.#pressure.usableInputTokens;
    let remaining = capacity - contextMaintenanceInputReserveTokens(capacity) -
      Math.ceil(JSON.stringify([...this.#prefix, ...this.#currentInput, ...background]).length / 4);
    for (const fragment of node.fragments.slice(node.fragments.indexOf(first), node.fragments.indexOf(first) + limit)) {
      const id = this.#sourceNumber(fragment);
      const owner = this.#sources.find(source => source.turnId === fragment.turnId)!;
      if (fragment.active || this.#retryAlone.has(id) || node.loop!.hasAccepted(id) ||
          owner.memberRanges || owner.checkpointSummaries || (owner.history && owner.history.kind !== 'recorded_handoff') ||
          this.#handoffEvidence.get(fragment.turnId)?.excerpts.length) break;
      const messages = fragment.units.flat();
      if (messages.some(message =>
        ('images' in message && message.images?.length) ||
        (message.role === 'assistant' && message.toolCalls.some(call => call.name === 'checkpoint_context')))) break;
      remaining -= Math.ceil(JSON.stringify(messages).length / 4);
      if (remaining < 0 || hasInheritedCheckpointSkillConstraints(messages) || collectCheckpointSkillContract(messages).excerpts.length) break;
      selected.push(fragment);
    }
    return selected.length ? selected : [first];
  }

  /** An accepted isolated source no longer needs its staged inputs. Keep
   * the complete journal, and restore ordinary admission for the next source. */
  #resumeIsolatedSources(): void {
    if (!this.#isolateSources || (this.#correctionLimit === undefined && this.#historyBatchLimit === 1) || !this.#root.children?.every(child =>
      child.fragments.every(part => this.incremental!.hasAccepted(this.#sourceNumber(part))))) return;
    this.#root.children = undefined;
    this.#correctionLimit = undefined;
  }

  #incrementalJob(): CompactionJob {
    const node = this.#current;
    if (node === this.#root && !node.children) {
      const fragment = this.#isolateSources && node.fragments.find(item => !this.incremental!.hasAccepted(this.#sourceNumber(item)));
      if (fragment) {
        const background = this.incremental!.isolatedHistory;
        const fragments = this.#historyBatch(fragment, background);
        const messages = [...this.#prefix];
        const sources = fragments.map(part => {
          const original = this.#sources.find(source => source.turnId === part.turnId)!;
          const startMessage = messages.length;
          const delta = startMessage - part.startMessage;
          messages.push(...part.units.flat());
          const last = messages.at(-1);
          return { ...original, memberRanges: undefined, startMessage, endMessageExclusive: messages.length,
            ...(this.#historyBatchLimit > 1 && last && messages.length > startMessage
              ? { last: dispatchedSourceEnd(last) } : {}),
            ...(original.userRequest ? { userRequest: { ...original.userRequest, message: original.userRequest.message + delta } } : {}) };
        });
        // Keep the real current user boundary after historical replay. Some
        // thinking providers require reasoning for every assistant continuation
        // after the last user; isolated historical final prose is not a live
        // continuation. This is original input, never a fabricated user command.
        if (!fragment.active) messages.push(...this.#currentInput);
        const notice = contextPressureNotice(this.#state, this.#pressure, 'incremental', sources,
          sources.length > 1 ? 'history_batch' : 'default');
        notice.content += (sources.length > 1
          ? '\nPreviously accepted summaries are background only. '
          : '\nOnly the indexed source is supplied in this request. Previously accepted summaries are background; submit only this source number. The next source will receive its own input after acceptance. ') +
          'Use the message positions in THIS final notice. Earlier receipts retain positions in the original frozen conversation and must not be used to index this isolated request.';
        if (!fragment.active && this.#currentInput.length) notice.content += '\nCurrent user input outside the source range is background only; it is not owned by the historical source.';
        if (this.#historyBatchLimit > 1) notice.content += '\nCheck each range through its last message, including the final Tool receipt and any assistant handoff. Keep corrected values and exact pending identifiers with their actions and verification status. Omit unrelated background identifiers.';
        const correction = node.loop!.rejection;
        if (correction) notice.content += '\nLast submission for this source was rejected: ' + correction;
        messages.push(...background, notice);
        return { id: node.id, state: this.originalState, messages, outputTokens: node.outputTokens,
          failures: node.loop!.failures, sourceRanges: this.#ranges({ fragments }) };
      }
      return { id: node.id, state: this.originalState,
      messages: [...this.#messages, ...this.incremental!.attemptHistory], outputTokens: node.outputTokens,
      failures: node.loop!.failures, sourceRanges: this.#ranges(node) };
    }
    const messages = [...this.#prefix];
    if (node !== this.#root) {
      // Earlier completed fragments provide reference/authorization context
      // without reattaching their raw images. They are background only; the
      // indexed ranges below still determine this job's ownership.
      this.#appendBackground(this.#root, node, messages);
      messages.push(...this.#rootHistory());
    }
    const stagedRanges = new Map<Node, { start: number; end: number }>();
    for (const child of node.children ?? []) {
      const start = messages.length;
      messages.push(...child.result!);
      stagedRanges.set(child, { start, end: messages.length });
    }
    const consolidatingIsolated = node === this.#root && this.#isolateSources &&
      (this.#correctionLimit !== undefined || this.#historyBatchLimit > 1);
    const fragments = node.fragments.filter(fragment => node !== this.#root ||
      node.children?.some(child => child.fragments.some(part => part.turnId === fragment.turnId)) ||
      (!consolidatingIsolated && !this.incremental!.hasAccepted(this.#sourceNumber(fragment))));
    const sources = fragments
      .map(fragment => {
        const target = `source ${this.#sourceNumber(fragment)}`;
        const origin = this.#sources.find(source => source.turnId === fragment.turnId);
        const children = node.children?.filter(child => child.fragments.some(part => part.turnId === fragment.turnId));
        if (children?.length) return { turnId: fragment.turnId, target,
          ...(origin?.history ? { history: origin.history } : {}),
          startMessage: stagedRanges.get(children[0]!)!.start, endMessageExclusive: stagedRanges.get(children.at(-1)!)!.end,
          // A completed staged receipt carries every accepted model-authored
          // summary, even when its last call submitted only one source.
          checkpointSummaries: children.map(child => ({ message: stagedRanges.get(child)!.start + 1,
            target: `summaries[source=${this.#sourceNumber(fragment)}].summary` })) };
        const startMessage = messages.length;
        messages.push(...fragment.units.flat());
        const original = origin?.userRequest;
        return { turnId: fragment.turnId, target, startMessage, endMessageExclusive: messages.length,
          ...(origin?.history ? { history: origin.history } : {}),
          ...(original && original.message >= fragment.startMessage && original.message < fragment.endMessageExclusive
            ? { userRequest: { ...original, message: startMessage + original.message - fragment.startMessage } } : {}) };
      });
    validateConversation(messages);
    if (fragments.every(fragment => !fragment.active)) messages.push(...this.#currentInput);
    const notice = contextPressureNotice(this.#state, this.#pressure, 'incremental', sources);
    notice.content += '\n' + (node.children
      ? 'Consolidate the indexed staged receipts into one summary for each selected source number. Only the quoted summaries fields belong to that source. No fragment has replaced the original conversation.'
      : 'This job contains only the indexed fragments, not unseen portions of their Turns. Submit updates only for these source numbers. Preserve uncertainty and exact identifiers; Runtime will ask for consolidation before accepting a whole source.') +
      '\nOriginal source ranges (zero-based in the frozen source conversation): ' + JSON.stringify(this.#ranges({ fragments }));
    notice.content += '\nUse the message positions in THIS final notice; earlier receipt ranges refer to the original frozen conversation.';
    messages.push(...(this.isRoot ? this.#rootHistory() : node.loop!.history.slice(1)), notice);
    return { id: node.id, state: this.originalState, messages, outputTokens: node.outputTokens,
      failures: node.loop!.failures, sourceRanges: this.#ranges({ fragments }) };
  }

  #recordProgress(progress: CompactionProgress): void {
    this.incremental!.recordProgress({ role: 'developer', name: 'context_compaction_progress', content: JSON.stringify(progress) });
  }

  #appendBackground(parent: Node, current: Node, messages: ModelMessage[]): void {
    const start = Math.min(...current.fragments.map(fragment => fragment.startMessage));
    for (const child of parent.children ?? []) {
      if (child.result && child.fragments.every(fragment => fragment.endMessageExclusive <= start)) messages.push(...child.result);
      else if (!child.result) this.#appendBackground(child, current, messages);
    }
  }

  #rootHistory(): ModelMessage[] {
    if (this.incremental!.correction) return this.incremental!.isolatedHistory;
    const history: ModelMessage[] = [];
    const saved = this.incremental!.attemptHistory;
    for (let index = 1; index < saved.length; index++) {
      const message = saved[index]!;
      if (isContextMaintenanceNotice(message, 'context_compaction_progress')) {
        const progress = JSON.parse(message.content) as CompactionProgress;
        if (progress.kind === 'refinement') history.push(message);
      } else if (isContextMaintenanceNotice(message, 'context_compaction_correction')) {
        history.push(message);
      } else {
        const receipt = saved[++index]!;
        if (!JSON.parse(receipt.content).staged) history.push(message, receipt);
      }
    }
    return history;
  }

  #restorePartitions(): void {
    // The staged flag and job ID on a receipt cannot select its owner.
    // Rebuild the pending job in exactly the order used by live execution.
    const saved = this.incremental!.attemptHistory;
    const accepted = new Set<number>();
    let node = this.#root;
    for (let i = 1; i < saved.length; i++) {
      const message = saved[i]!;
      if (message.role === 'assistant') {
        const receipt = saved[++i]!;
        if (node === this.#root) {
          const outcome = JSON.parse(receipt.content);
          if (outcome.staged || outcome.job || outcome.sourceRanges) throw new Error('Unexpected saved fragment receipt.');
          for (const source of outcome.accepted) accepted.add(source);
          if (outcome.accepted.length) this.#resumeIsolatedSources();
        } else {
          node.loop!.restoreExchange(message, receipt);
          if (node.loop!.complete) {
            node.result = node.loop!.history.slice(-2) as [ModelMessage, ModelMessage];
            node = this.#next(this.#root)!;
          }
        }
        continue;
      }
      if (isContextMaintenanceNotice(message, 'context_compaction_correction')) {
        if (node !== this.#root) throw new Error('Root correction inside a staged checkpoint.');
        continue;
      }
      if (!isContextMaintenanceNotice(message, 'context_compaction_progress')) throw new Error('Invalid checkpoint progress record.');
      const progress = JSON.parse(message.content) as CompactionProgress;
      if (node.id !== progress.job) throw new Error('Saved checkpoint progress is out of order.');
      if (progress.kind === 'isolate') {
        if (node !== this.#root || node.children || !Array.isArray(progress.sources) || !progress.sources.length ||
            progress.sources.some(id => !Number.isInteger(id) || id < 0 || id >= node.fragments.length || accepted.has(id))) {
          throw new Error('Invalid saved history batch boundary.');
        }
        for (const id of progress.sources) this.#retryAlone.add(id);
        continue;
      }
      if (progress.kind === 'refinement') continue;
      if (progress.kind === 'correction') {
        if (node === this.#root || !node.loop!.retry(progress.message)) throw new Error('Invalid saved fragment correction.');
        continue;
      }
      if (progress.kind !== 'partition' || node.children || !progress.parts.length || progress.parts.length > 2 ||
        progress.parts.some(part => !part.length || new Set(part.map(range => range.turnId)).size !== part.length) ||
        this.#nodes + progress.parts.length > this.#maximumNodes) throw new Error('Invalid saved context partition.');
      const parts = progress.parts.map(ranges => ranges.map(range => {
        const origin = node.fragments.find(fragment => fragment.turnId === range.turnId &&
          fragment.startMessage <= range.startMessage && fragment.endMessageExclusive >= range.endMessageExclusive);
        if (!origin) throw new Error('Saved context fragment is outside its original source.');
        const start = origin.unitRanges.findIndex(unit => unit.startMessage === range.startMessage);
        const end = origin.unitRanges.findIndex(unit => unit.endMessageExclusive === range.endMessageExclusive) + 1;
        if (start < 0 || end <= start) throw new Error('Saved context fragment separates a complete Tool exchange.');
        const fragment = sliceFragment(origin, start, end);
        if (range.messageRanges && JSON.stringify(range.messageRanges) !== JSON.stringify(fragment.unitRanges)) throw new Error('Saved context fragment ranges changed.');
        return fragment;
      }));
      // Only receipts preceding this cut can exclude a root source. Nested
      // budget splits must preserve the parent's full scope, even in a repair.
      const pending = node === this.#root
        ? node.fragments.filter(fragment => !accepted.has(this.#sourceNumber(fragment))) : node.fragments;
      const oneSource = node === this.#root && this.#isolateSources &&
        (progress.correctionAt !== undefined || this.#historyBatchLimit > 1);
      const expected = oneSource ? pending.slice(0, 1) : pending;
      const units = (fragments: Fragment[]) => fragments.flatMap(fragment => fragment.unitRanges.map(unit =>
        [fragment.turnId, unit.startMessage, unit.endMessageExclusive]));
      if (JSON.stringify(units(parts.flat())) !== JSON.stringify(units(expected))) {
        throw new Error('Saved partition does not cover its indexed sources.');
      }
      this.#installPartition(node, parts, progress.correctionAt);
      node = this.#next(this.#root)!;
    }
  }

  #nodeState(node: Node): ContextCompactionState {
    return { revision: this.#state.revision, totalTurns: this.#state.totalTurns,
      unsummarizedTurnIds: node.fragments.filter(fragment => !fragment.active).map(fragment => fragment.turnId),
      ...(node.fragments.some(fragment => fragment.active) ? { activeTurn: this.#state.activeTurn } : {}) };
  }

  #ranges(node: Pick<Node, 'fragments'>) {
    return node.fragments.map(({ turnId, startMessage, endMessageExclusive, unitRanges }) => ({ turnId, startMessage, endMessageExclusive,
      ...(unitRanges.some((range, index) => index > 0 && range.startMessage !== unitRanges[index - 1]!.endMessageExclusive)
        ? { messageRanges: unitRanges } : {}) }));
  }
}

function sliceFragment(fragment: Fragment, start: number, end: number): Fragment {
  const unitRanges = fragment.unitRanges.slice(start, end);
  return { ...fragment, startMessage: unitRanges[0]!.startMessage, endMessageExclusive: unitRanges.at(-1)!.endMessageExclusive,
    units: fragment.units.slice(start, end), unitRanges };
}

/** Preserve order while balancing serialized size, not the number of source Turns. */
function balancedBoundary(lengths: number[]): number {
  const target = lengths.reduce((sum, length) => sum + length, 0) / 2;
  let total = 0, boundary = 1, distance = Infinity;
  for (let index = 0; index < lengths.length - 1; index++) {
    total += lengths[index]!;
    const next = Math.abs(target - total);
    if (next < distance) { distance = next; boundary = index + 1; }
  }
  return boundary;
}
