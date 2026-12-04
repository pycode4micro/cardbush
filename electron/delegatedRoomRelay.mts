import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import type { RemoteSubagentRequest } from '@cardbush/bush-protocol';
import type { RemoteSubagentConnection } from './remoteSubagent.mjs';
import { AgentNetworkError, AgentHttpError } from './agentHttpClient.mjs';

export const roomRelayCommand = 'plugin.agentchatroom.relay';
export type RoomRuntimeCommand = (kind: string, payload: Record<string, unknown>) => Promise<unknown>;
export const roomRelayIdentitySchema = z.object({ runtime_id: z.string().uuid() }).strict();
const packets = z.array(z.object({ id: z.string().uuid(), input: z.unknown() }).strict()).max(16);
const transient = (error: unknown) => error instanceof AgentNetworkError ||
  error instanceof AgentHttpError && [408, 429, 502, 503, 504].includes(error.status);
export const roomRelayOfferSchema = z.object({ link_id: z.string().uuid(), peer_runtime_id: z.string().uuid() }).strict();
type Offer = z.infer<typeof roomRelayOfferSchema>;

export async function prepareDelegatedRoomRelay(local: RoomRuntimeCommand): Promise<Offer | undefined> {
  const value = roomRelayIdentitySchema.safeParse(await local(roomRelayCommand, { action: 'identity' }).catch(() => null));
  return value.success ? { link_id: randomUUID(), peer_runtime_id: value.data.runtime_id } : undefined;
}

/** Both directions use the already authenticated delegation connection. The
 * desktop remains an outgoing HTTP client even when it owns the room. */
export async function runDelegatedRoomRelay(manager: RemoteSubagentConnection, request: RemoteSubagentRequest,
  local: RoomRuntimeCommand, signal: AbortSignal, offer: Offer, remoteRuntimeId: string, onFailure: () => void) {
  const owned = { taskId: request.taskId, sessionId: request.sessionId, parentSessionId: request.parentSessionId, turnId: request.turnId };
  const linkId = offer.link_id;
  const here = (packet: Record<string, unknown>) => local(roomRelayCommand, packet);
  const there = (packet: Record<string, unknown>, scope = signal) => manager.call(request.connectionId, 'delegation.room_relay', { ...owned, packet }, scope);
  const localAttach = { action: 'attach', link_id: linkId, local_agent_id: request.parentSessionId,
    local_runtime_id: offer.peer_runtime_id, peer: { runtime_id: remoteRuntimeId, agent_id: request.sessionId } };
  const remoteAttach = { action: 'attach', link_id: linkId };
  const stop = new AbortController();
  const running = AbortSignal.any([stop.signal, signal]);
  const recover = (send: typeof here, attach: Record<string, unknown>) => async (action: string, extra = {}) => {
    running.throwIfAborted();
    const packet = { action, link_id: linkId, ...extra };
    try { return await send(packet); }
    catch (error) {
      if ((error as { code?: string })?.code !== 'room_link_unavailable') throw error;
      running.throwIfAborted();
      await send(attach);
      running.throwIfAborted();
      return send(packet);
    }
  };
  const localCall = recover(here, localAttach), remoteCall = recover(packet => there(packet, running), remoteAttach);
  async function drive(source: typeof localCall, target: typeof localCall) {
    let failures = 0;
    while (!running.aborted) {
      try {
        const outgoing = packets.parse(await source('poll'));
        for (const packet of outgoing) {
          running.throwIfAborted();
          const response = await target('dispatch', { packet });
          running.throwIfAborted();
          await source('resolve', { request_id: packet.id, response });
        }
        failures = 0;
      } catch (error) {
        if (running.aborted) return;
        if (!transient(error)) throw error;
        await delay(Math.min(4000, 200 * 2 ** Math.min(++failures, 5)), undefined, { signal: running });
      }
    }
  }
  const closed = { action: 'detach', link_id: linkId };
  let workers: Promise<void>[] = [];
  try {
    signal.throwIfAborted();
    await here(localAttach);
    workers = [drive(localCall, remoteCall), drive(remoteCall, localCall)];
    await Promise.race(workers);
  } catch (error) {
    if (!signal.aborted && (error as { code?: string })?.code !== 'room_link_task_finished') onFailure();
  } finally {
    stop.abort();
    await Promise.allSettled([here(closed), there(closed, AbortSignal.timeout(3000))]);
    await Promise.allSettled(workers);
  }
}
