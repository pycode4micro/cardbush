import type { RuntimeToolError, ToolExecutionFacts } from '@cardbush/bush-protocol';

type FailureFacts = Pick<ToolExecutionFacts, 'effects' | 'result'> & {
  stage?: string;
  dispatch?: 'not_started';
  recovery?: ToolExecutionFacts['recovery'];
};
const failures = new WeakMap<object, Readonly<FailureFacts>>();
export const commandNotStarted = { dispatch: 'not_started', effects: 'none', result: 'known', recovery: 'correct_input' } as const;

/** Executor-owned facts, never inferred from error text or deserialized tool data. */
export function withToolFailureFacts<T extends object>(value: T, facts: FailureFacts): T {
  failures.set(value, Object.freeze({ ...facts }));
  return value;
}

export function toolFailureFacts(value: unknown): Readonly<FailureFacts> | undefined {
  return value !== null && typeof value === 'object' ? failures.get(value) : undefined;
}

/** A terminal may finish in the foreground or after yielding. Both paths
 * must use the same evidence and recovery policy. */
export function resolveExecutionFacts(kind: 'returned' | 'failed' | 'cancelled', error: RuntimeToolError | undefined,
  trace: { dispatched: boolean; action?: ToolExecutionFacts['action']; nestedEffects: ToolExecutionFacts['effects']; nestedDispatched?: boolean;
    nestedUncertain?: boolean; denied?: boolean; failureFacts?: Readonly<FailureFacts> },
  mutating: boolean, recorded: boolean): ToolExecutionFacts {
  const effects = recorded ? 'recorded' : trace.nestedEffects !== 'none' ? trace.nestedEffects
    : trace.failureFacts?.effects ?? (trace.dispatched && mutating ? 'possible' : 'none');
  const result = trace.nestedUncertain ? 'unknown'
    : trace.failureFacts?.result ?? (kind === 'returned' || !trace.dispatched ? 'known' : 'unknown');
  // A local preflight cannot erase a child that already ran or a recorded write.
  const dispatched = trace.dispatched && (trace.failureFacts?.dispatch !== 'not_started'
    || trace.nestedDispatched || effects !== 'none');
  const execution: ToolExecutionFacts = {
    ...(dispatched && trace.action && { action: trace.action }),
    dispatch: dispatched ? kind === 'returned' ? 'returned' : 'started' : 'not_started',
    effects,
    result,
    recovery: !error ? 'none' : trace.denied || error.kind === 'permission' || kind === 'cancelled' ? 'do_not_retry'
      : effects !== 'none' || dispatched && mutating && result === 'unknown' ? 'inspect_existing'
      : trace.failureFacts?.recovery ?? (trace.dispatched && retryableObservation(error) ? 'retry' : 'correct_input'),
  };
  if (error) error.details = { ...error.details, ...(trace.failureFacts?.stage && { stage: trace.failureFacts.stage }),
    execution: boundedFailureFacts(execution) };
  return execution;
}

// Retain the action on ordinary failures without crowding out the recovery
// fields in the reserved diagnostic budget for multi-file operations.
export function boundedFailureFacts(execution: ToolExecutionFacts): ToolExecutionFacts {
  if (!execution.action || JSON.stringify(execution.action).length <= 256) return execution;
  const { action: _action, ...disposition } = execution;
  return disposition;
}

function retryableObservation(error: RuntimeToolError): boolean {
  if (error.details.retryable === false) return false;
  const status = error.details.status;
  if (typeof status === 'number') return [408, 429].includes(status) || status >= 500 && status <= 599 && ![501, 505].includes(status);
  return error.kind === 'transport' || error.details.retryable === true ||
    ['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH'].includes(error.code);
}
