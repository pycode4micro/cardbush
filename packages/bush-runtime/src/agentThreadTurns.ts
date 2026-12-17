import { setTimeout as delay } from 'node:timers/promises';
import { threadOutcome } from './agentThreadClient.js';
import type { ModelRequest } from '@cardbush/bush-protocol';
import { receiptGeneration, fault, type AgentThreadStore, type ChildBinding, type Service } from './agentThreadStore.js';
import type { SubagentTaskStore } from './subagentTaskStore.js';
import { KeyedSerialQueue } from './keyedSerialQueue.js';

export interface ThreadRuntime {
  enqueue(parent: ModelRequest, anchor: string, taskId: string, text: string, claim: () => void,
    actions?: { server: string; actions: string[]; reads?: string[]; grantSignal?: AbortSignal }): Promise<unknown>;
  reconcile(parentId: string, taskId?: string): void;
}

/** Serialize admission per child. Execution and its terminal result always belong to the task journal. */
export class AgentThreadTurns {
  private readonly queues = new KeyedSerialQueue();
  private readonly admissions = new Map<string, { work: Promise<void>; signal?: AbortSignal }>();
  private readonly lifetime = new AbortController();
  private readonly observers = new Map<string, AbortController>();

  constructor(private readonly store: AgentThreadStore, private readonly tasks: SubagentTaskStore,
    private readonly runtime: ThreadRuntime) {}

  close() {
    this.lifetime.abort(fault('thread_service_unavailable'));
    this.observers.clear();
  }

  revoke(id: string) {
    this.observers.get(id)?.abort(fault('thread_service_unavailable'));
    this.observers.delete(id);
  }

  enqueue(service: Service, thread: ChildBinding, taskId: string, text: string,
    endpoint?: { server: string; actions: string[]; reads?: string[]; signal: AbortSignal; grantSignal?: AbortSignal }) {
    const previous = this.admissions.get(taskId);
    if (previous && !previous.signal?.aborted) return;
    const parent = thread.parent ?? service.parent!;
    const key = JSON.stringify([parent.sessionId, thread.contextId]);
    const validate = () => {
      this.lifetime.signal.throwIfAborted();
      endpoint?.signal.throwIfAborted();
      const current = this.store.current(service.id);
      if (!current?.parent || current.revoked || current.authHash !== service.authHash || current.generation !== service.generation ||
          current.parent.sessionId !== parent.sessionId || !current.threads.some(binding =>
            'taskId' in binding && binding.threadId === thread.threadId && binding.taskId === thread.taskId &&
            binding.contextId === thread.contextId && binding.generation === thread.generation && binding.state !== 'expired')) throw fault('thread_service_unavailable');
    };
    const work = this.queues.run(key, async () => {
      validate();
      if (this.tasks.get(parent.sessionId, taskId)) {
        this.store.transition(taskId, 'submitted', service.mcp);
        return;
      }
      // Resolve models/permissions first. Check the grant again at the actual start boundary.
      await this.runtime.enqueue(parent, thread.taskId, taskId, text, () => {
        validate();
        if (!this.store.transition(taskId, 'submitted', service.mcp)) throw fault('thread_admission_changed');
      }, endpoint);
    }).catch(() => {
      // A disconnect before admission leaves the inbox responsible for resubmission.
      if (this.lifetime.signal.aborted || endpoint?.signal.aborted) return;
      if (!this.tasks.get(parent.sessionId, taskId)) this.store.transition(taskId, 'failed', service.mcp);
    }).finally(() => {
      if (this.admissions.get(taskId)?.work === work) this.admissions.delete(taskId);
    });
    this.admissions.set(taskId, { work, signal: endpoint?.signal });
    void work.catch(() => {});
  }

  async observe(service: Service, thread: ChildBinding, messageId: string,
    signal: AbortSignal = this.lifetime.signal, wait?: { after?: number; waitMs: number } | 'terminal') {
    const owner = service.parent!.sessionId;
    const receipt = this.store.receipt(service.id, thread.threadId, messageId, receiptGeneration(service, thread));
    if (!receipt) throw fault('thread_message_not_found');
    const { taskId } = receipt;
    const admission = this.admissions.get(taskId)?.work;
    const read = () => {
      this.runtime.reconcile(owner, taskId);
      const task = this.tasks.get(owner, taskId);
      if (task && task.childSessionId !== thread.contextId) throw fault('thread_identity_changed');
      return task;
    };
    let task = read(), latest = receipt;
    let waited = false;
    if (wait === 'terminal') {
      waited = true;
      await admission;
      signal.throwIfAborted();
      task = read();
      if (task?.status === 'running') await this.tasks.waitForCompletion(owner, taskId, signal);
    } else if (wait?.after !== undefined) {
      if (wait.after > (task?.revision ?? 0)) throw fault('invalid_cursor');
      if (wait.waitMs && wait.after === (task?.revision ?? 0) && (task?.status === 'running' || admission)) {
        waited = true;
        const grant = this.observers.get(service.id) ?? new AbortController();
        this.observers.set(service.id, grant);
        const timeout = new AbortController();
        const timer = setTimeout(() => timeout.abort(), wait.waitMs);
        const combined = AbortSignal.any([this.lifetime.signal, grant.signal, timeout.signal, ...(signal ? [signal] : [])]);
        try {
          if (task) await this.tasks.waitForChange(owner, taskId, task.revision, combined);
          else await Promise.race([admission, delay(wait.waitMs, undefined, { signal: combined })]);
        } catch (error) {
          if (grant.signal.aborted || this.lifetime.signal.aborted) throw fault('thread_service_unavailable');
          if (!timeout.signal.aborted) throw error;
        } finally { clearTimeout(timer); timeout.abort(); }
      }
    }
    signal?.throwIfAborted();
    this.lifetime.signal.throwIfAborted();
    if (waited) {
      // Revalidate only after crossing an asynchronous boundary.
      const current = this.store.current(service.id);
      const refreshed = this.store.receipt(service.id, thread.threadId, messageId, receiptGeneration(service, thread));
      if (!current?.parent || current.revoked || !refreshed) throw fault('thread_service_unavailable');
      latest = refreshed;
      task = read();
    }
    const failed = !task && latest.state === 'failed';
    const pending = !task && this.admissions.has(taskId);
    return {
      threadId: thread.threadId, messageId, taskId, cursor: task?.revision ?? 0,
      ...(task ? { turnId: task.childTurnId, ...threadOutcome(task) }
        : { status: failed ? 'failed' : pending ? 'queued' : 'unavailable', output: undefined }),
      ...(failed ? { code: 'thread_admission_failed' } : !task && !pending ? { code: 'outcome_unknown' } : {}),
    };
  }
}
