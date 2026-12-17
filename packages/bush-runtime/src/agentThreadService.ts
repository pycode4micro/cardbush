import { randomUUID, timingSafeEqual } from 'node:crypto';
import { AgentThreadStore, fault, sha256, type Binding, type Service } from './agentThreadStore.js';
import { AgentThreadTurns, type ThreadRuntime } from './agentThreadTurns.js';
import { z } from 'zod';
import { resolveUiLanguage, uiText } from '@cardbush/platform/i18n';
import { PERSONAL_ASSISTANT_SESSION, SUBAGENT_REMOTE_PROFILE, SUBAGENT_REMOTE_VERSION,
  agentThreadOperationSchema, type ModelRequest } from '@cardbush/bush-protocol';
import { isLocalRequest } from './hostAgentContext.js';
import { assistantDelegationOrigins } from './assistantDelegationOrigins.js';
import type { SubagentTaskStore } from './subagentTaskStore.js';
import type { ToolAdmissionDecision } from './toolRegistry.js';

const profile = { profile: SUBAGENT_REMOTE_PROFILE, version: SUBAGENT_REMOTE_VERSION };
const route = {
  thread_id: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/).optional().describe('Service thread key. Required for resource inboxes and first-party services.'),
  arguments: z.record(z.string(), z.unknown()).optional().describe('MCP Events subscription filters for this target, following the advertised inputSchema.'),
};
export const eventServiceSchema = z.object({
  id: z.string().uuid().optional(),
  routes: z.array(z.union([
    z.object({ ...route, task_id: z.string().trim().min(1).max(256) }).strict(),
    z.object({ ...route, target: z.literal('assistant') }).strict(),
  ])).min(1).max(24).optional(),
}).strict().describe('Local Assistant only. List with service={} to discover event sources and actions. Subscribe with id and routes to distinct owned local children or Assistant (notifications only). Delete with id to revoke, including offline. Requires user approval.');
type Selection = z.infer<typeof eventServiceSchema>;
export function validServiceAction(action: string, service: Selection) {
  if (action === 'list') return !service.id && !service.routes;
  return Boolean(service.id && (action === 'subscribe' ? service.routes : action === 'delete' && !service.routes));
}

export type McpEventRoute = {
  threadId: string;
  arguments?: Record<string, unknown>;
  cursor: string | null;
  checkpoint(cursor: string | null): void;
};

export interface McpThreadEndpoint {
  serviceId: string;
  server: string;
  pluginId?: string;
  activationHash: string;
  fingerprint: string;
  actions: string[];
  event?: { name: string; inputSchema: Record<string, unknown>; description?: string;
    validate(args: Record<string, unknown>): Promise<void> };
  listen(onEvent: (event: { threadId: string; eventId: string; text: string }) => Promise<void>, signal: AbortSignal, routes: McpEventRoute[]): void;
  deliver?(result: { threadId: string; eventId: string; status: string; text?: string }, signal: AbortSignal): Promise<void>;
}

/** Durable service grants and message identity. Execution and terminal results belong to the existing subagent store. */
export class AgentThreadService {
  private readonly store: AgentThreadStore;
  private readonly turns: AgentThreadTurns;
  private readonly restored = new Set<string>();
  private readonly endpoints = new Map<string, { endpoint: McpThreadEndpoint; subscription?: AbortController }>();

  constructor(file: string | undefined, private readonly tasks: SubagentTaskStore, private readonly runtime: ThreadRuntime & {
    notifyAssistant(id: string, origins: string[], content: string): void;
  }) {
    this.store = new AgentThreadStore(file);
    this.turns = new AgentThreadTurns(this.store, tasks, runtime);
  }

