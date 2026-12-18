import { setTimeout as delay } from 'node:timers/promises';
import { fromJsonSchema } from '@modelcontextprotocol/client';
import type { McpThreadEndpoint } from '@cardbush/bush-runtime';
import { active, batch, heartbeat, occurrence, type EventsClient, type EventType } from './eventsClient.js';

type Route = Parameters<McpThreadEndpoint['listen']>[2][number];
type Dispatch = Parameters<McpThreadEndpoint['listen']>[0];
type Report = (code: string) => void;

function validator(schema: Record<string, unknown>) {
  const compiled = fromJsonSchema(schema)['~standard'];
  return async (value: Record<string, unknown>) => {
    if ((await compiled.validate(value)).issues) throw Error('invalid_event_data');
  };
}

export function eventSource(client: EventsClient, type: EventType, stdio: boolean, report: Report): Pick<McpThreadEndpoint, 'event' | 'listen'> {
  const validate = validator(type.inputSchema), payload = validator(type.payloadSchema);
  const { name, description, inputSchema } = type;
  async function run(route: Route, dispatch: Dispatch, signal: AbortSignal) {
    const args = route.arguments ?? {};
    await validate(args);
    let cursor = route.cursor;
    const gap = () => { route.gap?.(); report('mcp_events_gap'); };
    const checkpoint = (position: string | null) => {
      signal.throwIfAborted();
      if (position === null) {
        gap();
        return;
      }
      if (position !== cursor) route.checkpoint(position);
      cursor = position;
    };
    const deliver = async (raw: unknown) => {
      const result = occurrence.safeParse(raw);
      if (!result.success || result.data.name !== name) return report('invalid_mcp_event');
      const { timestamp, data, eventId, cursor: position } = result.data;
      const text = JSON.stringify({ name, timestamp, eventId, data });
      if (text.length > 16_000) return report('invalid_mcp_event');
      try { await payload(data); } catch { return report('invalid_mcp_event'); }
      // Only a declared payload predicate is meaningful here. Subscription arguments
      // belong to the remote API and need not share names or values with the payload.
      if (route.match && !Object.entries(route.match).every(([field, value]) =>
          Object.hasOwn(data, field) && data[field] === value)) {
        if (position !== undefined && type.delivery.includes('push')) checkpoint(position);
        return;
      }
      signal.throwIfAborted();
      // The grant selects the destination. Never use a thread or task id from external data.
      try { await dispatch({ threadId: route.threadId, eventId, text }); }
      catch (error) {
        const conflict = error as { code?: string; awaitingAck?: boolean };
        // A conflicting duplicate of a settled event can be skipped. Never advance
        // past an outstanding receipt, even via a later heartbeat or poll cursor.
        if (conflict?.code !== 'thread_message_conflict' || conflict.awaitingAck !== false) throw error;
        report('thread_message_conflict');
      }
      if (position !== undefined && type.delivery.includes('push')) checkpoint(position);
    };
    let backoff = 500;
    while (!signal.aborted) {
      const params = { name, arguments: args, cursor };
      try {
        if (type.delivery.includes('push')) {
          const ended = await listen(client, params, stdio, signal, deliver, checkpoint, report, gap);
          if (ended === 'terminated') return route.stopped?.('mcp_events_terminated');
        } else {
          const result = await client.request({ method: 'events/poll', params: { ...params, maxEvents: 128 } }, batch, { signal });
          if (result.truncated) gap();
          for (const event of result.events) await deliver(event);
          const progress = result.cursor !== cursor && result.events.length > 0;
          checkpoint(result.cursor);
          backoff = 500;
          const interval = Math.min(2_147_483_647, Math.max(1000, result.nextPollMs));
          await delay(result.hasMore && progress ? 0 : interval, undefined, { signal });
          continue;
        }
      } catch (error) {
        if (signal.aborted) return;
        const code = (error as { code?: unknown })?.code;
        if (code === 'event_target_changed') { report(code); return; }
        if (code === 'thread_message_conflict') { report(code); return route.stopped?.(code); }
        report('mcp_events_delivery_failed');
        if (typeof code === 'number' || code === 'CLIENT_HTTP_FORBIDDEN' || code === 'CLIENT_HTTP_AUTHENTICATION')
          return route.stopped?.('mcp_events_subscription_failed');
      }
      // A broken subscription must not tear down other seats, resource watches or in-flight actions.
      await delay(backoff, undefined, { signal });
      backoff = Math.min(backoff * 2, 30_000);
    }
  }
  const listenRoutes: McpThreadEndpoint['listen'] = (dispatch, signal, routes) => {
    for (const route of routes) void run(route, dispatch, signal).catch(() => {
      if (!signal.aborted) {
        report('mcp_events_subscription_failed');
        route.stopped?.('mcp_events_subscription_failed');
      }
    });
  };
  return { event: { name, description, inputSchema, payloadSchema: type.payloadSchema, validate }, listen: listenRoutes };
}

// Serialize checkpoints behind delivery (including final ACK). A heartbeat must never skip pending work.
async function listen(client: EventsClient, params: Record<string, unknown>, stdio: boolean, signal: AbortSignal,
  deliver: (event: unknown) => Promise<void>, checkpoint: (cursor: string | null) => void, report: Report, gap: () => void) {
  signal.throwIfAborted();
  type Reason = 'closed' | 'terminated';
  let resolve!: (reason: Reason) => void, reject!: (error: unknown) => void;
  const done = new Promise<Reason>((ok, fail) => { resolve = ok; reject = fail; });
  let timeout = 15_000, ready = false, closed = false, queued = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let tail = Promise.resolve();
  const end = (error?: unknown) => {
    if (closed) return;
    closed = true;
    if (error) reject(error);
    else resolve('closed');
  };
  const abort = () => end(signal.reason);
  const reset = () => {
    clearTimeout(timer);
    timer = setTimeout(() => end(Error('events_stream_timeout')), timeout);
    timer.unref();
  };
  const receive = (method: string, value: unknown) => {
    if (closed || signal.aborted) return;
    // Stop accepting frames synchronously. A final JSON-RPC result can arrive in the same batch.
    if (method === 'notifications/events/terminated') {
      closed = true;
      report('mcp_events_terminated');
      resolve('terminated');
      return;
    }
    if (++queued > 128) return end(Error('events_stream_overflow'));
    reset();
    tail = tail.then(async () => {
      signal.throwIfAborted();
      if (method === 'notifications/events/active') {
        const ack = active.parse(value);
        if (ack.truncated) gap();
        ready = true;
        timeout = Math.max(1000, Math.min(2_147_483_647, 3 * ack.heartbeatMs));
        reset();
        checkpoint(ack.cursor);
      } else if (!ready) throw Error('events_stream_not_active');
      else if (method === 'notifications/events/heartbeat') checkpoint(heartbeat.parse(value).cursor);
      else if (method === 'notifications/events/event') await deliver(value);
      else if (method === 'notifications/events/error') report('mcp_events_upstream_error');
      queued--;
    });
    void tail.catch(end);
  };
  const close = client.openEvents(params, { receive, end }, stdio);
  if (signal.aborted) abort();
  else signal.addEventListener('abort', abort, { once: true });
  reset();
  try { return await done; }
  finally {
    close();
    signal.removeEventListener('abort', abort);
    await tail.catch(() => {});
    clearTimeout(timer);
  }
}
