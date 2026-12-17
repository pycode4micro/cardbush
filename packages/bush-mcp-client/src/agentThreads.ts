import { EventsClient, type EventType } from './eventsClient.js';
import { eventSource } from './eventSubscriptions.js';
import { createHash } from 'node:crypto';
import type { Client, Tool } from '@modelcontextprotocol/client';
import { MCP_THREAD_SERVICE, mcpThreadAckSchema, mcpThreadDescriptorSchema, mcpThreadEventSchema,
  type McpServerSnapshot, type ModelRequest } from '@cardbush/bush-protocol';
import type { InMemoryRuntimeHost, McpThreadEndpoint } from '@cardbush/bush-runtime';
import type { McpResourceSubscriptions } from './resourceSubscriptions.js';

export type ThreadHost = Pick<InMemoryRuntimeHost, 'attachMcpThreadService'>;
type CatalogTool = { remote: Tool; runtimeName: string; policy: McpServerSnapshot['defaultToolPolicy'] };
export const isThreadReceiver = (tool: CatalogTool) => Object.hasOwn(tool.remote._meta ?? {}, MCP_THREAD_SERVICE);

class ReceiptFailure extends Error {}

function watchInbox(subscriptions: McpResourceSubscriptions, uri: string, onEvent: Parameters<McpThreadEndpoint['listen']>[0],
  signal: AbortSignal, report: (code: string) => void) {
  const pending = new Map<string, { text: string; seen: number }>();
  let revision = 0;
  async function dispatch(event: Parameters<typeof onEvent>[0], key: string) {
    const active = { text: event.text, seen: revision };
    pending.set(key, active);
    try {
      while (!signal.aborted) {
        const started = revision;
        try { await onEvent(event); return; }
        catch (error) {
          if (signal.aborted) return;
          report((error as { code?: string })?.code === 'thread_message_conflict' ? 'thread_message_conflict' : 'thread_event_failed');
          // Consume a newer matching snapshot that arrived while awaiting the ACK.
          // Only delivery can be retried. Runtime reuses the durable result for this event.
          if (!(error instanceof ReceiptFailure) || started === revision || active.seen !== revision) return;
        }
      }
    } finally { pending.delete(key); }
  }
  subscriptions.watch(uri, ({ contents }) => {
    revision++;
    const entry = contents[0];
    if (contents.length !== 1 || entry.uri !== uri || !('text' in entry) || entry.text.length > 1024 * 1024)
      return report('invalid_thread_inbox');
    let events: unknown;
    try { events = JSON.parse(entry.text); } catch { return report('invalid_thread_inbox'); }
    if (!Array.isArray(events) || events.length > 128) return report('invalid_thread_inbox');
    for (const value of events) {
      const parsed = mcpThreadEventSchema.safeParse(value);
      if (!parsed.success) { report('invalid_thread_event'); continue; }
      const event = parsed.data, key = JSON.stringify([event.threadId, event.eventId]);
      const active = pending.get(key);
      if (active) {
        if (active.text === event.text) active.seen = revision;
        else report('thread_message_conflict');
        continue;
      }
      void dispatch(event, key);
    }
  }, signal);
}

export const mcpSubscriptionFingerprint = (config: McpServerSnapshot) =>
  createHash('sha256').update(JSON.stringify(config)).digest('hex');

// Standard event sources do not need a CardBush receiver or a server-assigned service UUID.
function sourceId(server: string, event: string) {
  const hash = createHash('sha256').update(JSON.stringify([server, event])).digest('hex');
  return [hash.slice(0, 8), hash.slice(8, 12), '8' + hash.slice(13, 16), 'a' + hash.slice(17, 20), hash.slice(20, 32)].join('-');
}

function finalReceiver(client: Client, receiver: Tool, config: McpServerSnapshot,
  onFailure: (error?: unknown) => void): NonNullable<McpThreadEndpoint['deliver']> {
  return async (result, signal) => {
    const reply = await client.callTool({ name: receiver.name, arguments: result },
      { signal, toolDefinition: receiver, timeout: config.toolTimeoutMs ?? 60_000 }).catch(error => {
        if (!signal.aborted) onFailure(error);
        throw new ReceiptFailure('thread_receipt_unavailable');
      });
    const ack = mcpThreadAckSchema.safeParse(reply.structuredContent);
    if (reply.isError || !ack.success || ack.data.threadId !== result.threadId || ack.data.eventId !== result.eventId)
      throw new ReceiptFailure('thread_receipt_mismatch');
  };
}

