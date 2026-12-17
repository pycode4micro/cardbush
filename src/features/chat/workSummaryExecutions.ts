import type { TeamRunOverview } from '@cardbush/bush-protocol';
import type { SubagentTaskSnapshot } from '../../types';
import { childConversationKey } from '../subagents/subagentTaskPresentation';

// Both feeds arrive newest first. A historical execution that is explicitly
// resumed must stay visible while it runs, even if it already has successors.
function partition<T>(items: T[], live: (item: T) => boolean, replaced: (item: T) => boolean) {
  const active: T[] = [], settled: T[] = [], history: T[] = [];
  for (const item of items) {
    if (live(item)) active.push(item);
    else if (replaced(item)) history.push(item);
    else settled.push(item);
  }
  return { current: [...active, ...settled], history, activeCount: active.length };
}

export function summaryRuns(runs: TeamRunOverview[]) {
  const replaced = new Set<string>();
  const key = (parent: string, id: string) => JSON.stringify([parent, id]);
  for (const run of runs) {
    const previous = run.recoveredFromRunId ?? run.restartedFromRunId;
    if (previous && previous !== run.id) replaced.add(key(run.parentSessionId, previous));
  }
  return partition(runs, run => run.status === 'running', run =>
    (run.status === 'stopped' && run.definitionDeleted === true) || replaced.has(key(run.parentSessionId, run.id)));
}

export function summaryThreads(threads: SubagentTaskSnapshot[], tasks: SubagentTaskSnapshot[]) {
  // A new child can replace any turn of the old thread. Use the whole feed for
  // the mapping, since the displayed row keeps only the first task's identity.
  const key = (task: SubagentTaskSnapshot, id: string) =>
    JSON.stringify([task.parentSessionId, task.remote?.connectionId ?? '', id]);
  const sources = new Map<string, SubagentTaskSnapshot>();
  for (const task of tasks) {
    if (task.taskId && task.origin !== 'team') sources.set(key(task, task.taskId), task);
  }
  const replaced = new Set<string>();
  for (const task of tasks) {
    const previous = task.recoveredFromTaskId ?? task.restartedFromTaskId;
    if (task.origin === 'team' || typeof previous !== 'string') continue;
    const source = sources.get(key(task, previous));
    if (source && childConversationKey(source) !== childConversationKey(task)) replaced.add(childConversationKey(source));
  }
  return partition(threads, task => !task.terminal, task => replaced.has(childConversationKey(task)));
}
