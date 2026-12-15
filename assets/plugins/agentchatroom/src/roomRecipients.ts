import type { Membership, Room } from './state.js';

export const address = (key: string, member: Membership, hostRuntimeId?: string) =>
  member.peer ?? { agent_id: key, runtime_id: hostRuntimeId };
type Address = { agent_id: string; runtime_id?: string };
export type RoomRecipients = { to_agent_ids?: string[]; to_agents?: Address[] };

export function roomRecipients(room: Room, input: RoomRecipients, hostRuntimeId?: string) {
  const { to_agent_ids: ids, to_agents: peers } = input;
  if (ids && peers) throw new Error('Use one recipient field.');
  const recipients = peers ?? ids?.map(agent_id => ({ agent_id, runtime_id: undefined }));
  if (!recipients) return;
  const matches = recipients.map(recipient => {
    const candidates = Object.entries(room.members).filter(([key, member]) => {
      if (!member.active || room.temporaryTurns && room.temporaryTurns.get(key) !== member.turnId) return false;
      const peer = address(key, member, hostRuntimeId);
      return peer.agent_id === recipient.agent_id && (!recipient.runtime_id || peer.runtime_id === recipient.runtime_id);
    });
    if (candidates.length !== 1) throw new Error(candidates.length ? 'Specify the recipient Runtime as well as agent_id.' : 'A recipient has not joined this room.');
    return candidates[0]!;
  });
  const participants = matches.map(([, member]) => member.participant);
  return { ids: matches.map(([key]) => key), participants, textAudience: { mentions: participants, visible_to: participants } };
}
