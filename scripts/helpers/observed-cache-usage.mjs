import { cacheChainChanges } from '@cardbush/bush-protocol';

function bucket() {
  return { requests: 0, input: 0, reportedInput: 0, cached: 0, zeroHits: 0, missingCacheUsage: 0, invalidUsage: 0 };
}

function record(group, { inputTokens: input, cachedInputTokens: cached }) {
  group.requests++;
  if (!Number.isSafeInteger(input) || input < 0) { group.invalidUsage++; return; }
  group.input += input;
  if (cached === undefined) { group.missingCacheUsage++; return; }
  if (!Number.isSafeInteger(cached) || cached < 0 || cached > input) { group.invalidUsage++; return; }
  group.reportedInput += input;
  group.cached += cached;
  if (input > 0 && cached === 0) group.zeroHits++;
}

function finish(group) {
  return { ...group, ratio: group.reportedInput ? group.cached / group.reportedInput : null };
}

function comparison(observation) {
  if (!observation) return 'unpaired';
  const changes = cacheChainChanges(observation);
  if (changes.projectionFormatChanged || changes.parametersChanged || changes.prefixBreak) return 'changed';
  if (observation.previousProjectionAvailable === false || !observation.previousMessageCount ||
      changes.prefixBreak !== false || changes.parametersChanged !== false) return 'unavailable';
  return 'stable';
}

/** Correlate the actual provider projection, never an adjacent request or a reconstructed prompt.
 * Sequence numbers are local to a turn. Keep only aggregate counters between turns. */
export function observedCacheUsage() {
  const total = bucket(), groups = new Map();
  function addTurn(events) {
    const turn = bucket(), inputs = new Map();
    for (const event of events) {
      if (event.kind === 'provider_input_observed') inputs.set(event.sequence, event);
      if (event.kind !== 'model_request_usage') continue;
      const input = inputs.get(event.payload.providerInputSequence);
      const observed = input && input.requestId === event.requestId && input.sessionId === event.sessionId &&
        input.turnId === event.turnId ? input.payload : undefined;
      const route = observed?.cacheRouting?.mode ?? 'unknown';
      const transport = observed?.transport ?? 'unknown';
      const prefix = comparison(observed);
      const key = JSON.stringify([route, transport, prefix]);
      if (!groups.has(key)) groups.set(key, { route, transport, prefix, ...bucket() });
      for (const group of [turn, total, groups.get(key)]) record(group, event.payload);
    }
    return finish(turn);
  }
  return { addTurn, report: () => ({ total: finish(total), groups: Array.from(groups.values(), finish) }) };
}
