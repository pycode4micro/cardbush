import { createHash, randomUUID } from 'node:crypto';
import { DEFAULT_MAX_CONTEXT_TOKENS, normalizeIndividuation, type ModelMessage, type ModelRequest, type RuntimeSessionTurnRequest, type ToolDefinition } from '@cardbush/bush-protocol';
import { historyMemoryScope, projectMemoryHistory } from './memoryHistoryProjection.js';
import { AssistantModelHistory } from './assistantModelHistory.js';
import { projectAssistantReceipts } from './assistantHistoryProjection.js';
import { compactionHeadroom } from './contextCompactionScope.js';
import { completeContextUnits } from './contextCompactionTransaction.js';
import { estimateContextPressure, resolveContextOutputTokens } from './contextCompaction.js';
import { compactRealtimeContext, serializeRealtimeContextSource } from './realtimeContextCompaction.js';
import type { ModelProvider } from './modelProvider.js';

// A working-set policy, independent of the model's hard capacity. Hysteresis
// avoids rewriting the cache prefix after every exchange. Source records stay
// on disk. Both local receipt projections and semantic checkpoints are journaled.
export const assistantWorkingSetPolicy = Object.freeze({ highTokens: 64_000, lowTokens: 32_000, sourceTokens: 32_000, recentUnits: 8, summaryCharacters: 6_000 });
export function tryAssistantReceiptProjection(history: AssistantModelHistory, state: ReturnType<AssistantModelHistory['read']>,
  keepUnits: number, fits: (candidate: ModelMessage[]) => boolean) {
  const updates = projectAssistantReceipts(state.messages, state.through, history.archiveGeneration(), keepUnits);
  if (!updates.length) return false;
  const candidate = state.messages.slice();
  for (const update of updates) {
    const index = update.index - state.through;
    candidate[index] = { ...candidate[index]!, content: update.content };
  }
  if (!fits(candidate)) return false;
  history.project(updates);
  return true;
}

function workingSet(parent: RuntimeSessionTurnRequest, memory: string) {
  const capacity = Number(parent.metadata.contextWindowTokens) || DEFAULT_MAX_CONTEXT_TOKENS;
  const request: ModelRequest = { ...parent, protocol: 'bush.model_request.v1', messages: [], tools: [],
    metadata: { ...parent.metadata, contextWindowTokens: capacity } };
  const tokens = (messages: ModelMessage[]) => estimateContextPressure(request, messages)!.estimatedPromptTokens;
  const high = Math.min(assistantWorkingSetPolicy.highTokens, Math.floor(capacity * 0.6));
  return { capacity, tokens, high, total: (messages: ModelMessage[]) => tokens(messages) + Math.ceil(memory.length / 4) };
}
function checkpointPairs(messages: ModelMessage[]) {
  return messages.flatMap(message => {
    const text = JSON.stringify(message), chunks = [];
    for (let offset = 0; offset < text.length; offset += 30_000) chunks.push({ user: text.slice(offset, offset + 30_000), assistant: 'Historical exchange data; adjacent fragments retain their original order.' });
    return chunks;
  });
}
export function assistantCheckpointPlan(history: ReturnType<AssistantModelHistory['read']>, parent: RuntimeSessionTurnRequest, tasks: unknown[] = []) {
  const { tokens, capacity, high, total } = workingSet(parent, history.memory);
  const settings = normalizeIndividuation(parent.metadata.individuation);
  const before = total(projectMemoryHistory(history.messages, settings));
  if (before < high) return;
  const units = completeContextUnits(history.messages);
  if (units.length <= assistantWorkingSetPolicy.recentUnits) return;
  const low = Math.min(assistantWorkingSetPolicy.lowTokens, Math.floor(high / 2));
  // Keep whole exchanges, including reasoning/tool pairs. Never cut a receipt
  // away from its call or discard the most recent input to meet a soft budget.
  let cut = units.length - assistantWorkingSetPolicy.recentUnits;
  let retained = tokens(units.slice(cut).flat());
  while (cut > 0) {
    const next = tokens(units[cut - 1]!);
    if (retained + next > low) break;
    retained += next; cut--;
  }
  // Bound maintenance latency too: smaller checkpoints can commit between
  // foreground requests instead of repeatedly losing one oversized API call.
  const maximumSource = Math.min(assistantWorkingSetPolicy.sourceTokens, Math.floor(capacity * 0.5));
  // The checkpoint serializes reasoning and tool envelopes as plain text. Its
  // budget must measure that representation, not the original chat projection.
  const sourceTokens = (messages: ModelMessage[]) => tokens([{ role: 'user', content: serializeRealtimeContextSource({
    previousSummary: history.summary, pairs: checkpointPairs(projectMemoryHistory(messages, settings)),
  }, tasks, true) }]);
  let selected = 0, upper = cut;
  while (selected < upper) {
    const candidate = Math.ceil((selected + upper) / 2);
    if (sourceTokens(units.slice(0, candidate).flat()) > maximumSource) upper = candidate - 1;
    else selected = candidate;
  }
  if (!selected) throw Object.assign(Error('A complete context unit exceeds the idle checkpoint source budget; original history retained.'), { code: 'context_checkpoint_source_too_large' });
  const messages = units.slice(0, selected).flat();
  return { before, messages, through: history.through + messages.length };
}

export type AssistantMaintenanceStatus = { phase: 'idle' | 'running' | 'completed' | 'cancelled' | 'failed';
  beforeTokens?: number; afterTokens?: number; durationMs?: number; checkpoints: number; errorCode?: string };

/** One idle job owns a frozen prefix. New input cancels it before model work
 * starts; a stale provider response cannot commit after stop, reset or restart. */
