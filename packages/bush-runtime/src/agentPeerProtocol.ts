import { z } from 'zod';
import { commandNotStarted, withToolFailureFacts } from './toolFailureFacts.js';

const id = z.string().trim().min(1).max(200);
export const peerInput = z.object({
  action: z.enum(['send', 'list', 'request', 'allow', 'accept', 'reject', 'close', 'status']).optional()
    .describe('Defaults to send. list shows live local peers. request invites a peer without text. allow preapproves a specific peer request.'),
  target: id.optional().describe('Exact agentId for send, request or allow.'),
  target_execution_id: id.optional().describe('Exact executionId for request, allow and send. Optional only for an unchanged same-assignment address.'),
  message: z.string().max(4000).regex(/\S/).optional().describe('Short task data for send only.'),
  request_id: id.optional().describe('Invitation ID for accept, reject, close or status.'),
  message_id: id.optional().describe('Own outgoing message ID for status.'),
  offset: z.number().int().nonnegative().optional().describe('Next offset from list.'),
}).strict();

const address = { target: id, target_execution_id: id };
const commands = z.discriminatedUnion('action', [
  peerInput.pick({ target: true, message: true }).required().extend({ action: z.literal('send'), target_execution_id: id.optional() }),
  z.object({ action: z.literal('list'), offset: peerInput.shape.offset }).strict(),
  z.object({ action: z.enum(['request', 'allow']), ...address }).strict(),
  z.object({ action: z.enum(['accept', 'reject', 'close']), request_id: id }).strict(),
  z.object({ action: z.literal('status'), message_id: id.optional(), request_id: id.optional() }).strict()
    .refine(value => Boolean(value.message_id) !== Boolean(value.request_id), 'Supply exactly one message_id or request_id.'),
]);

export function decodePeerCommand(value: unknown) {
  const input = peerInput.parse(value);
  return commands.parse({ ...input, action: input.action ?? 'send' });
}
export type PeerCommand = ReturnType<typeof decodePeerCommand>;

export function rejectPeer(code: string, message: string, status: 'rejected' | 'capacity_exceeded' | 'target_ended' | 'expired' = 'rejected'): never {
  throw withToolFailureFacts(Object.assign(new Error(message), { code, details: { status } }),
    { ...commandNotStarted, stage: 'peer_delivery' });
}
export function capacity(limit: string): never {
  return rejectPeer('peer_mailbox_full', 'Peer capacity exceeded: ' + limit + '.', 'capacity_exceeded');
}
