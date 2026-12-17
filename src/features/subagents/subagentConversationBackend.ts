import { uiText } from '../../i18n';
import * as api from '../../backend/api';
import { localConversationBackend, type ConversationBackend } from '../../backend/conversationBackend';
import type { ConversationRuntime } from '../../backend/conversationRuntime';
import type { PermissionMode, SubagentDispatchEvent, SubagentPermissionRouting, SubagentTaskSnapshot } from '../../types';
import { SUBAGENT_DISPATCH_UI_EVENT } from './subagentObservabilityEvents';
import { subagentExecutionModel, type SubagentExecutionModel } from './subagentConversationModel';
import { isQueuedSubagentTask } from './subagentTaskPresentation';

export type ChildPermissions = { permissionMode: PermissionMode; subagentPermissionRouting: SubagentPermissionRouting };

/** Child sessions are hidden from Recents, but use the ordinary conversation controller. */
export function subagentConversationBackend({ base = localConversationBackend, runtime, sessionId, readTasks, knownTask, onSubmitted, onTasksChanged, onExecutionModel, onExecutionPermissions }: {
  base?: ConversationBackend;
  runtime: ConversationRuntime;
  sessionId: string;
  readTasks: () => Promise<SubagentTaskSnapshot[]>;
  knownTask: () => SubagentTaskSnapshot;
  onSubmitted: () => void;
  onTasksChanged?: (tasks: SubagentTaskSnapshot[]) => void;
  onExecutionModel?: (model: SubagentExecutionModel) => void;
  onExecutionPermissions?: (permissions: ChildPermissions) => void;
}): ConversationBackend {
  let projectionRevision = 0;
  const observeExecution = (metadata: Record<string, unknown> | undefined, revision: number) => {
    if (revision !== projectionRevision) return;
    const model = subagentExecutionModel(metadata?.executionModel);
    if (model) onExecutionModel?.(model);
    const permissions = metadata?.executionPermissions as Partial<ChildPermissions> | undefined;
    const mode = permissions?.permissionMode, routing = permissions?.subagentPermissionRouting;
    if ((mode === 'ask_for_approval' || mode === 'all_free') && (routing === 'parent' || routing === 'user')) {
      onExecutionPermissions?.({ permissionMode: mode, subagentPermissionRouting: routing });
    }
  };
  const requireContinuation = async (signal?: AbortSignal) => {
    const capabilities = await runtime.client.getCapabilities(signal);
    if (!capabilities.features.includes('subagent_conversations')) throw new Error(uiText()('subagentConversationBackend.update_and_restart_the_cardbush_host_running'));
  };
  return {
    ...base,
    scope: base.scope ?? `subagent:${sessionId}`,
    permissionScope: base.scope ? `${base.scope}:subagent:${sessionId}` : undefined,
    keepRunningOnUnmount: !base.scope,
    fetchConversations: async () => {
      const revision = ++projectionRevision;
      const session = await runtime.client.getSession(sessionId);
      observeExecution(session?.metadata, revision);
      return session ? [api.runtimeConversation(session)] : [];
    },
    streamTurnEvents: request => base.streamTurnEvents({ ...request, onContextWindowUsage: usage => {
      if (usage.sessionId === sessionId && usage.model) onExecutionModel?.({ model: usage.model, turnId: usage.turnId });
      request.onContextWindowUsage?.(usage);
    } }),
    streamChat: async request => {
      await requireContinuation(request.signal);
      return base.streamChat({ ...request, onStart: start => { request.onStart?.(start); onSubmitted(); },
        onContextWindowUsage: usage => {
          if (usage.sessionId === sessionId && usage.model) onExecutionModel?.({ model: usage.model, turnId: usage.turnId });
          request.onContextWindowUsage?.(usage);
        } });
    },
    editMessage: async (...args) => { await requireContinuation(args[0].signal); return base.editMessage(...args); },
    ...(base.queue ? { queue: { ...base.queue, enqueue: async request => { await requireContinuation(request.signal); await base.queue!.enqueue(request); } } } : {}),
    stopTurn: async turnId => {
      const receipt = await runtime.client.stopTurn({ sessionId, turnId });
      return { ...receipt, turnId, alreadyInactive: !receipt.accepted, raw: receipt };
    },
    watchSession: (id, listener, onError) => {
      let alive = true, polling = false, dirty = false, timer: ReturnType<typeof setTimeout>;
      let taskRevision: string | undefined;
      let observedTurn = knownTask().childTurnId;
      let jobs: Parameters<Parameters<NonNullable<ConversationBackend['watchSession']>>[1]>[0] | undefined;
      let tasks: SubagentTaskSnapshot[] = [knownTask()];
      const publish = () => {
        if (!alive) return;
        const owner = knownTask();
        const child = tasks.filter(task => task.childSessionId === id && task.parentSessionId === owner.parentSessionId &&
          task.remote?.connectionId === owner.remote?.connectionId);
        const revision = child.map(task => `${task.taskId}:${task.status}:${task.raw.revision ?? task.updatedAt}`).join('|');
        if (revision !== taskRevision) { taskRevision = revision; onTasksChanged?.(child); }
        const running = child.find(task => !task.terminal && !isQueuedSubagentTask(task));
        // A parent may resume this same tab with tighter permissions. Read the
        // new execution once, never on every poll or for a queued assignment.
        if (running?.childTurnId && running.childTurnId !== observedTurn) {
          observedTurn = running.childTurnId;
          const revision = ++projectionRevision;
          void runtime.client.getSessionHistory({ sessionId, limit: 1 }).then(page => {
            if (alive) observeExecution(page?.summary.metadata, revision);
          }).catch(onError);
        }
        listener({ activeTurnId: jobs?.activeTurnId || running?.childTurnId, queueState: jobs?.queueState,
          queued: jobs?.queued ?? [], revision: `${jobs?.revision ?? ''}|${revision}` });
      };
      const stopJobs = base.watchSession?.(id, state => { jobs = state; publish(); }, onError);
      publish();
      const poll = async () => {
        if (!alive) return;
        if (polling) { dirty = true; return; }
        clearTimeout(timer); polling = true; dirty = false;
        try { tasks = await readTasks(); if (alive) publish(); }
        catch (error) { if (alive) onError(error); }
        finally { polling = false; if (alive) timer = setTimeout(() => void poll(), dirty ? 0 : 1500); }
      };
      const dispatch = (event: Event) => {
        const detail = (event as CustomEvent<SubagentDispatchEvent>).detail;
        if (detail?.parentSessionId === knownTask().parentSessionId && (!detail.childSessionId || detail.childSessionId === id)) void poll();
      };
      window.addEventListener(SUBAGENT_DISPATCH_UI_EVENT, dispatch);
      void poll();
      return () => { alive = false; clearTimeout(timer); window.removeEventListener(SUBAGENT_DISPATCH_UI_EVENT, dispatch); stopJobs?.(); };
    },
  };
}
