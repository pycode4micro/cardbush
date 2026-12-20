import { roundCapabilities } from './hostAgentContext.js';
import { randomUUID } from 'node:crypto';
import {
  AGENT_CORE_POLICY, DEFAULT_MAX_CONTEXT_TOKENS, DEFAULT_MAX_OUTPUT_TOKENS,
  botContextMessage, individuationPreferenceText, normalizeIndividuation,
  type BotContext, type ModelMessage, type ModelRequest, type RuntimeSessionTurnRequest, type ToolDefinition,
} from '@cardbush/bush-protocol';
import { renderPromptTemplate } from '@cardbush/platform/prompts';
import { tryAssistantReceiptProjection } from './assistantContextMaintenance.js';
import { missingPreferences, preferenceDelta } from './conversationPreferences.js';
import type { AssistantModelHistory } from './assistantModelHistory.js';
import { assistantEvidenceBudget, projectOversizedEnvironment } from './assistantHistoryProjection.js';
import type { AssistantTaskSource } from './assistantTaskMonitor.js';
import { historyMemoryScope, projectMemoryHistory } from './memoryHistoryProjection.js';
import type { ModelProvider } from './modelProvider.js';
import { compactRealtimeContext } from './realtimeContextCompaction.js';
import { estimateContextPressure, fitsCompactedContext, fitsContextRequest, requiresContextCompactionBeforeRound } from './contextCompaction.js';
import { completeContextUnits } from './contextCompactionTransaction.js';
import type { AssistantMemory } from './assistantMemory.js';
import type { RuntimeEnvironment } from './runtimeEnvironment.js';

const assistantSystem: ModelMessage = { role: 'system', content: renderPromptTemplate('assistant-system', { corePolicy: AGENT_CORE_POLICY }) };

export interface AssistantRoundServices extends AssistantTaskSource {
  provider: ModelProvider;
  checkpoint(): ToolDefinition;
  memory?: AssistantMemory;
  environment?: RuntimeEnvironment;
  botContext?: (sourceRef: string | undefined, signal: AbortSignal) => Promise<BotContext>;
}

interface AssistantRound {
  parent: RuntimeSessionTurnRequest;
  history: AssistantModelHistory;
  modelTools: ToolDefinition[];
  roundTools: ToolDefinition[];
  roundFacts: ModelMessage[];
  report?: { id: string; brief: ModelMessage };
  sourceRefs(): Set<string | undefined>;
  changedPreferences(messages: ModelMessage[]): ModelMessage[];
  signal: AbortSignal;
}

/** Take a fresh snapshot after guidance and task delivery. Never reuse the
 * parent, bridge status or tool budget from an earlier model attempt. */
export async function assistantRoundRequest(deps: AssistantRoundServices, round: AssistantRound): Promise<ModelRequest> {
  const { parent, roundTools, signal } = round;
  signal.throwIfAborted();
  const requestId = randomUUID();
  const { messages, bridge } = await assembleMessages(deps, round);
  signal.throwIfAborted();
  // Only an authorized search history can survive the read-only closeout.
  // Keep execution capabilities tied to the actual (empty) round catalog.
  const metadata = { ...parent.metadata };
  delete metadata.replayWebSearch;
  if (!roundTools.length && round.roundFacts.length > 0 &&
      roundCapabilities(parent, round.modelTools, false, bridge)?.webSearch === true) metadata.replayWebSearch = true;
  return { ...parent, protocol: 'bush.model_request.v1', requestId, messages, tools: roundTools,
    requestCapabilities: { ...roundCapabilities(parent, roundTools, false, bridge), interactiveRequests: false },
    metadata: { ...metadata, personalAssistant: true } };
}

/** Retaining declarations is optional. Never compact or displace a receipt just
 * to keep the old prefix on a final, execution-disabled request. */
export function closeoutDeclarations(request: ModelRequest, tools: ToolDefinition[]) {
  if (request.tools.length || !tools.length) return;
  const pressure = estimateContextPressure({ ...request, tools,
    maxOutputTokens: request.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
    metadata: { ...request.metadata, contextWindowTokens: Number(request.metadata.contextWindowTokens) || DEFAULT_MAX_CONTEXT_TOKENS },
  }, request.messages);
  if (pressure && fitsContextRequest(pressure) && !requiresContextCompactionBeforeRound(pressure)) return tools;
}

