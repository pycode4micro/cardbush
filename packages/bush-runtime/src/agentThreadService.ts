import { randomUUID, timingSafeEqual } from 'node:crypto';
import type { AutomationClock } from './automationClock.js';
import { observeLifetime, assertScope, changeRoute, eventServiceSchema, RouteLifetimes, routeView, validateBindings,
  type Selection, type RouteAction } from './eventRoutePolicy.js';
export { eventServiceSchema };
import { AgentThreadStore, fault, receiptGeneration, sha256, type Binding, type Service } from './agentThreadStore.js';
import { AgentThreadTurns, type ThreadRuntime } from './agentThreadTurns.js';
import { z } from 'zod';
import { resolveUiLanguage, uiText } from '@cardbush/platform/i18n';
import { PERSONAL_ASSISTANT_SESSION, SUBAGENT_REMOTE_PROFILE, SUBAGENT_REMOTE_VERSION,
  type ScheduledEventTarget, type ScheduledTargetGrant, type ToolDefinition,
  agentThreadOperationSchema, type ModelRequest } from '@cardbush/bush-protocol';
import { eventGrantId, eventParent, localEventOwner, projectScope } from './eventOwner.js';
import type { RegisteredAgentEvents } from './registeredAgentEvents.js';
import { KeyedSerialQueue } from './keyedSerialQueue.js';
import { assistantDelegationOrigins } from './assistantDelegationOrigins.js';
import type { SubagentTaskStore } from './subagentTaskStore.js';
import type { ToolAdmissionDecision } from './toolRegistry.js';
import type { TeamWorkflowManager } from './teamWorkflow.js';
import { eventHash, type EventOccurrence } from './teamEvent.js';
import { teamResultNodeIds } from './teamResults.js';
import { canonicalJson, catalogPage, type CatalogQuery } from './catalogPage.js';

function registeredGrant(grant: ScheduledTargetGrant): grant is Extract<ScheduledTargetGrant, { destination: { target: 'agent' } }> {
  return 'destination' in grant && grant.destination.target === 'agent';
}
function requiredTools(binding: Binding | ScheduledTargetGrant) {
  const target = 'agent' in binding ? binding.agent.destination : 'team' in binding ? binding.team.destination :
    'destination' in binding ? binding.destination : undefined;
  if (target) return { delegate: target.target === 'agent' ? 'subagent' : 'team', reads: target.allowed_tools };
  if ('taskId' in binding) return { delegate: 'subagent', reads: binding.reads };
  if ('target' in binding && binding.target === 'child') return { delegate: 'subagent', reads: binding.allowed_tools };
}
const profile = { profile: SUBAGENT_REMOTE_PROFILE, version: SUBAGENT_REMOTE_VERSION };
const targetChanged = (error: unknown) => ['event_team_unavailable', 'event_member_unavailable', 'registered_agent_unavailable',
  'event_target_changed', 'event_tool_not_allowed', 'event_supervisor_unavailable', 'event_local_agent_required']
  .includes(String((error as { code?: string })?.code));
const routeIssues = (service: Service, threadId: string) =>
  service.issues && Object.hasOwn(service.issues, threadId) ? service.issues[threadId] : undefined;
type ListenerStop = 'mcp_events_terminated' | 'mcp_events_subscription_failed' | 'thread_message_conflict';
type Listener = { controller: AbortController; stopped?: ListenerStop };
function eventEnvelope(text: string) {
  // Only structured MCP Events have JSON identity. Resource and text inboxes stay byte-exact.
  let value: unknown;
  try { value = JSON.parse(text); } catch { return text; }
  return value && typeof value === 'object' ? canonicalJson(value) : text;
}
export type McpEventRoute = {
  threadId: string;
  arguments?: Record<string, unknown>;
  cursor: string | null;
  match?: Binding['match'];
  checkpoint(cursor: string | null): void;
  gap?(): void;
  stopped?(reason: ListenerStop): void;
};

export interface McpThreadEndpoint {
  serviceId: string;
  server: string;
  pluginId?: string;
  activationHash: string;
  fingerprint: string;
  actions: string[];
  event?: { name: string; inputSchema: Record<string, unknown>; payloadSchema?: Record<string, unknown>; description?: string;
    validate(args: Record<string, unknown>): Promise<void> };
  listen(onEvent: (event: { threadId: string; eventId: string; text: string }) => Promise<void>, signal: AbortSignal, routes: McpEventRoute[]): void;
  deliver?(result: { threadId: string; eventId: string; status: string; text?: string }, signal: AbortSignal): Promise<void>;
}

/** Durable service grants and message identity. Execution and terminal results belong to the existing subagent store. */
export class AgentThreadService {
  private readonly store: AgentThreadStore;
  private readonly turns: AgentThreadTurns;
  private readonly restored = new Set<string>();
  private readonly grants: RouteLifetimes;
  private readonly endpoints = new Map<string, McpThreadEndpoint>();
  private readonly listeners = new Map<string, Map<string, Listener>>();
  private readonly deliveries = new KeyedSerialQueue();