  /** Candidate launch hashes only. The live tool contract is verified separately before any resource read. */
  pluginSubscriptions() {
    const candidates = new Map<string, Set<string>>();
    for (const service of this.store.all()) {
      if (!service.mcp || !service.pluginId || !service.activationHash || !service.parent || service.revoked) continue;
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

  private revoke(service: Service) {
    const revoked = { ...service, revoked: true, ...(service.mcp && {
      generation: randomUUID(), threads: [], positions: undefined,
    }) };
    this.store.save(revoked);
    this.restored.delete(service.id);
    this.turns.revoke(service.id);
    const live = this.endpoints.get(service.id);
    live?.subscription?.abort();
    if (live) live.subscription = undefined;
    return this.view(revoked);
  }

  /** Only a live host connection can present a service. Catalog discovery alone grants no access. */
  attach(endpoint: McpThreadEndpoint) {
    const id = endpoint.serviceId;
    const existing = this.store.current(id);
    if (this.endpoints.has(id) || existing && !existing.mcp) throw fault('thread_service_conflict');
    this.endpoints.set(id, { endpoint });
    this.subscribe(id);
    return {
      close: () => {
        const live = this.endpoints.get(id);
        if (live?.endpoint !== endpoint) return;
        live.subscription?.abort();
        this.endpoints.delete(id);
      },
      owns: (taskId: unknown) => Boolean(this.store.route(id, taskId)),
      identity: (request: ModelRequest, action: string) => {
        const service = this.store.current(id);
        const taskId = request.metadata.subagentTaskId;
        const receipt = this.store.route(id, taskId);
        const task = receipt && service?.parent && typeof taskId === 'string' && this.tasks.get(service.parent.sessionId, taskId);
        if (!service?.mcp || service.revoked || service.authHash !== endpoint.fingerprint ||
            this.endpoints.get(id)?.endpoint !== endpoint || !endpoint.actions.includes(action) ||
            !request.metadata.agentThreadServiceTurn || !receipt || !task || task.status !== 'running' ||
            task.childSessionId !== request.sessionId || task.childTurnId !== request.turnId) throw fault('thread_action_unavailable');
        return { threadId: receipt.threadId, eventId: receipt.messageId };
      },
    };
  }

  close() {
    for (const live of this.endpoints.values()) live.subscription?.abort();
    this.endpoints.clear();
    this.restored.clear();
    this.turns.close();
    this.store.close();
  }

  private subscribe(id: string) {
    const live = this.endpoints.get(id), service = this.store.current(id);
    if (!live || live.subscription || !service?.mcp || !service.parent || service.revoked ||
        service.authHash !== live.endpoint.fingerprint) return;
    const { endpoint } = live;
    live.subscription = new AbortController();
    const { signal } = live.subscription;
    endpoint.listen(async ({ threadId, eventId, text }) => {
      signal.throwIfAborted();
      const current = this.store.current(id);
      const thread = current?.threads.find(item => item.threadId === threadId);
      if (!current?.parent || current.revoked || !thread) throw fault('thread_service_unavailable');
      const receipt = this.store.admit(current, thread, eventId, text);
      if (receipt.state === 'delivered') return;
      if ('target' in thread) {
        // A plugin may notify the local Assistant. The Assistant's conversation is never an outbound reply.
        this.runtime.notifyAssistant(receipt.taskId, thread.origins, JSON.stringify({
          type: 'mcp_resource_event', server: endpoint.server, threadId, eventId, text,
        }));
        await endpoint.deliver?.({ threadId, eventId, status: 'accepted' }, signal);
      } else {
        if (receipt.state === 'pending') this.turns.enqueue(current, thread, receipt.taskId, text,
          { server: endpoint.server, actions: endpoint.actions, signal });
        const result = await this.turns.observe(current, thread, eventId, signal, 'terminal');
        signal.throwIfAborted();
        await endpoint.deliver?.({ threadId, eventId, status: result.status,
          ...(result.status === 'completed' ? { text: result.output } : {}) }, signal);
      }
      signal.throwIfAborted();
      this.store.transition(receipt.taskId, 'delivered');
    }, signal, service.threads.map(({ threadId, arguments: args }) => ({
      threadId, arguments: args,
      cursor: service.positions && Object.hasOwn(service.positions, threadId) ? service.positions[threadId] : null,
      checkpoint: cursor => {
        signal.throwIfAborted();
        const grant = this.store.current(id);
        if (!grant?.parent || grant.revoked || grant.authHash !== endpoint.fingerprint) throw fault('thread_service_unavailable');
        if (grant.positions?.[threadId] !== cursor)
          this.store.save({ ...grant, positions: { ...grant.positions, [threadId]: cursor } });
      },
    })));
  }

  private view(service: Service) {
    return { ...profile, serviceId: service.id, status: service.revoked ? 'revoked' : service.parent ? 'bound' : 'pending',
      threads: service.revoked ? [] : service.threads.map(({ threadId }) => ({ threadId })) };
  }

  private resolveTargets(service: Service, routes: Selection['routes'], owner: string, request: ModelRequest, event?: McpThreadEndpoint['event']) {
    if (service.revoked || service.parent && service.parent.sessionId !== owner) throw fault('thread_service_unavailable');
    if (!routes) return service.threads;
    const threads = routes.map((route): Binding => {
      if (!event && (!route.thread_id || route.arguments)) throw fault('thread_invalid_route');
      const threadId = route.thread_id ?? ('target' in route ? 'assistant' : sha256(route.task_id));
      const filters = event ? { arguments: route.arguments ?? {} } : {};
      if ('target' in route) {
        const origins = assistantDelegationOrigins(request).originMessageIds;
        if (!service.mcp || !request.metadata.assistantUserRequest || !origins?.length) throw fault('thread_assistant_origin_required');
        return { threadId, target: route.target, origins, ...filters };
      }
      const taskId = route.task_id;
      const task = this.tasks.get(owner, taskId);
      if (!task || task.origin === 'team' || task.teamId) throw fault('thread_not_owned');
      if (service.mcp && task.remote) throw fault('thread_local_worker_required');
      return { threadId, taskId, contextId: task.childSessionId, ...filters };
    });
    if (new Set(threads.map(t => t.threadId)).size !== threads.length || new Set(threads.map(t => 'contextId' in t ? t.contextId : owner)).size !== threads.length)
      throw fault('duplicate_thread_binding');
    if (this.store.all().some(item => item.id !== service.id && item.parent?.sessionId === owner && !item.revoked &&
      item.threads.some(bound => 'contextId' in bound && threads.some(candidate => 'contextId' in candidate && candidate.contextId === bound.contextId)))) throw fault('thread_already_handed_off');
    if (service.parent && JSON.stringify(threads) !== JSON.stringify(service.threads)) throw fault('thread_service_already_bound');
    return threads;
  }

  private owner(request: ModelRequest) {
    if (request.sessionId !== PERSONAL_ASSISTANT_SESSION || request.metadata.agentRole === 'child' ||
        request.metadata.assistantReportId || !isLocalRequest(request)) throw fault('event_service_owner_required');
  }

  private targets(request: ModelRequest, selection: Selection) {
    const id = selection.id!;
    const endpoint = this.endpoints.get(id)?.endpoint;
    const previous = this.store.current(id);
    const renew = Boolean(previous?.revoked && previous.mcp && selection.routes && endpoint?.event);
    const service: Service | undefined = (renew ? undefined : previous) ?? (endpoint && {
      generation: previous?.generation,
      id, name: endpoint.server, authHash: endpoint.fingerprint, mcp: true, expiresAt: 0, threads: [],
      pluginId: endpoint.pluginId, activationHash: endpoint.activationHash,
    });
    if (!service || (!service.parent && !selection.routes)) throw fault('thread_service_unavailable');
    if (service.mcp && selection.routes && endpoint?.fingerprint !== service.authHash) throw fault('thread_service_changed');
    const threads = this.resolveTargets(service, selection.routes, request.sessionId, request, endpoint?.event);
    const action = selection.routes ? 'subscribe' : 'delete';
    const capability = 'agent-thread:' + sha256(JSON.stringify([action, service.id, service.generation, service.authHash, threads]));
    return { capability, action, service, threads, endpoint };
  }

  async authorize(request: ModelRequest, selection: Selection): Promise<ToolAdmissionDecision> {
    this.owner(request);
    if (!selection.id) return { kind: 'allow' };
    const { capability, action, service, threads, endpoint } = this.targets(request, selection);
    if (selection.routes && endpoint?.event) {
      for (const thread of threads) await endpoint.event.validate(thread.arguments ?? {});
    }
    const t = uiText(resolveUiLanguage(request.metadata.uiLanguage));
    const assistant = threads.some(thread => 'target' in thread);
    const count = threads.length - Number(assistant);
    const prompt = endpoint?.event && !endpoint.deliver && count ? (assistant ? 'agentThread.approveEventsBoth' : 'agentThread.approveEvents')
      : assistant ? (count ? 'agentThread.approveMcpBoth' : 'agentThread.approveMcpAssistant')
      : service.mcp ? 'agentThread.approveMcp' : 'agentThread.approveBind';
    const name = endpoint?.event ? service.name + ' / ' + endpoint.event.name : service.name;
    return { kind: 'ask', request: { requiresHuman: true, capabilityIds: [capability], actions: ['assistant.event.' + action],
      reason: selection.routes ? t(prompt, { name, count }) : t('agentThread.approveRevoke', { name }),
      targets: [{ kind: 'opaque', value: name + ' (' + service.id + ')' },
        ...(service.mcp && count ? endpoint?.actions ?? [] : []).map(value => ({ kind: 'opaque' as const, value })),
        ...threads.map(thread => ({ kind: 'opaque' as const, value: thread.threadId + ': ' +
          ('target' in thread ? 'Assistant' : (this.tasks.get(request.sessionId, thread.taskId)?.agentName ?? thread.taskId) + ' (' + thread.taskId + ')') +
          (thread.arguments ? ' ' + JSON.stringify(thread.arguments) : '') }))] } };
  }

  manage(request: ModelRequest, selection: Selection, capabilityIds: string[]) {
    this.owner(request);
    if (!selection.id) {
      const services = [...this.endpoints.values()].map(({ endpoint }) => {
        const service = this.store.current(endpoint.serviceId);
        const status = !service ? 'pending' : service.revoked ? 'revoked' : service.authHash !== endpoint.fingerprint ? 'changed' : 'bound';
        return { id: endpoint.serviceId, server: endpoint.server, actions: endpoint.actions, status,
          ...(endpoint.event && { event: endpoint.event.name, ...(endpoint.event.description && { description: endpoint.event.description }),
            inputSchema: endpoint.event.inputSchema, returns_final: Boolean(endpoint.deliver) }) };
      });
      for (const service of this.store.all()) {
        if (service.mcp && !service.revoked && service.parent?.sessionId === request.sessionId && !this.endpoints.has(service.id))
          services.push({ id: service.id, server: service.name, actions: [], status: 'offline' });
      }
      return { services };
    }
    const { capability, service, threads } = this.targets(request, selection);
    if (!capabilityIds.includes(capability)) throw fault('event_service_changed');
    if (!selection.routes) return this.revoke(service);
    if (service.parent) return this.view(service);
    const workspaceKeys = ['workspaceDir', 'projectDir', 'sessionWorkspaceDir', 'projectId', 'taskRoots', 'userRoots', 'contextWindowTokens', 'uiLanguage'];
    const { requestId, sessionId, turnId, model, providerBinding, reasoningEffort, maxOutputTokens } = request;
    const parent: ModelRequest = { protocol: request.protocol, requestId, sessionId, turnId, model, providerBinding, reasoningEffort, maxOutputTokens,
      tools: [], messages: [], permissionMode: 'ask_for_approval', requestCapabilities: { vision: false, interactiveRequests: false },
      metadata: { ...Object.fromEntries(workspaceKeys.filter(key => key in request.metadata).map(key => [key, request.metadata[key]])),
        subagentPermissionRouting: 'user', allowedSkills: [], individuation: { habits: false, predictions: false } } };
    const bound = { ...service, parent, threads };
    this.store.save(bound);
    if (service.mcp) this.subscribe(service.id);
    return this.view(bound);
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
