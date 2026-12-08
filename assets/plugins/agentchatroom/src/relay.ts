import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';

export const peerIdentity = z.object({ runtime_id: z.string().uuid(), agent_id: z.string().min(1).max(160) }).strict();
export type PeerIdentity = z.infer<typeof peerIdentity>;
export const peerKey = (peer: PeerIdentity) => JSON.stringify([peer.runtime_id, peer.agent_id]);
type Response = { ok: true; value: unknown } | { ok: false; code?: string; message: string };
type Request = { id: string; input: unknown };
const failure = (message: string, code = 'room_link_unavailable') => Object.assign(new Error(message), { code });
function pending<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

const linkId = z.object({ link_id: z.string().uuid() });
const packet = z.object({ id: z.string().uuid(), input: z.unknown() }).strict();
const response = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), value: z.unknown() }).strict(),
  z.object({ ok: z.literal(false), code: z.string().max(160).optional(), message: z.string().max(1000) }).strict(),
]);
const command = z.discriminatedUnion('action', [
  z.object({ action: z.literal('identity') }).strict(),
  linkId.extend({ action: z.literal('attach'), local_runtime_id: peerIdentity.shape.runtime_id, local_agent_id: z.string().min(1).max(160),
    local_turn_id: z.string().min(1).max(160).optional(), peer: peerIdentity }).strict(),
  linkId.extend({ action: z.literal('detach') }).strict(),
  linkId.extend({ action: z.literal('poll') }).strict(),
  linkId.extend({ action: z.literal('dispatch'), packet }).strict(),
  linkId.extend({ action: z.literal('resolve'), request_id: z.string().uuid(), response }).strict(),
]);

export class RoomLink {
  readonly controller = new AbortController();
  private requests = new Map<string, { packet: Request; done: (value: Response) => void }>();
  private reply?: { id: string; input: string; result: Promise<Response> };
  private dispatching = false;
  private available = pending<void>();
  lastContact = Date.now();
  constructor(readonly id: string, readonly agentId: string, readonly turnId: string | undefined, readonly peer: PeerIdentity) {}
  get signal() { return this.controller.signal; }

  async request<T>(input: unknown, signal = this.signal): Promise<T> {
    this.signal.throwIfAborted();
    signal.throwIfAborted();
    if (this.requests.size >= 16) throw failure('Too many requests are waiting for this room link.', 'room_link_busy');
    const id = randomUUID(), { promise, resolve } = pending<Response>();
    const timeout = AbortSignal.any([signal, this.signal, AbortSignal.timeout(40_000)]);
    const cancel = () => resolve({ ok: false, message: 'The room link did not deliver a reply.', code: 'room_link_unavailable' });
    timeout.addEventListener('abort', cancel, { once: true });
    this.requests.set(id, { packet: { id, input }, done: resolve });
    this.available.resolve();
    try {
      const reply = await promise;
      signal.throwIfAborted();
      if (!reply.ok) throw failure(reply.message, reply.code);
      return reply.value as T;
    } finally {
      timeout.removeEventListener('abort', cancel);
      this.requests.delete(id);
    }
  }

  async poll() {
    if (!this.requests.size) {
      this.available = pending<void>();
      const stop = new AbortController();
      try {
        await Promise.race([this.available.promise, delay(10000, undefined, { signal: AbortSignal.any([stop.signal, this.signal]) })]);
      } catch (error) {
        // The timer wraps the link's close reason in a generic AbortError.
        this.signal.throwIfAborted();
        throw error;
      } finally {
        stop.abort();
      }
    }
    return [...this.requests.values()].map(entry => entry.packet);
  }

  resolve(id: string, response: Response) { this.requests.get(id)?.done(response); }

  dispatch(packet: Request, execute: () => Promise<unknown>): Promise<Response> {
    const prior = this.reply, input = JSON.stringify(packet.input);
    if (prior?.id === packet.id) {
      if (prior.input !== input) throw failure('A room relay request ID was reused.', 'room_link_id_conflict');
      return prior.result;
    }
    // The broker sends the next operation only after accepting this receipt.
    if (this.dispatching) throw failure('A prior room request is still executing.', 'room_link_busy');
    this.dispatching = true;
    const result = Promise.resolve().then(execute).then<Response, Response>(
      value => ({ ok: true, value }),
      error => ({ ok: false, code: typeof error?.code === 'string' ? error.code.slice(0, 160) : undefined,
        message: (error instanceof Error ? error.message : 'Room operation failed.').slice(0, 1000) }),
    ).finally(() => { this.dispatching = false; });
    this.reply = { id: packet.id, input, result };
    return result;
  }
}

/** A host-owned link is transport only. It never enters the conversation or execution registries. */
export class RoomRelay {
  private links = new Map<string, RoomLink>();
  private readonly collector: ReturnType<typeof setInterval>;
  constructor(private readonly runtimeId: () => Promise<string>, private readonly handle: (link: RoomLink, input: unknown) => Promise<unknown>,
    private readonly attached: (link: RoomLink) => void) {
    this.collector = setInterval(() => {
      const now = Date.now();
      for (const link of this.links.values()) if (now - link.lastContact > 65_000) this.detach(link);
    }, 10_000);
    this.collector.unref();
  }

  forAgent(agentId: string, turnId?: string) {
    return [...this.links.values()].filter(link => link.agentId === agentId &&
      (!link.turnId || !turnId || link.turnId === turnId) && !link.signal.aborted);
  }

  private detach(link: RoomLink) {
    this.links.delete(link.id);
    link.controller.abort(failure('The delegated room link closed.'));
  }

  close() { clearInterval(this.collector); for (const link of this.links.values()) this.detach(link); }

  async command(raw: unknown) {
    const value = command.parse(raw);
    if (value.action === 'identity') return { runtime_id: await this.runtimeId() };
    let link = this.links.get(value.link_id);
    if (value.action === 'attach') {
      const runtimeId = await this.runtimeId();
      if (value.local_runtime_id !== runtimeId || value.peer.runtime_id === runtimeId)
        throw failure('The linked Runtime identity changed.', 'room_link_identity_changed');
      if (link && (link.agentId !== value.local_agent_id || link.turnId !== value.local_turn_id || peerKey(link.peer) !== peerKey(value.peer)))
        throw failure('The linked Agent identity changed.');
      if (!link) {
        if (this.links.size >= 64) throw failure('This Runtime has too many room links.', 'room_link_busy');
        link = new RoomLink(value.link_id, value.local_agent_id, value.local_turn_id, value.peer);
        this.links.set(link.id, link);
        this.attached(link);
      }
      link.lastContact = Date.now();
      return { attached: true };
    }
    if (!link) {
      if (value.action === 'detach') return { detached: true };
      throw failure('The delegated room link is unavailable.');
    }
    link.lastContact = Date.now();
    switch (value.action) {
      case 'detach': this.detach(link); return { detached: true };
      case 'poll': return link.poll();
      case 'resolve': link.resolve(value.request_id, value.response); return { accepted: true };
      case 'dispatch': {
        const bound = link;
        return bound.dispatch(value.packet, () => this.handle(bound, value.packet.input));
      }
    }
  }
}