  constructor(file: string | undefined, private readonly tasks: SubagentTaskStore, private readonly runtime: ThreadRuntime & {
    agents?: RegisteredAgentEvents;
    conversation?: (parent: ModelRequest, event: EventOccurrence & { generation?: string }, signal: AbortSignal) => Promise<void>;
    activeOwner?: (parent: ModelRequest, required: ReturnType<typeof requiredTools>) => Promise<boolean>;
    notifyAssistant(id: string, origins: string[], content: string): void;
    reads?: (names: string[], parent?: ModelRequest) => ToolDefinition[];
    teams?: () => Pick<TeamWorkflowManager, 'bindEvent' | 'runEvent' | 'verifyEventGrant'>;
  }) {
    this.store = new AgentThreadStore(file);
    this.turns = new AgentThreadTurns(this.store, tasks, runtime);
    this.grants = new RouteLifetimes(tasks, (id, thread) => {
      const service = this.store.current(id);
      const active = service?.threads.find(t => t.threadId === thread.threadId && t.generation === thread.generation);
      if (service && active && active.state !== 'expired') this.updateRoute(service, active, 'expire');
    });
    for (const service of this.store.all()) if (service.mcp && service.parent && !service.revoked)
      for (const t of service.threads) if (t.lifetime && t.state !== 'expired') this.grants.watch(service, t);
  }

  /** Candidate launch hashes only. The live tool contract is verified separately before any resource read. */
  pluginSubscriptions() {
    const candidates = new Map<string, Set<string>>();
    for (const service of this.store.all()) {
      if (!service.mcp || !service.pluginId || !service.activationHash || !service.parent || service.revoked ||
        !service.threads.some(t => !t.state)) continue;
      const hashes = candidates.get(service.name) ?? new Set<string>();
      hashes.add(service.activationHash);
      candidates.set(service.name, hashes);
    }
    return candidates;
  }

  revokeSubscriptions(pluginId?: string) {
    for (const service of this.store.all()) {
      if (service.revoked || !service.parent || (pluginId !== undefined && (!service.mcp || service.pluginId !== pluginId))) continue;
      this.revoke(service);
    }
  }

  revokeOwner(sessionId: string) {
    for (const service of this.store.all())
      if (!service.revoked && service.parent?.sessionId === sessionId) this.revoke(service);
  }

  private disconnect(id: string) {
    this.listeners.get(id)?.forEach(listener => listener.controller.abort());
    this.listeners.delete(id);
  }

  private revoke(service: Service) {
    const revoked = { ...service, revoked: true, ...(service.mcp && {
      generation: randomUUID(), threads: [], positions: undefined, issues: undefined,
    }) };
    this.store.save(revoked, service);
    this.restored.delete(service.id);
    for (const t of service.threads) this.grants.stop(service.id, t);
    this.turns.revoke(service.id);
    this.disconnect(service.id);
    return this.view(revoked);
  }

  /** Only a live host connection can present a service. Catalog discovery alone grants no access. */
  attach(endpoint: McpThreadEndpoint) {
    const id = endpoint.serviceId;
    const existing = this.store.current(id);
    if (this.endpoints.has(id) || existing && (!existing.mcp || existing.sourceId)) throw fault('thread_service_conflict');
    // Legacy grants keep their original receipt namespace, cursors and filters.
    if (endpoint.event && existing?.parent && !existing.revoked && existing.authHash === endpoint.fingerprint &&
        existing.threads.some(t => !t.revision))
      this.store.save({ ...existing, configId: randomUUID(), threads: existing.threads.map(t =>
        t.revision ? t : { ...t, revision: randomUUID() }) }, existing);
    this.endpoints.set(id, endpoint);
    this.subscribe(id);
    if (endpoint.event) for (const service of this.store.all())
      if (service.sourceId === id) this.subscribe(service.id);
    return {
      close: () => {
        if (this.endpoints.get(id) !== endpoint) return;
        this.disconnect(id);
        for (const service of this.store.all()) if (service.sourceId === id) this.disconnect(service.id);
        this.endpoints.delete(id);
      },
      owns: (taskId: unknown) => Boolean(this.store.route(id, taskId)),
      identity: (request: ModelRequest, action: string) => {
        const service = this.store.current(id);
        const taskId = request.metadata.subagentTaskId;
        const receipt = this.store.route(id, taskId);
        const task = receipt && service?.parent && typeof taskId === 'string' && this.tasks.get(service.parent.sessionId, taskId);
        if (!service?.mcp || service.revoked || service.authHash !== endpoint.fingerprint ||
            this.endpoints.get(id) !== endpoint || !endpoint.actions.includes(action) ||
            !request.metadata.agentThreadServiceTurn || !receipt ||
            !service.threads.some(t => t.threadId === receipt.threadId && 'taskId' in t && t.state !== 'expired' &&
              !t.reads && t.contextId === request.sessionId) || !task || task.status !== 'running' ||
            task.childSessionId !== request.sessionId || task.childTurnId !== request.turnId) throw fault('thread_action_unavailable');
        return { threadId: receipt.threadId, eventId: receipt.messageId };
      },
    };
  }

  close() {
    this.grants.close();
    for (const id of this.listeners.keys()) this.disconnect(id);
    this.endpoints.clear();
    this.restored.clear();
    this.turns.close();
    this.store.close();
  }

