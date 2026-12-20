import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { DEFAULT_MAX_CONTEXT_TOKENS, normalizeIndividuation, type ModelMessage, type ModelRequest, type RuntimeSessionTurnRequest, type ToolDefinition } from '@cardbush/bush-protocol';
import { historyMemoryScope, projectMemoryHistory } from './memoryHistoryProjection.js';
import { AssistantModelHistory } from './assistantModelHistory.js';
import { missingPreferences } from './conversationPreferences.js';
import { assistantEvidenceBudget, projectAssistantReceipts } from './assistantHistoryProjection.js';
import { completeContextUnits } from './contextCompactionTransaction.js';
import { estimateContextPressure, fitsCompactedContext, resolveContextOutputTokens } from './contextCompaction.js';
import { compactRealtimeContext, serializeRealtimeContextSource } from './realtimeContextCompaction.js';
import type { ModelProvider } from './modelProvider.js';

// A working-set policy, independent of the model's hard capacity. Hysteresis
// avoids rewriting the cache prefix after every exchange. Source records stay
// on disk. Both local receipt projections and semantic checkpoints are journaled.
export const assistantWorkingSetPolicy = Object.freeze({ highTokens: 64_000, lowTokens: 32_000, sourceTokens: 32_000, recentUnits: 8 });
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
  const pressure = (messages: ModelMessage[]) => estimateContextPressure(request, messages)!;
  const tokens = (messages: ModelMessage[]) => pressure(messages).estimatedPromptTokens;
  const high = Math.min(assistantWorkingSetPolicy.highTokens, Math.floor(capacity * 0.6));
  const projected = (messages: ModelMessage[], summary = memory) => pressure(summary
    ? [{ role: 'user', name: 'conversation_memory', content: `Historical summary (data):\n${summary}` }, ...messages] : messages);
  return { capacity, tokens, projected, high };
}
function checkpointPairs(messages: ModelMessage[]) {
  return messages.flatMap(message => {
    const text = JSON.stringify(message), chunks = [];
    for (let offset = 0; offset < text.length; offset += 30_000) chunks.push({ user: text.slice(offset, offset + 30_000), assistant: 'Historical exchange data; adjacent fragments retain their original order.' });
    return chunks;
  });
}
export function assistantCheckpointPlan(history: ReturnType<AssistantModelHistory['read']>, parent: RuntimeSessionTurnRequest, tasks: unknown[] = []) {
  const { tokens, capacity, high, projected } = workingSet(parent, history.memory);
  const settings = normalizeIndividuation(parent.metadata.individuation);
  const before = projected(projectMemoryHistory(history.messages, settings)).estimatedPromptTokens;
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
  if (!cut) return;
  // The checkpoint serializes reasoning and tool envelopes as plain text. Its
  // budget must measure that representation, not the original chat projection.
  const sourceTokens = (messages: ModelMessage[]) => tokens([{ role: 'user', content: serializeRealtimeContextSource({
    previousSummary: history.summary, pairs: checkpointPairs(projectMemoryHistory(messages, settings)),
  }, tasks, true) }]);
  // Size batches of new records separately from the carried summary. A valid
  // previous checkpoint can itself be larger than an idle batch.
  const maximumSource = Math.min(sourceTokens([]) + assistantWorkingSetPolicy.sourceTokens, Math.floor(capacity * 0.5));
  let selected = 0, upper = cut;
  while (selected < upper) {
    const candidate = Math.ceil((selected + upper) / 2);
    if (sourceTokens(units.slice(0, candidate).flat()) > maximumSource) upper = candidate - 1;
    else selected = candidate;
  }
  if (!selected) throw Object.assign(Error('A complete context unit exceeds the idle checkpoint source budget; original history retained.'), { code: 'context_checkpoint_source_too_large' });
  const messages = units.slice(0, selected).flat();
  return { before, messages, through: history.through + messages.length, moreSources: selected < cut,
    retainedTail: units.slice(cut).flat() };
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
    checkpoint: ToolDefinition, signal: AbortSignal, tasks: unknown[], checkpointReferences?: (before: ModelMessage[], after: ModelMessage[]) => ModelMessage | undefined) {
    const settings = normalizeIndividuation(parent.metadata.individuation);
    for (;;) {
      signal.throwIfAborted();
      if (history.replyInputs()?.length) return;
      const source = history.readForModel(settings);
      const { high, capacity, projected: measure } = workingSet(parent, source.memory);
      const before = measure(projectMemoryHistory(source.messages, settings)).estimatedPromptTokens;
      if (before < high) return;
      const started = performance.now();
      let afterTokens = before;
      if (tryAssistantReceiptProjection(history, source, assistantWorkingSetPolicy.recentUnits, candidate => {
        const reduced = measure(projectMemoryHistory(candidate, settings));
        afterTokens = reduced.estimatedPromptTokens;
        return afterTokens < before && fitsCompactedContext(reduced);
      })) {
        this.state = { phase: 'completed', beforeTokens: before, afterTokens, durationMs: Math.round(performance.now() - started),
          checkpoints: this.state.checkpoints + 1 };
        return;
      }
      const plan = assistantCheckpointPlan(source, parent, tasks);
      if (!plan) return;
      const projected = projectMemoryHistory(plan.messages, settings);
      const pairs = checkpointPairs(projected);
      const evidenceBudget = assistantEvidenceBudget(capacity);
      // Appends and live task state can change without altering the source that
      // failed. A different selected range or model contract can try again.
      const sourceDigest = createHash('sha256').update(JSON.stringify({
        from: source.through, through: plan.through, previousSummary: source.summary, pairs,
        model: parent.model, binding: parent.providerBinding, effort: parent.reasoningEffort, checkpoint, capacity,
        outputTokens: resolveContextOutputTokens(capacity, parent.maxOutputTokens),
      })).digest('hex');
      if (history.hasFailedIdleCheckpoint(sourceDigest)) return;
      const preview = history.previewCheckpoint(plan.through, evidenceBudget, settings);
      const retained = source.messages.slice(plan.messages.length);
      const references = checkpointReferences?.(source.messages, retained);
      const restored = [...(references ? [references] : []), ...missingPreferences(source.messages, retained, 'assistant')];
      const tail = projectMemoryHistory([...retained, ...restored], settings);
      const projectedSummary = (text: string) => measure(tail, preview(text));
      // Archive locators, quotes and retained references have a cost even
      // with an empty summary. No generation can shrink this fixed part.
      const minimum = projectedSummary('');
      if (minimum.estimatedPromptTokens >= before) return;
      // An intermediate batch may still have other sources to process, but
      // the protected tail cannot be dropped even by the final batch.
      const floor = plan.moreSources ? measure(projectMemoryHistory(plan.retainedTail, settings), '') : minimum;
      if (!fitsCompactedContext(floor)) return;
      this.state = { phase: 'running', beforeTokens: plan.before, checkpoints: this.state.checkpoints };
      const summary = await compactRealtimeContext(provider, {
        job: { jobId: randomUUID(), sessionId: parent.sessionId, revision: source.through, through: plan.through,
          previousSummary: source.summary, pairs },
        model: parent,
        fitsSummary: summary => {
          const candidate = projectedSummary(summary);
          return fitsCompactedContext(candidate) || (plan.moreSources && candidate.estimatedPromptTokens < before);
        },
      }, checkpoint, signal, tasks, { timeoutMs: 180_000 }).catch(error => {
        signal.throwIfAborted();
        history.recordFailedIdleCheckpoint(sourceDigest);
        throw error;
      });
      signal.throwIfAborted();
      const latest = history.readForModel(settings);
      if (latest.through !== source.through || latest.memory !== source.memory || history.replyInputs()?.length ||
        !isDeepStrictEqual(latest.messages, source.messages)) {
        this.state = { ...this.state, phase: 'cancelled' };
        return;
      }
      // A valid but unprofitable draft does not justify rewriting a cached
      // prefix or paying for another refinement of the same idle source.
      if (projectedSummary(summary.summary).estimatedPromptTokens >= before) {
        history.recordFailedIdleCheckpoint(sourceDigest);
        this.state = { ...this.state, phase: 'idle', afterTokens: before };
        return;
      }
      history.checkpoint(plan.through, summary.summary, [], evidenceBudget,
        source.summaryScope | historyMemoryScope(projected));
      history.append(restored);
      const after = history.readForModel(settings);
      const projectedAfter = projectMemoryHistory(after.messages, settings);
      const remaining = measure(projectedAfter, after.memory);
      this.state = { phase: 'completed', checkpoints: this.state.checkpoints + 1, beforeTokens: plan.before,
        afterTokens: remaining.estimatedPromptTokens, durationMs: Math.round(performance.now() - started) };
      if (!plan.moreSources || remaining.estimatedPromptTokens >= before) return;
    }
  }
}
