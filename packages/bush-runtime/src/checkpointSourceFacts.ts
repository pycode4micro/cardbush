import { toolExecutionFactsSchema, type ModelMessage, type SessionMessage, type ToolExecutionFacts } from '@cardbush/bush-protocol';
import { contextCheckpointSlots,
  type ContextCompactionSource, type ContextCompactionState } from './contextCompaction.js';
import { checkpointReceiptEntries } from './checkpointReceipt.js';
import { decodeFileSourceReceipt } from './fileSourceReceipt.js';
import { recordedToolInvocation } from './recordedToolHandoff.js';

export interface CheckpointFactSource {
  turnId: string;
  messageIds?: Array<string | undefined>;
  source?: Pick<SessionMessage, 'messageId' | 'message' | 'metadata'>[];
}

type Evidence = { turn_id: string } & (
  | { user_excerpt: string }
  | { reply_excerpt: string }
  | { call: string; execution: ToolExecutionFacts }
  | { call: string; read: { path: string; revision?: string; start_line?: number; partial?: true } }
);

interface Source {
  anchors: Set<string>;
  records: Map<string, string>;
  excerpts: { role: 'user' | 'assistant'; text: string }[];
  observations: string[];
}

const evidenceBudget = 3072;
const excerptBudget = 1024;
const recordBudget = 3072;
const edges = (text: string, limit = 256) => text.length <= limit ? text
  : text.slice(0, limit / 2) + ' … ' + text.slice(-limit / 2);

// Whole, case-sensitive identifiers and filenames. Never match a substring
// (e.g. T-10 in T-100), a bare quantity, an ordinal or a shared filename.
function identifiers(text: string) {
  const ids = new Set<string>();
  // Keep a path as well as the basename. Different directories frequently
  // contain a file with the same name.
  for (const [token] of text.matchAll(/[\p{L}\d_.\\/:-]+/gu)) {
    if (token.length <= 512 && /[\\/]/.test(token) && /\.[a-zA-Z0-9]{1,12}$/.test(token)) ids.add(token.replaceAll('\\', '/'));
    if (ids.size >= 32) break;
  }
  for (const [token] of text.matchAll(/[a-zA-Z0-9_][a-zA-Z0-9_.-]*/g)) {
    const id = token.replace(/\.+$/, '');
    if (id.length >= 4 && id.length <= 128 &&
      ((/[a-zA-Z]/.test(id) && /\d/.test(id)) || /\.[a-zA-Z]{2,10}$/.test(id) || /^[a-f0-9]{64}$/i.test(id))) ids.add(id);
    if (ids.size >= 128) break;
  }
  return ids;
}

// Keep short, delimited key/value records atomic. This is literal data, not
// an inference about what any key means. Opaque JSON, commands, arbitrary
// file bodies and unbounded logs are not replayed as instructions.
function records(text: string): string[] {
  const result: string[] = [];
  for (const [raw] of text.matchAll(/\[\[?[^\[\]\r\n]{8,380}\]\]?|^[^\[\]\r\n]{8,380}$/gm)) {
    const item = raw.trim();
    if (item.includes('<') || item.includes('>')) continue;
    const fields = item.replace(/^\[+|\]+$/g, '').split(/[|;,]/);
    if (fields.length >= 3 && fields.slice(1).every(field => /^\s*[\p{L}\d_.-]+\s*=\s*[\p{L}\d_./:+-]+\s*$/u.test(field)) &&
      /^[\p{L}\d_.=-]+$/u.test(fields[0]!) && identifiers(fields[0]!).size) result.push(item);
    if (result.length >= 32) break;
  }
  return result;
}

