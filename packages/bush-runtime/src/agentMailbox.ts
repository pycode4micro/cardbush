import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { ModelMessage, ModelRequest, RuntimeAgentFact, RuntimeSessionTurnRequest, SubagentTask } from '@cardbush/bush-protocol';
import { assignmentKey } from './assistantDelegationOrigins.js';
import { childAgentToolDenial } from './childAgentPolicy.js';
import { isLocalRequest } from './hostAgentContext.js';
import { pluginCommandDeniesTool } from './pluginCommandTools.js';
import { AgentPeerDelivery, type AssignmentBudget, type DeliveryReceipt } from './agentPeerDelivery.js';
import { AgentPeerLinks, type PeerLink } from './agentPeerLinks.js';
import { capacity, decodePeerCommand, peerInput, rejectPeer, type PeerCommand } from './agentPeerProtocol.js';
import type { AgentExecutionRegistry } from './agentExecutionRegistry.js';
import type { SubagentTaskStore } from './subagentTaskStore.js';
import type { ToolRegistry } from './toolRegistry.js';

const tool = 'send_message';
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function assignmentId(task: SubagentTask, tasks: SubagentTaskStore, teamRunId: unknown) {
  if (task.origin === 'team') return digest(['team', task.parentSessionId, teamRunId]);
  const origins = assignmentKey(task.originMessageIds);
  if (origins) return digest(['inputs', task.parentSessionId, origins]);
  // Ordinary chat has no journal origins. Follow only host-owned continuations
  // of the same child, never a free-form scope, workspace or agent name.
  const visited = new Set<string>();
  while (task.resumedFromTaskId && !visited.has(task.taskId)) {
    visited.add(task.taskId);
    const prior = tasks.get(task.parentSessionId, task.resumedFromTaskId);
    if (!prior || prior.remote || prior.origin !== task.origin || prior.childSessionId !== task.childSessionId ||
        prior.originMessageIds?.length) break;
    task = prior;
  }
  return digest(['dispatch', task.parentSessionId, task.parentTurnId]);
}

type Inbox = {
  turnId: string;
  assignmentId: string;
  name?: string;
  detach?: () => void;
  links: AgentPeerLinks;
  delivery: AgentPeerDelivery;
  observed: Map<string, string>;
  replaced: Set<string>;
  calls: Map<string, { fingerprint: string; result: DeliveryReceipt | PeerLink }>;
};

// At the control limit, stop admitting new links. Existing links can still be
// decided or closed, and the independent data budget remains available.
const controlsFull = (inbox: Inbox) => inbox.calls.size - inbox.delivery.receipts.size >= 128;

function receipt(result: DeliveryReceipt | PeerLink, duplicate = false) {
  return 'messageId' in result ? { ...result, duplicate }
    : { status: result.status, requestId: result.requestId, duplicate };
}

/** Host-dispatched local turns only. No idle wake, persistent room or grant of tool permissions. */
export class AgentMailbox {
  private readonly inboxes = new Map<string, Inbox>();
  private readonly budgets = new Map<string, AssignmentBudget>();
  constructor(private readonly agents: AgentExecutionRegistry, private readonly signal: (session: string, turn: string) => void) {}

  register(registry: ToolRegistry) {
    registry.register<PeerCommand>({
      definition: { name: tool,
        description: 'Local child handoffs. Use list or runtime_environment.sections.agents. Same assignment or Team run: send to canMessage peers. Else request without text; the recipient decides accept/reject via agents.requests, or can allow a specific peer in advance. Connected links are bidirectional until close or either execution ends. status looks up a request or message. queued means admitted; delivered means included in a model request. No idle wake, authorization or task submission.',
        inputSchema: z.toJSONSchema(peerInput, { io: 'input' }) },
      manifest: { effect_kind: 'mutation', operation: 'agent.peer.send', risk: 'low', owner: 'runtime', dispatch_scope: 'turn', mutating: true },
      visibleToChild: true, parallelSafe: false, nestedCallable: false, directInvocation: true,
      modelAvailable: request => request.metadata.agentRole === 'child' && request.tools.some(item => item.name === tool) &&
        !!this.live(request.sessionId, request.turnId),
      decodeInput: decodePeerCommand,
      execute: context => {
        context.signal?.throwIfAborted();
        const sender = this.live(context.sessionId, context.turnId);
        if (!sender || context.turn?.request.metadata.agentRole !== 'child')
          return rejectPeer('peer_sender_unavailable', 'Only an active local child with messaging enabled can send.');
        return this.execute(sender, context.input, context.toolCall.id);
      },
    });
  }