  private updateRoute(service: Service, thread: Binding, action: RouteAction | 'expire') {
    if (action === 'delete' && service.threads.length === 1) return this.revoke(service);
    const updated = changeRoute(service, thread, action);
    this.store.save(updated, service);
    const listeners = this.listeners.get(service.id);
    listeners?.get(thread.threadId)?.controller.abort();
    listeners?.delete(thread.threadId);
    if (action === 'delete' || action === 'expire') this.grants.stop(service.id, thread);
    if (action === 'resume') this.subscribe(service.id);
    return this.view(updated);
  }

  private subscribe(id: string) {
    const service = this.store.current(id);
    const endpoint = this.endpoints.get(service?.sourceId ?? id);
    if (!endpoint || !service?.mcp || !service.parent || service.revoked ||
        service.authHash !== endpoint.fingerprint || (service.sourceId && !endpoint.event)) return;
    const listeners = this.listeners.get(id) ?? new Map<string, Listener>();
    this.listeners.set(id, listeners);
    const routes = service.threads.filter(t => !t.state && !routeIssues(service, t.threadId)?.includes('event_target_changed'));
    // Resource inboxes share a single watcher. MCP Events support independent stream cancellation.
    for (const group of endpoint.event ? routes.map(t => [t]) : [routes]) {
      const key = endpoint.event ? group[0]!.threadId : '';
      if (!group.length || listeners.has(key)) continue;
      const listener: Listener = { controller: new AbortController() };
      listeners.set(key, listener);
      this.listen(service, endpoint, group, listener);
    }
  }

