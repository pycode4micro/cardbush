import type { ChatToolExecution } from '../types';
import { mergeToolArtifacts } from './toolArtifacts';

function order(value: number | undefined) {
  return value != null && Number.isFinite(value) ? value : Infinity;
}

// History sequences are ordinals that restart in each round. Live records
// without a round use their event sequence. Missing keys sort last at each
// level so an incomplete record cannot reverse two fully ordered records.
export function compareToolExecutionOrder(left: ChatToolExecution, right: ChatToolExecution) {
  return order(left.loopIndex) - order(right.loopIndex) ||
    order(left.sequence) - order(right.sequence) ||
    order(Date.parse(left.createdAt)) - order(Date.parse(right.createdAt)) ||
    0; // Stable delivery order for ties, including opaque IDs.
}

function settled(execution: ChatToolExecution) {
  return execution.state === 'completed' || execution.state === 'failed' || execution.state === 'cancelled';
}

export function mergeToolExecutionUpdate(current: ChatToolExecution, incoming: ChatToolExecution): ChatToolExecution {
  const previous = current.metadata?.lifecycleSequence;
  const next = incoming.metadata?.lifecycleSequence;
  if (typeof previous === 'number' && typeof next === 'number' && next < previous) return current;
  if (settled(current) && !settled(incoming)) return current;

  // A lifecycle notification and its asynchronous enrichment share a
  // sequence. Replaying the empty envelope must not erase the full receipt.
  const keepResult = settled(current) && !incoming.output && incoming.metadata?.nativeResult === undefined &&
    (!!current.output || current.metadata?.nativeResult !== undefined) &&
    (previous == null || next == null || previous === next);
  const artifacts = mergeToolArtifacts(current.artifacts, incoming.artifacts);
  return {
    ...current,
    ...incoming,
    ...(keepResult ? {
      output: current.output, summary: current.summary, state: current.state, success: current.success,
    } : {}),
    durationMs: Math.max(current.durationMs ?? 0, incoming.durationMs ?? 0),
    metadata: {
      ...(keepResult ? { ...incoming.metadata, ...current.metadata } : { ...current.metadata, ...incoming.metadata }),
      ...(current.metadata?.displayTitle ? { displayTitle: current.metadata.displayTitle } : {}),
      ...(current.metadata?.displayTitles ? { displayTitles: current.metadata.displayTitles } : {}),
      ...(incoming.metadata?.nativeResult !== undefined && { nativeResultDeferred: false }),
    },
    ...(artifacts.length > 0 ? { artifacts } : {}),
  };
}
