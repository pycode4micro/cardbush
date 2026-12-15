import { uiText } from '../../i18n';
import { ConversationHostContext } from '../conversationHost';
import { useContext, useMemo } from 'react';

import { PERSONAL_ASSISTANT_SESSION } from '@cardbush/bush-protocol';
import { useLoopSubagentTasks } from '../subagents/useLoopSubagentTasks';
import { openFileContextMenu } from '../../shared/fileContextMenu';
import type {
  AppLanguage,
  ChatMessage,
} from '../../types';
import {
  summarizeChangeReports,
  type ConversationChangeReport,
} from '../tools';
import { openWorkSummaryInspector, type WorkSummaryInspectorDetail } from '../subagents/subagentObservabilityEvents';
import { childConversationSummaries, isQueuedSubagentTask, subagentTaskPresentation } from '../subagents/subagentTaskPresentation';
import { openInspector, openMediaInspector } from '../inspector/inspectorEvents';
import type { ProjectPathAlias } from '../conversationScope';
import { workSummaryOutputs, type WorkSummaryOutput } from './workSummaryOutputs';
import { teamStatusLabel } from '../team/teamFlowGraph';
import { useTeamRunOverviews } from '../team/useTeamRunOverviews';
import { conversationTaskPlan } from './conversationTaskPlan';
import { RuntimeTaskPlan } from './TurnRuntimeDetails';
import { summaryRuns, summaryThreads } from './workSummaryExecutions';
import { ConversationWorkSummarySections } from './ConversationWorkSummarySections';

const noPathAliases: ProjectPathAlias[] = [];

export function ConversationWorkSummary({
  language,
  sessionId,
  messages,
  changeReports,
  onOpenChangeReview,
  workspaceRoot = '',
  pathAliases = noPathAliases,
  subagentObservabilityAvailable = false,
  teamAvailable = subagentObservabilityAvailable,
  running = false,
  activeTurnId = '',
  onNavigate,
  onOpenTask,
  keepOpenUntil,
}: {
  language: AppLanguage;
  sessionId: string;
  messages: ChatMessage[];
  changeReports: ConversationChangeReport[];
  onOpenChangeReview?: () => void;
  workspaceRoot?: string;
  pathAliases?: ProjectPathAlias[];
  subagentObservabilityAvailable?: boolean;
  teamAvailable?: boolean;
  running?: boolean;
  activeTurnId?: string;
  onNavigate?: () => void;
  onOpenTask?: (detail: WorkSummaryInspectorDetail) => void;
  keepOpenUntil?: (completion: Promise<unknown>) => void;
}) {
  const host = useContext(ConversationHostContext);
  const t = uiText(language);
  const parent = host?.sessionId ?? sessionId;
  const assistant = parent === PERSONAL_ASSISTANT_SESSION;
  const since = assistant ? messages[0]?.createdAt : undefined;
  const enabled = !assistant || !!since;
  const snapshots = useLoopSubagentTasks(parent, enabled && subagentObservabilityAvailable, true);
  const taskFeed = useMemo(() => since ? snapshots.filter(task => (task.createdAt || task.startedAt || '') >= since) : snapshots,
    [snapshots, since]);
  function openTask(detail: WorkSummaryInspectorDetail) {
    (onOpenTask ?? host?.openWorkSummary ?? openWorkSummaryInspector)(detail);
    onNavigate?.();
  }
  const allTasks = useMemo(() => childConversationSummaries(taskFeed), [taskFeed]);
  const runEvents = useMemo(() => messages.flatMap(message => (message.toolExecutions ?? [])
    .filter(tool => tool.state === 'completed' && tool.success && tool.name === 'team')
    .map(tool => tool.id)).join('|'), [messages]);
  const teamActivity = taskFeed.filter(task => task.origin === 'team').map(task => [task.taskId, task.status, task.updatedAt].join(':')).join('|');
  const team = useTeamRunOverviews(parent, enabled && teamAvailable,
    JSON.stringify([running, runEvents, teamActivity]), since);
  const threads = useMemo(() => {
    // Members of archived Teams must not reappear as standalone threads.
    const nodeIds = new Set(team.runs.flatMap(run => run.nodes.flatMap(node => [node.taskId, node.sessionId]).filter(Boolean)));
    const standalone = allTasks.filter(task => task.origin !== 'team' &&
      !(task.taskId && nodeIds.has(task.taskId)) && !(task.childSessionId && nodeIds.has(task.childSessionId)));
    return summaryThreads(standalone, taskFeed);
  }, [allTasks, taskFeed, team.runs]);
  const runs = useMemo(() => summaryRuns(team.runs), [team.runs]);
  const threadStates = threads.current.map(task => isQueuedSubagentTask(task)
    ? { status: 'queued', label: t('automationPanel.queued') }
    : { status: task.status, label: subagentTaskPresentation(task, language).label });
  const teamStates = runs.current.map(run => ({ status: run.status, label: teamStatusLabel(run.status, language) }));
  const changeSummary = useMemo(
    () => summarizeChangeReports(changeReports),
    [changeReports],
  );
  const outputs = useMemo(
    () => workSummaryOutputs(messages, changeReports, workspaceRoot, pathAliases),
    [messages, changeReports, workspaceRoot, pathAliases],
  );
  const plan = useMemo(() => conversationTaskPlan(messages, running ? activeTurnId : ''),
    [messages, running, activeTurnId]);

  function openOutput(output: WorkSummaryOutput) {
    onNavigate?.();
    if (host) host.openFile(output.path);
    else if (output.type === 'document') openInspector(output.path, output.name);
    else openMediaInspector(output.path, output.type, output.name);
  }

  return (
    <aside className="conversation-work-summary" aria-label={t('conversationWorkSummary.taskManager')}>
      <div className="work-summary-overview" tabIndex={-1}>
        {plan && <div className="work-summary-section work-summary-plan">
          <RuntimeTaskPlan plan={plan} language={language} running={running} />
        </div>}

        <ConversationWorkSummarySections key={parent} language={language} outputs={outputs} onOpenOutput={openOutput}
          onOutputContextMenu={host ? undefined : (event, output) => {
            const completion = openFileContextMenu(event, output.path, { language });
            if (completion) keepOpenUntil?.(completion);
          }}
          changes={changeSummary} onOpenChangeReview={onOpenChangeReview && (() => { onNavigate?.(); onOpenChangeReview(); })}
          threads={threads} runs={runs} tasks={taskFeed} sessionId={parent} onOpenTask={openTask}
          threadStates={threadStates} teamStates={teamStates} teamLoadFailed={team.failed} />
      </div>
    </aside>
  );
}
