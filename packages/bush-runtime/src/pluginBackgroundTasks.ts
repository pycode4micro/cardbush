import { SessionIdSetStore } from './sessionIdSetStore.js';
import type { SubagentTaskStore } from './subagentTaskStore.js';

export class PluginBackgroundTasks {
  get busy() { return this.active.size > 0; }
  cacheEntries() { return this.delivered.cacheEntries(); }
  private readonly active = new Map<string, { session: string; turn: string; controller: AbortController; promise: Promise<unknown> }>();
  private readonly delivered: SessionIdSetStore;
  constructor(root: string, private readonly tasks: SubagentTaskStore) {
    this.delivered = new SessionIdSetStore(root, 'plugin_background', session => {
      // Persisted executions without a live owner were interrupted; never replay side effects.
      for (const task of this.tasks.list(session)) {
        if (!task.background || task.status !== 'running' || this.active.has(task.taskId)) continue;
        this.tasks.finish({ ...task, status: 'stopped', finalResponse: '',
          errorMessage: 'Background Agent was interrupted by a runtime restart.', usage: task.usage });
      }
    });
  }
  async stopTask(session: string, id: string) {
    await this.results(session);
    const task = this.tasks.get(session, id);
    if (!task?.background) throw new Error('Background Agent task is unavailable in this conversation.');
    const active = this.active.get(id);
    if (active && active.session !== session) throw new Error('Background Agent task belongs to another conversation.');
    active?.controller.abort();
    return { task_id: id, stop_requested: !!active };
  }
  start<T>(session: string, turn: string, id: string, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.active.size >= 8) {
      this.tasks.finish({ parentSessionId: session, taskId: id, status: 'failed', finalResponse: '', errorMessage: 'At most eight background plugin Agents can run concurrently.', usage: {} });
      throw new Error('At most eight background plugin Agents can run concurrently.');
    }
    const controller = new AbortController();
    const promise = Promise.resolve().then(() => run(controller.signal)).finally(() => this.active.delete(id));
    this.active.set(id, { session, turn, controller, promise }); void promise.catch(() => {}); return promise;
  }
  stop(session?: string, turn?: string) { for (const entry of this.active.values()) if ((!session || entry.session === session) && (!turn || entry.turn === turn)) entry.controller.abort(); }
  async results(session: string) {
    const delivered = await this.delivered.read(session);
    return this.tasks.list(session).filter(task => task.background && task.status !== 'running' && !delivered.has(task.taskId));
  }
  async acknowledge(session: string, ids: string[]) {
    if (ids.length) await this.delivered.add(session, ids);
  }
}
