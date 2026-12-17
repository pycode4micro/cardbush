import type { MessageKey } from '../../i18n';
import { isPluginAgentId, pluginRoleId, subagentAgentConfigurationSchema, subagentExecutionQueued } from '@cardbush/bush-protocol';
import { uiText } from '../../i18n';
import type { AppLanguage, SubagentTaskSnapshot, SubagentTaskStatus } from '../../types';

const taskStates = {
  running: { tone: 'running', labelKey: 'common.running' as const },
  completed: { tone: 'complete', labelKey: 'automationPanel.completed' as const },
  failed: { tone: 'failed', labelKey: 'loopExecutionPreviews.failed' as const },
  stopped: { tone: 'stopped', labelKey: 'automationPanel.stopped' as const },
  unavailable: { tone: 'stopped', labelKey: 'remoteWorkers.statusUnavailable' as const },
} as const satisfies Record<SubagentTaskStatus, { tone: string; labelKey: MessageKey }>;

// Execution status comes from the Runtime. Finishing does not imply either
// acceptance of the result or a pending parent-review workflow.
export function isQueuedSubagentTask(task: Pick<SubagentTaskSnapshot, 'status'> & Partial<Pick<SubagentTaskSnapshot, 'raw'>>) {
  return subagentExecutionQueued({ ...task.raw, status: task.status });
}

export function subagentTaskPresentation(task: Pick<SubagentTaskSnapshot, 'status'> & Partial<Pick<SubagentTaskSnapshot, 'raw'>>, language: AppLanguage) {
  if (isQueuedSubagentTask(task)) return { tone: 'running', label: uiText(language)('queue.parentWaitingTurn') };
  const state = taskStates[task.status];
  return { tone: state.tone, label: uiText(language)(state.labelKey) };
}

export function subagentTaskTitle(task: SubagentTaskSnapshot, language: AppLanguage) {
  return task.agentName?.trim() || task.agentConfiguration?.name || task.teamMemberId ||
    task.agentProfileId?.replace(/^registered:/, '') || (task.taskId
      ? uiText(language)('conversationWorkSummary.task', { compact: task.taskId.slice(0, 8) })
      : uiText(language)('subagentConversation.childThread'));
}

export function subagentConfigurationLabel(task: SubagentTaskSnapshot, language: AppLanguage, savedConfiguration?: unknown) {
  if (task.agentProfileId && isPluginAgentId(task.agentProfileId)) return pluginRoleId(task.agentProfileId);
  const registeredId = task.agentProfileId?.startsWith('registered:') ? task.agentProfileId.slice('registered:'.length) : undefined;
  const saved = savedConfiguration as { revision?: unknown; definition?: { id?: unknown; name?: unknown } } | undefined;
  const configuration = task.agentConfiguration ?? subagentAgentConfigurationSchema.safeParse(
    (task.raw.remote as { worker?: unknown } | undefined)?.worker).data ??
    (registeredId && saved?.definition?.id === registeredId ? subagentAgentConfigurationSchema.safeParse({
      id: registeredId, name: saved.definition.name, revision: saved.revision,
    }).data : undefined);
  if (configuration) return uiText(language)('subagentConversation.configurationVersion', {
    name: configuration.name, revision: new Intl.NumberFormat(language, { useGrouping: false }).format(configuration.revision),
  });
  return registeredId ?? '';
}

export function childConversationKey(task: SubagentTaskSnapshot) {
  return JSON.stringify([task.parentSessionId, task.remote?.connectionId ?? '',
    task.childSessionId || task.taskId || task.toolCallId || task.parentTurnId]);
}

/** Shared by the ordinary work summary and Assistant: one entry per child conversation. */
export function childConversationSummaries(tasks: SubagentTaskSnapshot[]) {
  const conversations = new Map<string, SubagentTaskSnapshot[]>();
  for (const task of [...tasks].sort((a, b) => (a.createdAt || a.startedAt || '').localeCompare(b.createdAt || b.startedAt || ''))) {
    const key = childConversationKey(task);
    const group = conversations.get(key) ?? [];
    group.push(task); conversations.set(key, group);
  }
  return [...conversations.values()].map(group => {
    const original = group[0];
    const current = [...group].reverse().find(task => task.status === 'running' && !isQueuedSubagentTask(task))
      ?? [...group].reverse().find(task => task.status === 'running') ?? group[group.length - 1];
    // Open the original inspector, but rank the conversation by activity across all its turns.
    const updatedAt = group.reduce((latest, task) => {
      const activity = task.updatedAt || task.completedAt || task.startedAt || task.createdAt || '';
      return activity > latest ? activity : latest;
    }, '');
    return { ...original, status: current.status, terminal: current.terminal,
      requestPrompt: current.requestPrompt || original.requestPrompt,
      responsePrompt: current.responsePrompt, errorMessage: current.errorMessage, updatedAt,
      completedAt: current.completedAt, usage: current.usage, raw: current.raw };
  }).sort((a, b) => (b.updatedAt || b.createdAt || '').localeCompare(a.updatedAt || a.createdAt || ''));
}
