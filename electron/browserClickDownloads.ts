import { randomUUID } from 'node:crypto';
import type { DownloadItem, Event, WebContents } from 'electron';

type Transfer = {
  taskId: string; scopeId: string; guestId: number; targetKey: string;
  state: 'starting' | 'in_progress' | 'complete' | 'interrupted' | 'cancelled';
  updated: number; bytesReceived: number; totalBytes: number;
  filename?: string; error?: string;
  stop: () => void;
  waiters: Set<() => void>;
};

function pending(task: Transfer) {
  return task.state === 'starting' || task.state === 'in_progress';
}

function receipt(task: Transfer) {
  const { taskId, state, bytesReceived, totalBytes, filename, error } = task;
  return { taskId, state, bytesReceived, totalBytes, observed: true,
    ...(filename && { filename }), ...(error && { error }) };
}

/** Observe, never initiate or rename, a transfer belonging to a verified guest. */
export class BrowserClickDownloads {
  private readonly tasks = new Map<string, Transfer>();

  observe(scopeId: string, guest: WebContents, targetKey: string) {
    const now = Date.now();
    for (const [id, task] of this.tasks) {
      if (!pending(task) && now - task.updated > 600000) this.tasks.delete(id);
      if (task.guestId === guest.id && pending(task))
        throw Object.assign(new Error('This tab already has a pending download observation.'), { code: 'download_observation_busy' });
    }
    if (this.tasks.size >= 256) throw Object.assign(new Error('Too many recent page download observations.'), { code: 'download_limit' });
    const session = guest.session;
    const task: Transfer = { taskId: 'click-' + randomUUID(), scopeId, guestId: guest.id, targetKey,
      state: 'starting', updated: now, bytesReceived: 0, totalBytes: -1, waiters: new Set(),
      stop: () => finish('interrupted', 'Observation stopped. The transfer may still be running.') };
    let item: DownloadItem | undefined;
    const wake = () => {
      task.updated = Date.now();
      for (const waiter of task.waiters) waiter();
    };
    const finish = (state: Transfer['state'], error?: string) => {
      if (!pending(task)) return;
      clearTimeout(timer);
      session.removeListener('will-download', start);
      item?.removeListener('updated', progress);
      item?.removeListener('done', done);
      item = undefined;
      task.stop = () => {};
      task.state = state;
      task.error = error;
      wake();
    };
    const progress = () => {
      task.bytesReceived = item!.getReceivedBytes();
      task.totalBytes = item!.getTotalBytes();
    };
    const done = (_event: Event, state: 'completed' | 'cancelled' | 'interrupted') => {
      progress();
      if (state === 'completed') task.filename = item!.getSavePath();
      finish(state === 'completed' ? 'complete' : state);
    };
    const start = (_event: Event, download: DownloadItem, source: WebContents) => {
      if (source !== guest || item || !pending(task)) return;
      clearTimeout(timer);
      session.removeListener('will-download', start);
      item = download;
      task.state = 'in_progress';
      progress();
      item.on('updated', progress);
      item.once('done', done);
      wake();
    };
    const timer = setTimeout(() => finish('interrupted', 'No download start observed within 10 seconds.'), 10000);
    session.on('will-download', start);
    this.tasks.set(task.taskId, task);
    return { receipt: receipt(task), stop: task.stop };
  }

  detach(guestId: number) {
    for (const [id, task] of this.tasks) if (task.guestId === guestId) {
      task.stop();
      this.tasks.delete(id);
    }
  }

  async status(scopeId: string, taskId: string, waitMs: number, authorized: (id: number, key: string) => boolean, signal?: AbortSignal) {
    const task = this.tasks.get(taskId);
    const check = () => {
      signal?.throwIfAborted();
      if (!task || task.scopeId !== scopeId || !authorized(task.guestId, task.targetKey) || !this.tasks.has(taskId))
        throw Object.assign(new Error('No such page download in this session.'), { code: 'download_task_missing' });
    };
    check();
    if (pending(task!) && waitMs > 0) {
      await new Promise<void>(resolve => {
        const done = () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', done);
          task!.waiters.delete(done);
          resolve();
        };
        const timer = setTimeout(done, Math.min(20000, waitMs));
        task!.waiters.add(done);
        signal?.addEventListener('abort', done, { once: true });
      });
      check();
    }
    return receipt(task!);
  }
}
