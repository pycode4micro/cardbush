import { PERSONAL_ASSISTANT_SESSION as owner, type SubagentTask } from '@cardbush/bush-protocol';
import type { TaskResultDelivery } from './taskResultDelivery.js';

export interface AssistantTaskSource {
  tasks(id: string): SubagentTask[];
  /** Only a live task in the same store can guarantee a local completion event. */
  waitForLiveTask?(id: string, taskId: string, signal: AbortSignal): Promise<void> | undefined;
  refreshTasks?(id: string, signal: AbortSignal): Promise<void>;
}

/** Live dispatches use task events. Recovered workers and snapshot-only hosts need refresh. */
export class AssistantTaskMonitor {
  private controller = new AbortController();
  private readonly waiting = new Set<string>();
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly source: AssistantTaskSource, private readonly results: TaskResultDelivery,
    private readonly ready: (tasks: SubagentTask[]) => void, private readonly failed: (error: unknown) => void) {}

  schedule() {
    const { signal } = this.controller;
    if (signal.aborted) return;
    let refresh = false;
    for (const { taskId, running } of this.results.watchedTasks(owner)) {
      if (this.waiting.has(taskId)) continue;
      const event = running && this.source.waitForLiveTask?.(owner, taskId, signal);
      if (!event) { refresh = true; continue; }
      this.waiting.add(taskId);
      void event.then(() => {
        if (signal.aborted) return;
        this.waiting.delete(taskId);
        this.notify();
        // A competing inspect may have reserved the result and can still release it.
        if (!signal.aborted && this.results.watching(owner)) this.schedule();
      }).catch(error => {
        if (signal.aborted) return;
        this.waiting.delete(taskId);
        this.failed(error);
        this.scheduleRefresh(signal);
      });
    }
    if (refresh) this.scheduleRefresh(signal);
  }

  private notify() {
    const ready = this.results.ready(owner);
    if (ready.length) this.ready(ready);
  }

  private scheduleRefresh(signal: AbortSignal) {
    if (this.timer || signal.aborted) return;
    this.timer = setTimeout(async () => {
      try {
        // A lease can settle between scheduling and waking. Never refresh a live sibling.
        const pending = [...this.results.watchedTasks(owner)].filter(task => !this.waiting.has(task.taskId));
        if (!pending.length) return;
        if (pending.some(task => task.running)) {
          await this.source.refreshTasks?.(owner, signal);
          if (signal.aborted) return;
          for (const task of this.source.tasks(owner)) this.results.observe(owner, task);
        }
        this.notify();
      } catch (error) {
        if (!signal.aborted) this.failed(error);
      } finally {
        if (!signal.aborted) {
          this.timer = undefined;
          this.schedule();
        }
      }
    }, 1200);
    this.timer.unref?.();
  }

  reset() {
    this.close();
    this.controller = new AbortController();
  }

  close() {
    this.controller.abort();
    this.waiting.clear();
    clearTimeout(this.timer);
    this.timer = undefined;
  }
}
