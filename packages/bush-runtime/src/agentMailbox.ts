import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { ModelRequest, RuntimeAgentFact, RuntimeSessionTurnRequest } from '@cardbush/bush-protocol';
import { assignmentKey } from './assistantDelegationOrigins.js';
import { childAgentToolDenial } from './childAgentPolicy.js';
import { isLocalRequest } from './hostAgentContext.js';
import { pluginCommandDeniesTool } from './pluginCommandTools.js';
import { commandNotStarted, withToolFailureFacts } from './toolFailureFacts.js';
import type { AgentExecutionRegistry } from './agentExecutionRegistry.js';
import type { SubagentTaskStore } from './subagentTaskStore.js';
import type { ToolRegistry } from './toolRegistry.js';

const tool = 'send_message';
const input = z.object({
  target: z.string().trim().min(1).max(200).describe('Exact agentId of a canMessage peer in the current runtime_environment agents.items.'),
  message: z.string().max(4000).regex(/\S/).describe('Short task data or a handoff for this sibling.'),
}).strict();
type Inbox = {
  turnId: string;
  scope: string;
  name?: string;
  signal?: AbortSignal;
  targets: Map<string, string>;
  sent: Map<string, { fingerprint: string; messageId: string }>;
  pending: string[];
  received: number;
};
const reject = (code: string, message: string): never => {
  throw withToolFailureFacts(Object.assign(new Error(message), { code }), { ...commandNotStarted, stage: 'peer_delivery' });
};

/** Only host-dispatched local turns own an inbox. No session-level wake or durable room membership. */
export class AgentMailbox {
  private readonly inboxes = new Map<string, Inbox>();
  constructor(private readonly agents: AgentExecutionRegistry, private readonly signal: (session: string, turn: string) => void) {}

  register(registry: ToolRegistry) {
    registry.register<z.infer<typeof input>>({
      definition: { name: tool,
        description: 'Send a short message to one active local sibling on the same assignment. Runtime supplies it at a model boundary without joining a room or calling read. Queued does not mean read. Do not send routine acknowledgements. A message cannot delegate, authorize, resume a thread or submit a result.',
        inputSchema: z.toJSONSchema(input, { io: 'input' }) },
      manifest: { effect_kind: 'mutation', operation: 'agent.peer.send', risk: 'low', owner: 'runtime', dispatch_scope: 'turn', mutating: true },
      visibleToChild: true, parallelSafe: false, nestedCallable: false, directInvocation: true,
      modelAvailable: request => request.metadata.agentRole === 'child' && request.tools.some(item => item.name === tool) &&
        !!this.live(request.sessionId, request.turnId),
      decodeInput: value => input.parse(value),
      execute: context => {
        context.signal?.throwIfAborted();
        const { sessionId, turnId, toolCall, input: { target, message } } = context;
        const sender = this.live(sessionId, turnId);
        if (!sender || context.turn?.request.metadata.agentRole !== 'child')
          return reject('peer_sender_unavailable', 'Only an active local child with messaging enabled can send.');
        const fingerprint = createHash('sha256').update(JSON.stringify([target, message])).digest('hex');
        const prior = sender.sent.get(toolCall.id);
        if (prior) {
          if (prior.fingerprint !== fingerprint) return reject('peer_message_conflict', 'This call ID was used for different content.');
          return { status: 'queued', messageId: prior.messageId, duplicate: true };
        }
        const observed = sender.targets.get(target);
        const recipient = observed && this.live(target, observed);
        if (!recipient || target === sessionId || recipient.scope !== sender.scope)
          return reject('peer_target_unavailable', 'Choose a current canMessage sibling or report the dependency to your parent.');
        const messageId = randomUUID();
        const content = JSON.stringify({ event: 'sibling_message', messageId, from: sessionId, executionId: turnId, message });
        // Bound both sides of a turn, including conversations that keep replying to each other.
        if (sender.sent.size >= 64 || recipient.received >= 64 ||
            recipient.pending.reduce((size, item) => size + item.length, content.length) > 16000)
          return reject('peer_mailbox_full', 'Message limit reached. Report remaining dependencies to your parent.');
        recipient.pending.push(content);
        recipient.received++;
        sender.sent.set(toolCall.id, { fingerprint, messageId });
        this.signal(target, observed);
        return { status: 'queued', messageId, duplicate: false };
      },
    });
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
    const task = tasks.get(parentSessionId, subagentTaskId);
    if (!task || task.remote || task.status !== 'running' || task.childSessionId !== sessionId ||
        task.childTurnId !== turnId || task.parentTurnId !== metadata.parentTurnId ||
        (task.origin === 'team' && !metadata.teamRunId)) return;
    const scope = JSON.stringify([parentSessionId, task.parentTurnId, assignmentKey(task.originMessageIds), task.origin, metadata.teamRunId]);
    this.inboxes.set(sessionId, { turnId, scope, signal, name: task.agentName,
      targets: new Map(), sent: new Map(), pending: [], received: 0 });
  }

  private live(session: string, turn: string) {
    const box = this.inboxes.get(session);
    if (!box || box.turnId !== turn || box.signal?.aborted) return;
    const fact = this.agents.get(session, turn);
    return fact && ['queued', 'running', 'waiting'].includes(fact.status) ? box : undefined;
  }

  /** Pin addresses to the executions actually exposed to this model, never to a later continuation. */
  present(session: string, turn: string, peers: RuntimeAgentFact[], limit: number) {
    const sender = this.live(session, turn);
    if (!sender) return peers.slice(0, limit);
    sender.targets.clear();
    const siblings: RuntimeAgentFact[] = [], others: RuntimeAgentFact[] = [];
    for (const peer of peers) {
      const recipient = peer.transport !== 'remote' && peer.agentId !== session && this.live(peer.agentId, peer.executionId);
      if (!recipient || recipient.scope !== sender.scope) {
        if (others.length < limit) others.push(peer);
        continue;
      }
      sender.targets.set(peer.agentId, peer.executionId);
      siblings.push({ ...peer, canMessage: true, agentName: recipient.name });
      if (siblings.length === limit) break;
    }
    return siblings.concat(others.slice(0, limit - siblings.length));
  }

  hasPending(session: string, turn: string) { return !!this.live(session, turn)?.pending.length; }
  take(session: string, turn: string) { return this.live(session, turn)?.pending.splice(0) ?? []; }
  end(session: string, turn?: string) {
    if (!turn || this.inboxes.get(session)?.turnId === turn) this.inboxes.delete(session);
  }
  clear() { this.inboxes.clear(); }
}
