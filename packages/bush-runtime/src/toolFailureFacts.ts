import type { ToolExecutionFacts } from '@cardbush/bush-protocol';

type FailureFacts = Pick<ToolExecutionFacts, 'effects' | 'result'> & {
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
