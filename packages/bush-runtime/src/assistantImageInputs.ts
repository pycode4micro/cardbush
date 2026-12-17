import type { ConversationEntry, ModelMessage } from '@cardbush/bush-protocol';
import type { AssistantModelHistory } from './assistantModelHistory.js';
import { assistantInputResourceError } from './assistantModelFailure.js';
import { ModelImageInputError } from './modelImageStore.js';
import { isResourceAdmissionError } from './processResourceGuard.js';

type UserMessage = Extract<ModelMessage, { role: 'user' }>;
type Observation = { entryId: string; message: UserMessage };

export function assistantImageFields(entry: ConversationEntry) {
  const images = entry.attachments?.flatMap(file => file.type === 'image' && file.path && !file.path.startsWith('ssh://')
    ? [{ url: file.path }] : []).slice(0, 4);
  return images?.length ? { images } : {};
}

/** Only the journal's own attachment receipt can authorize a deferred observation.
 * A retry of an already pinned entry must never reopen its retained original. */
export function deferredAssistantImages(history: AssistantModelHistory, entries: ConversationEntry[]) {
  const observations: Observation[] = [];
  for (const entry of entries) {
    if (!entry.attachments?.length) continue;
    const images = history.inputImages(entry.id, true);
    if (!images?.length) continue;
    const sources = assistantImageFields(entry).images;
    if (sources?.length !== images.length || !images.every((image, i) => image.url === sources[i]!.url)) continue;
    observations.push({ entryId: entry.id, message: {
      role: 'user', name: 'attachment_images', visibility: 'internal',
      content: JSON.stringify({ origin_message_id: entry.id }), images,
    } });
  }
  return observations;
}

export async function prepareAssistantImages(messages: ModelMessage[],
  snapshot: (source: string, signal: AbortSignal) => Promise<string>, signal: AbortSignal,
  onFailure: (code: string) => void) {
  try {
    for (const message of messages) {
      if (message.role !== 'user' || !message.images?.length) continue;
      // A refusal must not leave other sandbox reads in flight.
      for (const image of message.images) {
        signal.throwIfAborted();
        image.url = await snapshot(image.url, signal);
      }
    }
    signal.throwIfAborted();
  } catch (error) {
    signal.throwIfAborted();
    onFailure(error instanceof ModelImageInputError || isResourceAdmissionError(error)
      ? (error as { code: string }).code : 'image_input_unavailable');
    throw assistantInputResourceError(error) ?? error;
  }
}
