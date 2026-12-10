import { uiText } from '../../i18n';
import type { AssistantEventExecution } from '@cardbush/bush-protocol';
import { ConversationHostContext } from '../conversationHost';
import { localCanvasFilePath } from '../inspector/inspectorTargets';
import {
  CalendarClock,
  ChevronDown,
  ChevronRight,
  FileOutput,
} from 'lucide-react';
import { useCallback, useContext, useEffect, useMemo, useState, type HTMLAttributes } from 'react';

import {
  fetchSubagentTask,
  fetchSubagentTasks,
} from '../../backend/api';
import { openFileContextMenu } from '../../shared/fileContextMenu';
import type {
  AppLanguage,
  ChatMessage,
  SubagentDispatchEvent,
  SubagentTaskSnapshot,
  TaskPlanSnapshot,
} from '../../types';
import {
  summarizeChangeReports,
  type ConversationChangeReport,
} from '../tools';
import {
  openWorkSummaryInspector,
  SUBAGENT_DISPATCH_UI_EVENT,
} from '../subagents/subagentObservabilityEvents';
import { childConversationSummaries } from '../subagents/subagentTaskPresentation';
import { FileTypeIcon } from '../chatMessages/FileTypeIcon';
import { openInspector, openMediaInspector } from '../inspector/inspectorEvents';
import type { ProjectPathAlias } from '../conversationScope';
import { workSummaryOutputs } from './workSummaryOutputs';
import { TeamWorkSummary } from '../team/TeamWorkSummary';
import { TeamRunSummaryGroup } from '../team/TeamRunSummaryGroup';
import { useTeamRunOverviews } from '../team/useTeamRunOverviews';
import { withConversationAgentNames } from '../team/toolAgentActivity';
import { conversationTaskPlan } from './conversationTaskPlan';
import { RuntimeTaskPlan } from './TurnRuntimeDetails';
import { WorkSummaryTaskGroup } from './WorkSummaryTaskGroup';
const outputPageSize = 5;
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
  subagentTaskSnapshots,
  teamRunsSince,
  softVisible = true,
  running = false,
  activeTurnId = '',
  taskPlan,
  eventExecution,
  onOpenEvent,
  hoverProps,
  keepOpenUntil,
}: {
  language: AppLanguage;
  sessionId: string;
  messages: ChatMessage[];
  changeReports: ConversationChangeReport[];
  onOpenChangeReview: (filePath?: string) => void;
  workspaceRoot?: string;
  pathAliases?: ProjectPathAlias[];
  subagentObservabilityAvailable?: boolean;
  subagentTaskSnapshots?: SubagentTaskSnapshot[];
  teamRunsSince?: string;
  softVisible?: boolean;
  running?: boolean;
  activeTurnId?: string;
  taskPlan?: TaskPlanSnapshot;
  eventExecution?: AssistantEventExecution;
  onOpenEvent?: (eventId: string) => void;
  hoverProps?: HTMLAttributes<HTMLElement>;
  keepOpenUntil?: (completion: Promise<unknown>) => void;
}) {
  const host = useContext(ConversationHostContext);
  const t = uiText(language);
  const openSummary = host?.openWorkSummary ?? openWorkSummaryInspector;
  const [outputsExpanded, setOutputsExpanded] = useState(false);
  const fetchedTasks = useSubagentTaskFeed(sessionId, subagentObservabilityAvailable && subagentTaskSnapshots === undefined);
  const taskFeed = subagentTaskSnapshots ?? fetchedTasks;
  const allTasks = useMemo(() => childConversationSummaries(withConversationAgentNames(taskFeed, messages)), [taskFeed, messages]);
  const runEvents = useMemo(() => messages.flatMap(message => (message.toolExecutions ?? [])
    .filter(tool => tool.state === 'completed' && tool.success && tool.name === 'team')
    .map(tool => tool.id)).join('|'), [messages]);
  const teamActivity = taskFeed.filter(task => task.origin === 'team').map(task => [task.taskId, task.status, task.updatedAt].join(':')).join('|');
  const team = useTeamRunOverviews(host?.sessionId ?? sessionId, teamRunsSince,
    softVisible && (subagentObservabilityAvailable || subagentTaskSnapshots !== undefined),
    JSON.stringify([running, runEvents, teamActivity]));
  const nodeIds = new Set(team.runs.flatMap(run => run.nodes.flatMap(node => [node.taskId, node.sessionId]).filter(Boolean)));
  const subagentTasks = allTasks.filter(task => task.origin !== 'team' && !(task.taskId && nodeIds.has(task.taskId)) && !(task.childSessionId && nodeIds.has(task.childSessionId)));
  const changeSummary = useMemo(
    () => summarizeChangeReports(changeReports),
    [changeReports],
  );
  const outputs = useMemo(
    () => workSummaryOutputs(messages, changeReports, workspaceRoot, pathAliases),
    [messages, changeReports, workspaceRoot, pathAliases],
  );
  const recentOutputs = outputsExpanded ? outputs : outputs.slice(0, outputPageSize);
  const plan = useMemo(() => taskPlan ?? conversationTaskPlan(messages, running ? activeTurnId : ''),
    [taskPlan, messages, running, activeTurnId]);

  useEffect(() => {
    setOutputsExpanded(false);
  }, [sessionId]);

  const panel = (
    <aside
      {...hoverProps}
      className={`conversation-work-summary soft-panel-motion ${softVisible ? 'soft-panel-visible' : 'soft-panel-hidden'}`}
      aria-hidden={!softVisible}
    >
      <div className="work-summary-content">
        <section className="work-summary-overview">
            <header className="work-summary-header">
              <div>
                <span className="work-summary-kicker">
                  {uiText(language)('conversationWorkSummary.currentConversation')}
                </span>
                <h2>{uiText(language)('conversationWorkSummary.workSummary')}</h2>
              </div>
              <div className="work-summary-metrics">
                <span>{outputs.length} {uiText(language)('conversationWorkSummary.outputs')}</span>
              </div>
            </header>

            {eventExecution && onOpenEvent && <div className="work-summary-section">
              <div className="work-summary-section-title">
                <strong>{t('conversationWorkSummary.eventExecution')}</strong>
              </div>
              <button type="button" className="work-summary-activity-row work-summary-event-task" title={eventExecution.title}
                data-status={eventExecution.status} onClick={() => onOpenEvent(eventExecution.eventId)}>
                <span className="work-summary-activity-state running"><CalendarClock size={13} aria-hidden="true" /></span>
                <span className="work-summary-activity-main"><strong>{eventExecution.title}</strong></span>
                <span className="work-summary-activity-status running">
                  {t(eventExecution.status === 'waiting_user' ? 'sessionAttention.confirmationPending' : 'automationPanel.running')}
                </span>
                <ChevronRight size={14} aria-hidden="true" />
              </button>
            </div>}

            {plan && <div className="work-summary-section work-summary-plan">
              <RuntimeTaskPlan plan={plan} language={language} running={running} />
            </div>}

            <div className="work-summary-section outputs">
              <div className="work-summary-section-title">
                <FileOutput size={14} />
                <strong>{uiText(language)('conversationWorkSummary.recentOutputs')}</strong>
                <span>{outputs.length}</span>
              </div>
              {recentOutputs.length > 0 ? (
                <div className="work-summary-file-list">
                  {recentOutputs.map((output) => (
                    <button
                      type="button"
                      key={output.key}
                      title={output.path.startsWith('data:') ? output.name : output.path}
                      onContextMenu={host ? undefined : event => {
                        const completion = openFileContextMenu(event, output.path, { language });
                        if (completion) keepOpenUntil?.(completion);
                      }}
                      onClick={() => {
                        if (host) { if (output.change && output.type === 'document') onOpenChangeReview(output.change.path); else host.openFile(output.path); return; }
                        if (output.type !== 'document') openMediaInspector(output.path, output.type, output.name);
                        else if (output.change && !localCanvasFilePath(output.path)) onOpenChangeReview(output.change.path);
                        else openInspector(output.path, output.name);
                      }}
                    >
                      <FileTypeIcon path={output.path} fileName={output.name} mediaType={output.type === 'document' ? undefined : output.type} />
                      <span className="work-summary-file-name">{output.name}</span>
                      {output.change && output.type === 'document' ? (
                        <small><b>+{output.change.additions}</b><i>-{output.change.deletions}</i></small>
                      ) : (
                        <small>{uiText(language)(`output.type.${output.type}`)}</small>
                      )}
                    </button>
                  ))}
                </div>
              ) : (
                <p className="work-summary-empty">{uiText(language)('conversationWorkSummary.noOutputsYet')}</p>
              )}
              {(outputs.length > outputPageSize || changeSummary) && (
                <div className="work-summary-output-actions">
                  {outputs.length > outputPageSize && (
                    <button type="button" aria-expanded={outputsExpanded} onClick={() => setOutputsExpanded(value => !value)}>
                      {outputsExpanded
                        ? uiText(language)('conversationWorkSummary.showLess')
                        : uiText(language)('conversationWorkSummary.showMore', { value1: outputs.length - outputPageSize })}
                      <ChevronDown size={12} />
                    </button>
                  )}
                  {changeSummary && (
                    <button type="button" onClick={() => onOpenChangeReview()}>
                      {uiText(language)('conversationWorkSummary.reviewAllChanges')}
                    </button>
                  )}
                </div>
              )}
            </div>

            <TeamWorkSummary key={sessionId} messages={messages} sessionId={sessionId} language={language} />
            <WorkSummaryTaskGroup key={sessionId + ':subagents'} tasks={subagentTasks}
              language={language} onOpen={(task, title) => openSummary({ kind: 'subagent-task', sessionId, task, title })}/>
            <TeamRunSummaryGroup key={sessionId + ':teams'} runs={team.runs} tasks={allTasks} language={language}
              onOpen={(task, title) => openSummary({ kind: 'subagent-task', sessionId, task, title })}/>
            {team.failed && <div className="work-summary-section work-summary-run-error" role="status">
              {t('teamWorkSummary.loadFailed')} <button type="button" onClick={team.retry}>{t('common.retry')}</button>
            </div>}
        </section>
      </div>
    </aside>
  );
  return panel;
}

