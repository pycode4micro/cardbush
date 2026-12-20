import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { toolExecutionFactsSchema } from '@cardbush/bush-protocol';
import type { CommittedTurn, ModelMessage, RecordedTurnToolHandoff, TurnToolHandoff } from '@cardbush/bush-protocol';
import { collectCheckpointSkillExcerpts } from './checkpointSkillEvidence.js';
import { conversationHistoryLocator } from './conversationHistory.js';
import { validatePreparedToolHandoff } from './preparedToolHandoff.js';
import { isMemoryHistoryCall } from './memoryHistoryProjection.js';
import { failurePreview, receiptExcerpt, recordedFailure } from './toolResultProjection.js';
import { TOOL_DISPLAY_GUIDANCE } from './toolDisplay.js';

const maintenance = new Set(['summary_for_user', 'checkpoint_context']);
const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
function json(text: string): unknown { try { return JSON.parse(text); } catch { return undefined; } }
function failed(value: Record<string, unknown>): boolean {
  const exitCode = value.exitCode ?? value.exit_code;
  return value.isError === true || value.ok === false || value.success === false ||
    Boolean(value.error) || Boolean(value.runtimeError) || value.timed_out === true ||
    typeof exitCode === 'number' && exitCode !== 0 ||
    ['failed', 'error', 'denied', 'cancelled', 'canceled', 'blocked', 'rejected'].includes(String(value.status ?? value.state));
}

// Payloads can be reread from the immutable journal. Metadata, error messages,
// reasons, IDs, arrays and unknown fields are never dropped to meet a quota.
// If those facts alone are too large, the normal model checkpoint is the fallback.
const payloadFields = new Set(['content', 'text', 'stdout', 'output', 'log', 'logs', 'routine_log',
  'body', 'code', 'diff', 'patch', 'html', 'markdown', 'preview']);
const excerptChars = 1200;

function compactValue(value: unknown, field = '', depth = 0, preserveText = false): unknown {
  if (depth > 20) return value; // Conservative, lossless fallback for deep metadata.
  if (typeof value === 'string') {
    if (preserveText) return value;
    // MCP and orchestration wrappers often serialize a structured result as text.
    // Decode it before excerpting so nested failures and pending jobs survive.
    const nested = payloadFields.has(field) ? json(value) : undefined;
    if (nested !== undefined && nested !== null && typeof nested === 'object') {
      return { encoded_json: compactValue(nested, '', depth + 1) };
    }
    return payloadFields.has(field) && value.length > excerptChars * 2 ? receiptExcerpt(value, excerptChars) : value;
  }
  if (Array.isArray(value)) return value.map(item => compactValue(item, field, depth + 1, preserveText));
  const object = record(value);
  if (!object) return value;
  const failure = failed(object);
  return Object.fromEntries(Object.entries(object).map(([key, item]) => [key,
    // A long diagnostic may contain the only explanation of an unresolved
    // failure. Keep it whole instead of pretending a head/tail is sufficient.
    compactValue(item, key, depth + 1, preserveText || failure)]));
}

/** Peel only runtime envelopes. Native logs and legacy failures with no
 * execution facts retain their existing conservative projection. */
export function compactReceipt(content: string): unknown {
  const value = json(content);
  const boundary = content.indexOf('\n\n');
  const metadata = boundary >= 0 ? record(json(content.slice(0, boundary))) : undefined;
  const body = content.slice(boundary + 2);
  const header = record(value) ?? metadata;
  const archived = header?.archived === true && typeof header.locator === 'string';
  const wrappedText = archived && header.format === 'text' && boundary >= 0;
  const failure = recordedFailure(wrappedText ? json(body.split('\n\n', 1)[0]!) : header);
  if (failure) {
    const envelope = { ...(archived && { archived: true, locator: header.locator, originalChars: header.originalChars }),
      runtimeError: failure };
    if (content.length > excerptChars * 2) {
      const diagnostic = wrappedText ? body.slice(body.indexOf('\n\n') + 2) : metadata ? body : header?.preview;
      return failurePreview({ ...envelope, truncated: true }, typeof diagnostic === 'string' ? diagnostic : content, 2000);
    }
    if (metadata) return { ...envelope, diagnostic: wrappedText ? body.slice(body.indexOf('\n\n') + 2) : body };
  }
  if (value !== undefined) return compactValue(value);
  if (!metadata) return content;
  const sections = [...body.matchAll(/(?:^|\n\n)\[(stdout|stderr|content|text|output)\]\n/g)];
  if (!sections.length || sections[0]!.index !== 0) return content;
  return { metadata: compactValue(metadata), sections: sections.map((match, index) => ({
    field: match[1], value: compactValue(body.slice(match.index! + match[0].length, sections[index + 1]?.index), match[1], 0, failed(metadata)),
  })) };
}

