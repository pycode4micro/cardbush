import { toolExecutionFactsSchema, toolErrorKindSchema, type RuntimeToolError, type ToolExecutionFacts } from '@cardbush/bush-protocol';
import { fitToolResultPrefix } from './toolResultBudget.js';
import { boundedFailureFacts } from './toolFailureFacts.js';
import type { ToolReceiptObserver } from './toolRegistry.js';

export const DIAGNOSTIC_CHARS = 6000;
const marker = '\n[… omitted; reread the original receipt …]\n';

/** Keep both ends of unstructured payloads, with an explicit omission marker. */
export function receiptExcerpt(value: string, budget: number, headShare = 0.5) {
  if (value.length <= budget) return { excerpt: value, omitted_chars: 0, original_chars: value.length };
  const usable = Math.max(0, budget - marker.length);
  const split = Math.floor(usable * headShare);
  const head = value.slice(0, split).replace(/[\uD800-\uDBFF]$/, '');
  const tail = value.slice(value.length - (usable - split)).replace(/^[\uDC00-\uDFFF]/, '');
  const excerpt = usable ? head + marker + tail : budget >= 3 ? '[…]' : '';
  return { excerpt, omitted_chars: value.length - head.length - tail.length, original_chars: value.length };
}

export function diagnosticExcerpt(value: string, budget: number, headShare = 0.5) {
  return value.length <= budget ? value : receiptExcerpt(value, budget, headShare).excerpt;
}

const locationFields = ['stage', 'phase', 'operation', 'sandboxOperation', 'syscall', 'targetCommitted', 'commandStarted', 'exitCode'] as const;

/** The smallest location evidence shared by checkpoints, history search and
 * very large batches. Logs, paths and other diagnostics remain in the journal. */
export function failureLocation(details: Record<string, unknown>) {
  return Object.fromEntries(locationFields.filter(key => details[key] !== undefined).map(key => [key, details[key]]));
}

// Only carry structured, tool-declared locations. The caller owns execution
// facts. A plugin payload, shell output or guest exception cannot supply them.
export function projectFailure(error: RuntimeToolError, execution?: ToolExecutionFacts): RuntimeToolError {
  const details: Record<string, unknown> = {};
  for (const key of [...locationFields, 'signal', 'nativeErrorCode', 'permissionDenied', 'path', 'sandboxPath', 'status', 'toolName', 'invoke']) {
    const value = error.details[key];
    if (typeof value === 'string') details[key] = diagnosticExcerpt(value, key === 'path' || key === 'sandboxPath' ? 320 : 160);
    else if (value === null || typeof value === 'number' || typeof value === 'boolean') details[key] = value;
  }
  // Keep actionable recovery hints intact or leave them in the original.
  // Never truncate an argument and present it as a valid corrected call.
  if (execution?.dispatch === 'not_started') {
    for (const key of ['load', 'corrected_call', 'route_recovery']) {
      const hint = error.details[key];
      if (hint && typeof hint === 'object' && JSON.stringify(hint).length <= 512) details[key] = hint;
    }
  }
  if (execution) details.execution = boundedFailureFacts(execution);
  return { kind: error.kind, code: diagnosticExcerpt(error.code, 256), message: diagnosticExcerpt(error.message, 500), details };
}

export type ScriptReceiptObserver = (tool: string, ...receipt: Parameters<ToolReceiptObserver>) => void;

/** Diagnostics have a reserved budget. File lists must not displace recovery
 * information or split batches with identical execution dispositions. */
function disposition({ action: _action, ...facts }: ToolExecutionFacts) { return facts; }

/** A script can catch a rejection or replace its return value. Keep the
 * coordinator's observations separately, including prior writes in a batch. */
export function stepReceipt(tool: string, callId: string, execution: ToolExecutionFacts, error?: RuntimeToolError) {
  const failure = error && projectFailure(error);
  return { tool, call_id: callId, execution: disposition(execution), ...(failure && { code: failure.code, ...failure.details }) };
}

