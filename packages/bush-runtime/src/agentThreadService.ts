import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { resolveUiLanguage, uiText } from '@cardbush/platform/i18n';
import { PERSONAL_ASSISTANT_SESSION, SUBAGENT_REMOTE_PROFILE, SUBAGENT_REMOTE_VERSION, agentThreadHandoffSchema,
  agentThreadOperationSchema, modelRequestSchema, type AgentThreadHandoff, type ModelRequest } from '@cardbush/bush-protocol';
import { isLocalRequest } from './hostAgentContext.js';
import { assistantDelegationOrigins } from './assistantDelegationOrigins.js';
import type { SubagentTaskStore } from './subagentTaskStore.js';
import type { ToolRegistry } from './toolRegistry.js';

const profile = { profile: SUBAGENT_REMOTE_PROFILE, version: SUBAGENT_REMOTE_VERSION };
const bindingSchema = z.union([
  z.object({ threadId: z.string(), taskId: z.string(), contextId: z.string() }).strict(),
  z.object({ threadId: z.string(), target: z.literal('assistant'), origins: z.array(z.string()).min(1) }).strict(),
]);
const serviceSchema = z.object({ id: z.string().uuid(), name: z.string(), authHash: z.string().regex(/^[a-f0-9]{64}$/),
  mcp: z.literal(true).optional(),
  pluginId: z.string().optional(), activationHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  expiresAt: z.number(), revoked: z.boolean().optional(), parent: modelRequestSchema.optional(),
  threads: z.array(bindingSchema), receipts: z.array(z.object({ threadId: z.string(), messageId: z.string(),
    taskId: z.string(), digest: z.string(), failed: z.boolean().optional(), delivered: z.boolean().optional() })) });
type Service = z.infer<typeof serviceSchema>;
type Binding = z.infer<typeof bindingSchema>;
type Receipt = Service['receipts'][number];
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const fault = (code: string) => Object.assign(Error(code), { code });
type Assignment = Exclude<AgentThreadHandoff, { action: 'list' }>;

export interface McpThreadEndpoint {
  serviceId: string;
  server: string;
  pluginId?: string;
  activationHash: string;
  fingerprint: string;
  actions: string[];
  listen(onEvent: (event: { threadId: string; eventId: string; text: string }) => Promise<void>, signal: AbortSignal): void;
  deliver(result: { threadId: string; eventId: string; status: string; text?: string }, signal: AbortSignal): Promise<void>;
}

/** Durable service grants and message identity. Execution and terminal results belong to the existing subagent store. */
export class AgentThreadService {
  private services?: Service[];
  private readonly admissions = new Map<string, Promise<void>>();
  private readonly taskAdmissions = new Map<string, Promise<void>>();
  private readonly endpoints = new Map<string, { endpoint: McpThreadEndpoint; subscription?: AbortController }>();

  constructor(private readonly file: string | undefined, private readonly tasks: SubagentTaskStore, private readonly runtime: {
    enqueue(parent: ModelRequest, anchor: string, taskId: string, text: string, endpoint?: McpThreadEndpoint): Promise<unknown>;
    notifyAssistant(id: string, origins: string[], content: string): void;
    reconcile(parentId: string, taskId?: string): void;
  }) {}

  private read() {
    if (!this.services) {
      try { this.services = this.file ? z.array(serviceSchema).parse(JSON.parse(readFileSync(this.file, 'utf8'))) : []; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; this.services = []; }
    }
    return this.services;
  }

  private save(service: Service) {
    const state = [...this.read().filter(item => item.id !== service.id && (item.parent || item.expiresAt > Date.now())), service];
    if (this.file) {
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
      const temporary = `${this.file}.${randomUUID()}.tmp`;
      try {
        writeFileSync(temporary, JSON.stringify(state), { mode: 0o600, flag: 'wx', flush: true });
        renameSync(temporary, this.file);
      } finally { rmSync(temporary, { force: true }); }
    }
    this.services = state;
  }

  private current(id: string) {
    return this.read().find(item => item.id === id && (item.parent || item.expiresAt > Date.now()));
  }

  /** Candidate launch hashes only. The live tool contract is verified separately before any resource read. */
  pluginSubscriptions() {
    const candidates = new Map<string, Set<string>>();
    for (const service of this.read()) {
      if (!service.mcp || !service.pluginId || !service.activationHash || !service.parent || service.revoked) continue;
      const hashes = candidates.get(service.name) ?? new Set<string>();
      hashes.add(service.activationHash);
      candidates.set(service.name, hashes);
    }
    return candidates;
  }

