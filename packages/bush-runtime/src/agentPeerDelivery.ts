import { randomUUID } from 'node:crypto';
import type { ModelMessage } from '@cardbush/bush-protocol';
import { capacity } from './agentPeerProtocol.js';

export type DeliveryReceipt = {
  messageId: string;
  wakeFailed?: true;
  status: 'queued' | 'delivered' | 'target_ended' | 'expired';
};
type Envelope = { source: string; requestId?: string; content: string; receipt: DeliveryReceipt };
export type AssignmentBudget = { members: number; sent: number; received: number; externalSent: number; externalReceived: number };

// Limits apply to admitted messages, even after a drain. Outsiders share a smaller
// pool, so rotating peers cannot consume the last local slot or the last 4K handoff.
const limits = { execution: 64, pair: 32, external: 16, assignment: 256, externalAssignment: 64,
  queued: 16000, queuedFromOne: 9000, queuedExternal: 6000, consecutive: 4, consecutiveExternal: 2 } as const;

export class AgentPeerDelivery {
  private pending: Envelope[] = [];
  private staged = new Map<string, Envelope>();
  private received = 0;
  private externalReceived = 0;
  private externalSent = 0;
  private consecutive = 0;
  private consecutiveExternal = 0;
  private from = new Map<string, number>();
  readonly receipts = new Map<string, DeliveryReceipt>();

  constructor(readonly session: string, readonly turn: string, readonly budget: AssignmentBudget) {}

  send(target: AgentPeerDelivery, message: string, requestId?: string) {
    const source = JSON.stringify([this.session, this.turn]);
    const count = target.from.get(source) ?? 0;
    if (this.receipts.size >= limits.execution || target.received >= limits.execution) capacity('execution');
    if (count >= limits.pair) capacity('peer pair');
    if (this.budget.sent >= limits.assignment || target.budget.received >= limits.assignment) capacity('assignment');
    if (requestId && (this.externalSent >= limits.external || target.externalReceived >= limits.external ||
        this.budget.externalSent >= limits.externalAssignment || target.budget.externalReceived >= limits.externalAssignment))
      capacity('external traffic');
    if (target.consecutive + Number(target.staged.size > 0) >= limits.consecutive) capacity('consecutive peer rounds');
    if (requestId && target.consecutiveExternal + Number([...target.staged.values()].some(row => row.requestId))
        >= limits.consecutiveExternal) capacity('consecutive external rounds');

    const receipt: DeliveryReceipt = { messageId: randomUUID(), status: 'queued' };
    const content = JSON.stringify({ event: 'sibling_message', messageId: receipt.messageId,
      from: this.session, executionId: this.turn, requestId, message });
    let total = content.length, single = total, external = requestId ? total : 0;
    for (const item of [...target.pending, ...target.staged.values()]) {
      total += item.content.length;
      if (item.source === source) single += item.content.length;
      if (item.requestId) external += item.content.length;
    }
    if (total > limits.queued || single > limits.queuedFromOne || external > limits.queuedExternal) capacity('inbox');

    target.pending.push({ content, receipt, source, requestId });
    target.from.set(source, count + 1);
    this.receipts.set(receipt.messageId, receipt);
    this.budget.sent++;
    target.budget.received++;
    target.received++;
    if (requestId) {
      this.externalSent++;
      target.externalReceived++;
      this.budget.externalSent++;
      target.budget.externalReceived++;
    }
    return receipt;
  }

  hasPending() { return this.pending.length > 0; }
  take() {
    const batch = this.pending.splice(0);
    for (const item of batch) this.staged.set(item.content, item);
    return batch.map(item => item.content);
  }

  // The request may be retried, compacted, cancelled or superseded after take().
  // Only an exact envelope in the validated provider input settles its receipt.
  dispatched(messages: readonly ModelMessage[]) {
    if (!this.staged.size) return;
    let delivered = false, external = false;
    for (const message of messages) {
      if (message.role !== 'user' || message.name !== 'agent_peer_context' || message.visibility !== 'internal' ||
          typeof message.content !== 'string') continue;
      const key = message.content.slice(message.content.lastIndexOf('\n') + 1);
      const item = this.staged.get(key);
      if (!item) continue;
      item.receipt.status = 'delivered';
      if (item.requestId) external = true;
      this.staged.delete(key);
      delivered = true;
      if (!this.staged.size) break;
    }
    if (delivered) this.consecutive++;
    if (external) this.consecutiveExternal++;
  }
  progress() { this.consecutive = 0; this.consecutiveExternal = 0; }

  // A closed link withdraws pending data. Already appended context is immutable.
  withdraw(requestId: string) {
    this.pending = this.pending.filter(item => {
      if (item.requestId !== requestId) return true;
      item.receipt.status = 'expired';
      return false;
    });
  }
  end() {
    for (const item of [...this.pending, ...this.staged.values()]) item.receipt.status = 'target_ended';
    this.pending.length = 0;
    this.staged.clear();
  }
}
