import { randomUUID } from 'node:crypto';
import { PERSONAL_ASSISTANT_SESSION as owner, type ConversationEntry, type ModelMessage, type SubagentTask } from '@cardbush/bush-protocol';
import { assignmentKey, sameAssignment, taskOrigins } from './assistantDelegationOrigins.js';
import { childTaskReceipt } from './childExecutionReceipt.js';
import type { ConversationJournal } from './conversationJournal.js';
import { taskResultKey, type ResultLease, type TaskResultDelivery, type TaskResultReference } from './taskResultDelivery.js';
import { teamCompletionAlreadyRead } from './teamResults.js';

/** One Assistant execution owns its reservations until its history accepts them. */
export class AssistantResultBatch {
  private readonly leases = new Map<string, ResultLease>();
  private awaitingCommit = false;

  get hasUncommittedInputs() { return this.awaitingCommit; }

  constructor(private readonly journal: ConversationJournal, private readonly results: TaskResultDelivery,
    private readonly tasks: (id: string) => SubagentTask[]) {}

  collect(entries: ConversationEntry[], assignment?: string, accepts?: (origins: string[]) => boolean) {
    const persisted = new Set([...this.journal.resultReferences(owner).values()].map(taskResultKey));
    for (const task of this.tasks(owner)) this.results.observe(owner, task);
    for (const task of this.results.ready(owner)) {
      const origins = taskOrigins(task, entries);
      if (accepts && !accepts(origins)) continue;
      if (assignment && !sameAssignment(assignmentKey(origins), assignment)) continue;
      const lease = this.results.reserve(owner, task);
      if (!lease) continue;
      if (persisted.has(taskResultKey(lease.reference))) { lease.release(); continue; }
      const entry: ConversationEntry = { id: `task-${task.taskId}-${randomUUID()}`, role: 'user', source: 'task', visibility: 'internal',
        responseTo: origins, createdAt: new Date().toISOString(), content: JSON.stringify({ type: 'background_task_result', taskId: task.taskId,
          status: task.status, result: task.finalResponse, error: task.errorMessage, ...childTaskReceipt(task) }) };
      entries.push(entry); this.leases.set(entry.id, lease);
      // Uncorrelated results retain independent ownership.
      if (!accepts) {
        assignment ??= assignmentKey(origins);
        if (!assignment) break;
      }
    }
  }
  reserve(entries: ConversationEntry[], references: Map<string, TaskResultReference>) {
    const reserved = entries.filter(entry => {
      const reference = references.get(entry.id);
      if (!reference) return true;
      const lease = this.results.reserveReference(reference);
      if (!lease) return false;
      this.leases.set(entry.id, lease);
      return true;
    });
    this.awaitingCommit = reserved.length > 0;
    return reserved;
  }
  alreadyRead(entry: ConversationEntry, references: Map<string, TaskResultReference>, messages: ModelMessage[]) {
    if (entry.source !== 'task') return false;
    const reference = references.get(entry.id);
    return reference ? this.results.isDelivered(reference) : teamCompletionAlreadyRead(entry.content, messages);
  }

  commit(entries: ConversationEntry[], append: (references: TaskResultReference[]) => void) {
    const references: TaskResultReference[] = [];
    for (const entry of entries) {
      const lease = this.leases.get(entry.id);
      if (!lease) continue;
      this.journal.append(owner, entry, undefined, lease.reference);
      references.push(lease.reference);
    }
    // A failed history append leaves durable notices available for the next execution.
    append(references);
    this.awaitingCommit = false;
    for (const entry of entries) {
      this.leases.get(entry.id)?.commit();
      this.leases.delete(entry.id);
    }
  }

  release() {
    for (const lease of this.leases.values()) lease.release();
    this.leases.clear();
  }
}
