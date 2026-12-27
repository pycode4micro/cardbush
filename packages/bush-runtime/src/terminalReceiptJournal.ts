import { lstatSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { returnedToolError, type ActionManifest } from '@cardbush/bush-protocol';
import { resolveExecutionFacts, toolFailureFacts, withToolFailureFacts } from './toolFailureFacts.js';
import { renderTerminalResult } from './toolResultText.js';
import type { ToolExecutionStore } from './toolExecutionStore.js';
import { taskResultReferenceSchema, type TaskResultReference } from './taskResultDelivery.js';
import type { GeneratedMessageFact } from './runtimeSessionCoordinator.js';

const taskIdPattern = /^tool_task_terminal_[a-f0-9-]{36}$/;
const pendingSchema = taskResultReferenceSchema.extend({
  taskId: z.string().regex(taskIdPattern),
  callId: z.string().min(1),
  worker: z.number().int().positive(),
}).strict();
type Pending = z.infer<typeof pendingSchema>;
// More than one Runtime can share a process. A live observer owns its marker.
const active = new Set<string>();

export function recordTerminalCompletion(store: ToolExecutionStore, ref: TaskResultReference,
  requestId: string, manifest: ActionManifest, terminalSessionId: string, result: Record<string, unknown>) {
  const rendered = renderTerminalResult(result) ?? JSON.stringify(result);
  const resultError = returnedToolError('terminal_exec', result);
  const execution = resultError && resolveExecutionFacts('returned', resultError,
    { dispatched: true, nestedEffects: 'none', failureFacts: toolFailureFacts(result) }, true, false);
  store.record({ protocol: 'bush.tool_call.v1', id: ref.taskId, name: 'terminal_completion',
    argumentsText: JSON.stringify({ session_id: terminalSessionId }) },
    { requestId, sessionId: ref.sessionId, turnId: ref.attempt, round: 1, ordinal: 0 },
    { kind: 'returned', result, resultError, execution,
      actionManifest: { ...manifest, effect_kind: 'observation', operation: 'terminal.completion', mutating: false }, workspaceChanges: [] }, rendered);
  return { rendered, resultError, execution };
}

/** The index is only a pointer into the existing immutable tool journal.
 * Never persist commands, output, model context or authority to restart a process. */
export class TerminalReceiptJournal {
  private pending = new Map<string, Pending>();
  private recovered = new Set<string>();
  constructor(private root: string, private store: ToolExecutionStore,
    private report: (error: Error) => void, hasSession: (id: string) => boolean) {
    this.guard(() => {
      mkdirSync(root, { recursive: true, mode: 0o700 });
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith('.json') || !taskIdPattern.test(entry.name.slice(0, -5))) continue;
        this.guard(() => {
          const file = join(root, entry.name);
          if (lstatSync(file).size > 16 * 1024) throw Error('Oversized terminal receipt index.');
          const row = pendingSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
          if (entry.name !== row.taskId + '.json') throw Error('Terminal receipt identity mismatch.');
          if (active.has(row.taskId)) return;
          if (row.worker !== process.pid) {
            try { process.kill(row.worker, 0); return; }
            catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return; }
          }
          this.pending.set(row.taskId, row);
          active.add(row.taskId);
          if (!hasSession(row.sessionId)) return this.remove(row.taskId);
          this.reconcile(row, 'terminal_runtime_interrupted');
        });
      }
    });
  }

  private guard(action: () => void) {
    try { action(); }
    catch (error) { this.report(error instanceof Error ? error : Error(String(error))); }
  }

  start(reference: TaskResultReference, callId: string) {
    const row = { ...reference, callId, worker: process.pid };
    this.pending.set(row.taskId, row);
    active.add(row.taskId);
    // Failure to index an already dispatched command must never cause a retry.
    this.guard(() => writeFileSync(join(this.root, row.taskId + '.json'), JSON.stringify(row),
      { flag: 'wx', mode: 0o600, flush: true }));
  }

  private reconcile(row: Pending, reason: 'terminal_runtime_shutdown' | 'terminal_runtime_interrupted') {
    const { sessionId, attempt, taskId } = row;
    const start = this.store.get(sessionId, attempt, row.callId);
    const initial = start?.result as Record<string, unknown> | undefined;
    if (start?.toolCall.name !== 'terminal_exec' || start.actionManifest?.operation !== 'terminal.execute' ||
        start.actionManifest.owner !== 'runtime_workspace' || initial?.state !== 'running' ||
        initial.completion_task_id !== taskId || initial.completion_notification !== true ||
        (initial.executionEnvironment as { kind?: string } | undefined)?.kind !== 'local' ||
        typeof initial.terminalSessionId !== 'string') {
      return this.remove(taskId);
    }
    // A crash can happen after the exit is archived but before the turn commits.
    const existing = this.store.get(sessionId, attempt, taskId);
    if (existing && (existing.toolCall.name !== 'terminal_completion' ||
        existing.actionManifest?.operation !== 'terminal.completion' || existing.actionManifest.owner !== 'runtime_workspace' ||
        (existing.result as Record<string, unknown> | undefined)?.terminalSessionId !== initial.terminalSessionId)) {
      throw Error('Terminal completion does not match the recorded launch.');
    }
    if (!existing) {
      const interrupted = withToolFailureFacts({
        terminalSessionId: initial.terminalSessionId, startedAt: initial.startedAt,
        state: 'disconnected', exitCode: null, errorCode: reason,
        error: reason === 'terminal_runtime_shutdown'
          ? 'Runtime shut down before terminal completion was confirmed. The command outcome is unknown.'
          : 'Runtime restarted without a terminal exit receipt. The command outcome is unknown.',
        stdout: '', stderr: '',
      }, { effects: 'possible', result: 'unknown', recovery: 'inspect_existing' });
      recordTerminalCompletion(this.store, row, start.requestId, start.actionManifest, initial.terminalSessionId, interrupted);
    }
    if (initial.result_delivery === 'automatic' || initial.result_delivery === 'next_turn') this.recovered.add(taskId);
    else this.remove(taskId);
  }

  shutdown() {
    for (const row of this.pending.values()) {
      if (!this.recovered.has(row.taskId)) this.guard(() => this.reconcile(row, 'terminal_runtime_shutdown'));
      active.delete(row.taskId);
    }
  }

  /** Only the original session's next ordinary turn may consume a restored receipt. */
  *restored(sessionId: string) {
    for (const taskId of this.recovered) {
      const row = this.pending.get(taskId)!;
      if (row.sessionId !== sessionId) continue;
      const record = this.store.get(sessionId, row.attempt, taskId);
      if (record?.toolCall.name !== 'terminal_completion' || record.actionManifest?.operation !== 'terminal.completion') continue;
      const reference = { sessionId, attempt: row.attempt, taskId };
      yield { reference, result: record.result as Record<string, unknown> };
    }
  }

  committed(sessionId: string, messages: GeneratedMessageFact[]) {
    if (!this.pending.size) return;
    for (const message of messages) {
      const refs = taskResultReferenceSchema.array().safeParse(message.metadata?.taskResultReferences);
      for (const ref of refs.data ?? []) {
        const row = this.pending.get(ref.taskId);
        if (row && row.sessionId === sessionId && ref.sessionId === sessionId && row.attempt === ref.attempt) this.remove(ref.taskId);
      }
    }
  }

  forget(sessionId: string, turnId?: string) {
    for (const row of this.pending.values()) {
      if (row.sessionId === sessionId && (!turnId || row.attempt === turnId)) this.remove(row.taskId);
    }
  }

  remove(taskId: string) {
    if (!this.pending.delete(taskId)) return;
    active.delete(taskId);
    this.recovered.delete(taskId);
    this.guard(() => {
      try { unlinkSync(join(this.root, taskId + '.json')); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    });
  }
}
