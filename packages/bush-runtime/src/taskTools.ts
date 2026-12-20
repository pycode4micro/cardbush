import { observationActivity, waitActivity } from './toolActivity.js';
import { TASK_BATCH_LIMIT, TASK_PAGE_DEFAULT } from './taskLimits.js';
import type { RuntimeTaskProgress } from './runtimeTaskProgress.js';
import { TEAM_WORKFLOW_MAX_NODES } from '@cardbush/bush-protocol';
import { z } from 'zod';
import type { ToolHandlerContext, ToolRegistry } from './toolRegistry.js';
import { briefText, projectCatalogPage } from './catalogPage.js';
import { taskReceiptDelivery, type ResultLease } from './taskResultDelivery.js';
import { presentTool } from './toolPresentation.js';

export interface RuntimeTaskRead {
  result: unknown;
  status?: string;
  revision?: string;
  reserveResult?: () => ResultLease | undefined;
}

export interface RuntimeTaskHandle {
  task_id: string;
  aliases?: string[];
  kind: 'terminal' | 'subagent' | 'team' | 'mcp' | 'question' | 'script';
  status: string;
  queued?: boolean;
  revision: string;
  resultDelivery?: 'automatic' | 'active_turn' | 'next_turn';
  summary?: string;
  progress?: RuntimeTaskProgress;
  needsParent?: () => boolean;
  readProgress?: () => RuntimeTaskProgress | undefined;
  result?: unknown;
  readResult?: (nodeIds: string[] | undefined, action: TaskOperation['action']) => Promise<RuntimeTaskRead | undefined>;
  readConversation?: (context: ToolHandlerContext<unknown>, cursor?: string, nodeIds?: string[]) => Promise<unknown>;
  wait?: (signal: AbortSignal) => Promise<unknown>;
  stop?: (context: ToolHandlerContext<unknown>) => Promise<unknown>;
  cancelObservation?: () => void;
  reserveResult?: () => ResultLease | undefined;
}
export type TaskSource = (context: ToolHandlerContext<unknown>) => Promise<RuntimeTaskHandle[]> | RuntimeTaskHandle[];
export const taskPending = (task: RuntimeTaskHandle) => ['running', 'pending', 'waiting_user', 'stopping'].includes(task.status);
// Lost observation is unresolved work, not proof that execution ended.
const taskActive = (task: RuntimeTaskHandle) => !['completed', 'failed', 'stopped', 'cancelled', 'canceled', 'paused'].includes(task.status);
const taskIds = z.array(z.string().min(1)).max(TASK_BATCH_LIMIT);
const revisions = z.record(z.string(), z.string()).refine(value => Object.keys(value).length <= TASK_BATCH_LIMIT).optional();
const schema = z.object({
  action: z.enum(['list', 'inspect', 'conversation', 'stop', 'cancel_observation']).default('list'),
  scope: z.enum(['active', 'all']).optional().describe('list only: active (default) includes pending or unobservable work. all includes finished history. Explicit task_ids remain readable regardless of status.'),
  task_ids: taskIds.min(1).optional().describe('Owned task_id from launch/list; Team uses task_id/run_id. Employee, workflow, node and chat IDs are not task handles.'),
  node_ids: z.array(z.string().trim().min(1)).min(1).max(TEAM_WORKFLOW_MAX_NODES).refine(ids => new Set(ids).size === ids.length, 'node_ids must be unique').optional().describe('Selected nodes of one Team run for inspect/conversation; conversation requires exactly one node.'),
  cursor: z.string().regex(/^\d+:\d+$/).optional(),
  after: revisions,
  offset: z.number().int().min(0).default(0), limit: z.number().int().min(1).max(TASK_BATCH_LIMIT).default(TASK_PAGE_DEFAULT),
}).strict();
const waitSchema = z.object({
  task_ids: taskIds.min(1).describe('Owned task handles returned by dispatch. Use the run ID for Team.'),
}).strict();
type TaskOperation = z.infer<typeof schema> | (z.infer<typeof waitSchema> & {
  action: 'wait'; node_ids?: never; cursor?: never; scope?: never;
});

