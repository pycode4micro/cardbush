import { createHash, randomUUID } from 'node:crypto';
import { modelEventSchema, type ModelRequest } from '@cardbush/bush-protocol';
import type { ModelProvider, ModelStreamOptions } from '@cardbush/bush-runtime';
import type { UsageRecord } from './usageTypes.js';

function identifier(value: unknown) {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 ? value : undefined;
}

/** Observe actual usage for main, child, maintenance and retried calls. */
export function usageRecordingProvider(provider: ModelProvider, record: (usage: UsageRecord) => void,
  source?: UsageRecord['source'], dispatchCount?: () => number): ModelProvider {
  return {
    ...(provider.estimateInputTokens ? { estimateInputTokens: (request: ModelRequest, options?: ModelStreamOptions) => provider.estimateInputTokens!(request, options) } : {}),
    ...(provider.countInputTokens ? { countInputTokens: (request: ModelRequest, options?: ModelStreamOptions) => provider.countInputTokens!(request, options) } : {}),
    async *stream(request, options) {
      const meta = request.metadata ?? {};
      const row: UsageRecord = {
        id: randomUUID(), recordedAt: new Date().toISOString(), model: request.model, sessionId: request.sessionId,
        requestId: request.requestId, turnId: request.turnId, taskId: identifier(meta.subagentTaskId),
        parentTurnId: identifier(meta.parentTurnId), parentSessionId: identifier(meta.parentSessionId),
        teamRunId: identifier(meta.teamRunId), stage: meta.runtimeMaintenance ? 'maintenance' : 'generation',
        accountRef: request.providerBinding && createHash('sha256').update(JSON.stringify([
          request.providerBinding.bindingId, request.providerBinding.revision])).digest('hex').slice(0, 24),
        source, outcome: 'streaming',
      };
      const searches = new Set<number>();
      let warned = false, lastSequence = -1, saved = false, received = false;
      const save = () => {
        try { record({ ...row, dispatches: dispatchCount?.(), webSearches: searches.size }); }
        catch {
          if (!warned) console.warn('[usage] ledger write failed');
          warned = true;
        }
      };
      try {
        for await (const candidate of provider.stream(request, options)) {
          const parsed = modelEventSchema.safeParse(candidate);
          if (parsed.success && parsed.data.requestId === request.requestId && parsed.data.sequence > lastSequence) {
            const event = parsed.data;
            lastSequence = event.sequence;
            if (event.kind === 'hosted_tool' && event.status === 'completed') searches.add(event.index);
            if (event.kind === 'usage') {
              if (!received) row.recordedAt = new Date().toISOString();
              received = true;
              // Preserve fields omitted from later partial cumulative updates.
              if (event.inputTokens !== undefined) row.inputTokens = event.inputTokens;
              if (event.outputTokens !== undefined) row.outputTokens = event.outputTokens;
              if (event.cachedInputTokens !== undefined) row.cachedInputTokens = event.cachedInputTokens;
              if (event.cacheWriteTokens !== undefined) row.cacheWriteTokens = event.cacheWriteTokens;
              if (event.serviceTier !== undefined) row.serviceTier = event.serviceTier;
              save();
            }
            if (event.kind === 'response_completed' || event.kind === 'response_failed') {
              row.outcome = event.kind === 'response_completed' ? 'completed' : 'failed';
              save();
              saved = true;
            }
          }
          yield candidate;
        }
      } finally {
        if (!saved) {
          row.outcome = options?.signal?.aborted ? 'cancelled' : 'interrupted';
          save();
        }
      }
    },
  };
}
