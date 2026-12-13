import { z } from 'zod';
import type { EventReceipt, EventWindow, FriendsWorkEvent } from '@cardbush/bush-protocol';
import type { FriendsState } from './assistantEventStore.js';
import { nextEventOccurrence } from './eventRecurrence.js';

const instant = z.string().datetime({ offset: true }).nullable().optional();
export const eventTimingFields = {
  targetAt: instant.describe('Assistant clock events only. Absolute time of the subject (e.g. kickoff), independent of the reminder time. For recurrence, supply the target for the next occurrence; the offset repeats. Null clears it.'),
  expiresAt: instant.describe('Assistant clock events only. Exclusive deadline after which this occurrence must not start or notify. Set it for time-sensitive actions. For recurrence use the next occurrence’s deadline; the offset repeats. Omit for catch-up, null to clear.'),
};
export type TimingEdit = { targetAt?: string | null; expiresAt?: string | null };
export const hasTimingEdit = (input: TimingEdit) => input.targetAt !== undefined || input.expiresAt !== undefined;
export const expired = (receipt: Pick<EventWindow, 'expiresAt'>, now: number) =>
  receipt.expiresAt !== undefined && now >= Date.parse(receipt.expiresAt);

export function occurrenceWindow(event: FriendsWorkEvent, scheduledAt: string): EventWindow {
  const base = event.timeWindow;
  if (!base) return { scheduledAt };
  const delta = event.recurrence ? Date.parse(scheduledAt) - Date.parse(base.scheduledAt) : 0;
  const shift = (at: string) => new Date(Date.parse(at) + delta).toISOString();
  return { scheduledAt, ...(base.targetAt && { targetAt: shift(base.targetAt) }),
    ...(base.expiresAt && { expiresAt: shift(base.expiresAt) }) };
}

export function configureEventWindow(state: FriendsState, event: FriendsWorkEvent, input: TimingEdit, now: number) {
  if (event.trigger) {
    if (input.targetAt || input.expiresAt) throw Error('Time bounds require at or recurrence.');
    delete event.timeWindow;
    return;
  }
  if (!event.timeWindow && !hasTimingEdit(input)) return;
  const queued = state.signals.find(s => s.eventId === event.id && s.kind === 'clock');
  const at = state.detections.find(d => d.eventId === event.id)?.at ?? queued?.timing?.scheduledAt ??
    (event.recurrence && nextEventOccurrence(event.recurrence, now - 1));
  if (!at) throw Error('Time bounds require a scheduled occurrence.');
  const window = occurrenceWindow(event, at);
  for (const key of ['targetAt', 'expiresAt'] as const) {
    const value = input[key];
    if (value === null) delete window[key];
    else if (value !== undefined) window[key] = new Date(value).toISOString();
  }
  if (expired(window, Date.parse(at))) throw Error('expiresAt must be later than the scheduled time.');
  if (window.targetAt || window.expiresAt) event.timeWindow = window;
  else delete event.timeWindow;
  if (queued?.timing) queued.timing = { ...occurrenceWindow(event, queued.timing.scheduledAt), triggeredAt: queued.timing.triggeredAt };
}

// The journal retains delivered messages. Bound the event's compact audit trail
// independently of subscription lifetime and keep the same ID through retries.
export function recordReceipt(event: FriendsWorkEvent, receipt: EventReceipt) {
  const history = event.receipts ??= [];
  const index = history.findIndex(item => item.turnId === receipt.turnId);
  if (index >= 0) history[index] = receipt;
  else {
    history.push(receipt);
    if (history.length > 20) history.shift();
  }
}