  private listen(service: Service, endpoint: McpThreadEndpoint, routes: Binding[], listener: Listener) {
    const { signal } = listener.controller;
    const id = service.id;
    const currentRoute = (threadId: string) => {
      signal.throwIfAborted();
      const current = this.store.current(id);
      const thread = routes.find(t => t.threadId === threadId);
      const active = current?.threads.find(t => t.threadId === threadId);
      if (!current?.parent || current.revoked || !thread || !active || active.state ||
          current.generation !== service.generation || current.authHash !== endpoint.fingerprint ||
          thread.generation !== active.generation || active.revision !== thread.revision ||
          routeIssues(current, threadId)?.includes('event_target_changed')) throw fault('thread_service_unavailable');
      assertScope(this.tasks, current.parent.sessionId, active.lifetime);
      return { current, thread: active, parent: active.parent ?? current.parent };
    };
    const flag = (threadId: string, issue: 'mcp_events_gap' | 'event_target_changed') => {
      const { current } = currentRoute(threadId);
      const prior = routeIssues(current, threadId) ?? [];
      if (!prior.includes(issue)) this.store.save({ ...current, issues: { ...current.issues, [threadId]: [...prior, issue] } }, current);
    };
    // A conversation inbox owns one scheduler job. Serialize distinct events
    // for it while keeping unrelated routes and independent assignments concurrent.
    const inbox = routes.some(route => 'target' in route && route.target === 'conversation');
    endpoint.listen(({ threadId, eventId, text }) => this.deliveries.run(JSON.stringify([id, threadId, inbox ? null : eventId]), async () => {
      const { current, thread, parent } = currentRoute(threadId);
      const grantSignal = this.grants.watch(current, thread);
      grantSignal.throwIfAborted();
      if (current.sourceId && (eventGrantId(current.sourceId, parent) !== id ||
          this.runtime.activeOwner && !await this.runtime.activeOwner(parent, requiredTools(thread)))) {
        flag(threadId, 'event_target_changed');
        throw fault('event_target_changed');
      }
      signal.throwIfAborted();
      grantSignal.throwIfAborted();
      const envelope = endpoint.event ? eventEnvelope(text) : text;
      const receipt = this.store.admit(current, thread, eventId, envelope, text);
      if (receipt.state === 'delivered') return;
      let blockAfterAck = false;
      if ('agent' in thread || ('target' in thread && thread.target === 'conversation')) {
        let completed = receipt.state === 'submitted';
        if (receipt.state === 'pending') {
          const occurrence = { id: receipt.taskId, source: endpoint.serviceId, eventId, route: threadId, text: envelope };
          try {
            if ('agent' in thread) {
              if (!this.runtime.agents) throw fault('event_local_agent_required');
              await this.runtime.agents.run(parent, thread.agent, occurrence, grantSignal);
            } else {
              if (!this.runtime.conversation) throw fault('event_target_changed');
              await this.runtime.conversation(parent, { ...occurrence, generation: receiptGeneration(current, thread) }, grantSignal);
            }
            completed = true;
          } catch (error) {
            grantSignal.throwIfAborted();
            if (targetChanged(error)) {
              flag(threadId, 'event_target_changed');
              throw fault('event_target_changed');
            }
            if ((error as { code?: string }).code !== 'event_child_incomplete') throw error;
          }
          grantSignal.throwIfAborted();
          this.store.transition(receipt.taskId, completed ? 'submitted' : 'failed', true);
        }
        signal.throwIfAborted();
        await endpoint.deliver?.({ threadId, eventId, status: completed ? 'completed' : 'failed' }, signal);
      } else if ('team' in thread) {
        if (!this.runtime.teams || !endpoint.event) throw fault('event_team_unavailable');
        // A transport reconnect is not a revocation. Let admitted Team work
        // finish and rejoin it by durable receipt ID when the source replays.
        // After completion only the external ACK is outstanding. A missing
        // run archive must never turn a retry of the ACK into a fresh launch.
        let completed = receipt.state === 'submitted';
        if (receipt.state === 'pending') {
          try {
            const run = await this.runtime.teams().runEvent(parent, thread.team, {
              id: receipt.taskId, eventId, source: id, route: threadId,
              // The durable Team launch fingerprint must agree with the admission ledger.
              text: receipt.digest === sha256(envelope) ? envelope : text,
            }, grantSignal);
            completed = run.status === 'completed';
          } catch (error) {
            if (!targetChanged(error)) throw error;
            flag(threadId, 'event_target_changed');
            throw fault('event_target_changed');
          }
          grantSignal.throwIfAborted();
          this.store.transition(receipt.taskId, completed ? 'submitted' : 'failed', true);
        }
        // A change between nodes settles the run as failed instead of throwing at
        // admission. Recheck the actual grant, including when replaying a lost ACK.
        // A model failure alone must never disable the subscription.
        if (!completed) {
          try { await this.runtime.teams().verifyEventGrant(thread.team); }
          catch (error) {
            if (!targetChanged(error)) throw error;
            blockAfterAck = true;
          }
        }
        signal.throwIfAborted();
        await endpoint.deliver?.({ threadId, eventId, status: completed ? 'completed' : 'failed' }, signal);
      } else if ('target' in thread) {
        // A plugin may notify the local Assistant. The Assistant's conversation is never an outbound reply.
        if (receipt.state === 'pending') {
          this.runtime.notifyAssistant(receipt.taskId, thread.origins, JSON.stringify({
            type: 'mcp_resource_event', server: endpoint.server, threadId, eventId, text,
          }));
          this.store.transition(receipt.taskId, 'submitted', true);
        }
        await endpoint.deliver?.({ threadId, eventId, status: 'accepted' }, signal);
      } else {
        if (receipt.state === 'pending') this.turns.enqueue(current, thread, receipt.taskId, text,
          { server: endpoint.server, actions: thread.reads ? [] : endpoint.actions, reads: thread.reads, signal, grantSignal });
        const result = await this.turns.observe(current, thread, eventId, signal, 'terminal');
        signal.throwIfAborted();
        await endpoint.deliver?.({ threadId, eventId, status: result.status,
          ...(result.status === 'completed' ? { text: result.output } : {}) }, signal);
      }
      signal.throwIfAborted();
      this.store.transition(receipt.taskId, 'delivered');
      if (blockAfterAck) {
        flag(threadId, 'event_target_changed');
        throw fault('event_target_changed');
      }
    }), signal, routes.map(({ threadId, arguments: args, match }) => ({
      threadId, arguments: args, match,
      cursor: service.positions && Object.hasOwn(service.positions, threadId) ? service.positions[threadId] : null,
      gap: () => flag(threadId, 'mcp_events_gap'),
      stopped: reason => {
        // A dead stream cannot mark a replacement listener, or revoke already admitted work.
        if (signal.aborted) return;
        listener.stopped = reason;
        listener.controller.abort();
      },
      checkpoint: cursor => {
        const { current: grant } = currentRoute(threadId);
        if (grant.positions?.[threadId] !== cursor)
          this.store.save({ ...grant, positions: { ...grant.positions, [threadId]: cursor } }, grant);
      },
    })));
  }

  private view(service: Service) {
    return { ...profile, serviceId: service.sourceId ?? service.id, status: service.revoked ? 'revoked' : service.parent ? 'bound' : 'pending',
      threads: service.revoked ? [] : service.threads.map(t => service.mcp
        ? routeView(t, routeIssues(service, t.threadId), this.listeners.get(service.id)?.get(t.threadId)?.stopped)
        : { threadId: t.threadId }) };
  }

  private readTools(names: string[] | undefined, parent?: ModelRequest) {
    if (!names?.length) return [];
    if (!this.runtime.reads) throw fault('event_tool_not_allowed');
    return this.runtime.reads(names, parent);
  }