function useSubagentTaskFeed(sessionId: string, available: boolean) {
  const host = useContext(ConversationHostContext);
  sessionId = host?.sessionId ?? sessionId;
  const [tasks, setTasks] = useState<SubagentTaskSnapshot[]>([]);
  const hasActiveTasks = tasks.some(subagentTaskActive);

  const mergeTasks = useCallback((incoming: SubagentTaskSnapshot[]) => {
    setTasks((current) => mergeSubagentTasks(current, incoming));
  }, []);

  const refresh = useCallback((signal?: AbortSignal) => {
    const normalized = sessionId.trim();
    if (!available || !normalized) return Promise.resolve();
    return fetchSubagentTasks(normalized, { signal }, host?.runtime).then((snapshots) => {
      if (signal?.aborted) return;
      mergeTasks(snapshots);
    });
  }, [available, mergeTasks, sessionId]);

  useEffect(() => {
    setTasks([]);
    if (!available || !sessionId.trim()) return undefined;
    const controller = new AbortController();
    void refresh(controller.signal).catch(() => undefined);

    const receiveDispatch = (rawEvent: Event) => {
      const event = (rawEvent as CustomEvent<SubagentDispatchEvent>).detail;
      if (!event || event.parentSessionId.trim() !== sessionId.trim()) return;
      const provisional = subagentTaskFromDispatchEvent(event);
      mergeTasks([provisional]);
      if (event.taskId) {
        void fetchSubagentTask(event.taskId, controller.signal, sessionId, host?.runtime)
          .then((task) => mergeTasks([task]))
          .catch(() => undefined);
      }
    };
    const refreshVisible = () => {
      if (document.visibilityState === 'visible') {
        void refresh(controller.signal).catch(() => undefined);
      }
    };
    window.addEventListener(SUBAGENT_DISPATCH_UI_EVENT, receiveDispatch);
    window.addEventListener('focus', refreshVisible);
    document.addEventListener('visibilitychange', refreshVisible);
    return () => {
      controller.abort();
      window.removeEventListener(SUBAGENT_DISPATCH_UI_EVENT, receiveDispatch);
      window.removeEventListener('focus', refreshVisible);
      document.removeEventListener('visibilitychange', refreshVisible);
    };
  }, [available, mergeTasks, refresh, sessionId]);

  useEffect(() => {
    const normalized = sessionId.trim();
    if (!available || !normalized) return undefined;
    const controller = new AbortController();
    const refreshTaskFeed = () => {
      if (document.visibilityState !== 'visible') return;
      void refresh(controller.signal).catch(() => undefined);
    };
    const timer = window.setInterval(refreshTaskFeed, hasActiveTasks ? 2500 : 10000);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [available, hasActiveTasks, refresh, sessionId]);

  return tasks;
}

function subagentTaskFromDispatchEvent(event: SubagentDispatchEvent): SubagentTaskSnapshot {
  return {
    protocol: event.protocol,
    taskId: event.taskId,
    toolCallId: event.toolCallId,
    parentSessionId: event.parentSessionId,
    parentTurnId: event.parentTurnId,
    childSessionId: event.childSessionId,
    childTurnId: event.childTurnId,
    agentName: event.agentName,
    origin: event.origin,
    teamId: event.teamId,
    teamMemberId: event.teamMemberId,
    agentProfileId: event.agentProfileId,
    agentConfiguration: event.agentConfiguration,
    status: event.status || event.phase,
    terminal: event.terminal,
    accepted: event.accepted,
    errorMessage: event.errorCode,
    detailEndpoint: event.detailEndpoint,
    usage: {},
    raw: event.raw,
  };
}

function mergeSubagentTasks(
  current: SubagentTaskSnapshot[],
  incoming: SubagentTaskSnapshot[],
) {
  const next = [...current];
  for (const task of incoming) {
    const existingIndex = next.findIndex((candidate) => subagentTaskMatches(candidate, task));
    if (existingIndex < 0) {
      next.push(task);
      continue;
    }
    const existing = next[existingIndex];
    const incomingIsNewer = subagentTaskIsNewer(existing, task);
    const preferred = incomingIsNewer ? task : existing;
    const fallback = incomingIsNewer ? existing : task;
    next[existingIndex] = {
      ...fallback,
      ...preferred,
      taskId: preferred.taskId || fallback.taskId,
      toolCallId: preferred.toolCallId || fallback.toolCallId,
      agentName: preferred.agentName || fallback.agentName,
      agentConfiguration: preferred.agentConfiguration ?? fallback.agentConfiguration,
      requestPrompt: preferred.requestPrompt || fallback.requestPrompt,
      responsePrompt: preferred.responsePrompt || fallback.responsePrompt,
      errorMessage: preferred.errorMessage || fallback.errorMessage,
      raw: { ...fallback.raw, ...preferred.raw },
    };
  }
  return next.sort((left, right) => subagentTaskTime(right) - subagentTaskTime(left));
}

function subagentTaskIsNewer(
  existing: SubagentTaskSnapshot,
  incoming: SubagentTaskSnapshot,
) {
  const existingTime = subagentTaskTime(existing);
  const incomingTime = subagentTaskTime(incoming);
  if (existingTime > 0 && incomingTime > 0 && incomingTime !== existingTime) {
    return incomingTime > existingTime;
  }
  if (existing.terminal && !incoming.terminal) return false;
  if (!existing.terminal && incoming.terminal) return true;
  return true;
}

function subagentTaskMatches(left: SubagentTaskSnapshot, right: SubagentTaskSnapshot) {
  return Boolean(
    (left.taskId && right.taskId && left.taskId === right.taskId) ||
      (left.toolCallId && right.toolCallId && left.toolCallId === right.toolCallId),
  );
}

function subagentTaskTime(task: SubagentTaskSnapshot) {
  const parsed = Date.parse(task.updatedAt || task.createdAt || '');
  return Number.isFinite(parsed) ? parsed : 0;
}

function subagentTaskActive(task: SubagentTaskSnapshot) {
  return task.status === 'running';
}
