import { isDeepStrictEqual } from 'node:util';
import { renderPromptTemplate } from '@cardbush/platform/prompts';
import { parseToolResultReference, type ModelMessage, type ToolExecutionRecord, type TurnContextCheckpoint } from '@cardbush/bush-protocol';
import { contextCompactionTarget, recentContextBudget } from './contextCompactionScope.js';
import type { ContextPressure } from './contextCompaction.js';
import { estimateRuntimeTurnTokens } from './inputTokenBasis.js';
import { recordedToolInvocation } from './recordedToolHandoff.js';
import { receiptExcerpt } from './toolResultProjection.js';

type Plan = Extract<TurnContextCheckpoint, { projectionVersion: 'local_tools_v1' }>;
type Selection = Plan['exchanges'][number];
type Fact = { messageId: string; message: ModelMessage };
type Lookup = (callId: string) => ToolExecutionRecord | undefined;
const stdoutBudget = 1200;
const executionName = (name: string) => name === 'exec_command' ? 'terminal_exec' : name;
const operations = new Map([
  ['terminal_exec', 'terminal.execute'], ['write_file', 'filesystem.write'], ['edit_file', 'filesystem.edit'],
]);

function object(text: string): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
  } catch { return; }
}

function archiveLocator(sessionId: string, turnId: string, callId: string) {
  try {
    const locator = 'tool-result://' + [sessionId, turnId, callId].map(encodeURIComponent).join('/');
    if (parseToolResultReference(locator)?.kind === 'execution') return locator;
  } catch { /* Invalid URI components cannot make a recoverable excerpt. */ }
}

// Exact native text framing only. A marker inside stdout is never a field boundary.
function terminalOutput(text: string) {
  const start = text.indexOf('\n\n[stdout]\n');
  const end = '\n\n[stderr]\n';
  if (start < 0 || !text.endsWith(end)) return;
  const metadata = object(text.slice(0, start));
  if (!metadata || metadata.state !== 'exited' || metadata.exitCode !== 0 || metadata.commandStarted !== true ||
      metadata.signal || metadata.stderrTruncated || metadata.stdoutTruncated || metadata.task_id ||
      metadata.completion_task_id || metadata.timed_out || metadata.runtimeError || metadata.error) return;
  return { metadata, stdout: text.slice(start + '\n\n[stdout]\n'.length, -end.length) };
}

function select({ facts, lookup, archiveAvailable, sessionId, turnId }: PlannerInput, index: number): Selection | undefined {
  const { message, messageId } = facts[index]!;
  if (message.role !== 'assistant' || message.content || !message.toolCalls.length) return;
  const calls: Selection['calls'] = [];
  for (const [offset, call] of message.toolCalls.entries()) {
    const receipt = facts[index + offset + 1]?.message;
    const hostName = executionName(call.name);
    const operation = operations.get(hostName);
    if (!operation || receipt?.role !== 'tool' || receipt.toolCallId !== call.id || receipt.images?.length) return;
    const record = lookup(call.id);
    const execution = record?.execution;
    if (!record || record.sessionId !== sessionId || record.turnId !== turnId || record.toolCall.id !== call.id ||
        record.outcome !== 'returned' || record.error || record.resultError || record.resultWithheld ||
        record.actionManifest?.owner !== 'runtime_workspace' || record.actionManifest.operation !== operation ||
        record.toolCall.name !== hostName ||
        execution?.dispatch !== 'returned' || execution.result !== 'known' || execution.recovery !== 'none') return;
    const { input, reason } = recordedToolInvocation(call);
    if (!reason?.trim() || !input) return;
    const { display_title, _display_title, ...args } = input;
    if (!isDeepStrictEqual(args, object(record.toolCall.argumentsText))) return;
    let archiveStdout = false;
    if (hostName === 'terminal_exec') {
      const output = terminalOutput(receipt.content);
      if (!output || record.modelText !== receipt.content ||
          !isDeepStrictEqual(record.result, { ...output.metadata, stdout: output.stdout, stderr: '' })) return;
      if (archiveAvailable && output.stdout.length > stdoutBudget && archiveLocator(sessionId, turnId, call.id)) {
        // Structured payloads may contain pending jobs or nested failures.
        try { JSON.parse(output.stdout); } catch { archiveStdout = true; }
      }
    } else if (execution.effects !== 'recorded' || execution.action?.kind !== 'file' ||
        !isDeepStrictEqual(record.result, object(receipt.content))) return;
    calls.push({ callId: call.id, execution, ...(archiveStdout && { archiveStdout: true }) });
  }
  return { assistantId: messageId, calls };
}

