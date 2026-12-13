import type { WebCitation } from '@cardbush/bush-protocol';
import { webCitation } from './responsesWebSearch.js';
import { ResponseOutputIndex } from './responsesOutputIndex.js';

type TextKind = 'text' | 'refusal' | 'reasoning' | 'summary';
type Delta = { kind: 'text_delta' | 'reasoning_delta'; delta: string };
type Item = { type: string; id?: string; content?: unknown; summary?: unknown };
const rawToolCallOpening = '<｜｜DSML｜｜ calls>';

export class ResponseTextError extends Error {
  constructor(readonly code = 'provider_text_changed', message = 'The provider changed text that had already been streamed.') {
    super(message);
  }
}

/** Final text is another observation of the same content part, not a new message. */
export class ResponseText {
  readonly #active = new Map<'text' | 'reasoning', number>();
  readonly #parts = new Map<string, { text: string; done: boolean }>();
  #hasReasoning = false;
  readonly #annotations = new Map<string, Map<number, WebCitation>>();
  readonly #offsets = new Map<string, number>();
  #textLength = 0;

  annotation(index: number, part: number, ordinal: number, value: unknown) {
    const citation = webCitation(value);
    if (!citation) return;
    const key = JSON.stringify(['text', index, part]);
    const entries = this.#annotations.get(key) ?? new Map<number, WebCitation>();
    entries.set(ordinal, citation);
    this.#annotations.set(key, entries);
  }

  citations(): WebCitation[] {
    const result: WebCitation[] = [];
    for (const [key, annotations] of this.#annotations) {
      const offset = this.#offsets.get(key), part = this.#parts.get(key);
      if (offset === undefined || !part) continue;
      for (const { start, end, url } of annotations.values()) {
        if (end <= part.text.length) result.push({ start: offset + start, end: offset + end, url });
      }
    }
    return result;
  }
  #leadingText: string | undefined = '';
  constructor(readonly outputIndex: ResponseOutputIndex) {}

  get hasReasoning() { return this.#hasReasoning; }

  #part(kind: TextKind, index: number, part: number, text: string, done: boolean, append: (event: Delta) => void): void {
    const key = JSON.stringify([kind, index, part]);
    const previous = this.#parts.get(key) ?? { text: '', done: false };
    if ((done && (!text.startsWith(previous.text) || (previous.done && text !== previous.text))) || (!done && previous.done && text)) {
      throw new ResponseTextError();
    }
    const delta = done ? text.slice(previous.text.length) : text;
    if (kind === 'text' || kind === 'refusal') {
      if (!this.#parts.has(key)) this.#offsets.set(key, this.#textLength);
      else if (delta && this.#offsets.get(key)! + previous.text.length !== this.#textLength) this.#offsets.delete(key);
      this.#textLength += delta.length;
    }
    this.#parts.set(key, { text: done ? text : previous.text + text, done });
    if (kind === 'text' && this.#leadingText !== undefined) {
      const buffered = this.#leadingText + delta;
      const leading = buffered.trimStart();
      // A compatible endpoint may emit its raw tool protocol as message text.
      // Hold only the opening prefix across chunks and never execute it as a call.
      if (leading.startsWith(rawToolCallOpening)) {
        throw new ResponseTextError('provider_tool_markup_as_text', 'The provider returned tool protocol markup as reply text.');
      }
      if (!done && rawToolCallOpening.startsWith(leading)) {
        this.#leadingText = buffered;
        return;
      }
      this.#leadingText = undefined;
      if (buffered) append({ kind: 'text_delta', delta: buffered });
    } else if (delta) {
      const reasoning = kind === 'reasoning' || kind === 'summary';
      if (reasoning) this.#hasReasoning = true;
      append({ kind: reasoning ? 'reasoning_delta' : 'text_delta', delta });
    }
  }

  event(event: { type: string; output_index?: number; item_id?: string; content_index?: number; summary_index?: number; delta?: string; text?: string; refusal?: string },
    append: (event: Delta) => void): void {
    const kind: TextKind = event.type.includes('refusal') ? 'refusal' : event.type.includes('reasoning_summary') ? 'summary'
      : event.type.includes('reasoning_text') ? 'reasoning' : 'text';
    const channel = kind === 'text' || kind === 'refusal' ? 'text' : 'reasoning';
    const index = event.output_index ?? this.outputIndex.index(event.item_id) ?? this.#active.get(channel) ?? 0;
    this.outputIndex.observe(index, event.item_id, channel === 'text' ? 'message' : 'reasoning');
    const done = event.type.endsWith('.done');
    const text = done ? event.text ?? event.refusal : event.delta;
    if (typeof text === 'string') this.#part(kind, index, event.content_index ?? event.summary_index ?? 0, text, done, append);
  }

  item(item: Item, index: number, completed: boolean, append: (event: Delta) => void, snapshot = false): void {
    if (snapshot) index = this.outputIndex.index(item.id) ?? index;
    this.outputIndex.observe(index, item.id, item.type);
    if (item.type === 'message') this.#active.set('text', index);
    if (item.type === 'reasoning') this.#active.set('reasoning', index);
    if (!completed) return;
    if (Array.isArray(item.content)) for (const [partIndex, part] of item.content.entries()) {
      if (part?.type === 'output_text' && typeof part.text === 'string') {
        this.#part('text', index, partIndex, part.text, true, append);
        if (Array.isArray(part.annotations)) for (const [ordinal, value] of part.annotations.entries())
          this.annotation(index, partIndex, ordinal, value);
      }
      if (part?.type === 'refusal' && typeof part.refusal === 'string') this.#part('refusal', index, partIndex, part.refusal, true, append);
      if (part?.type === 'reasoning_text' && typeof part.text === 'string') this.#part('reasoning', index, partIndex, part.text, true, append);
    }
    if (Array.isArray(item.summary)) for (const [partIndex, part] of item.summary.entries()) {
      if (part?.type === 'summary_text' && typeof part.text === 'string') this.#part('summary', index, partIndex, part.text, true, append);
    }
  }
}
