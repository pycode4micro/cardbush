import type { ModelRequest, RegisteredEventGrant, RegisteredEventTarget } from '@cardbush/bush-protocol';
import { eventContext, eventFault, eventHash, eventReadWorkspace, eventTools, type EventOccurrence } from './teamEvent.js';
import { teamEventEligible } from './registeredAgentPresets.js';
import type { RegisteredAgentStore } from './registeredAgents.js';
import type { SubagentDispatcher } from './subagentTool.js';
import type { SubagentTaskStore } from './subagentTaskStore.js';
import type { ToolRegistry } from './toolRegistry.js';
import { KeyedSerialQueue } from './keyedSerialQueue.js';

/** A registration supplies a role, never an existing conversation or a standing permission. */
export class RegisteredAgentEvents {
  private readonly admissions = new KeyedSerialQueue();

  constructor(private readonly registry: ToolRegistry, private readonly agents: RegisteredAgentStore,
    private readonly tasks: SubagentTaskStore, private readonly children: SubagentDispatcher) {}

  private async plan(destination: RegisteredEventTarget, parent?: ModelRequest, approvedRoot?: string) {
    const agent = await this.agents.get(destination.agent_id);
    if (!agent || !teamEventEligible(agent.definition)) throw eventFault('event_local_agent_required');
    const tools = eventTools(this.registry, destination, parent);
    const allowed = agent.definition.allowed_tools;
    if (allowed && tools.some(t => !allowed.includes(t.name))) throw eventFault('event_tool_not_allowed');
    const root = tools.length ? (parent ? await eventReadWorkspace(parent) : approvedRoot) : undefined;
    if (tools.length && !root) throw eventFault('event_tool_not_allowed');
    if (root && !parent && await eventReadWorkspace({ metadata: { workspaceDir: root } }).catch(() => undefined) !== root)
      throw eventFault('event_target_changed');
    const grant: RegisteredEventGrant = { destination, revision: agent.revision,
      ...(root && { readWorkspaceDir: root }), fingerprint: eventHash([agent, tools, root]) };
    return { agent, grant };
  }

  async bind(destination: RegisteredEventTarget, parent: ModelRequest) {
    if (!parent.tools.some(t => t.name === 'subagent') ||
        (Array.isArray(parent.metadata.disabledTools) && parent.metadata.disabledTools.includes('subagent')))
      throw eventFault('event_local_agent_required');
    return (await this.plan(destination, parent)).grant;
  }

  private async verify(grant: RegisteredEventGrant) {
    const current = await this.plan(grant.destination, undefined, grant.readWorkspaceDir);
    if (current.grant.fingerprint !== grant.fingerprint || current.grant.revision !== grant.revision)
      throw eventFault('event_target_changed');
    return current.agent;
  }

  run(parent: ModelRequest, grant: RegisteredEventGrant, event: EventOccurrence, signal: AbortSignal) {
    const owner = parent.sessionId, id = event.id;
    return this.admissions.run(id, async () => {
      signal.throwIfAborted();
      const previous = this.tasks.get(owner, id);
      if (!previous) {
        const agent = await this.verify(grant);
        const context = eventContext(this.registry, parent, grant, event, signal);
        await this.children.dispatch({ ...context, input: { mode: 'clean', agentId: grant.destination.agent_id, prompt: event.text } },
          { agent, taskId: id, waitForResult: true, eventTools: grant.destination.allowed_tools ?? [],
            onStarted: async () => { await this.verify(grant); signal.throwIfAborted(); } });
      } else {
        if (previous.inheritContext || previous.agentConfiguration?.id !== grant.destination.agent_id ||
            previous.agentConfiguration.revision !== grant.revision || previous.prompt !== event.text)
          throw eventFault('thread_message_conflict');
        this.children.reconcile(owner, id);
        await this.tasks.waitForCompletion(owner, id, signal);
      }
      signal.throwIfAborted();
      const task = this.tasks.get(owner, id);
      if (task?.status !== 'completed') throw eventFault('event_child_incomplete');
      return { id, text: task.finalResponse };
    });
  }
}