  private async resolveTargets(service: Service, routes: Selection['routes'], owner: string, request: ModelRequest, event?: McpThreadEndpoint['event']) {
    if (service.revoked || service.parent && service.parent.sessionId !== owner) throw fault('thread_service_unavailable');
    if (!routes) return service.threads;
    const threads = await Promise.all(routes.map(async (route): Promise<Binding> => {
      const { lifetime, match } = route;
      if (!event && (!route.thread_id || route.arguments || lifetime || match || 'allowed_tools' in route)) throw fault('thread_invalid_route');
      assertScope(this.tasks, owner, lifetime);
      const filters = event ? { arguments: route.arguments ?? {}, ...(lifetime && { lifetime }), ...(match && { match }) } : {};
      if ('target' in route && route.target === 'conversation') {
        if (!service.sourceId || !event || !this.runtime.conversation) throw fault('thread_invalid_route');
        return { threadId: route.thread_id ?? eventHash(['conversation', route.arguments ?? {}, match]),
          target: 'conversation', ...filters };
      }
      if ('target' in route && route.target === 'agent') {
        if (!service.mcp || !event || !this.runtime.agents) throw fault('thread_invalid_route');
        const { thread_id, arguments: args = {}, match: _, lifetime: __, ...destination } = route;
        const agent = await this.runtime.agents.bind(destination, request);
        return { threadId: thread_id ?? eventHash([destination, args, match]), ...filters, agent };
      }
      if ('target' in route && route.target !== 'assistant') {
        if (!service.mcp || !event || !this.runtime.teams) throw fault('thread_invalid_route');
        const { thread_id, arguments: args = {}, match: _, lifetime: __, ...destination } = route;
        const team = await this.runtime.teams().bindEvent(destination, request);
        return { threadId: thread_id ?? eventHash(match ? [destination, args, match] : [destination, args]), ...filters, team };
      }
      const threadId = route.thread_id ?? ('target' in route
        ? event && (match || route.arguments) ? eventHash(['assistant', route.arguments, match]) : 'assistant'
        : sha256(route.task_id));
      if ('target' in route) {
        const origins = assistantDelegationOrigins(request).originMessageIds;
        if (service.sourceId || !service.mcp || !request.metadata.assistantUserRequest || !origins?.length) throw fault('thread_assistant_origin_required');
        return { threadId, target: route.target, origins, ...filters };
      }
      const taskId = route.task_id;
      const task = this.tasks.get(owner, taskId);
      if (!task || task.origin === 'team' || task.teamId) throw fault('thread_not_owned');
      if (task.inheritContext) throw fault('event_fork_not_allowed');
      if (service.sourceId && this.endpoints.get(service.sourceId)?.deliver) throw fault('event_tool_not_allowed');
      if (service.mcp && task.remote) throw fault('thread_local_worker_required');
      if (route.allowed_tools?.length) {
        if (this.endpoints.get(service.sourceId ?? service.id)?.deliver) throw fault('event_tool_not_allowed');
        this.readTools(route.allowed_tools, request);
      }
      return { threadId, taskId, contextId: task.childSessionId, ...filters,
        ...(service.sourceId || route.allowed_tools ? { reads: route.allowed_tools ?? [] } : {}) };
    }));
    validateBindings(threads, !!event);
    this.store.assertAvailable(service.id, owner, threads);
    if (service.parent && !event && JSON.stringify(threads) !== JSON.stringify(service.threads)) throw fault('thread_service_already_bound');
    return threads;
  }

  private isOwner(request: ModelRequest) {
    return localEventOwner(request);
  }

  private owner(request: ModelRequest) {
    if (!this.isOwner(request)) throw fault('event_service_owner_required');
  }

  private liveSources(request: ModelRequest) {
    return [...this.endpoints.values()].filter(endpoint => request.sessionId === PERSONAL_ASSISTANT_SESSION || endpoint.event)
      .map(endpoint => {
      const id = eventGrantId(endpoint.serviceId, request);
      const service = this.store.current(id);
      const listeners = this.listeners.get(id);
      const status = !service ? 'pending' : service.revoked ? 'revoked' : service.authHash !== endpoint.fingerprint ? 'changed'
        : service.issues || [...(listeners?.values() ?? [])].some(listener => listener.stopped) ? 'attention' : 'bound';
      // The legacy status describes the grant, not transport connectivity.
      return { endpoint, service, status, subscription_status: status === 'pending' ? 'unsubscribed' : status };
    });
  }

  /** Search exposes source metadata, never a grant, its filters or its recipients. */
  discoverEvents(request: ModelRequest) {
    if (!this.isOwner(request)) return [];
    return this.liveSources(request).flatMap(({ endpoint, status, subscription_status }) => endpoint.event ? [{
      server: endpoint.server, id: endpoint.serviceId, status, subscription_status, name: endpoint.event.name,
      description: endpoint.event.description ?? '', inputSchema: endpoint.event.inputSchema,
    }] : []);
  }

  watchScheduled(lifetime: NonNullable<ScheduledTargetGrant['lifetime']>, scheduler: AutomationClock,
    now: () => number, signal: AbortSignal, end: () => void, owner: string = PERSONAL_ASSISTANT_SESSION) {
    observeLifetime(lifetime, this.tasks, owner, scheduler, now, signal, end);
  }