const recordKey = (text: string) => text.replace(/^\[+/, '').split(/[|;,]/, 1)[0]!;

// Compare exact ownership within this dispatch only. Repeated prose, shared
// names and a single cross-reference are all valid. A partial index shift
// requires every submitted entry to bind to the same nonzero offset.
function conflictingBindings(owners: ReadonlyMap<string, number | null>, proposed: ReadonlyMap<number, Set<string>>,
  accepted: ReadonlyMap<number, string>, supplied: ReadonlySet<number>) {
  const conflicts = new Set<number>();
  const distinct = new Set(owners.values());
  const offsets: number[] = [];
  for (const [source, ids] of proposed) {
    if (!distinct.has(source)) continue;
    const matches = new Set<number>();
    for (const id of ids) {
      const owner = owners.get(id);
      if (owner != null) matches.add(owner);
    }
    if (matches.size !== 1 || matches.has(source)) continue;
    const [owner] = matches;
    if (accepted.get(owner) === accepted.get(source)) conflicts.add(source);
    offsets.push(source - owner);
  }
  if (proposed.size > 1 && proposed.size < supplied.size &&
      offsets.length === proposed.size && new Set(offsets).size === 1) {
    for (const source of proposed.keys()) conflicts.add(source);
  }
  return conflicts;
}

function resolveText(slot: Source, proposal: string, disputed: boolean) {
  // A validated Skill handoff is outside the local text correction scope.
  const constraints = proposal.match(/<skill_constraints>[\s\S]*?<\/skill_constraints>/)?.[0];
  const body = constraints ? proposal.replace(constraints, '') : proposal;
  const keys = new Set([...slot.records.keys()].map(recordKey));
  const conflicts = records(body).filter(item => keys.has(recordKey(item)) && !slot.records.has(item));
  if (!disputed && !conflicts.length && [...slot.records.keys()].every(item => body.includes(item))) return proposal;
  let text = body;
  if (disputed) {
    // Only quote the indexed source on a binding failure. An excerpt must
    // never introduce a new Skill block into the accepted handoff.
    const quotes = slot.excerpts.slice(-2).map(item => item.role + ': ' + item.text);
    text = [...quotes, ...slot.observations.slice(-2)].join('\n')
      .replace(/<(\/?)skill_constraints>/g, '&lt;$1skill_constraints&gt;') ||
      'Review the indexed source before relying on this handoff.';
  } else {
    for (const conflict of conflicts) text = text.replaceAll(conflict, '');
  }
  const missing = [...slot.records.keys()].filter(item => !text.includes(item));
  // Measure the whole projected request after binding. Clipping this field
  // here could drop a correction in the middle of a valid long summary.
  return [text.trim(), ...missing, constraints].filter(Boolean).join('\n');
}

function toolIndex(facts?: CheckpointFactSource) {
  const indexed = new Map<string, { call: string; execution?: ToolExecutionFacts; readContent?: string }>();
  const calls = new Map<string, string>();
  for (const row of facts?.source ?? []) {
    if (row.message.role === 'assistant') for (const call of row.message.toolCalls) calls.set(call.id, call.name);
    if (row.message.role !== 'tool') continue;
    const call = row.message.toolCallId;
    const execution = row.metadata?.toolExecution ? toolExecutionFactsSchema.safeParse(row.metadata.toolExecution).data : undefined;
    // A projected recorded exchange can reference this canonical observation,
    // but an assistant-authored payload cannot provide its own execution facts.
    const readContent = calls.get(call) === 'read_file' ? row.message.content : undefined;
    if (execution || readContent) indexed.set(row.messageId, { call, execution, readContent });
  }
  return indexed;
}

function readEvidence(content: string): Extract<Evidence, { read: unknown }>['read'] | undefined {
  const decoded = decodeFileSourceReceipt(content);
  const data = decoded?.data;
  if (!decoded || !decoded.content || !data || data.unread || data.source_replaced || data.runtimeError ||
      typeof data.path !== 'string' || !data.path || data.path.length > 512) return;
  return { path: data.path,
    ...(typeof data.sha256 === 'string' && /^[a-f0-9]{64}$/i.test(data.sha256) ? { revision: data.sha256 } : {}),
    ...(Number.isSafeInteger(data.start_line) && data.start_line > 0 ? { start_line: data.start_line } : {}),
    ...(decoded.truncated || data.truncated ? { partial: true } : {}) };
}

/** Collect once from authorized projection ranges. Job-relative offsets,
 * tool arguments, rejected drafts and the retained suffix are never evidence. */
export class CheckpointSourceFacts {
  readonly #slots: Source[];
  readonly #evidence = new Map<string, Evidence>();

  constructor(state: ContextCompactionState, sources: ContextCompactionSource[], messages: ModelMessage[],
    facts: CheckpointFactSource[] = [], private readonly turnSequences?: ReadonlyMap<string, number>) {
    const byTurn = new Map(facts.map(item => [item.turnId, item]));
    const selected = new Map(sources.filter(item => item.target !== 'not_requested').map(item => [item.turnId, item]));
    this.#slots = contextCheckpointSlots(state).map(({ turnId }) => {
      const slot: Source = { anchors: new Set(), records: new Map(), excerpts: [], observations: [] };
      const source = selected.get(turnId);
      if (source) for (const range of source.memberRanges ?? [source]) {
        this.#collect(slot, range.turnId, messages.slice(range.startMessage, range.endMessageExclusive), byTurn.get(range.turnId));
      }
      return slot;
    });
  }

  #remember(item: Evidence) {
    const key = JSON.stringify(item);
    if (key.length > 1024) return;
    this.#evidence.set(key, item);
  }

  #observation(slot: Source, item: Extract<Evidence, { call: string }>) {
    this.#remember(item);
    const literal = JSON.stringify(item);
    if (literal.length <= 512) slot.observations.push(literal);
    if ('read' in item) {
      slot.anchors.add(item.read.path.split(/[\\/]/).at(-1)!);
      slot.anchors.add(item.read.path.replaceAll('\\', '/'));
      if (item.read.revision) slot.anchors.add(item.read.revision);
      return;
    }
    const action = item.execution.action;
    if (action?.kind === 'file') slot.anchors.add(action.file);
    if (action?.kind === 'patch') for (const file of action.files) {
      slot.anchors.add(file.file);
      if (file.moveTo) slot.anchors.add(file.moveTo);
    }
  }

  #collect(slot: Source, turn_id: string, messages: ModelMessage[], facts?: CheckpointFactSource) {
    const indexed = toolIndex(facts);
    const calls = new Map<string, Extract<ModelMessage, { role: 'assistant' }>['toolCalls'][number]>();
    let size = [...slot.records.keys()].reduce((sum, text) => sum + text.length, 0);
    const observe = (text: string, origin = turn_id) => {
      for (const id of identifiers(text)) if (slot.anchors.size < 256) slot.anchors.add(id);
      for (const record of records(text)) {
        if (slot.records.size >= 32 || slot.records.has(record) || size + record.length > recordBudget) continue;
        slot.records.set(record, origin);
        size += record.length;
      }
    };
    for (const [index, message] of messages.entries()) {
      if (message.role === 'user' && message.visibility !== 'internal' && message.content.trim()) {
        const excerpt = edges(message.content.trim());
        observe(message.content);
        slot.excerpts.push({ role: message.role, text: excerpt });
        this.#remember({ turn_id, user_excerpt: excerpt });
      }
      if (message.role === 'assistant') {
        for (const call of message.toolCalls) calls.set(call.id, call);
        if (message.toolCalls.length || !message.content.trim()) continue;
        if (message.content.startsWith('<recorded_tool_exchange>\n')) {
          // Only synthetic messages have no canonical id. Use their receipt
          // references, never quote their serialized arguments or commands.
          if (facts?.messageIds && !facts.messageIds[index]) {
            let exchange;
            try { exchange = JSON.parse(message.content.split('\n')[1]!); } catch { continue; }
            if (Array.isArray(exchange?.entries)) for (const entry of exchange.entries) {
              const saved = indexed.get(entry?.receipt_message_id);
              if (!saved || saved.call !== entry.call_id) continue;
              if (saved.execution) this.#observation(slot, { turn_id, call: saved.call, execution: saved.execution });
              const read = saved.readContent && readEvidence(saved.readContent);
              if (read) this.#observation(slot, { turn_id, call: saved.call, read });
            }
          }
          continue;
        }
        const excerpt = edges(message.content.trim(), 384);
        observe(message.content);
        slot.excerpts.push({ role: message.role, text: excerpt });
        if (!records(excerpt).length) this.#remember({ turn_id, reply_excerpt: excerpt });
      }
      if (message.role !== 'tool') continue;
      const call = calls.get(message.toolCallId);
      if (!call) continue;
      calls.delete(call.id);
      if (call.name === 'checkpoint_context') {
        let receipt;
        try { receipt = JSON.parse(message.content); } catch { continue; }
        if (receipt?.complete !== true || receipt.staged || receipt.applied === false) continue;
        const entries = checkpointReceiptEntries(receipt, call);
        if (!entries.length) continue;
        // Only re-pin literals with an existing receipt reference. Otherwise
        // the model could invent a new "fact" in a prior summary.
        if (Array.isArray(receipt.source_records)) for (const ref of receipt.source_records) {
          if (!Number.isSafeInteger(ref?.offset) || ref.offset < 0 || !Number.isSafeInteger(ref.length) ||
              ref.length < 1 || ref.length > 384 || typeof ref.turn_id !== 'string') continue;
          const entry = entries.find(row => row?.source === ref.source);
          if (typeof entry?.summary !== 'string') continue;
          const literal = entry.summary.slice(ref.offset, ref.offset + ref.length);
          if (records(literal).includes(literal)) observe(literal, ref.turn_id);
        }
        if (Array.isArray(receipt.source_evidence)) for (const item of receipt.source_evidence) {
          if (typeof item?.turn_id === 'string') this.#remember(item);
        }
        continue;
      }
      const saved = indexed.get(facts?.messageIds?.[index] ?? '');
      if (saved?.execution && saved.call === call.id) this.#observation(slot, { turn_id, call: call.id, execution: saved.execution });
      const name = call.name === 'call_tool' ? recordedToolInvocation(call).name : call.name;
      if (name === 'read_file') {
        const read = readEvidence(message.content);
        if (read) this.#observation(slot, { turn_id, call: call.id, read });
      } else if (name !== 'run_skill' && message.content.length <= 2048) {
        // Short data records are observations only. They cannot provide
        // native read provenance, execution metadata or permission.
        for (const record of records(message.content)) observe(record);
      }
    }
  }

  recordReferences(accepted: ReadonlyMap<number, string>) {
    // Offsets point into the resolved receipt, including summary_from_call.
    // No second copy of the literals, and no nested prior checkpoint payload.
    return this.#slots.flatMap((slot, source) => {
      const summary = accepted.get(source);
      if (!summary) return [];
      return [...slot.records].flatMap(([record, turn_id]) => {
        const offset = summary.indexOf(record);
        return offset < 0 ? [] : [{ source, turn_id, offset, length: record.length }];
      });
    });
  }

  evidence(): Evidence[] {
    let remaining = evidenceBudget;
    let quoteSpace = excerptBudget;
    const kept = new Set<Evidence>();
    // The oldest request and the most recent observations outrank repeated
    // follow-ups. Reserve most space for native receipts, not free text.
    // A carrier's own prompt precedes its checkpoint receipt in the projection.
    // Order only already collected evidence, never fetch omitted messages.
    // Stable ties preserve within-turn order. The active turn is uncommitted.
    const rows = [...this.#evidence];
    const sequences = this.turnSequences;
    if (sequences) rows.sort(([, a], [, b]) =>
      (sequences.get(a.turn_id) ?? Number.MAX_SAFE_INTEGER) - (sequences.get(b.turn_id) ?? Number.MAX_SAFE_INTEGER));
    const first = rows.findIndex(([, item]) => 'user_excerpt' in item);
    if (first >= 0) rows.push(...rows.splice(first, 1));
    for (const [key, item] of rows.reverse()) {
      if (key.length > remaining || (!('call' in item) && key.length > quoteSpace)) continue;
      if (!('call' in item)) quoteSpace -= key.length;
      remaining -= key.length;
      kept.add(item);
    }
    return [...this.#evidence.values()].filter(item => kept.has(item));
  }

  /** Review the actual dispatch together, including partial submissions.
   * Never reassign an entry to a different slot based on textual similarity. */
  review(accepted: ReadonlyMap<number, string>, supplied: ReadonlySet<number>) {
    const owners = new Map<string, number | null>();
    for (const source of supplied) {
      const slot = this.#slots[source]!;
      const keys = new Set(slot.anchors);
      // Exact copied handoffs can also be checked in languages without
      // ASCII identifiers. Do not try to score natural-language similarity.
      for (const { text } of slot.excerpts) if (text.length >= 6) keys.add('quote:' + text);
      for (const id of keys) owners.set(id, owners.has(id) ? null : source);
    }
    const proposed = new Map<number, Set<string>>();
    for (const source of supplied) {
      const text = accepted.get(source);
      if (!text) continue;
      proposed.set(source, identifiers(text).add('quote:' + text));
    }
    const conflicts = conflictingBindings(owners, proposed, accepted, supplied);
    const repairs: Array<{ source: number; reason: string; summary: string }> = [];
    for (const source of supplied) {
      const text = accepted.get(source);
      if (!text) continue;
      const slot = this.#slots[source]!;
      const ids = proposed.get(source)!;
      const foreign = [...ids].filter(id => owners.get(id) != null && owners.get(id) !== source);
      const copied = foreign.includes('quote:' + text);
      // A correct ticket number can mask a swapped filename. Check both
      // directions, without penalizing a legitimate cross-reference when
      // each owner still includes its own identifier.
      const exchanged = foreign.some(id => {
        const peer = proposed.get(owners.get(id)!);
        return peer && !peer.has(id) && [...peer].some(key => owners.get(key) === source && !ids.has(key));
      });
      const crossed = copied || exchanged || conflicts.has(source);
      const summary = resolveText(slot, text, crossed);
      if (summary !== text) {
        repairs.push({ source, reason: crossed ? 'foreign_identifier' : 'record_mismatch', summary });
      }
    }
    return repairs;
  }
}
