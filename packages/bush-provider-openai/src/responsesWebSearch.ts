import type { ModelEvent, WebCitation } from '@cardbush/bush-protocol';
import type { ResponseStreamEvent } from 'openai/resources/responses/responses';
import type { ResponseOutputIndex } from './responsesOutputIndex.js';

export const WEB_SEARCH_CAPABILITY = 'web_search';

type Activity = Pick<Extract<ModelEvent, { kind: 'hosted_tool' }>, 'kind' | 'name' | 'index' | 'status'>;

/** The provider owns the call and result. Never synthesize a local ToolCall. */
export class HostedWebSearch {
  readonly #calls = new Map<number, Activity['status']>();
  constructor(private readonly output: ResponseOutputIndex) {}

  observe(event: ResponseStreamEvent, append: (activity: Activity) => void) {
    const observe = (index: number, id: string, state: string) => {
      this.output.observe(index, id, 'web_search_call');
      const previous = this.#calls.get(index);
      const status = state === 'completed' || state === 'failed' ? state : 'running';
      if (previous === status || previous === 'completed' || previous === 'failed') return;
      this.#calls.set(index, status);
      append({ kind: 'hosted_tool', name: 'web_search', index, status });
    };
    switch (event.type) {
      case 'response.web_search_call.in_progress':
      case 'response.web_search_call.searching':
      case 'response.web_search_call.completed':
        observe(event.output_index, event.item_id, event.type === 'response.web_search_call.completed' ? 'completed' : 'running');
        break;
      case 'response.output_item.added':
      case 'response.output_item.done':
        if (event.item.type === 'web_search_call') observe(event.output_index, event.item.id, event.item.status);
        break;
      case 'response.completed':
      case 'response.incomplete':
        for (const [position, item] of event.response.output.entries()) {
          if (item.type === 'web_search_call') observe(this.output.index(item.id) ?? position, item.id, item.status);
        }
        break;
    }
  }
}

/** Normalize only provider URL annotations, never URLs guessed from the prose. */
export function webCitation(value: unknown): WebCitation | undefined {
  if (!value || typeof value !== 'object') return;
  const { type, start_index: start, end_index: end, url } = value as Record<string, unknown>;
  if (type !== 'url_citation' || typeof start !== 'number' || typeof end !== 'number' ||
      !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start ||
      typeof url !== 'string' || url.length > 8192) return;
  const parsed = URL.parse(url);
  if (parsed && (parsed.protocol === 'https:' || parsed.protocol === 'http:') && !parsed.username && !parsed.password)
    return { start, end, url };
}
