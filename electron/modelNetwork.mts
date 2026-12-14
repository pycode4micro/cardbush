import { AsyncLocalStorage } from 'node:async_hooks';
import type { ModelProvider } from '@cardbush/bush-runtime';
import { ModelBackoff } from './modelBackoff.mjs';
import { resolveModelRoute, type ModelRoute, type ModelTarget, type RouteResolver } from './modelRoute.mjs';

/** One coordinator per Runtime. Each dispatch pins its resolved transport, including
 * concurrent dispatches on the same immutable SDK client. No global fetch changes. */
export class ModelNetwork {
  readonly #gate = new ModelBackoff();
  readonly #dispatch = new AsyncLocalStorage<{ route: ModelRoute; count: number }>();
  constructor(private readonly resolve: RouteResolver) {}

  bind(target: ModelTarget, create: (fetch: typeof globalThis.fetch, dispatchCount: () => number) => ModelProvider): ModelProvider {
    const dispatch = this.#dispatch, gate = this.#gate;
    const resolve = (model: string, signal?: AbortSignal) => resolveModelRoute(this.resolve, target, model, signal);
    const provider = create((input, init) => {
      const active = dispatch.getStore();
      if (!active) throw new Error('Model transport is outside its dispatch scope.');
      active.count++;
      return active.route.fetch(input, init);
    }, () => dispatch.getStore()?.count ?? 0);
    return {
      estimateInputTokens: provider.estimateInputTokens?.bind(provider),
      countInputTokens: provider.countInputTokens && (async (request, options) => {
        const scope = await resolve(request.model, options?.signal);
        if (gate.blocked(scope)) return undefined;
        return dispatch.run({ route: scope.transport, count: 0 }, () => provider.countInputTokens!(request, options));
      }),
      async *stream(request, options) {
        const ticket = await gate.enter(active => resolve(request.model, active), options?.signal);
        const context = { route: ticket.scope.transport, count: 0 };
        try {
          const iterator = provider.stream(request, options)[Symbol.asyncIterator]();
          let receivedContent = false;
          try {
            for (;;) {
              const step = await dispatch.run(context, () => iterator.next());
              if (step.done) return;
              const event = step.value;
              if (event.requestId === request.requestId && !options?.signal?.aborted) {
                // A long generation must not hold all other tasks until the last token.
                // Headers alone do not establish a usable stream.
                if (!receivedContent && ((event.kind === 'text_delta' || event.kind === 'reasoning_delta') && event.delta ||
                  event.kind === 'tool_call_delta' && (event.nameDelta || event.argumentsDelta))) {
                  receivedContent = true;
                  ticket.progress();
                }
                if (event.kind === 'response_failed') ticket.finish(event);
                if (event.kind === 'response_completed') ticket.finish('success');
              }
              yield event;
            }
          } finally { await dispatch.run(context, () => iterator.return?.()); }
        } finally { ticket.finish(); }
      },
    };
  }

  close() { this.#gate.close(); }
}
