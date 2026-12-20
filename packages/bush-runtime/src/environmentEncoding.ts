import type { ModelMessage } from '@cardbush/bush-protocol';

/** The current, projected history is the only baseline. A checkpoint may have
 * removed an observation even when its original journal entry still exists. */
export function* internalObservations(history: readonly ModelMessage[]) {
  for (let index = history.length - 1; index >= 0; index--) {
    const message = history[index]!;
    if (message.role === 'user' && message.visibility === 'internal') yield message;
  }
}

/** Stable serialization for model-visible environment facts and their fingerprints. */
export const canonical = (value: unknown): string => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
  ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item);
