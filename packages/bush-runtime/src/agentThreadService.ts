import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { resolveUiLanguage, uiText } from '@cardbush/platform/i18n';
import { PERSONAL_ASSISTANT_SESSION, SUBAGENT_REMOTE_PROFILE, SUBAGENT_REMOTE_VERSION, agentThreadHandoffSchema,
  agentThreadOperationSchema, modelRequestSchema, type AgentThreadHandoff, type ModelRequest } from '@cardbush/bush-protocol';
import { isLocalRequest } from './hostAgentContext.js';
import type { SubagentTaskStore } from './subagentTaskStore.js';
import type { ToolRegistry } from './toolRegistry.js';

const profile = { profile: SUBAGENT_REMOTE_PROFILE, version: SUBAGENT_REMOTE_VERSION };
const bindingSchema = z.object({ threadId: z.string(), taskId: z.string(), contextId: z.string() });
const serviceSchema = z.object({ id: z.string().uuid(), name: z.string(), authHash: z.string().regex(/^[a-f0-9]{64}$/),
  expiresAt: z.number(), revoked: z.boolean().optional(), parent: modelRequestSchema.optional(),
  threads: z.array(bindingSchema), receipts: z.array(z.object({ threadId: z.string(), messageId: z.string(),
    taskId: z.string(), digest: z.string(), failed: z.boolean().optional() })) });
type Service = z.infer<typeof serviceSchema>;
type Binding = z.infer<typeof bindingSchema>;
type Receipt = Service['receipts'][number];
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const fault = (code: string) => Object.assign(Error(code), { code });

/** Durable service grants and message identity. Execution and terminal results belong to the existing subagent store. */
export class AgentThreadService {
  private services?: Service[];
  private readonly admissions = new Map<string, Promise<void>>();
  private readonly taskAdmissions = new Map<string, Promise<void>>();