function render(facts: Fact[], index: number, selection: Selection, sessionId: string, turnId: string, first: boolean): ModelMessage {
  const message = facts[index]!.message;
  if (message.role !== 'assistant' || message.content || message.toolCalls.length !== selection.calls.length)
    throw new Error('Invalid active Tool exchange boundary.');
  const entries = message.toolCalls.map((call, offset) => {
    const saved = selection.calls[offset]!;
    const receipt = facts[index + offset + 1];
    const { input, reason } = recordedToolInvocation(call);
    if (!operations.has(executionName(call.name)) || call.id !== saved.callId || receipt?.message.role !== 'tool' ||
        receipt.message.toolCallId !== call.id || receipt.message.images?.length || !input || !reason ||
        saved.execution.dispatch !== 'returned' || saved.execution.result !== 'known' || saved.execution.recovery !== 'none')
      throw new Error('Invalid active Tool handoff reference.');
    const { display_title, _display_title, ...args } = input;
    const raw = receipt.message.content;
    const output = saved.archiveStdout && executionName(call.name) === 'terminal_exec' ? terminalOutput(raw) : undefined;
    const locator = output && archiveLocator(sessionId, turnId, call.id);
    if (saved.archiveStdout && !locator) throw new Error('Invalid active Tool archive reference.');
    return { tool: call.name, call_id: call.id, reason, arguments: args, execution: saved.execution,
      receipt_message_id: receipt.messageId, receipt: output ? {
        locator, metadata: output.metadata, stdout: receiptExcerpt(output.stdout, stdoutBudget), stderr: '',
      } : raw };
  });
  const payload = { ...(first && { note: renderPromptTemplate('active-tool-handoff') }), entries };
  return { role: 'assistant', toolCalls: [], content: '<recorded_tool_exchange>\n' + JSON.stringify(payload) + '\n</recorded_tool_exchange>' };
}

/** Rebuild the frozen selection without re-running the budget planner or consulting mutable workspace state. */
export function projectActiveToolHandoff(turnId: string, facts: Fact[], plan: Plan): ModelMessage[] {
  const messages: ModelMessage[] = [];
  let cursor = 0, through: string | undefined;
  for (let index = 0; index < facts.length; index++) {
    const selection = plan.exchanges[cursor];
    if (!selection || facts[index]!.messageId !== selection.assistantId) {
      messages.push(facts[index]!.message);
      continue;
    }
    messages.push(render(facts, index, selection, plan.sessionId, turnId, cursor === 0));
    index += selection.calls.length;
    through = facts[index]!.messageId;
    cursor++;
  }
  if (cursor !== plan.exchanges.length || through !== plan.throughMessageId)
    throw new Error('Active Tool handoff does not match its frozen boundary.');
  return messages;
}

interface PlannerInput {
  sessionId: string; turnId: string; facts: Fact[]; inputMessageCount: number; pressure: ContextPressure;
  lookup: Lookup; archiveAvailable: boolean;
}

/** Estimate once per complete exchange. Only the final rebuilt request can establish admission. */
export function activeToolHandoffPlans(input: PlannerInput): Plan[] {
  const { facts, pressure } = input;
  const target = pressure.estimatedPromptTokens - contextCompactionTarget(pressure);
  if (target <= 0) return [];
  const recent = recentContextBudget(pressure);
  let end = facts.length, retained = 0, protectedExchange = false;
  // Always protect the newest exchange even if its last receipt alone exceeds the budget.
  while (end && (retained < recent || !protectedExchange)) {
    const message = facts[--end]!.message;
    retained += estimateRuntimeTurnTokens([message]);
    if (message.role === 'tool') {
      protectedExchange = true;
      while (end && facts[end - 1]!.message.role === 'tool') retained += estimateRuntimeTurnTokens([facts[--end]!.message]);
      if (end) retained += estimateRuntimeTurnTokens([facts[--end]!.message]);
    }
  }
  const exchanges: Selection[] = [], plans: Plan[] = [];
  const smaller: Selection[] = [];
  let smallerThrough = '';
  let saved = 0, visible = 0, through = '';
  const snapshot = (): Plan => ({ projectionVersion: 'local_tools_v1', sessionId: input.sessionId,
    inputMessageCount: input.inputMessageCount, throughMessageId: through, exchanges: exchanges.slice() });
  for (let index = 0; index < end; index++) {
    const selection = select(input, index);
    if (!selection || index + selection.calls.length >= end) continue;
    const block = render(facts, index, selection, input.sessionId, input.turnId, !exchanges.length);
    const group = facts.slice(index, index + 1 + selection.calls.length).map(item => item.message);
    const assistant = group[0]!;
    const delta = estimateRuntimeTurnTokens(group) - estimateRuntimeTurnTokens([block]);
    // Some providers replay prior reasoning and others omit it. Use this only
    // to size the first attempt. Never admit on estimated reasoning savings.
    const weight = delta + (assistant.role === 'assistant' ? Math.floor((assistant.reasoningContent?.length ?? 0) / 4) : 0);
    if (weight <= 0) continue;
    exchanges.push(selection);
    index += selection.calls.length;
    through = facts[index]!.messageId;
    if (delta > 0) {
      smaller.push(selection);
      smallerThrough = through;
    }
    visible += delta;
    saved += weight;
    if (!plans.length && visible > 0 && saved >= target) plans.push(snapshot());
  }
  if (visible > 0 && exchanges.length && plans[0]?.throughMessageId !== through) plans.push(snapshot());
  // Short receipts with long reasoning can erase all visible savings.
  // Keep those exchanges verbatim and retry only the visibly smaller ones.
  // Recalculate the first entry's shared note and all framing before admission.
  if (!plans.length && smaller.length) {
    const candidate = { ...snapshot(), exchanges: smaller, throughMessageId: smallerThrough };
    const projected = projectActiveToolHandoff(input.turnId, facts, candidate);
    if (estimateRuntimeTurnTokens(projected) < estimateRuntimeTurnTokens(facts.map(fact => fact.message))) plans.push(candidate);
  }
  return plans;
}