  revokeSubscriptions(pluginId?: string) {
    for (const service of this.read()) {
      if (!service.mcp || service.revoked || (pluginId !== undefined && service.pluginId !== pluginId)) continue;
      this.save({ ...service, revoked: true });
      this.endpoints.get(service.id)?.subscription?.abort();
    }
  }

  /** Only a live host connection can present a service. Catalog discovery alone grants no access. */
  attach(endpoint: McpThreadEndpoint) {
    const id = endpoint.serviceId;
    const existing = this.current(id);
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
      identity: (request: ModelRequest, action: string) => {
        const service = this.current(id);
        const receipt = service?.receipts.find(item => item.taskId === request.metadata.subagentTaskId);
        const task = receipt && service?.parent && this.tasks.get(service.parent.sessionId, receipt.taskId);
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
  }

  private subscribe(id: string) {
    const live = this.endpoints.get(id), service = this.current(id);
    if (!live || live.subscription || !service?.mcp || !service.parent || service.revoked ||
        service.authHash !== live.endpoint.fingerprint) return;
    const { endpoint } = live;
    live.subscription = new AbortController();
    const { signal } = live.subscription;
    endpoint.listen(async ({ threadId, eventId, text }) => {
      signal.throwIfAborted();
      const current = this.current(id);
      const thread = current?.threads.find(item => item.threadId === threadId);
      if (!current?.parent || current.revoked || !thread) throw fault('thread_service_unavailable');
      const receipt = this.admit(current, thread, eventId, text);
      if (receipt.delivered) return;
      if ('target' in thread) {
        // A plugin may notify the local Assistant. The Assistant's conversation is never an outbound reply.
        this.runtime.notifyAssistant(receipt.taskId, thread.origins, JSON.stringify({
          type: 'mcp_resource_event', server: endpoint.server, threadId, eventId, text,
        }));
        await endpoint.deliver({ threadId, eventId, status: 'accepted' }, signal);
      } else {
        const owner = current.parent.sessionId;
        await this.taskAdmissions.get(receipt.taskId);
        signal.throwIfAborted();
        this.runtime.reconcile(owner, receipt.taskId);
        await this.tasks.waitForCompletion(owner, receipt.taskId, signal);
        signal.throwIfAborted();
        const task = this.tasks.get(owner, receipt.taskId);
        if (task && task.childSessionId !== thread.contextId) throw fault('thread_identity_changed');
        const failed = !task && this.current(id)?.receipts.find(item => item.taskId === receipt.taskId)?.failed;
        await endpoint.deliver({ threadId, eventId, status: task?.status ?? (failed ? 'failed' : 'unavailable'),
          ...(task?.status === 'completed' ? { text: task.finalResponse } : {}) }, signal);
      }
      signal.throwIfAborted();
      const latest = this.current(id)!;
      this.save({ ...latest, receipts: latest.receipts.map(item => item.taskId === receipt.taskId ? { ...item, delivered: true } : item) });
    }, signal);
  }

  private view(service: Service) {
    return { ...profile, serviceId: service.id, status: service.revoked ? 'revoked' : service.parent ? 'bound' : 'pending',
      threads: service.revoked ? [] : service.threads.map(({ threadId }) => ({ threadId })) };
  }

  private resolveTargets(service: Service, input: Assignment, owner: string, request?: ModelRequest) {
    if (service.revoked || service.parent && service.parent.sessionId !== owner) throw fault('thread_service_unavailable');
    if (input.action === 'revoke') return service.threads;
    const threads = input.threads.map((route): Binding => {
      const threadId = route.thread_id;
      if ('target' in route) {
        const origins = assistantDelegationOrigins(request).originMessageIds;
        if (!service.mcp || !request?.metadata.assistantUserRequest || !origins?.length) throw fault('thread_assistant_origin_required');
        return { threadId, target: route.target, origins };
      }
      const taskId = route.task_id;
      const task = this.tasks.get(owner, taskId);
      if (!task || task.origin === 'team' || task.teamId) throw fault('thread_not_owned');
      if (service.mcp && task.remote) throw fault('thread_local_worker_required');
      return { threadId, taskId, contextId: task.childSessionId };
    });
    if (new Set(threads.map(t => t.threadId)).size !== threads.length || new Set(threads.map(t => 'contextId' in t ? t.contextId : owner)).size !== threads.length)
      throw fault('duplicate_thread_binding');
    if (this.read().some(item => item.id !== service.id && item.parent?.sessionId === owner && !item.revoked &&
      item.threads.some(bound => 'contextId' in bound && threads.some(candidate => 'contextId' in candidate && candidate.contextId === bound.contextId)))) throw fault('thread_already_handed_off');
    if (service.parent && JSON.stringify(threads) !== JSON.stringify(service.threads)) throw fault('thread_service_already_bound');
    return threads;
  }

  registerTool(registry: ToolRegistry) {
    const localOwner = (request?: ModelRequest) => request?.sessionId === PERSONAL_ASSISTANT_SESSION &&
      request.metadata.agentRole !== 'child' && !request.metadata.assistantReportId && isLocalRequest(request);
    const targets = (owner: string, input: Assignment, request?: ModelRequest) => {
      const endpoint = this.endpoints.get(input.service_id)?.endpoint;
      const service: Service | undefined = this.current(input.service_id) ?? (endpoint && {
        id: endpoint.serviceId, name: endpoint.server, authHash: endpoint.fingerprint, mcp: true, expiresAt: 0, threads: [], receipts: [],
        pluginId: endpoint.pluginId, activationHash: endpoint.activationHash,
      });
      if (!service) throw fault('thread_service_unavailable');
      if (service.mcp && input.action === 'bind' && endpoint?.fingerprint !== service.authHash) throw fault('thread_service_changed');
      const threads = this.resolveTargets(service, input, owner, request);
      const capability = `agent-thread:${sha256(JSON.stringify([input.action, service.id, service.authHash, threads]))}`;
      return { capability, service, threads };
    };
    registry.register<AgentThreadHandoff>({
      definition: { name: 'agent_thread_handoff', description: 'List MCP thread services and actions. With user approval, bind owned child tasks to a service_id (connected MCP or prepared first-party service) or revoke it, even when offline. For MCP use distinct local clean children with the listed actions allowed. Events wake each child and Runtime returns its final reply automatically. Assistant notification routes only acknowledge receipt.',
        inputSchema: { type: 'object', additionalProperties: false, required: ['action'], properties: {
          action: { enum: ['list', 'bind', 'revoke'] }, service_id: { type: 'string', format: 'uuid', description: 'Required for bind and revoke.' }, threads: { type: 'array', minItems: 1, maxItems: 24,
            description: 'Required for bind. Each thread_id maps to an owned task_id, or (MCP only) target="assistant" for local notifications without sharing Assistant responses. Never set both.',
            items: { type: 'object', additionalProperties: false, required: ['thread_id'],
              properties: { thread_id: { type: 'string' }, task_id: { type: 'string' }, target: { enum: ['assistant'] } } } },
        } } },
      manifest: { effect_kind: 'mutation', operation: 'agent.thread.handoff', risk: 'medium', owner: 'runtime_agent_threads', dispatch_scope: 'session', mutating: true },
      visibleToChild: false, modelAvailable: localOwner, decodeInput: value => agentThreadHandoffSchema.parse(value),
      authorize: context => {
        if (!localOwner(context.turn?.request)) return { kind: 'deny', code: 'thread_handoff_owner_required', message: 'A local Assistant conversation must authorize the handoff.' };
        if (context.input.action === 'list') return { kind: 'allow' };
        const { capability, service, threads } = targets(context.sessionId, context.input, context.turn?.request);
        const t = uiText(resolveUiLanguage(context.turn?.request.metadata.uiLanguage));
        const assistant = threads.some(thread => 'target' in thread);
        const count = threads.length - Number(assistant);
        const prompt = assistant ? (count ? 'agentThread.approveMcpBoth' : 'agentThread.approveMcpAssistant')
          : service.mcp ? 'agentThread.approveMcp' : 'agentThread.approveBind';
        return { kind: 'ask', request: { requiresHuman: true, capabilityIds: [capability], actions: [`agent.thread.${context.input.action}`],
          reason: context.input.action === 'bind'
            ? t(prompt, { name: service.name, count })
            : t('agentThread.approveRevoke', { name: service.name }),
          targets: [{ kind: 'opaque', value: `${service.name} (${service.id})` },
            ...(service.mcp && count ? this.endpoints.get(service.id)?.endpoint.actions ?? [] : []).map(value => ({ kind: 'opaque' as const, value })),
            ...threads.map(thread => ({ kind: 'opaque' as const,
            value: 'target' in thread ? `${thread.threadId}: Assistant` :
              `${thread.threadId}: ${this.tasks.get(context.sessionId, thread.taskId)?.agentName ?? thread.taskId} (${thread.taskId})` }))] } };
      },
      execute: context => {
        const request = context.turn?.request;
        if (!request || !localOwner(request)) throw fault('thread_handoff_owner_required');
        if (context.input.action === 'list') {
          const services = [...this.endpoints.values()].map(({ endpoint }) => {
            const service = this.current(endpoint.serviceId);
            const status = !service ? 'pending' : service.revoked ? 'revoked' : service.authHash !== endpoint.fingerprint ? 'changed' : 'bound';
            return { service_id: endpoint.serviceId, server: endpoint.server, actions: endpoint.actions, status };
          });
          for (const service of this.read()) {
            if (service.mcp && !service.revoked && service.parent?.sessionId === context.sessionId && !this.endpoints.has(service.id))
              services.push({ service_id: service.id, server: service.name, actions: [], status: 'offline' });
          }
          return { services };
        }
        const { capability, service, threads } = targets(context.sessionId, context.input, request);
        if (!context.capabilityIds.includes(capability)) throw fault('thread_handoff_changed');
        if (context.input.action === 'revoke') {
          const revoked = { ...service, revoked: true };
          this.save(revoked);
          this.endpoints.get(service.id)?.subscription?.abort();
          return this.view(revoked);
        }
        if (service.parent) return this.view(service);
        const workspaceKeys = ['workspaceDir', 'projectDir', 'sessionWorkspaceDir', 'projectId', 'taskRoots', 'userRoots', 'contextWindowTokens', 'uiLanguage'];
        const { requestId, sessionId, turnId, model, providerBinding, reasoningEffort, maxOutputTokens } = request;
        const parent: ModelRequest = { protocol: request.protocol, requestId, sessionId, turnId, model, providerBinding, reasoningEffort, maxOutputTokens,
          tools: [], messages: [], permissionMode: 'ask_for_approval', requestCapabilities: { vision: false, interactiveRequests: false },
          metadata: { ...Object.fromEntries(workspaceKeys.filter(key => key in request.metadata).map(key => [key, request.metadata[key]])),
            subagentPermissionRouting: 'user', allowedSkills: [], individuation: { habits: false, predictions: false } } };
        const bound = { ...service, parent, threads };
        this.save(bound);
        if (service.mcp) this.subscribe(service.id);
        return this.view(bound);
      },
    });
  }

  async command(input: unknown, signal?: AbortSignal) {
    const { authorization, request } = z.object({ authorization: z.string().regex(/^[a-f0-9]{64}$/), request: agentThreadOperationSchema }).strict().parse(input);
    signal?.throwIfAborted();
    const authHash = sha256(authorization), service = this.current(request.serviceId);
    if (service?.mcp || this.endpoints.has(request.serviceId)) throw fault('thread_service_unauthorized');
    if (service && !timingSafeEqual(Buffer.from(service.authHash), Buffer.from(authHash))) throw fault('thread_service_unauthorized');
    if (request.operation === 'prepare') {
      if (service) {
        if (service.name !== request.name) throw fault('thread_service_conflict');
        return this.view(service);
      }
      if (this.read().filter(item => !item.parent && item.expiresAt > Date.now()).length >= 64) throw fault('thread_service_capacity');
      const pending: Service = { id: request.serviceId, name: request.name, authHash, expiresAt: Date.now() + 15 * 60_000, threads: [], receipts: [] };
      this.save(pending); return this.view(pending);
    }
    if (!service) throw fault('thread_service_unauthorized');
    if (request.operation === 'list') return this.view(service);
    const thread = service.threads.find(item => item.threadId === request.threadId);
    if (!service.parent || service.revoked || !thread || !('taskId' in thread)) throw fault('thread_service_unavailable');
    const receipt = request.operation === 'message' ? this.admit(service, thread, request.messageId, request.text)
      : service.receipts.find(item => item.threadId === thread.threadId && item.messageId === request.messageId);
    if (!receipt) throw fault('thread_message_not_found');
    const owner = service.parent.sessionId;
    let task = this.tasks.get(owner, receipt.taskId);
    if (request.operation === 'observe' && request.after !== undefined) {
      if (request.after > (task?.revision ?? 0)) throw fault('invalid_cursor');
      if (request.waitMs && request.after === (task?.revision ?? 0) && (task?.status === 'running' || this.taskAdmissions.has(receipt.taskId))) {
        const timeout = new AbortController();
        const timer = setTimeout(() => timeout.abort(), request.waitMs);
        const combined = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;
        try {
          if (task) await this.tasks.waitForChange(owner, receipt.taskId, task.revision, combined);
          else await Promise.race([this.taskAdmissions.get(receipt.taskId), delay(request.waitMs, undefined, { signal: combined })]);
        }
        catch (error) { if (!timeout.signal.aborted) throw error; }
        finally { clearTimeout(timer); timeout.abort(); }
      }
    }
    signal?.throwIfAborted();
    const current = this.current(service.id);
    if (!current || current.revoked) throw fault('thread_service_unavailable');
    this.runtime.reconcile(owner, receipt.taskId);
    task = this.tasks.get(owner, receipt.taskId);
    if (task && task.childSessionId !== thread.contextId) throw fault('thread_identity_changed');
    const failed = current.receipts.find(item => item.taskId === receipt.taskId)?.failed;
    return { ...profile, threadId: thread.threadId, messageId: receipt.messageId, taskId: receipt.taskId, cursor: task?.revision ?? 0,
      ...(task ? { turnId: task.childTurnId } : {}),
      status: task?.status === 'running' && task.queuedAfterTaskId && !task.executionStartedAt && !task.remoteAcceptedAt ? 'queued'
        : task?.status ?? (failed ? 'failed' : this.taskAdmissions.has(receipt.taskId) ? 'queued' : 'unavailable'),
      ...(task?.status === 'completed' ? { output: task.finalResponse } : {}),
      ...(failed ? { code: 'thread_admission_failed' } : !task && !this.taskAdmissions.has(receipt.taskId) ? { code: 'outcome_unknown' } : {}) };
  }

  private admit(service: Service, thread: Binding, messageId: string, text: string): Receipt {
    if (!service.parent || service.revoked) throw fault('thread_service_unavailable');
    const digest = sha256(text);
    const existing = service.receipts.find(item => item.threadId === thread.threadId && item.messageId === messageId);
    if (existing && existing.digest !== digest) throw fault('thread_message_conflict');
    if (existing) return existing;
    if (service.receipts.length >= 10_000) throw fault('thread_receipt_capacity');
    const receipt = { threadId: thread.threadId, messageId, digest,
      taskId: `service-thread-${sha256(JSON.stringify([service.id, thread.threadId, messageId]))}` };
    this.save({ ...service, receipts: [...service.receipts, receipt] });
    if ('taskId' in thread) this.enqueue(service.parent, service.id, thread, receipt, text);
    return receipt;
  }

  private enqueue(parent: ModelRequest, serviceId: string, thread: Extract<Binding, { taskId: string }>, receipt: Receipt, text: string) {
    const key = JSON.stringify([parent.sessionId, thread.contextId]);
    const work = (this.admissions.get(key) ?? Promise.resolve()).then(async () => {
      const service = this.current(serviceId);
      if (!service || service.revoked) throw fault('thread_service_unavailable');
      const endpoint = this.endpoints.get(serviceId)?.endpoint;
      if (service.mcp && endpoint?.fingerprint !== service.authHash) throw fault('thread_service_changed');
      await this.runtime.enqueue(parent, thread.taskId, receipt.taskId, text, service.mcp ? endpoint : undefined);
    }).catch(() => {
      const current = this.current(serviceId);
      if (current && !this.tasks.get(parent.sessionId, receipt.taskId)) {
        this.save({ ...current, receipts: current.receipts.map(item => item.taskId === receipt.taskId ? { ...item, failed: true } : item) });
      }
    }).finally(() => {
      if (this.admissions.get(key) === work) this.admissions.delete(key);
      this.taskAdmissions.delete(receipt.taskId);
    });
    this.admissions.set(key, work); this.taskAdmissions.set(receipt.taskId, work);
    void work.catch(() => {});
  }
}
