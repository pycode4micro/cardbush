import { z } from 'zod';
import { setTimeout as delay } from 'node:timers/promises';
import { hasVisualProgress, type ProgressBounds } from './computerUseProgress.js';
import { ComputerUseFailure } from './computerUseErrors.js';

const text = z.string().trim().min(1).max(160);
const region = z.strictObject({
  x: z.number().int().nonnegative(), y: z.number().int().nonnegative(),
  width: z.number().int().positive(), height: z.number().int().positive(),
});
export const waitCondition = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('element'), name: text.optional(), automation_id: text.optional(),
    control_type: text.optional(), present: z.boolean().optional(), enabled: z.boolean().optional(),
    value: z.string().max(799).optional(), state: text.optional(),
  }),
  z.strictObject({ kind: z.literal('window'), title_pattern: text }),
  z.strictObject({ kind: z.literal('owned_popup') }),
  z.strictObject({ kind: z.literal('window_closed') }),
  z.strictObject({ kind: z.literal('visual_changed'), region: region.optional() }),
  z.strictObject({ kind: z.literal('visual_stable'), region: region.optional(), stable_ms: z.number().int().min(200).max(10000).optional() }),
]).superRefine((condition, ctx) => {
  if (condition.kind !== 'element') return;
  if (!condition.name && !condition.automation_id && !condition.control_type)
    ctx.addIssue({ code: 'custom', message: 'Select an element by name, automation_id or control_type.' });
  if (condition.present === false && [condition.enabled, condition.value, condition.state].some(v => v !== undefined))
    ctx.addIssue({ code: 'custom', message: 'An absent element cannot have value, enabled or state conditions.' });
});
export type WaitCondition = z.infer<typeof waitCondition>;
export const waitFields = {
  condition: waitCondition.optional().describe('For wait_for. Element uses element_query matching in the observed window. Window title substring matches only its process. Visual regions use original window pixels.'),
  wait_after: waitCondition.optional().describe('Wait locally after a single input or window action instead of settle_ms. Timeout never repeats the action.'),
  timeout_ms: z.number().int().min(100).max(30000).optional().describe('Wait budget for condition or wait_after, default 5000 ms.'),
  preserve_focus: z.boolean().optional().describe('Semantic click, invoke or set_value only. Disable UI Automation automatic focus for this call. The foreground requirement still applies and the application may change focus.'),
};
const waitOptions = z.object(waitFields);
export function validateWaitOptions(input: Record<string, unknown>): string | undefined {
  if (input.action !== 'wait_for' && input.condition === undefined && input.wait_after === undefined &&
      input.timeout_ms === undefined && input.preserve_focus === undefined) return;
  const parsed = waitOptions.safeParse(input);
  if (!parsed.success) return parsed.error.issues[0]?.message ?? 'Invalid wait options.';
  const { condition, wait_after, timeout_ms, preserve_focus } = parsed.data;
  const action = String(input.action);
  if (preserve_focus != null && !(action === 'set_value' || action === 'invoke' || (action === 'click' && input.element_index != null)))
    return 'preserve_focus requires a semantic action.';
  if ((action === 'wait_for') !== Boolean(condition)) return 'condition is required exclusively for wait_for.';
  if (wait_after && !['click','invoke','set_value','type','clipboard','key','scroll','drag','window'].includes(action))
    return 'wait_after requires a window or input action.';
  if (!condition && !wait_after) return timeout_ms == null ? undefined : 'timeout_ms requires a wait.';
  if (input.observe_after === false || input.settle_ms != null || input.display_id != null)
    return 'Waits require a fresh window observation and cannot be combined with settle_ms or display_id.';
  const check = condition ?? wait_after!;
  if (check.kind === 'visual_stable' && (check.stable_ms ?? 600) >= (timeout_ms ?? 5000))
    return 'stable_ms must be less than timeout_ms.';
}

// WinEvents only schedule an earlier probe. They never establish success or
// grant a new target. Coalesce bursts and retain one pulse during a probe.
export class WaitPulse {
  #pending = false;
  #wake?: () => void;
  notify() { this.#pending = true; this.#wake?.(); }
  async next(ms: number, signal: AbortSignal) {
    signal.throwIfAborted();
    if (!this.#pending) {
      const wake = new AbortController();
      this.#wake = () => wake.abort();
      try { await delay(ms, undefined, { signal: AbortSignal.any([signal, wake.signal]) }); }
      catch (error) { if (!wake.signal.aborted) throw error; }
      finally { this.#wake = undefined; }
    }
    signal.throwIfAborted();
    this.#pending = false;
  }
}

type WaitTarget = { hwnd: number; processId?: number; bounds: ProgressBounds; visualFingerprint?: string; visualVerified?: boolean };
export function checkWaitTarget(target: WaitTarget, condition: WaitCondition): asserts target is WaitTarget & { processId: number } {
  if (!target.processId) throw new ComputerUseFailure('window_changed', 'Wait requires an observed window process.');
  if (condition.kind !== 'visual_changed' && condition.kind !== 'visual_stable') return;
  const r = condition.region;
  if (r && (r.x + r.width > target.bounds.width || r.y + r.height > target.bounds.height))
    throw new ComputerUseFailure('invalid_action', 'Wait region must be inside the observed window.');
  // Very small regions cannot supply the minimum changed sample count.
  if (r && (r.width * 128 / target.bounds.width < 4 || r.height * 128 / target.bounds.height < 4))
    throw new ComputerUseFailure('invalid_action', 'Wait region is too small to verify visual progress.');
  if (!target.visualVerified || !target.visualFingerprint || Buffer.from(target.visualFingerprint, 'base64').length !== 128 * 128)
    throw new ComputerUseFailure('observation_required', 'Visual waits require a verified window capture.');
}

export function waitMatcher(target: WaitTarget, condition: WaitCondition) {
  let baseline = target.visualFingerprint!;
  let stableSince: number | undefined;
  return (probe: Record<string, unknown>, now: number): boolean => {
    if (probe.closed === true) return condition.kind === 'window_closed';
    if (probe.hwnd !== target.hwnd || probe.pid !== target.processId)
      throw new ComputerUseFailure('window_changed', 'Wait target changed. Observe again.');
    if (condition.kind === 'window_closed') return false;
    if (condition.kind === 'window' || condition.kind === 'owned_popup')
      return Number.isSafeInteger(probe.matched_hwnd) && Number(probe.matched_hwnd) > 0;
    if (condition.kind === 'element') {
      if (probe.available !== true || probe.incomplete !== false) return false;
      if (condition.present === false) return probe.count === 0;
      if (probe.count !== 1 || probe.visible !== true) return false;
      return (condition.enabled == null || probe.enabled === condition.enabled) &&
        (condition.value == null || probe.value === condition.value) &&
        (condition.state == null || probe.state === condition.state);
    }
    const fingerprint = probe.fingerprint;
    if (probe.verified !== true || typeof fingerprint !== 'string' || !fingerprint || fingerprint.length !== baseline.length || Buffer.from(fingerprint, 'base64').length !== 128 * 128 ||
        probe.width !== target.bounds.width || probe.height !== target.bounds.height) {
      stableSince = undefined;
      return false;
    }
    const changed = hasVisualProgress(baseline, fingerprint, target.bounds, condition.region, true);
    if (condition.kind === 'visual_changed') return changed;
    if (changed || stableSince == null) { baseline = fingerprint; stableSince = now; }
    return now - stableSince >= (condition.stable_ms ?? 600);
  };
}