  async scheduledGrant(request: ModelRequest, selection: ScheduledEventTarget,
    input: unknown, now = Date.now()): Promise<{ grant: ScheduledTargetGrant; capability: string }> {
    const { lifetime, ...target } = selection;
    assertScope(this.tasks, request.sessionId, lifetime, now);
    this.owner(request);
    if (request.sessionId === PERSONAL_ASSISTANT_SESSION && !request.metadata.assistantUserRequest) throw fault('event_service_owner_required');
    let grant: ScheduledTargetGrant;
    if (target.target === 'child') {
      const task = this.tasks.get(request.sessionId, target.task_id);
      if (!task || task.teamId || task.origin === 'team' || task.remote) throw fault('thread_not_owned');
      if (task.inheritContext) throw fault('event_fork_not_allowed');
      this.readTools(target.allowed_tools, request);
      grant = { ...target, contextId: task.childSessionId };
    } else if (target.target === 'agent') {
      if (!this.runtime.agents) throw fault('event_local_agent_required');
      grant = await this.runtime.agents.bind(target, request);
    } else {
      if (!this.runtime.teams) throw fault('event_team_unavailable');
      grant = await this.runtime.teams().bindEvent(target, request);
    }
    if (lifetime) grant.lifetime = lifetime;
    return { grant, capability: 'event-target:' + eventHash([request.sessionId, projectScope(request.metadata), input, grant]) };
  }

  async dispatchScheduled(parent: ModelRequest, grant: ScheduledTargetGrant, event: EventOccurrence, signal: AbortSignal, now = Date.now()) {
    assertScope(this.tasks, parent.sessionId, grant.lifetime, now);
    if (parent.sessionId !== PERSONAL_ASSISTANT_SESSION && (!this.isOwner(parent) ||
        this.runtime.activeOwner && !await this.runtime.activeOwner(parent, requiredTools(grant)))) throw fault('event_service_owner_required');
    signal.throwIfAborted();
    if ('destination' in grant) {
      if (registeredGrant(grant)) {
        if (!this.runtime.agents) throw fault('event_local_agent_required');
        return this.runtime.agents.run(parent, grant, event, signal);
      }
      if (!this.runtime.teams) throw fault('event_team_unavailable');
      const run = await this.runtime.teams().runEvent(parent, grant, event, signal);
      if (run.status !== 'completed') throw fault('event_team_' + run.status);
      const results = new Set(teamResultNodeIds(run));
      return { id: run.id, text: run.nodes.filter(n => results.has(n.id)).map(n =>
        n.output.trim() || n.delivery?.submission?.summary).join('\n') };
    }
    const owner = parent.sessionId, task = this.tasks.get(owner, grant.task_id);
    if (!task || task.inheritContext || task.childSessionId !== grant.contextId || task.teamId || task.origin === 'team' || task.remote)
      throw fault('thread_not_owned');
    if (!this.tasks.get(owner, event.id)) {
      await this.runtime.enqueue({ ...parent, tools: this.readTools(grant.allowed_tools, parent), messages: [],
        metadata: owner === PERSONAL_ASSISTANT_SESSION ? { allowedSkills: [] } : eventParent(parent).metadata, permissionMode: 'ask_for_approval' },
        grant.task_id, event.id, event.text, () => signal.throwIfAborted(),
        { server: '', actions: [], reads: grant.allowed_tools ?? [], grantSignal: signal });
    }
    await this.tasks.waitForCompletion(owner, event.id, signal);
    const completed = this.tasks.get(owner, event.id);
    if (completed?.status !== 'completed') throw fault('event_child_incomplete');
    return { id: event.id, text: completed.finalResponse ?? '' };
  }

  private async targets(request: ModelRequest, selection: Selection, operation?: string) {
    const source = selection.id!;
    const id = eventGrantId(source, request);
    const endpoint = this.endpoints.get(source);
    const previous = this.store.current(id);
    if (previous && (previous.sourceId ?? previous.id) !== source ||
        id !== source && (selection.routes && !endpoint?.event || !endpoint && !previous)) throw fault('thread_service_unavailable');
    if (selection.routes && endpoint?.event && request.sessionId === PERSONAL_ASSISTANT_SESSION &&
        !request.metadata.assistantUserRequest && selection.routes.some(t => 'target' in t && t.target !== 'assistant'))
      throw fault('event_service_owner_required');
    const renew = Boolean(previous?.revoked && previous.mcp && selection.routes && endpoint?.event);
    const service: Service | undefined = (renew ? undefined : previous) ?? (endpoint && {
      generation: previous?.generation,
      id, ...(id !== source && { sourceId: source }), name: endpoint.server, authHash: endpoint.fingerprint, mcp: true, expiresAt: 0, threads: [],
      pluginId: endpoint.pluginId, activationHash: endpoint.activationHash,
    });
    if (!service || (!service.parent && !selection.routes)) throw fault('thread_service_unavailable');
    if (service.mcp && selection.routes && endpoint?.fingerprint !== service.authHash) throw fault('thread_service_changed');
    const action = selection.routes ? 'subscribe' : operation ?? 'delete';
    const control = selection.route_id !== undefined;
    if (control !== (selection.expected_revision !== undefined) || (control && (selection.routes || !service.mcp)) ||
        (!selection.routes && action !== 'delete' && (!control || !['pause','resume'].includes(action)))) throw fault('thread_invalid_route');
    if (service.revoked || service.parent && service.parent.sessionId !== request.sessionId) throw fault('thread_service_unavailable');
    const threads = control ? service.threads.filter(t => t.threadId === selection.route_id)
      : await this.resolveTargets(service, selection.routes, request.sessionId, request, endpoint?.event);
    if (control) {
      const t = threads[0];
      if (!t || t.revision !== selection.expected_revision) throw fault('event_service_changed');
      const stopped = !t.state && this.listeners.get(id)?.get(t.threadId)?.stopped;
      if (action === 'resume' && t.state !== 'paused' && !stopped || action === 'pause' && t.state) throw fault('event_route_state');
      if (action !== 'delete') assertScope(this.tasks, request.sessionId, t.lifetime);
      if (action === 'resume' && routeIssues(service, t.threadId)?.includes('event_target_changed')) throw fault('event_target_changed');
    }
    const incremental = !!(endpoint?.event && selection.routes);
    if (incremental) {
      if (threads.some(t => service.threads.some(old => old.threadId === t.threadId))) throw fault('event_service_changed');
      validateBindings([...service.threads, ...threads], true);
    }
    const latest = this.store.current(id);
    if (previous?.configId !== latest?.configId || previous?.generation !== latest?.generation || previous?.revoked !== latest?.revoked ||
      !!previous?.parent !== !!latest?.parent || endpoint !== this.endpoints.get(source)) throw fault('event_service_changed');
    const scope = [action, service.id, service.generation, service.authHash, control ? null : service.configId];
    // One explicit capability per rule. A partial answer cannot authorize omitted rules or be reused for another target.
    const capabilities = incremental
      ? threads.map(t => 'agent-thread:route:' + eventHash([...scope, t]))
      : ['agent-thread:' + eventHash([...scope, threads])];
    return { capabilities, action, service, threads, endpoint, previous, incremental, control };
  }

