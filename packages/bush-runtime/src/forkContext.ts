import { createHash } from 'node:crypto';
import type { ModelMessage } from '@cardbush/bush-protocol';

interface ForkCut {
  previous?: ForkCut;
  message: ModelMessage;
  length: number;
  next: Map<string, WeakRef<ForkCut>>;
}

function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

/** A cut retains only its immutable path and the messages added to it. */
export class ForkContextPool {
  readonly #roots = new Map<string, WeakRef<ForkCut>>();
  readonly #materialized = new WeakMap<ModelMessage[], ForkCut>();
  readonly #expired = new FinalizationRegistry<{ siblings: Map<string, WeakRef<ForkCut>>; key: string; reference: WeakRef<ForkCut> }>(
    ({ siblings, key, reference }) => { if (siblings.get(key) === reference) siblings.delete(key); },
  );

  capture(messages: readonly ModelMessage[]): ForkCut | undefined {
    let previous: ForkCut | undefined;
    for (const message of messages) {
      const siblings: Map<string, WeakRef<ForkCut>> = previous?.next ?? this.#roots;
      const key = createHash('sha256').update(JSON.stringify(message)).digest('hex');
      let cut = siblings.get(key)?.deref();
      if (!cut) {
        cut = { previous, message: freeze(structuredClone(message)), length: (previous?.length ?? 0) + 1, next: new Map() };
        const reference = new WeakRef(cut);
        siblings.set(key, reference);
        this.#expired.register(cut, { siblings, key, reference });
      }
      previous = cut;
    }
    return previous;
  }

  materialize(cut: ForkCut | undefined): ModelMessage[] {
    if (!cut) return [];
    const messages = new Array<ModelMessage>(cut.length);
    this.#materialized.set(messages, cut);
    for (let node: ForkCut | undefined = cut; node; node = node.previous) messages[node.length - 1] = node.message;
    return messages;
  }

  share(messages: readonly ModelMessage[]): ModelMessage[] {
    return this.materialize(this.capture(messages));
  }
}