  private execute(sender: Inbox, input: PeerCommand, callId: string) {
    const fingerprint = digest(input);
    const prior = sender.calls.get(callId);
    if (prior) {
      if (prior.fingerprint !== fingerprint) return rejectPeer('peer_message_conflict', 'This call ID was used for different content.');
      return receipt(prior.result, true);
    }
    if (input.action === 'list') return this.list(sender, input.offset ?? 0);
    if (input.action === 'status') {
      if (input.request_id) {
        const prior = [...sender.calls.values()].find(({ result }) => 'requestId' in result && result.requestId === input.request_id);
        return receipt(prior?.result ?? sender.links.get(input.request_id));
      }
      const result = sender.delivery.receipts.get(input.message_id!);
      if (!result) return rejectPeer('peer_message_unknown', 'No such outgoing message in this execution.');
      return receipt(result);
    }
    let result: PeerLink;
    if ('request_id' in input) {
      const link = sender.links.get(input.request_id);
      const peer = sender.links.other(link);
      const other = this.live(peer.agentId, peer.executionId);
      if (!other) return rejectPeer('peer_target_unavailable', 'Peer execution ended.', 'target_ended');
      if (controlsFull(sender) && ['expired', 'rejected', 'target_ended'].includes(link.status)) capacity('control operations');
      result = sender.links.decide(link, input.action);
      if (result.status === 'connected') this.observe(sender, other);
      if (input.action === 'close') {
        sender.delivery.withdraw(link.requestId);
        other.delivery.withdraw(link.requestId);
      }
    } else {
      const { target, target_execution_id: explicit } = input;
      const observed = sender.observed.get(target);
      const recipient = observed && this.live(target, observed);
      if (!recipient || recipient === sender || explicit && explicit !== observed || !explicit && sender.replaced.has(target))
        return rejectPeer('peer_target_unavailable', 'The exact observed execution is required.', observed && !recipient ? 'target_ended' : 'expired');
      const local = sender.assignmentId === recipient.assignmentId;
      if (input.action === 'send') {
        const link = sender.links.find(recipient.links.address);
        if (!local && (!explicit || link?.status !== 'connected'))
          return rejectPeer('peer_target_unavailable', 'Cross-assignment delivery requires a connected execution pair.');
        const delivery = sender.delivery.send(recipient.delivery, input.message, local ? undefined : link!.requestId);
        // Commit before notifying a waiter. Notification is a hint, not the
        // delivery transaction, and can synchronously re-enter the mailbox.
        sender.calls.set(callId, { fingerprint, result: delivery });
        try { this.signal(target, recipient.turnId); }
        catch { delivery.wakeFailed = true; }
        return receipt(delivery);
      } else {
        if (local) return rejectPeer('peer_link_unnecessary', 'This assignment already permits direct delivery.');
        if (controlsFull(sender) || controlsFull(recipient)) capacity('control operations');
        result = sender.links.invite(input.action, recipient.links);
        if (result.status === 'connected') this.observe(recipient, sender);
      }
    }
    sender.calls.set(callId, { fingerprint, result });
    return receipt(result);
  }

  open(request: RuntimeSessionTurnRequest, tasks: SubagentTaskStore, registry: ToolRegistry, signal?: AbortSignal) {
    const { sessionId, turnId, metadata } = request;
    const { parentSessionId, subagentTaskId } = metadata;
    if (metadata.agentRole !== 'child' || metadata.environmentContext !== true || !isLocalRequest(request) ||
        metadata.runtimeTask === 'internal' || metadata.agentThreadServiceTurn || metadata.subagentUserContinuation ||
        typeof parentSessionId !== 'string' || typeof subagentTaskId !== 'string' ||
        !tasks.startedHere(parentSessionId, subagentTaskId) || !request.tools.some(item => item.name === tool)) return;
    const registration = registry.resolve(tool);
    const model: ModelRequest = { ...request, protocol: 'bush.model_request.v1', messages: [] };
    if (!registration || childAgentToolDenial(model, registration) || pluginCommandDeniesTool(model, tool)) return;
    // A turn may narrow a stored session policy, but cannot silently erase it.
    if (request.sessionMetadata) {
      const stored: ModelRequest = { ...model, metadata: { ...request.sessionMetadata, agentRole: 'child' } };
      if (!isLocalRequest(stored) || stored.metadata.runtimeTask === 'internal' || stored.metadata.agentThreadServiceTurn ||
          stored.metadata.subagentUserContinuation || childAgentToolDenial(stored, registration) ||
          pluginCommandDeniesTool(stored, tool)) return;
    }
    const task = tasks.get(parentSessionId, subagentTaskId);
    if (!task || task.remote || task.status !== 'running' || task.childSessionId !== sessionId ||
        task.childTurnId !== turnId || task.parentTurnId !== metadata.parentTurnId ||
        (task.origin === 'team' && !metadata.teamRunId)) return;
    if (signal?.aborted) return;
    const existing = this.inboxes.get(sessionId);
    if (existing?.turnId === turnId) return;
    if (existing) this.end(sessionId);
    const id = assignmentId(task, tasks, metadata.teamRunId);
    const budget = this.budgets.get(id) ?? { members: 0, sent: 0, received: 0, externalSent: 0, externalReceived: 0 };
    budget.members++;
    this.budgets.set(id, budget);
    const box: Inbox = { turnId, assignmentId: id, name: task.agentName,
      delivery: new AgentPeerDelivery(sessionId, turnId, budget), links: new AgentPeerLinks({ agentId: sessionId, executionId: turnId }, id),
      observed: new Map(), replaced: new Set(), calls: new Map() };
    this.inboxes.set(sessionId, box);
    if (signal) {
      const abort = () => this.end(sessionId, turnId);
      signal.addEventListener('abort', abort, { once: true });
      box.detach = () => signal.removeEventListener('abort', abort);
    }
  }