export class AssistantContextMaintenance {
  private controller?: AbortController;
  private timer?: ReturnType<typeof setTimeout>;
  private retryAfter = 0;
  private state: AssistantMaintenanceStatus = { phase: 'idle', checkpoints: 0 };
  snapshot() { return { ...this.state }; }
  cancel() {
    clearTimeout(this.timer); this.timer = undefined;
    this.controller?.abort(); this.controller = undefined;
    if (this.state.phase === 'running') this.state = { ...this.state, phase: 'cancelled' };
  }
  schedule(run: (signal: AbortSignal) => Promise<void>, delayMs = 1000, onError?: (error: Error) => void) {
    if (this.timer || this.controller || Date.now() < this.retryAfter) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      const controller = this.controller = new AbortController();
      void run(controller.signal).catch(error => {
        if (this.controller === controller && !controller.signal.aborted) {
          const candidate = error instanceof Error ? ('code' in error && typeof error.code === 'string' ? error.code : error.name) : '';
          const errorCode = /^[\w.-]{1,80}$/.test(candidate) ? candidate : 'context_checkpoint_failed';
          this.state = { ...this.state, phase: 'failed', errorCode };
          this.retryAfter = Date.now() + 60_000;
          try { onError?.(new Error(`Assistant context maintenance failed (${errorCode}). Original history retained.`)); } catch { /* Diagnostics cannot change lifecycle. */ }
        }
      }).finally(() => { if (this.controller === controller) this.controller = undefined; });
    }, delayMs);
    this.timer.unref?.();
  }
  async compact(history: AssistantModelHistory, parent: RuntimeSessionTurnRequest, provider: ModelProvider,
    checkpoint: ToolDefinition, signal: AbortSignal, tasks: unknown[], afterCheckpoint?: (before: ModelMessage[], after: ModelMessage[]) => void) {
    const settings = normalizeIndividuation(parent.metadata.individuation);
    for (;;) {
      signal.throwIfAborted();
      if (history.replyInputs()?.length) return;
      const source = history.read(settings);
      const { high, capacity, total } = workingSet(parent, source.memory);
      const before = total(projectMemoryHistory(source.messages, settings));
      if (before < high) return;
      const started = performance.now();
      let afterTokens = before;
      if (tryAssistantReceiptProjection(history, source, assistantWorkingSetPolicy.recentUnits, candidate => {
        afterTokens = total(projectMemoryHistory(candidate, settings));
        // Accept a useful local reduction with the ordinary minimum headroom.
        // Requiring the ideal target here would charge a model call just to gain
        // a small amount of extra space, despite an already usable projection.
        const reserve = compactionHeadroom(high);
        return afterTokens <= high - Math.ceil(reserve / 2) && before - afterTokens >= reserve;
      })) {
        this.state = { phase: 'completed', beforeTokens: before, afterTokens, durationMs: Math.round(performance.now() - started),
          checkpoints: this.state.checkpoints + 1 };
        return;
      }
      const plan = assistantCheckpointPlan(source, parent, tasks);
      if (!plan) return;
      const projected = projectMemoryHistory(plan.messages, settings);
      const pairs = checkpointPairs(projected);
      const maxSummaryCharacters = assistantWorkingSetPolicy.summaryCharacters;
      // Appends and live task state can change without altering the source that
      // failed. A different selected range or model contract can try again.
      const sourceDigest = createHash('sha256').update(JSON.stringify({
        from: source.through, through: plan.through, previousSummary: source.summary, pairs, maxSummaryCharacters,
        model: parent.model, binding: parent.providerBinding, effort: parent.reasoningEffort, checkpoint, capacity,
        outputTokens: resolveContextOutputTokens(capacity, parent.maxOutputTokens),
      })).digest('hex');
      if (history.hasFailedIdleCheckpoint(sourceDigest)) return;
      this.state = { phase: 'running', beforeTokens: plan.before, checkpoints: this.state.checkpoints };
      const summary = await compactRealtimeContext(provider, {
        job: { jobId: randomUUID(), sessionId: parent.sessionId, revision: source.through, through: plan.through,
          previousSummary: source.summary, maxSummaryCharacters, pairs },
        model: parent,
      }, checkpoint, signal, tasks, { timeoutMs: 180_000, maintenance: 'assistant_context_compaction' }).catch(error => {
        signal.throwIfAborted();
        history.recordFailedIdleCheckpoint(sourceDigest);
        throw error;
      });
      signal.throwIfAborted();
      const latest = history.read();
      if (latest.through !== source.through || history.replyInputs()?.length ||
        JSON.stringify(latest.messages.slice(0, plan.messages.length)) !== JSON.stringify(plan.messages)) return;
      history.checkpoint(plan.through, summary.summary, [], Math.min(6000, Math.floor(capacity * 0.2)),
        source.summaryScope | historyMemoryScope(projected));
      const after = history.read(settings);
      afterCheckpoint?.(source.messages, after.messages);
      const projectedAfter = projectMemoryHistory(after.messages, settings);
      const remaining = estimateContextPressure({ ...parent, protocol: 'bush.model_request.v1', messages: projectedAfter, tools: [],
        metadata: { ...parent.metadata, contextWindowTokens: Number(parent.metadata.contextWindowTokens) || DEFAULT_MAX_CONTEXT_TOKENS } }, projectedAfter)!;
      this.state = { phase: 'completed', checkpoints: this.state.checkpoints + 1, beforeTokens: plan.before,
        afterTokens: remaining.estimatedPromptTokens + Math.ceil(after.memory.length / 4), durationMs: Math.round(performance.now() - started) };
    }
  }
}