/** A facade over existing executors; never creates a second task lifecycle. */
export class RuntimeTaskTools {
  private readonly sources: TaskSource[] = [];
  constructor(private readonly waitForWork: (context: ToolHandlerContext<unknown>, promises: Promise<unknown>[], mode: 'all', signal: AbortSignal) => Promise<string>) {}
  addSource(source: TaskSource) { this.sources.push(source); }
  async snapshot(context: ToolHandlerContext<unknown>) {
    context.signal?.throwIfAborted();
    const results = await Promise.allSettled(this.sources.map(async source => {
      const observer = new AbortController(), signal = context.signal ? AbortSignal.any([context.signal, observer.signal]) : observer.signal;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          Promise.resolve().then(() => source({ ...context, signal })),
          new Promise<RuntimeTaskHandle[]>((_, reject) => { timer = setTimeout(() => {
            observer.abort(); reject(new Error('Task status source timed out; underlying tasks may still be running.'));
          }, 1000); }),
        ]);
      } finally { clearTimeout(timer); }
    }));
    context.signal?.throwIfAborted();
    const handles = results.flatMap(result => result.status === 'fulfilled' ? result.value : []);
    return { handles: [...new Map(handles.map(task => [task.task_id, task])).values()].sort((a, b) => Number(taskPending(b)) - Number(taskPending(a))),
      unavailable_sources: results.flatMap(result => result.status === 'rejected' ? [result.reason instanceof Error ? result.reason.message : String(result.reason)] : []) };
  }
  register(registry: ToolRegistry) {
    registry.register({
      directInvocation: true,
      definition: { name: 'wait', description: 'Asynchronously wait for all selected tasks already started. The model pauses until completion, new guidance or a required decision. Call once with all outstanding task_ids instead of polling. Results arrive separately: automatic can wake the conversation, active_turn delivers within the turn, and next_turn delivers when the conversation runs again. Use tasks inspect for manual delivery or requested progress. For synchronous steps call the original tool with its supported wait or timeout.', inputSchema: z.toJSONSchema(waitSchema, { io: 'input' }) },
      manifest: { effect_kind: 'observation', operation: 'tasks.wait', risk: 'low', owner: 'runtime', dispatch_scope: 'session', mutating: false },
      nestedCallable: false, executionChannel: 'runtime:wait',
      activity: waitActivity,
      decodeInput: value => waitSchema.parse(value),
      execute: context => this.execute({ ...context, input: { ...context.input, action: 'wait' } }),
    });
    registry.register({
      definition: { name: 'tasks', description: 'Read or control owned task executions. Creates no work. list defaults to active or unresolved tasks; scope=all includes history. inspect returns current progress or results. conversation pages one child’s ordered inputs and final replies via nextCursor, excluding private reasoning and tool logs. All but list require task_ids. after skips unchanged results. stop is a stop request; cancel_observation removes only a subscription. Automatic delivery does not require polling.', inputSchema: z.toJSONSchema(schema, { io: 'input' }) },
      projectModelDefinition: (definition, scope) => !scope.canRecall ? definition : presentTool(definition, {
        actions: ['list', 'inspect', 'stop'],
        fields: ['action', 'scope', 'task_ids', 'node_ids', 'after', 'offset', 'limit'],
        description: 'Manage owned tasks. Creates no work. list shows active work; scope=all includes history. inspect returns progress or results immediately. stop uses normal permissions. inspect and stop require task_ids. after skips unchanged results. Load the full tasks schema for conversation or cancel_observation.',
      }),
      manifest: { effect_kind: 'delegation', operation: 'tasks.manage', risk: 'low', owner: 'runtime', dispatch_scope: 'session', mutating: true },
      delegatesToolExecution: true, nestedCallable: false, executionChannel: 'runtime:tasks',
      activity: (input: z.infer<typeof schema>) => input.action === 'stop' || input.action === 'cancel_observation' ? undefined : observationActivity(),
      projectModelPage: (value, budget) => projectCatalogPage(value, budget, ['tasks'], 'total', page => ({ ...page,
        after: Object.fromEntries((page.tasks as RuntimeTaskHandle[]).map(task => [task.task_id, task.revision])) })),
      decodeInput: value => schema.parse(value), execute: context => this.execute(context),
    });
  }
  private async execute(context: ToolHandlerContext<TaskOperation>) {
    const input = context.input;
    if (input.scope !== undefined && input.action !== 'list') throw new Error('scope applies only to tasks list.');
    if (['inspect', 'conversation', 'stop', 'cancel_observation'].includes(input.action) && !input.task_ids) throw new Error('Explicit task_ids are required for this action.');
    if (input.action === 'conversation' && input.task_ids?.length !== 1) throw new Error('Read one child conversation at a time.');
    if (input.cursor !== undefined && input.action !== 'conversation') throw new Error('A conversation cursor requires action=conversation.');
    let snapshot = await this.snapshot(context);
    const all = snapshot.handles;
    const select = (items: RuntimeTaskHandle[], ids: string[]) => [...new Set(ids.map(id => {
      const exact = items.find(item => item.task_id === id);
      if (exact) return exact;
      const matches = items.filter(item => item.aliases?.includes(id));
      if (matches.length > 1) throw new Error(`Task alias ${id} is ambiguous. Use an exact task_id from tasks list.`);
      if (!matches.length) throw new Error(`Task ${id} is not available in this conversation. Use tasks list to find an existing task_id; employee IDs, workflow definition IDs, node IDs and chat session IDs are not task handles.`);
      return matches[0]!;
    }))];
    if (input.action === 'wait') {
      let selected = select(all, input.task_ids);
      const pending = selected.filter(taskPending);
      let wake: string;
      if (selected.some(task => taskActive(task) && !taskPending(task))) wake = 'observation_unavailable';
      else if (!pending.length) wake = 'task_completed';
      else if (pending.some(task => task.needsParent?.())) wake = 'peer_message';
      else if (pending.some(task => !task.wait)) wake = 'observation_unavailable';
      else {
        const waiting = new AbortController();
        const signal = context.signal ? AbortSignal.any([context.signal, waiting.signal]) : waiting.signal;
        try {
          const promises = pending.map(async task => task.wait!(signal));
          // Guidance can return before the waiter subscribes. Still observe later rejections.
          for (const promise of promises) void promise.catch(() => {});
          wake = await this.waitForWork(context, promises, 'all', signal);
        } finally { waiting.abort(); }
      }
      snapshot = await this.snapshot(context);
      selected = select(snapshot.handles, selected.map(task => task.task_id));
      // Only acknowledge state. The completion channel owns the payload.
      return {
        wake_reason: wake === 'task_completed' && selected.some(taskActive) ? 'observation_unavailable' : wake,
        tasks: selected.map(({ task_id, kind, status, queued, revision, resultDelivery }) => ({
          task_id, kind, status: queued ? 'queued' : status, revision, result_delivery: resultDelivery ?? 'manual',
        })),
        ...(snapshot.unavailable_sources.length ? { complete: false, unavailable_sources: snapshot.unavailable_sources } : {}),
      };
    }
    const listing = input.action === 'list' && input.scope !== 'all' ? all.filter(taskActive) : all;
    let selected = input.task_ids ? select(all, input.task_ids) : listing.slice(input.offset, input.offset + input.limit);
    if (input.node_ids && (!['inspect', 'conversation'].includes(input.action) || selected.length !== 1 || selected[0]!.kind !== 'team' || !input.task_ids)) throw new Error('node_ids requires inspect or conversation and one explicit Team task_id.');
    if (input.action === 'conversation') {
      const task = selected[0]!;
      if (task.kind === 'team' && input.node_ids?.length !== 1) throw new Error('Team conversation requires exactly one node_ids entry. Use tasks inspect to find node IDs.');
      if (!task.readConversation) throw new Error('This task has no readable child conversation. Use inspect for its result.');
      return { task_id: task.task_id, kind: task.kind, ...(input.node_ids ? { node_id: input.node_ids[0] } : {}), conversation: await task.readConversation(context, input.cursor, input.node_ids) };
    }
    // Validate the entire selection before dispatching any controls.
    if (input.action === 'stop' && selected.some(task => !task.stop)) throw new Error('One or more selected tasks do not support stopping. No stop was dispatched.');
    if (input.action === 'cancel_observation' && selected.some(task => !task.cancelObservation)) throw new Error('One or more tasks have no cancellable subscription. No subscription was cancelled.');
    const controls: unknown[] = [];
    if (input.action === 'stop') for (const task of selected) {
      context.signal?.throwIfAborted();
      controls.push({ task_id: task.task_id, result: await task.stop!(context) });
    }
    if (input.action === 'cancel_observation') for (const task of selected) {
      context.signal?.throwIfAborted();
      task.cancelObservation!();
    }
    if (input.action !== 'list') {
      snapshot = await this.snapshot(context);
      selected = select(snapshot.handles, selected.map(task => task.task_id));
    }
    const reads = await Promise.all(selected.map(async task => {
      const { task_id, kind, summary, readProgress, readResult, stop, cancelObservation } = task;
      const unchanged = !input.node_ids && input.after?.[task_id] === task.revision;
      const read = unchanged || input.action === 'list' ? undefined : readResult ? await readResult(input.node_ids, input.action) : { result: task.result };
      const status = read?.status ?? task.status, revision = read?.revision ?? task.revision;
      const progress = readProgress?.() ?? task.progress;
      return { row: { task_id, kind, status, revision, ...(summary ? { summary: input.action === 'list' ? briefText(summary) : summary } : {}),
        ...(progress ? { progress } : {}), ...(unchanged ? { unchanged: true } : read?.result !== undefined ? { result: read.result } : {}),
        controls: { stop: !!stop, cancel_observation: !!cancelObservation } }, reserveResult: read?.reserveResult ?? task.reserveResult };
    }));
    context.signal?.throwIfAborted();
    const deliveries = reads.flatMap((read): Parameters<typeof taskReceiptDelivery>[1] => {
      const { row, reserveResult } = read;
      if (!reserveResult || taskPending(row) || !('result' in row)) return [];
      return [{ reserveResult, value: row, taskId: row.task_id }];
    });
    const result = { ...(controls.length ? { controls } : {}),
      ...(snapshot.unavailable_sources.length ? { complete: false, unavailable_sources: snapshot.unavailable_sources, note: 'Unavailable sources do not prove tasks ended or never started. Inspect the original handles before retrying.' } : {}),
      ...(input.action === 'list' && !input.task_ids ? { scope: input.scope ?? 'active', total: listing.length, offset: input.offset, next_offset: input.offset + selected.length < listing.length ? input.offset + selected.length : null } : {}),
      tasks: reads.map(read => read.row),
      after: Object.fromEntries(reads.map(({ row }) => [row.task_id, row.revision])),
    };
    return taskReceiptDelivery(result, deliveries, context.signal);
  }
}