  async authorize(request: ModelRequest, selection: Selection, operation?: string): Promise<ToolAdmissionDecision> {
    this.owner(request);
    if (!selection.id) return { kind: 'allow' };
    const { capabilities, action, service, threads, endpoint, control } = await this.targets(request, selection, operation);
    if (selection.routes && endpoint?.event) {
      for (const thread of threads) await endpoint.event.validate(thread.arguments ?? {});
    }
    const t = uiText(resolveUiLanguage(request.metadata.uiLanguage));
    const assistant = threads.some(thread => 'target' in thread && thread.target === 'assistant');
    const count = threads.length - Number(assistant);
    const prompt = service.sourceId ? 'agentThread.approveLocalEvents'
      : threads.some(thread => 'team' in thread || 'agent' in thread) ? 'agentThread.approveTeamEvents'
      : endpoint?.event && !endpoint.deliver && count ? (assistant ? 'agentThread.approveEventsBoth' : 'agentThread.approveEvents')
      : assistant ? (count ? 'agentThread.approveMcpBoth' : 'agentThread.approveMcpAssistant')
      : service.mcp ? 'agentThread.approveMcp' : 'agentThread.approveBind';
    const name = endpoint?.event ? service.name + ' / ' + endpoint.event.name : service.name;
    return { kind: 'ask', request: { requiresHuman: true, capabilityIds: capabilities, actions: ['assistant.event.' + action],
      reason: control && action !== 'delete' ? t(action === 'pause' ? 'agentThread.pauseRoute' : 'agentThread.resumeRoute', { name })
        : control ? t('agentThread.deleteRoute', { name }) : selection.routes ? t(prompt, { name, count }) : t('agentThread.approveRevoke', { name }),
      targets: [{ kind: 'opaque', value: name + ' (' + (service.sourceId ?? service.id) + ')' },
        ...(service.mcp && threads.some(t => 'taskId' in t && !t.reads) ? endpoint?.actions ?? [] : []).map(value => ({ kind: 'opaque' as const, value })),
        ...threads.map(thread => ({ kind: 'opaque' as const, value: thread.threadId + ': ' +
          ('target' in thread ? (thread.target === 'assistant' ? 'Assistant' : request.sessionId) : 'agent' in thread ? JSON.stringify(thread.agent.destination) + ' @' + thread.agent.revision : 'team' in thread ? JSON.stringify(thread.team.destination) + ' @' + thread.team.revision :
            (this.tasks.get(request.sessionId, thread.taskId)?.agentName ?? thread.taskId) + ' (' + thread.taskId + ')') +
          ('agent' in thread && thread.agent.readWorkspaceDir ? ' workspaceDir=' + JSON.stringify(thread.agent.readWorkspaceDir) : '') +
          ('team' in thread && thread.team.readWorkspaceDir ? ' workspaceDir=' + JSON.stringify(thread.team.readWorkspaceDir) : '') +
          (thread.arguments ? ' ' + JSON.stringify(thread.arguments) : '') +
          (thread.match ? ' match=' + JSON.stringify(thread.match) : '') +
          (thread.lifetime ? ' lifetime=' + JSON.stringify(thread.lifetime) : '') +
          ('reads' in thread ? ' allowed_tools=' + JSON.stringify(thread.reads) : '') }))] } };
  }