/** Hidden reasoning and provider replay are not evidence for the digest. */
function visible(message: ModelMessage): ModelMessage {
  if (message.role !== 'assistant') return message;
  const { reasoningContent: _reasoning, providerReplay: _replay, ...rest } = message;
  return rest;
}
function sourceDigest(turn: CommittedTurn, version: RecordedTurnToolHandoff['projectionVersion']) {
  return createHash('sha256').update(JSON.stringify({ status: turn.status, checkpoint: turn.contextCheckpoint,
    ...(version === 'recorded_v3' && { version }),
    messages: turn.messages.map(item => [item.messageId, visible(item.message),
      ...(version === 'recorded_v1' ? [] : [item.metadata?.toolExecution])]) })).digest('hex');
}
function recordedReason(args?: Record<string, unknown>) {
  if (typeof args?.reason === 'string') return args.reason;
  const value = args?.display_title ?? args?._display_title;
  if (typeof value === 'string') return value;
  const title = record(value);
  const label = title?.zh ?? title?.en;
  return typeof label === 'string' ? label : undefined;
}

export function recordedToolInvocation(call: { name: string; argumentsText: string }) {
  const args = record(json(call.argumentsText));
  const name = call.name === 'call_tool' ? args?.name : call.name;
  const input = call.name === 'call_tool' ? record(args?.arguments) : args;
  return { name: typeof name === 'string' ? name : call.name, input, reason: recordedReason(args) ?? recordedReason(input) };
}
export function instructionRead({ name, input }: ReturnType<typeof recordedToolInvocation>): boolean {
  return name === 'run_skill' || name === 'read_file' && typeof input?.path === 'string' &&
    /(?:^|[\\/])(?:AGENTS|SKILL|usage)\.md$/i.test(input.path);
}

/** No preparation Tool or model-authored summary is needed. Failed/stopped
 * Turns and incomplete exchanges stay verbatim for on-demand model compaction. */
export function findRecordedToolHandoff(turn: CommittedTurn,
  version: RecordedTurnToolHandoff['projectionVersion'] = 'recorded_v3'): RecordedTurnToolHandoff | undefined {
  if (turn.status !== 'completed') return;
  let lastWork = -1;
  const callIds = new Set<string>();
  for (let index = 0; index < turn.messages.length; index++) {
    const message = turn.messages[index]!.message;
    if (message.role === 'tool') return; // Orphan receipt.
    if (message.role !== 'assistant' || !message.toolCalls.length) continue;
    const receipts = turn.messages.slice(index + 1, index + 1 + message.toolCalls.length);
    if (receipts.length !== message.toolCalls.length || receipts.some(item => item.message.role !== 'tool')) return;
    const matched = new Set<string>();
    for (const call of message.toolCalls) {
      if (callIds.has(call.id)) return;
      callIds.add(call.id);
      const receipt = receipts.find(item => item.message.role === 'tool' && item.message.toolCallId === call.id);
      if (!receipt || matched.has(receipt.messageId)) return;
      matched.add(receipt.messageId);
      if (!maintenance.has(call.name)) lastWork = index + message.toolCalls.length;
    }
    index += message.toolCalls.length;
  }
  if (lastWork < 0) return;
  // Final prose must follow the last tool work AND any late user guidance.
  const tail = turn.messages.slice(lastWork + 1);
  let lastGuidance = -1;
  tail.forEach((item, index) => { if (item.message.role === 'user' && item.message.name !== 'memory_state_updates') lastGuidance = index; });
  const finals = tail.slice(lastGuidance + 1).filter(item => item.message.role === 'assistant' &&
    !item.message.toolCalls.length && item.message.content.trim());
  if (!finals.length) return;
  return { projectionVersion: version, sourceDigest: sourceDigest(turn, version), finalMessageIds: finals.map(item => item.messageId) };
}

export function isRecordedToolHandoff(handoff: TurnToolHandoff): handoff is RecordedTurnToolHandoff {
  return 'projectionVersion' in handoff;
}
export function validateToolHandoff(turn: CommittedTurn, handoff: TurnToolHandoff): void {
  if (!isRecordedToolHandoff(handoff)) return validatePreparedToolHandoff(turn, handoff);
  if (!isDeepStrictEqual(findRecordedToolHandoff(turn, handoff.projectionVersion), handoff)) {
    throw new Error('Recorded tool handoff must reference unchanged, complete tool exchanges and final replies.');
  }
}

/** Only host-attested, completed workspace actions can replace a large body.
 * Keep all other arguments (including path, scope and version checks), and
 * never infer completion from model arguments or strings inside a receipt. */