type Step = ReturnType<typeof stepReceipt>;

/** Include failed steps and any effects that have to be inspected before a retry. */
export function scriptRecoverySteps(observed: Step[], failed: boolean) {
  return failed || observed.some(step => step.code)
    ? observed.filter(step => step.code || step.execution.effects !== 'none') : [];
}

/** Share repeated facts only. Each differing field remains attached to its
 * call ID, even when a batch has 32 identical execution dispositions. */
function groupSteps(steps: Step[]) {
  const groups = new Map<string, Step[]>();
  for (const step of steps) {
    const key = JSON.stringify(step.execution);
    const group = groups.get(key) ?? [];
    group.push(step);
    groups.set(key, group);
  }
  return [...groups.values()].map(group => {
    const first = group[0]!;
    if (group.length === 1) return first;
    const common = Object.fromEntries(Object.entries(first).filter(([key, value]) =>
      key !== 'call_id' && group.every(step => Reflect.get(step, key) === value)));
    const calls = group.map(step => Object.fromEntries(Object.entries(step).filter(([key]) =>
      key !== 'execution' && !Object.hasOwn(common, key))));
    return { ...common, execution: first.execution, count: calls.length, calls };
  });
}

export function projectJobReceipt(locator: string, value: unknown, rendered: string, steps: Step[],
  failure?: RuntimeToolError, execution?: ToolExecutionFacts) {
  if (rendered.length <= DIAGNOSTIC_CHARS) return { locator, value };
  const cause = failure?.details.cause;
  // A script exception can be edited in the guest. Prefer the observed
  // steps. For a failed job without nested steps retain its own location.
  const runtimeError = failure && projectFailure({ ...failure, details: {
    ...(!steps.length && cause && typeof cause === 'object' ? cause : {}), ...failure.details,
  } }, execution);
  const header = { locator, truncated: true, ...(failure && { runtimeError, recovery: failure.details.recovery }) };
  if (!steps.length) return failurePreview(header, rendered, DIAGNOSTIC_CHARS);
  const script = value as { result?: unknown; calls?: number; failed_calls?: number };
  const batch = { ...header, calls: script.calls, failed_calls: script.failed_calls };
  const payload = failure ? failure.message : JSON.stringify(script.result) ?? '';
  const fits = (items: unknown[]) => JSON.stringify({ ...batch, steps: items, preview: '' }).length <= DIAGNOSTIC_CHARS;
  let compact = fits(steps) ? steps : groupSteps(steps);
  if (!fits(compact)) {
    compact = groupSteps(steps.map(({ tool, call_id, code, execution, ...details }) =>
      ({ tool, call_id, code, execution, ...failureLocation(details) })));
  }
  return failurePreview({ ...batch, steps: compact }, payload, DIAGNOSTIC_CHARS);
}

/** Failures can be shortened only after the runtime supplied the decision
 * facts. Older handoffs without these facts keep their full diagnostics. */
export function recordedFailure(value: unknown): RuntimeToolError | undefined {
  if (!value || typeof value !== 'object' || !('runtimeError' in value)) return;
  const error = value.runtimeError as RuntimeToolError | undefined;
  if (!error || !toolErrorKindSchema.safeParse(error.kind).success || typeof error.code !== 'string' || typeof error.message !== 'string') return;
  const parsed = toolExecutionFactsSchema.safeParse(error.details?.execution);
  if (parsed.success) return projectFailure(error, parsed.data);
}

/** Use the same floor for archived failures under tight ingress budgets and
 * background delivery. Reserve the facts first, then fit the optional text. */
export function failurePreview<T extends object>(header: T, payload: string, maxChars: number) {
  const render = (n: number) => ({ ...header, preview: diagnosticExcerpt(payload, n) });
  const serialized = fitToolResultPrefix(Math.min(maxChars, payload.length), maxChars, n => JSON.stringify(render(n)));
  return JSON.parse(serialized) as T & { preview: string };
}