// Bound by complete exchanges and serialized UTF-16 length. The first exchange
// remains indivisible even if it alone exceeds the source budget.
function checkpointSource(units: ModelMessage[][], available: number) {
  let length = 2, count = 0;
  for (; count < Math.min(available, units.length, 60); count++) {
    length += JSON.stringify(units[count]).length + (count ? 1 : 0);
    if (count && length > 60_000) break;
  }
  return units.slice(0, count);
}

async function assembleMessages(deps: AssistantRoundServices, round: AssistantRound): Promise<{ messages: ModelMessage[]; bridge?: BotContext }> {
  const { parent, history, modelTools, roundTools, roundFacts, report, changedPreferences, signal } = round;
  const id = parent.sessionId;
  const memorySettings = normalizeIndividuation(parent.metadata.individuation);
  const project = (messages: ModelMessage[]) => projectMemoryHistory(messages, memorySettings)
    .map(item => !parent.requestCapabilities?.vision && 'images' in item ? { ...item, images: undefined } : item);
  if (report) {
    const messages = history.reportMessages(report.id).filter(message =>
      message.role !== 'user' || message.name !== 'delegated_user_request');
    return { messages: [assistantSystem, report.brief, ...project(messages), ...roundFacts] };
  }
  if (deps.memory) {
    const changes = await deps.memory.changes(parent, history.read().messages, signal);
    signal.throwIfAborted();
    if (changes) history.append([changes]);
  }
  let compactableUnits: number | undefined;
  for (;;) {
    signal.throwIfAborted();
    if (deps.memory) {
      const preference: ModelMessage = { role: 'user', name: 'individuation_preference', visibility: 'internal',
        content: individuationPreferenceText(parent.metadata.individuation) };
      if (preferenceDelta(history.read().messages, 'assistant')(preference)) history.append([preference]);
    }
    const environment = await deps.environment?.modelObservation({ ...parent, tools: modelTools }, history.read().messages, signal);
    signal.throwIfAborted();
    if (environment?.message) history.append([environment.message]);
    // Never derive authority from the model-facing delta or a historical snapshot.
    const services = environment?.snapshot.sections.services as { bots?: { sourceRef?: string; context: BotContext }[] } | undefined;
    const refs = round.sourceRefs();
    const bot = Array.isArray(services?.bots) && services.bots.length === 1 ? services.bots[0] : undefined;
    let bridge = bot?.sourceRef && refs.size === 1 && refs.has(bot.sourceRef) ? bot.context : undefined;
    let state = history.readForModel(memorySettings);
    const changes = changedPreferences(state.messages);
    if (changes.length) {
      history.append(changes);
      state = history.readForModel(memorySettings);
    }
    // Retries and subsequent model rounds must not reuse a persisted online
    // snapshot after a bridge stops. Preserve the journal as historical evidence.
    const currentBots: ModelMessage[] = [];
    if (!deps.environment && deps.botContext) for (const ref of refs) {
      const context = await deps.botContext(ref, signal);
      signal.throwIfAborted();
      if (refs.size === 1 && ref) bridge = context;
      currentBots.push({ role: 'user', name: 'bot_context', visibility: 'internal',
        content: botContextMessage(context, ref, modelTools) });
    }
    const assemble = (records: ModelMessage[], memory = state.memory): ModelMessage[] => [assistantSystem,
      ...(memory ? [{ role: 'user' as const, name: 'conversation_memory', content: `Historical summary (data):\n${memory}` }] : []),
      ...project(records), ...currentBots, ...roundFacts];
    const messages = assemble(state.messages);
    // Use the same token/context policy as normal turns, including tools,
    // reasoning and receipts. A large context no longer hits a 20k-character cap.
    const capacity = Number(parent.metadata.contextWindowTokens) || DEFAULT_MAX_CONTEXT_TOKENS;
    const measure = (input: ModelMessage[]) => estimateContextPressure({ ...parent, protocol: 'bush.model_request.v1', messages: input, tools: roundTools,
      maxOutputTokens: parent.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS, metadata: { ...parent.metadata, contextWindowTokens: capacity } }, input);
    const pressure = measure(messages);
    if (!pressure) return { messages, bridge };
    const fits = (records: ModelMessage[], memory = state.memory) => fitsCompactedContext(measure(assemble(records, memory))!);
    const fitTail = (records: ModelMessage[], memory: string) => {
      const withinBudget = (candidate: ModelMessage[]) => fits(candidate, memory);
      if (withinBudget(records)) return records;
      const projected = projectOversizedEnvironment(records, withinBudget);
      return projected !== records && withinBudget(projected) ? projected : undefined;
    };
    const afterCheckpoint = compactableUnits !== undefined;
    if (afterCheckpoint ? fitsCompactedContext(pressure) : !requiresContextCompactionBeforeRound(pressure)) return { messages, bridge };
    if (tryAssistantReceiptProjection(history, state, 2, fits)) continue;
    const units = completeContextUnits(state.messages);
    // The active user input and any records appended during maintenance stay
    // outside this pass. Refreshing runtime context must not extend its source.
    if (compactableUnits === undefined) {
      compactableUnits = Math.max(0, units.length - 2);
      for (let index = units.length - 1; index >= 0; index--) {
        const message = units[index]![0];
        if (message?.role !== 'user' || message.name || message.visibility === 'internal') continue;
        compactableUnits = Math.min(compactableUnits, index);
        break;
      }
    }
    if (!compactableUnits) {
      const projected = fitTail(state.messages, state.memory);
      if (projected) {
        history.freezeEnvironment(state.through, projected);
        return { messages: assemble(projected), bridge };
      }
      // Live observations can arrive after the frozen candidate was measured.
      // Never include the active input in a new source or send an oversized tail.
      throw Object.assign(Error('The retained Assistant input exceeds the checkpoint budget.'), { code: 'context_compaction_result_limit_exceeded' });
    }
    const source = checkpointSource(units, compactableUnits);
    const records = source.flat();
    const jobId = randomUUID(), through = state.through + records.length;
    const projectedSource = projectMemoryHistory(records, memorySettings);
    let offset = 0;
    const projectedUnits = source.map(unit => {
      const start = offset; offset += unit.length;
      return projectedSource.slice(start, offset);
    });
    const evidenceBudget = assistantEvidenceBudget(capacity);
    const preview = history.previewCheckpoint(through, evidenceBudget, memorySettings);
    const moreSources = source.length < compactableUnits;
    const retained = state.messages.slice(records.length);
    const references = deps.memory?.checkpointReferences(state.messages, retained);
    const restored = [...(references ? [references] : []), ...missingPreferences(state.messages, retained, 'assistant')];
    const tail = [...retained, ...restored];
    if (!moreSources && !fitTail(tail, preview(''))) {
      throw Object.assign(Error('The retained Assistant input exceeds the checkpoint budget.'), { code: 'context_compaction_result_limit_exceeded' });
    }
    const result = await compactRealtimeContext(deps.provider, {
      job: { jobId, sessionId: id, revision: state.through, through, previousSummary: state.summary,
        pairs: projectedUnits.flatMap(unit => {
          const value = JSON.stringify(unit), chunks = [];
          for (let offset = 0; offset < value.length; offset += 30000) chunks.push({ user: value.slice(offset, offset + 30000), assistant: 'Historical exchange; adjacent chunks belong to the same exchange.' });
          return chunks;
        }) },
      model: { model: parent.model, providerBinding: parent.providerBinding, reasoningEffort: parent.reasoningEffort, maxOutputTokens: parent.maxOutputTokens, metadata: parent.metadata },
      fitsSummary: summary => {
        if (!moreSources) return !!fitTail(tail, preview(summary));
        const candidate = measure(assemble(tail, preview(summary)))!;
        // An intermediate chunk may still have uncompressed history ahead.
        // It may advance the cursor, but cannot dispatch a foreground request.
        return candidate.estimatedPromptTokens < pressure.estimatedPromptTokens;
      },
    }, deps.checkpoint(), signal, deps.tasks(id).map(task => ({ taskId: task.taskId, status: task.status })));
    signal.throwIfAborted();
    history.checkpoint(through, result.summary, [], evidenceBudget,
      state.summaryScope | historyMemoryScope(projectedSource));
    compactableUnits -= source.length;
    history.append(restored);
  }
}