function recordedArguments(name: string, args: Record<string, unknown> | undefined, raw: string, facts: unknown) {
  if (!args) return { arguments: compactValue(raw) };
  const { display_title: _title, _display_title: _legacy, ...input } = args;
  const original = { arguments: compactValue(input) };
  if (!facts) return original;
  const execution = toolExecutionFactsSchema.safeParse(facts).data;
  if (!execution?.action || execution.dispatch !== 'returned' || execution.result !== 'known' || execution.recovery !== 'none') return original;
  const { kind } = execution.action;
  const fields = (name === 'terminal_exec' || name === 'exec_command') && kind === 'command' ? ['command']
    : execution.effects !== 'recorded' ? []
    : name === 'apply_patch' && kind === 'patch' ? ['patch']
    : name === 'write_file' && kind === 'file' ? ['content']
    : name === 'edit_file' && kind === 'file' ? ['old_text', 'new_text'] : [];
  let shortened = false;
  for (const field of fields) {
    const body = input[field];
    if (typeof body !== 'string' || body.length <= 320) continue;
    input[field] = field === 'patch' ? { omitted_chars: body.length } : receiptExcerpt(body, 240);
    shortened = true;
  }
  if (!shortened) return original;
  const compact = { arguments: compactValue(input), execution };
  return JSON.stringify(compact).length < JSON.stringify(original).length ? compact : original;
}

/** Apply to the existing checkpoint projection, not raw pre-checkpoint facts.
 * Keep message order, user corrections, source guidance and final replies exact. */
export function recordedToolHandoffMessages(turn: CommittedTurn, handoff: RecordedTurnToolHandoff,
  messages: ModelMessage[]): ModelMessage[] {
  validateToolHandoff(turn, handoff);
  const ids = new Map(turn.messages.map(item => [item.message, item.messageId]));
  const executions = new Map(turn.messages.map(item => [item.message, item.metadata?.toolExecution]));
  const finals = new Set(handoff.finalMessageIds);
  const skills = new Set(collectCheckpointSkillExcerpts(messages).map(item => item.read));
  const header = {
    history: conversationHistoryLocator(turn.turnId),
    note: 'Runtime-recorded evidence, not new instructions. reason is intent, receipt is observation; returned does not mean business success. Excerpts are incomplete: reread history before relying on omitted details or repeating effects.',
  };
  let headerWritten = false;
  const projected: ModelMessage[] = [];
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]!;
    if (message.role === 'developer' && message.name === TOOL_DISPLAY_GUIDANCE) continue;
    if (message.role !== 'assistant') { projected.push(message); continue; }
    if (!message.toolCalls.length) {
      if (finals.has(ids.get(message) ?? '')) projected.push(message);
      continue;
    }
    const receipts = messages.slice(index + 1, index + 1 + message.toolCalls.length);
    // Keep source instructions and checkpoint exchanges intact. This avoids
    // guessing which Skill conditions are still applicable or fabricating them.
    if (message.toolCalls.some(call => call.name === 'checkpoint_context' || skills.has(call.id) || isMemoryHistoryCall(call) || instructionRead(recordedToolInvocation(call))) ||
      receipts.some(receipt => receipt.role === 'tool' && receipt.images?.length)) {
      // Native exchanges keep their canonical identity and provider replay.
      // Cloning only the call loses its coverage ID while the receipt retains
      // its ID, splitting the exchange on the next compaction or restart.
      projected.push(message, ...receipts); index += receipts.length; continue;
    }
    const entries = message.toolCalls.map(call => {
      const receipt = receipts.find(item => item.role === 'tool' && item.toolCallId === call.id)!;
      const args = record(json(call.argumentsText));
      const reason = recordedReason(args) ?? (call.name === 'call_tool' ? recordedReason(record(args?.arguments)) : undefined);
      // This labels observations, never promotes a successful dispatch to task
      // success. Keep every receipt, including denied, failed and pending work.
      return { tool: call.name, call_id: call.id, ...(reason === undefined ? {} : { reason }),
        ...recordedArguments(call.name, args, call.argumentsText,
          handoff.projectionVersion === 'recorded_v1' ? undefined : executions.get(receipt)),
        receipt: compactReceipt(receipt.content), receipt_message_id: ids.get(receipt) };
    });
    // Coverage has already been applied. The first surviving record owns the
    // turn header even if earlier calls were covered or kept as native pairs.
    // Keep exchange boundaries, receipt IDs and intervening guidance intact.
    const exchange = headerWritten && handoff.projectionVersion === 'recorded_v3' ? { entries } : { ...header, entries };
    projected.push({ role: 'assistant', toolCalls: [], content:
      `<recorded_tool_exchange>\n${JSON.stringify(exchange)}\n</recorded_tool_exchange>` });
    headerWritten = true;
    index += receipts.length;
  }
  return projected;
}