  listServices(request: ModelRequest, page: CatalogQuery, id?: string) {
    this.owner(request);
    const services = this.liveSources(request).filter(({ endpoint }) => !id || endpoint.serviceId === id).map(({ endpoint, service, status, subscription_status }) => {
      return { id: endpoint.serviceId, server: endpoint.server, actions: endpoint.actions, status, connected: true, subscription_status,
        ...(service?.parent && !service.revoked && { routes: this.view(service).threads }),
        ...(endpoint.event && { event: endpoint.event.name, ...(endpoint.event.description && { description: endpoint.event.description }),
          inputSchema: endpoint.event.inputSchema, ...(endpoint.event.payloadSchema && { payloadSchema: endpoint.event.payloadSchema }), returns_final: Boolean(endpoint.deliver) }) };
    });
    for (const service of this.store.all()) {
      const source = service.sourceId ?? service.id;
      if ((!id || source === id) && service.mcp && !service.revoked && service.parent?.sessionId === request.sessionId &&
          service.id === eventGrantId(source, request) && !this.endpoints.has(source))
        services.push({ id: source, server: service.name, actions: [], status: 'offline', connected: false,
          subscription_status: service.issues ? 'attention' : 'bound', routes: this.view(service).threads });
    }
    if (page.limit !== undefined || page.offset !== undefined || page.query !== undefined) {
      const { items, ...info } = catalogPage(services, { ...page, query: page.query === '*' ? undefined : page.query },
        item => [item.id, item.server, item.event, item.description].join(' '));
      return { ...info, services: items };
    }
    return { services };
  }

  async manage(request: ModelRequest, selection: Selection, capabilityIds: string[], operation?: string) {
    this.owner(request);
    if (!selection.id) throw fault('thread_invalid_route');
    const { capabilities, service, threads, endpoint, previous, incremental, control, action } =
      await this.targets(request, selection, operation);
    if (!capabilityIds.length || capabilityIds.some(c => !capabilities.includes(c)) || this.endpoints.get(service.sourceId ?? service.id) !== endpoint)
      throw fault('event_service_changed');
    if (control) return this.updateRoute(service, threads[0]!, action as RouteAction);
    if (!selection.routes) return this.revoke(service);
    if (service.parent && !incremental) return this.view(service);
    const approved = incremental ? threads.filter((_, i) => capabilityIds.includes(capabilities[i]!)).map(t =>
      ({ ...t, generation: randomUUID(), revision: randomUUID() })) : threads;
    for (const t of approved) assertScope(this.tasks, request.sessionId, t.lifetime);
    const parent = eventParent(request);
    // An increment may come from a later request with a different project or model.
    // Keep the minimal launch context pinned to its own grant, never the first sibling.
    const additions = incremental && service.parent ? approved.map(t => ({ ...t, parent })) : approved;
    const bound = { ...service, parent: service.parent ?? parent, threads: [...service.threads, ...additions],
      ...(incremental && { configId: randomUUID() }) };
    this.store.save(bound, previous);
    if (service.mcp) {
      for (const t of approved) if (t.lifetime) this.grants.watch(bound, t);
      this.subscribe(service.id);
    }
    return { ...this.view(bound), ...(incremental && {
      added: approved.map(t => t.threadId), declined: threads.filter(t => !approved.some(a => a.threadId === t.threadId)).map(t => t.threadId),
    }) };
  }

  async command(input: unknown, signal?: AbortSignal) {
    const { authorization, request } = z.object({ authorization: z.string().regex(/^[a-f0-9]{64}$/), request: agentThreadOperationSchema }).strict().parse(input);
    signal?.throwIfAborted();
    const authHash = sha256(authorization), service = this.store.current(request.serviceId);
    if (service?.mcp || this.endpoints.has(request.serviceId)) throw fault('thread_service_unauthorized');
    if (service && !timingSafeEqual(Buffer.from(service.authHash), Buffer.from(authHash))) throw fault('thread_service_unauthorized');
    if (request.operation === 'prepare') {
      if (service) {
        if (service.name !== request.name) throw fault('thread_service_conflict');
        return this.view(service);
      }
      if (this.store.all().filter(item => !item.parent && item.expiresAt > Date.now()).length >= 64) throw fault('thread_service_capacity');
      const pending: Service = { id: request.serviceId, name: request.name, authHash, expiresAt: Date.now() + 15 * 60_000, threads: [] };
      this.store.save(pending); return this.view(pending);
    }
    if (!service) throw fault('thread_service_unauthorized');
    if (request.operation === 'list') return this.view(service);
    const thread = service.threads.find(item => item.threadId === request.threadId);
    if (!service.parent || service.revoked || !thread || !('taskId' in thread)) throw fault('thread_service_unavailable');
    // Restore the durable queue once per service and host, before admitting any newer messages.
    if (!this.restored.has(service.id)) {
      for (const item of this.store.pending(service.id)) {
        const route = service.threads.find(candidate => candidate.threadId === item.threadId);
        if (route && 'taskId' in route) this.turns.enqueue(service, route, item.taskId, item.text);
      }
      this.restored.add(service.id);
    }
    if (request.operation === 'message') {
      const receipt = this.store.admit(service, thread, request.messageId, request.text);
      if (receipt.state === 'pending') this.turns.enqueue(service, thread, receipt.taskId, request.text);
    }
    return { ...profile, ...await this.turns.observe(service, thread, request.messageId, signal,
      request.operation === 'observe' ? request : undefined) };
  }
}
