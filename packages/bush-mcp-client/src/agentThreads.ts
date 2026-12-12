import { createHash } from 'node:crypto';
import type { Client, Tool } from '@modelcontextprotocol/client';
import { MCP_THREAD_SERVICE, mcpThreadAckSchema, mcpThreadDescriptorSchema, mcpThreadEventSchema,
  type McpServerSnapshot } from '@cardbush/bush-protocol';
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

export function connectThreadService(host: ThreadHost, config: McpServerSnapshot, client: Client, tools: CatalogTool[],
  report: (code: string) => void, onFailure: (error?: unknown) => void, subscriptions: () => McpResourceSubscriptions) {
  const receivers = tools.filter(isThreadReceiver);
  if (!receivers.length) return;
  const receiver = receivers[0].remote;
  const parsed = mcpThreadDescriptorSchema.safeParse(receiver._meta?.[MCP_THREAD_SERVICE]);
  if (receivers.length !== 1 || !parsed.success || !client.getServerCapabilities()?.resources?.subscribe ||
      config.attachmentReaders || config.fileOperations || config.transport.kind !== 'stdio' && config.transport.auth === 'openai') {
    report('thread_service_invalid');
    return;
  }
  const { serviceId, inbox, actions } = parsed.data;
  const allowed = tools.filter(tool => !isThreadReceiver(tool) && actions.includes(tool.remote.name) && tool.policy.visibleToChild);
  if (allowed.length !== actions.length) { report('thread_actions_unavailable'); return; }
  // A replacement endpoint, launch configuration or action schema needs fresh approval.
  const fingerprint = createHash('sha256').update(JSON.stringify([config, receiver, allowed])).digest('hex');
  return host.attachMcpThreadService({
    serviceId, server: config.id, fingerprint, pluginId: config.pluginId,
    activationHash: mcpSubscriptionFingerprint(config), actions: allowed.map(tool => tool.runtimeName),
    listen: (onEvent, signal) => watchInbox(subscriptions(), inbox, onEvent, signal, report),
    async deliver(result, signal) {
      const reply = await client.callTool({ name: receiver.name, arguments: result },
        { signal, toolDefinition: receiver, timeout: config.toolTimeoutMs ?? 60_000 }).catch(error => {
          if (!signal.aborted) onFailure(error);
          throw new ReceiptFailure('thread_receipt_unavailable');
        });
      const ack = mcpThreadAckSchema.safeParse(reply.structuredContent);
      if (reply.isError || !ack.success || ack.data.threadId !== result.threadId || ack.data.eventId !== result.eventId)
        throw new ReceiptFailure('thread_receipt_mismatch');
    },
  });
}
