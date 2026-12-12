import type { Client } from '@modelcontextprotocol/client';

type Snapshot = Awaited<ReturnType<Client['readResource']>>;
type Listener = (snapshot: Snapshot) => void;
type Channel = { controller: AbortController; listeners: Set<Listener>; refresh(): void; snapshot?: Snapshot };

/** One notification handler per SDK connection. A notification invalidates data, never authorizes a turn. */
export class McpResourceSubscriptions {
  readonly #channels = new Map<string, Channel>();

  constructor(private readonly client: Client, private readonly report: (code: string) => void,
    private readonly onFailure: (error?: unknown) => void) {
    client.setNotificationHandler('notifications/resources/updated', notification => {
      this.#channels.get(notification.params.uri)?.refresh();
    });
  }

  watch(uri: string, listener: Listener, signal: AbortSignal) {
    signal.throwIfAborted();
    const existing = this.#channels.get(uri);
    const channel = existing ?? this.#open(uri);
    channel.listeners.add(listener);
    signal.addEventListener('abort', () => {
      channel.listeners.delete(listener);
      if (channel.listeners.size || this.#channels.get(uri) !== channel) return;
      this.#channels.delete(uri);
      channel.controller.abort();
    }, { once: true });
    if (channel.snapshot) this.#dispatch(listener, channel.snapshot);
  }

  close() {
    const channels = [...this.#channels.values()];
    this.#channels.clear();
    for (const channel of channels) channel.controller.abort();
  }

  #dispatch(listener: Listener, snapshot: Snapshot) {
    try { listener(snapshot); }
    catch { this.report('mcp_resource_consumer_failed'); }
  }

  #open(uri: string) {
    const controller = new AbortController();
    const { signal } = controller;
    let reading = false, dirty = false, ready = false;
    const refresh = async () => {
      dirty = true;
      if (reading || !ready || signal.aborted) return;
      reading = true;
      try {
        while (dirty && !signal.aborted) {
          dirty = false;
          const snapshot = await this.client.readResource({ uri }, { signal });
          if (signal.aborted) return;
          channel.snapshot = snapshot;
          for (const listener of channel.listeners) this.#dispatch(listener, snapshot);
        }
      } catch (error) {
        if (!signal.aborted) { this.report('mcp_resource_read_failed'); this.onFailure(error); }
      } finally { reading = false; }
    };
    const channel: Channel = { controller, listeners: new Set(), refresh };
    this.#channels.set(uri, channel);
    // Subscribe before reading, including on reconnect. A change during the read schedules one more read.
    void this.#subscribe(uri, signal).then(() => {
      ready = true;
      return refresh();
    }).catch(error => {
      if (!signal.aborted) { this.report('mcp_resource_subscription_failed'); this.onFailure(error); }
    });
    return channel;
  }

  async #subscribe(uri: string, signal: AbortSignal) {
    if (this.client.getProtocolEra() === 'modern') {
      const subscription = await this.client.listen({ resourceSubscriptions: [uri] }, { signal });
      if (signal.aborted || !subscription.honoredFilter.resourceSubscriptions?.includes(uri)) {
        await subscription.close();
        throw Error('mcp_resource_subscription_refused');
      }
      const closed = () => { if (!signal.aborted) this.onFailure(); };
      void subscription.closed.then(closed, closed);
    } else {
      await this.client.subscribeResource({ uri }, { signal });
      const unsubscribe = () => {
        if (!this.#channels.has(uri)) void this.client.unsubscribeResource({ uri }).catch(() => {});
      };
      if (signal.aborted) return unsubscribe();
      signal.addEventListener('abort', unsubscribe, { once: true });
    }
  }
}
