import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/client';
import { z } from 'zod';

// SEP-3415. Keep the wire adapter here while the pinned SDK lacks ext/events.
// Requests use the existing negotiated transport, authentication and capability envelope.
export const EVENTS = 'io.modelcontextprotocol/events';
const subscription = 'io.modelcontextprotocol/subscriptionId';
const schema = z.record(z.string(), z.unknown());
const descriptor = z.object({
  name: z.string().min(1).max(256), description: z.string().max(8192).optional(),
  delivery: z.array(z.enum(['poll', 'push', 'webhook'])).min(1), inputSchema: schema, payloadSchema: schema,
});
export type EventType = z.infer<typeof descriptor>;
const cursor = z.string().max(8192).nullable();
const page = z.object({
  events: z.array(descriptor).max(256), nextCursor: z.string().min(1).optional(),
});
export const occurrence = z.object({
  eventId: z.string().min(1).max(160).refine(id => id === id.trim()), timestamp: z.iso.datetime({ offset: true }),
  name: z.string().min(1).max(256), data: schema, cursor: cursor.optional(),
});
export const active = z.object({ cursor, truncated: z.boolean(), heartbeatMs: z.int().positive() });
export const heartbeat = z.object({ cursor });
export const batch = z.object({
  events: z.array(z.unknown()).max(128), cursor,
  truncated: z.boolean(), hasMore: z.boolean(), nextPollMs: z.int().nonnegative(),
});

type Stream = {
  receive(method: string, params: unknown): void;
  end(error?: unknown): void;
};

export class EventsClient extends Client {
  readonly #streams = new Map<string, Stream>();
  eventTypes: readonly EventType[] = [];

  get supportsEvents() {
    const advertised = this.getServerCapabilities()?.extensions?.[EVENTS];
    return this.getProtocolEra() === 'modern' && Boolean(advertised && typeof advertised === 'object' && !Array.isArray(advertised));
  }

  async discoverEvents(signal: AbortSignal) {
    const events = new Map<string, EventType>();
    const cursors = new Set<string>();
    let next: string | undefined;
    do {
      const result = await this.request({ method: 'events/list', params: next ? { cursor: next } : {} }, page, { signal });
      for (const event of result.events) {
        if (events.has(event.name) || events.size >= 256) throw Error('invalid_events_catalog');
        events.set(event.name, event);
      }
      next = result.nextCursor;
      if (next && (cursors.has(next) || cursors.size >= 32)) throw Error('invalid_events_cursor');
      if (next) cursors.add(next);
    } while (next);
    signal.throwIfAborted();
    this.eventTypes = [...events.values()].filter(e => e.delivery.includes('push') || e.delivery.includes('poll'));
  }

  // Like SDK listen(), a stream has its own id, ACK and lifetime, independent of tools/call.
  openEvents(params: Record<string, unknown>, stream: Stream, stdio: boolean) {
    const transport = this.transport;
    if (!transport || !this.supportsEvents) throw Error('events_unavailable');
    const id = 'events:' + randomUUID();
    const controller = new AbortController();
    this.#streams.set(id, stream);
    const close = () => {
      if (!this.#streams.delete(id)) return;
      controller.abort();
      if (stdio) void this.notification({ method: 'notifications/cancelled', params: { requestId: id } }).catch(() => {});
    };
    try {
      void transport.send({ jsonrpc: '2.0', id, method: 'events/stream',
        params: { ...params, _meta: { ...this._outboundMetaEnvelope() } } },
        { requestSignal: controller.signal, onRequestStreamEnd: () => stream.end() }).catch(stream.end);
    } catch (error) { close(); throw error; }
    return close;
  }

  protected override _onnotification(...args: Parameters<Client['_onnotification']>) {
    const [message] = args;
    if (!message.method.startsWith('notifications/events/')) return super._onnotification(...args);
    const id = message.params?._meta?.[subscription];
    if (typeof id === 'string') this.#streams.get(id)?.receive(message.method, message.params);
  }

  protected override _onresponse(response: Parameters<Client['_onresponse']>[0]) {
    const stream = typeof response.id === 'string' && this.#streams.get(response.id);
    if (!stream) return super._onresponse(response);
    stream.end('error' in response ? response.error : undefined);
  }
}