export function connectThreadService(host: ThreadHost, config: McpServerSnapshot, client: Client, tools: CatalogTool[],
  report: (code: string) => void, onFailure: (error?: unknown) => void, subscriptions: () => McpResourceSubscriptions) {
  const receivers = tools.filter(isThreadReceiver);
  const events = client instanceof EventsClient ? client.eventTypes : [];
  if (!receivers.length && !events.length) return;
  if (config.attachmentReaders || config.fileOperations || config.transport.kind !== 'stdio' && config.transport.auth === 'openai')
    return report('thread_service_invalid');
  const connections: { handle: ReturnType<ThreadHost['attachMcpThreadService']>; tagged: boolean }[] = [];
  const base = { server: config.id, pluginId: config.pluginId, activationHash: mcpSubscriptionFingerprint(config) };
  const actions = tools.filter(tool => !isThreadReceiver(tool) && tool.policy.visibleToChild);
  const claimed = new Set<string>();
  const attach = (endpoint: McpThreadEndpoint) => {
    connections.push({ handle: host.attachMcpThreadService(endpoint), tagged: Boolean(endpoint.deliver) });
  };
  const addEvent = (type: EventType, allowed: CatalogTool[], serviceId: string, receiver?: Tool) => {
    if (!(client instanceof EventsClient)) return;
    const fingerprint = createHash('sha256').update(JSON.stringify([config, receiver, allowed, type])).digest('hex');
    attach({ ...base, serviceId, fingerprint, actions: allowed.map(tool => tool.runtimeName),
      ...eventSource(client, type, config.transport.kind === 'stdio', report),
      deliver: receiver && finalReceiver(client, receiver, config, onFailure) });
  };
  try {
    for (const { remote: receiver } of receivers) {
      const parsed = mcpThreadDescriptorSchema.safeParse(receiver._meta?.[MCP_THREAD_SERVICE]);
      if (!parsed.success) throw Error('thread_service_invalid');
      const { serviceId, inbox, event, actions: names } = parsed.data;
      const allowed = actions.filter(tool => names.includes(tool.remote.name));
      if (allowed.length !== names.length) throw Error('thread_actions_unavailable');
      if (event) {
        const type = events.find(item => item.name === event);
        if (!type || claimed.has(event)) throw Error('thread_service_invalid');
        claimed.add(event);
        addEvent(type, allowed, serviceId, receiver);
      } else {
        if (!inbox || !client.getServerCapabilities()?.resources?.subscribe || claimed.has(inbox)) throw Error('thread_service_invalid');
        claimed.add(inbox);
        // Preserve the exact resource grant fingerprint across upgrades.
        const fingerprint = createHash('sha256').update(JSON.stringify([config, receiver, allowed])).digest('hex');
        attach({ ...base, serviceId, fingerprint, actions: allowed.map(tool => tool.runtimeName),
          listen: (onEvent, signal) => watchInbox(subscriptions(), inbox, onEvent, signal, report),
          deliver: finalReceiver(client, receiver, config, onFailure) });
      }
    }
    for (const type of events) {
      if (!claimed.has(type.name)) addEvent(type, actions, sourceId(config.id, type.name));
    }
  } catch (error) {
    for (const { handle } of connections) handle.close();
    report(error instanceof Error && error.message === 'thread_actions_unavailable' ? error.message : 'thread_service_invalid');
    return;
  }
  return {
    close() { for (const { handle } of connections) handle.close(); },
    identity(request: ModelRequest, action: string) {
      const connection = connections.find(item => item.handle.owns(request.metadata.subagentTaskId));
      if (!connection) throw Error('thread_service_unavailable');
      const identity = connection.handle.identity(request, action);
      return connection.tagged ? identity : undefined;
    },
  };
}