  constructor(private readonly file: string | undefined, private readonly tasks: SubagentTaskStore, private readonly runtime: {
    enqueue(parent: ModelRequest, anchor: string, taskId: string, text: string): Promise<unknown>;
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

  private view(service: Service) {
    return { ...profile, serviceId: service.id, status: service.revoked ? 'revoked' : service.parent ? 'bound' : 'pending',
      threads: service.revoked ? [] : service.threads.map(({ threadId }) => ({ threadId })) };
  }

  private resolveTargets(service: Service, input: AgentThreadHandoff, owner: string) {
    if (service.revoked || service.parent && service.parent.sessionId !== owner) throw fault('thread_service_unavailable');
    if (input.action === 'revoke') return service.threads;
    const threads = input.threads.map(({ thread_id: threadId, task_id: taskId }) => {
      const task = this.tasks.get(owner, taskId);
      if (!task || task.origin === 'team' || task.teamId) throw fault('thread_not_owned');
      return { threadId, taskId, contextId: task.childSessionId };
    });
    if (new Set(threads.map(t => t.threadId)).size !== threads.length || new Set(threads.map(t => t.contextId)).size !== threads.length)
      throw fault('duplicate_thread_binding');
    if (this.read().some(item => item.id !== service.id && item.parent?.sessionId === owner && !item.revoked &&
      item.threads.some(bound => threads.some(candidate => candidate.contextId === bound.contextId)))) throw fault('thread_already_handed_off');
    if (service.parent && JSON.stringify(threads) !== JSON.stringify(service.threads)) throw fault('thread_service_already_bound');
    return threads;
  }

  registerTool(registry: ToolRegistry) {
    const localOwner = (request?: ModelRequest) => request?.sessionId === PERSONAL_ASSISTANT_SESSION &&
      request.metadata.agentRole !== 'child' && !request.metadata.assistantReportId && isLocalRequest(request);
    const targets = (owner: string, input: AgentThreadHandoff) => {
      const service = this.current(input.service_id);
      if (!service) throw fault('thread_service_unavailable');
      const threads = this.resolveTargets(service, input, owner);
      const capability = `agent-thread:${sha256(JSON.stringify([input.action, service.id, service.authHash, threads]))}`;
      return { capability, service, threads };
    };
    registry.register<AgentThreadHandoff>({
      definition: { name: 'agent_thread_handoff', description: 'With user approval, bind existing owned subagent tasks to a first-party service using its prepared service_id. Assign one distinct thread_id per task. The service receives text results and can queue text turns on these threads. Revoke a service by its service_id.',
        inputSchema: { type: 'object', additionalProperties: false, required: ['action', 'service_id'], properties: {
          action: { enum: ['bind', 'revoke'] }, service_id: { type: 'string', format: 'uuid' }, threads: { type: 'array', minItems: 1, maxItems: 24,
            description: 'Required when binding. Omit when revoking.', items: { type: 'object', additionalProperties: false,
              required: ['thread_id', 'task_id'], properties: { thread_id: { type: 'string' }, task_id: { type: 'string' } } } },
        } } },
      manifest: { effect_kind: 'mutation', operation: 'agent.thread.handoff', risk: 'medium', owner: 'runtime_agent_threads', dispatch_scope: 'session', mutating: true },
      visibleToChild: false, modelAvailable: localOwner, decodeInput: value => agentThreadHandoffSchema.parse(value),
      authorize: context => {
        if (!localOwner(context.turn?.request)) return { kind: 'deny', code: 'thread_handoff_owner_required', message: 'A local Assistant conversation must authorize the handoff.' };
        const { capability, service, threads } = targets(context.sessionId, context.input);
        const t = uiText(resolveUiLanguage(context.turn?.request.metadata.uiLanguage));
        return { kind: 'ask', request: { requiresHuman: true, capabilityIds: [capability], actions: [`agent.thread.${context.input.action}`],
          reason: context.input.action === 'bind'
            ? t('agentThread.approveBind', { name: service.name, count: threads.length })
            : t('agentThread.approveRevoke', { name: service.name }),
          targets: [{ kind: 'opaque', value: `${service.name} (${service.id})` }, ...threads.map(thread => ({ kind: 'opaque' as const,
            value: `${thread.threadId}: ${this.tasks.get(context.sessionId, thread.taskId)?.agentName ?? thread.taskId} (${thread.taskId})` }))] } };
      },
      execute: context => {
        const request = context.turn?.request;
        if (!request || !localOwner(request)) throw fault('thread_handoff_owner_required');
        const { capability, service, threads } = targets(context.sessionId, context.input);
        if (!context.capabilityIds.includes(capability)) throw fault('thread_handoff_changed');
        if (context.input.action === 'revoke') {
          const revoked = { ...service, revoked: true };
          this.save(revoked); return this.view(revoked);
        }
        if (service.parent) return this.view(service);
        const workspaceKeys = ['workspaceDir', 'projectDir', 'sessionWorkspaceDir', 'projectId', 'taskRoots', 'userRoots', 'contextWindowTokens', 'uiLanguage'];
        const { requestId, sessionId, turnId, model, providerBinding, reasoningEffort, maxOutputTokens } = request;
        const parent: ModelRequest = { protocol: request.protocol, requestId, sessionId, turnId, model, providerBinding, reasoningEffort, maxOutputTokens,
          tools: [], messages: [], permissionMode: 'ask_for_approval', requestCapabilities: { vision: false, interactiveRequests: false },
          metadata: { ...Object.fromEntries(workspaceKeys.filter(key => key in request.metadata).map(key => [key, request.metadata[key]])),
            subagentPermissionRouting: 'user', allowedSkills: [], individuation: { habits: false, predictions: false } } };
        const bound = { ...service, parent, threads };
        this.save(bound); return this.view(bound);
      },
    });
  }

  async command(input: unknown, signal?: AbortSignal) {
    const { authorization, request } = z.object({ authorization: z.string().regex(/^[a-f0-9]{64}$/), request: agentThreadOperationSchema }).strict().parse(input);
    signal?.throwIfAborted();
    const authHash = sha256(authorization), service = this.current(request.serviceId);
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
    if (!service.parent || service.revoked || !thread) throw fault('thread_service_unavailable');
    let receipt = service.receipts.find(item => item.threadId === thread.threadId && item.messageId === request.messageId);
    if (request.operation === 'message') {
      const digest = sha256(request.text);
      if (receipt && receipt.digest !== digest) throw fault('thread_message_conflict');
      if (!receipt) {
        if (service.receipts.length >= 10_000) throw fault('thread_receipt_capacity');
        receipt = { threadId: thread.threadId, messageId: request.messageId, digest,
          taskId: `service-thread-${sha256(JSON.stringify([service.id, thread.threadId, request.messageId]))}` };
        this.save({ ...service, receipts: [...service.receipts, receipt] });
        this.enqueue(service.parent, service.id, thread, receipt, request.text);
      }
    }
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

  private enqueue(parent: ModelRequest, serviceId: string, thread: Binding, receipt: Receipt, text: string) {
    const key = JSON.stringify([parent.sessionId, thread.contextId]);
    const work = (this.admissions.get(key) ?? Promise.resolve()).then(async () => {
      const service = this.current(serviceId);
      if (!service || service.revoked) throw fault('thread_service_unavailable');
      await this.runtime.enqueue(parent, thread.taskId, receipt.taskId, text);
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