  private live(session: string, turn: string) {
    const box = this.inboxes.get(session);
    if (!box || box.turnId !== turn) return;
    const fact = this.agents.get(session, turn);
    return fact?.role === 'child' && !fact.readOnly && fact.transport !== 'remote' &&
      ['queued', 'running', 'waiting'].includes(fact.status) ? box : undefined;
  }

  private observe(sender: Inbox, peer: Inbox) {
    const { agentId, executionId } = peer.links.address;
    const previous = sender.observed.get(agentId);
    if (previous && previous !== executionId) sender.replaced.add(agentId);
    sender.observed.set(agentId, executionId);
  }

  private access(sender: Inbox, peer: Inbox) {
    if (sender.assignmentId === peer.assignmentId) return { priority: 0, canMessage: true as const };
    const link = sender.links.find(peer.links.address);
    return link?.status === 'connected' ? { priority: 1, canMessage: true as const, requestId: link.requestId }
      : { priority: 2, canMessage: undefined, requestId: link?.requestId };
  }

  // Explicit discovery outside the existing environment scope exposes identities only.
  private list(sender: Inbox, offset: number) {
    const peers = [];
    for (const [session, box] of this.inboxes) {
      if (box === sender || !this.live(session, box.turnId)) continue;
      peers.push({ box, ...this.access(sender, box) });
    }
    peers.sort((a, b) => a.priority - b.priority);
    const items = peers.slice(offset, offset + 64).map(({ box, canMessage, requestId }) => {
      this.observe(sender, box);
      const link = requestId && sender.links.get(requestId);
      return { ...box.links.address, canMessage: !!canMessage, ...(link && { requestId: link.requestId, status: link.status }),
        ...(sender.assignmentId === box.assignmentId && box.name && { agentName: box.name }) };
    });
    return { items, ...(offset + items.length < peers.length && { nextOffset: offset + items.length }) };
  }

  present(session: string, turn: string, peers: RuntimeAgentFact[], limit: number) {
    const sender = this.live(session, turn);
    if (!sender) return peers.slice(0, limit);
    return peers.map(fact => {
      const box = fact.transport !== 'remote' && fact.agentId !== session ? this.live(fact.agentId, fact.executionId) : undefined;
      return { fact, box, access: box && this.access(sender, box) };
    }).sort((a, b) => (a.access?.priority ?? 3) - (b.access?.priority ?? 3))
      .slice(0, limit).map(({ fact, box, access }) => {
        if (!box || !access) return fact;
        this.observe(sender, box);
        return access.canMessage ? { ...fact, canMessage: true as const, ...(access.priority === 0 && { agentName: box.name }) }
          : fact;
      });
  }

  requests(session: string, turn: string) { return this.live(session, turn)?.links.requests(); }
  hasPending(session: string, turn: string) { return !!this.live(session, turn)?.delivery.hasPending(); }
  take(session: string, turn: string) { return this.live(session, turn)?.delivery.take() ?? []; }
  dispatched(session: string, turn: string, messages: readonly ModelMessage[]) {
    const box = this.inboxes.get(session);
    if (box?.turnId === turn) box.delivery.dispatched(messages);
  }
  progress(session: string, turn: string) { this.live(session, turn)?.delivery.progress(); }
  end(session: string, turn?: string) {
    const box = this.inboxes.get(session);
    if (!box || turn && box.turnId !== turn) return;
    box.detach?.();
    box.delivery.end();
    box.links.end(({ agentId, executionId }, link) => {
      const peer = this.inboxes.get(agentId);
      if (peer?.turnId === executionId) peer.links.detach(link);
    });
    this.inboxes.delete(session);
    if (--box.delivery.budget.members === 0) this.budgets.delete(box.assignmentId);
  }
  clear() { for (const session of this.inboxes.keys()) this.end(session); }
}
