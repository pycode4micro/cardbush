import { randomUUID } from 'node:crypto';
import { capacity, rejectPeer } from './agentPeerProtocol.js';

type Address = { agentId: string; executionId: string };
export type PeerLink = {
  requestId: string;
  initiator: Address;
  sourceAssignment: string;
  bothInitiated?: true;
  requester: Address;
  receiver: Address;
  status: 'pending' | 'preapproved' | 'connected' | 'rejected' | 'expired' | 'target_ended';
};
const active = (link: PeerLink) => ['pending', 'preapproved', 'connected'].includes(link.status);
const same = (a: Address, b: Address) => a.agentId === b.agentId && a.executionId === b.executionId;

/** The two endpoints share only this address pair and its state, never an inbox or a prompt. */
export class AgentPeerLinks {
  private readonly links = new Map<string, PeerLink>();
  constructor(readonly address: Address, private readonly assignment: string) {}

  other(link: PeerLink) { return same(this.address, link.requester) ? link.receiver : link.requester; }
  find(peer: Address) {
    for (const link of this.links.values()) if (same(this.other(link), peer)) return link;
  }
  get(id: string) {
    return this.links.get(id) ?? rejectPeer('peer_request_unknown', 'No such request in this execution.', 'expired');
  }
  requests() {
    return [...this.links.values()].filter(link => link.status === 'pending' && same(this.address, link.receiver))
      .map(link => ({ ...link.requester, requestId: link.requestId }));
  }

  private initiated(link: PeerLink) { return link.bothInitiated || same(link.initiator, this.address); }

  private reserveOutgoing() {
    const outgoing = [...this.links.values()].filter(link => active(link) && this.initiated(link));
    if (outgoing.length >= 8) capacity('outgoing invitations');
  }

  private reserveIncoming(source: string) {
    const incoming = [...this.links.values()].filter(link => active(link) && link.status !== 'preapproved' && !this.initiated(link));
    if (incoming.length >= 8) capacity('incoming invitations');
    if (incoming.filter(link => link.sourceAssignment === source && link.status === 'pending').length >= 2)
      capacity('pending invitations from one assignment');
  }

  invite(action: 'request' | 'allow', peer: AgentPeerLinks) {
    const previous = this.find(peer.address);
    if (previous) {
      if (previous.status === 'preapproved') {
        if (!this.initiated(previous)) {
          this.reserveOutgoing();
          previous.bothInitiated = true;
        }
        // Even two advance grants require one actual request.
        if (action === 'request') {
          if (previous.bothInitiated) previous.status = 'connected';
          else {
            // The grantor is now initiating. Reserve the recipient's slot
            // before changing the direction or exposing an invitation.
            peer.reserveIncoming(this.assignment);
            previous.requester = this.address;
            previous.receiver = peer.address;
            previous.status = 'pending';
          }
        }
      } else if (previous.status === 'pending' && same(this.address, previous.receiver)) {
        previous.status = 'connected'; // Both sides independently opted in.
      }
      return previous;
    }
    this.reserveOutgoing();
    // An unsolicited preapproval reserves only the grantor's own slot.
    if (action === 'request') peer.reserveIncoming(this.assignment);
    const link: PeerLink = { requestId: randomUUID(), initiator: this.address, sourceAssignment: this.assignment,
      requester: action === 'request' ? this.address : peer.address,
      receiver: action === 'request' ? peer.address : this.address,
      status: action === 'request' ? 'pending' : 'preapproved' };
    this.links.set(link.requestId, link);
    peer.links.set(link.requestId, link);
    return link;
  }

  decide(link: PeerLink, action: 'accept' | 'reject' | 'close') {
    if (action === 'close') {
      if (active(link)) link.status = 'expired';
    } else {
      if (!same(this.address, link.receiver) || link.status !== 'pending')
        return rejectPeer('peer_decision_invalid', 'Only the recipient of a pending invitation can decide it.');
      link.status = action === 'accept' ? 'connected' : 'rejected';
    }
    return link;
  }

  end(detach: (address: Address, link: PeerLink) => void) {
    for (const link of this.links.values()) {
      if (active(link)) link.status = 'target_ended';
      detach(this.other(link), link);
    }
    this.links.clear();
  }

  // Only a participant's own bounded tool history retains terminal receipts.
  detach(link: PeerLink) { this.links.delete(link.requestId); }
}
