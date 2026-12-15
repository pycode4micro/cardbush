import type { summaryRuns, summaryThreads } from './workSummaryExecutions';
import { childConversationKey, subagentTaskPresentation, subagentTaskTitle } from '../subagents/subagentTaskPresentation';
import { teamStatusLabel } from '../team/teamFlowGraph';
import type { SubagentTaskSnapshot } from '../../types';
import type { WorkSummaryInspectorDetail } from '../subagents/subagentObservabilityEvents';
import { SummaryTeamRun, SummaryThreads, type SummaryStatus } from './WorkSummaryExecution';
import { useState, type MouseEvent, type ReactNode } from 'react';
import { resolveUiLanguage, uiText, type MessageKey } from '../../i18n';
import type { AppLanguage } from '../../types';
import type { ConversationChangeSummary } from '../tools/toolChangeReports';
import type { WorkSummaryOutput } from './workSummaryOutputs';
import { FileTypeIcon } from '../chatMessages/FileTypeIcon';

function SummaryItems<T>({ items, limit, language, children }: {
  items: T[]; limit: number; language: AppLanguage; children(items: T[]): ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  const t = uiText(language);
  return <>
    {children(expanded ? items : items.slice(0, limit))}
    {items.length > limit && <div className="work-summary-output-actions">
      <button type="button" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
        {expanded ? t('conversationWorkSummary.showLess') : t('conversationWorkSummary.showMore', {
          value1: new Intl.NumberFormat(resolveUiLanguage(language)).format(items.length - limit),
        })}
      </button>
    </div>}
  </>;
}

type HistoryItem = {
  key: string; title: string; status: string; at?: string; detail: WorkSummaryInspectorDetail;
};

function ExecutionHistory<T>({ items, describe, language, onOpenTask }: {
  items: T[]; describe(item: T): HistoryItem; language: AppLanguage;
  onOpenTask(detail: WorkSummaryInspectorDetail): void;
}) {
  const [expanded, setExpanded] = useState(false);
  if (!items.length) return null;
  const t = uiText(language);
  const locale = resolveUiLanguage(language);
  const date = expanded && new Intl.DateTimeFormat(locale, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  return <details className="work-summary-history" onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary>{t('conversationWorkSummary.history', { count: new Intl.NumberFormat(locale).format(items.length) })}</summary>
    {date && <SummaryItems items={items} limit={5} language={language}>
      {visible => visible.map(item => {
        const { key, title, status, at, detail } = describe(item);
        const time = Date.parse(at || '');
        return <button className="work-summary-history-row" key={key} type="button" onClick={() => onOpenTask(detail)}>
          <span title={title}>{title}</span><small>{status}</small>
          {Number.isFinite(time) && <time dateTime={at}>{date.format(time)}</time>}
        </button>;
      })}
    </SummaryItems>}
  </details>;
}

function SummarySection({ className, title, count, stats, children }: {
  className: string; title: string; count: string; stats?: ReactNode; children: ReactNode;
}) {
  return <section className={`work-summary-section ${className}`} aria-label={title}>
    <div className="work-summary-section-title">
      <h3>{title}</h3><span>{count}</span>{stats}
    </div>
    {children}
  </section>;
}

function SummaryStatuses({ states, empty, language }: {
  states: SummaryStatus[]; empty?: MessageKey; language: AppLanguage;
}) {
  const t = uiText(language);
  if (!states.length) return empty ? <p className="work-summary-empty">{t(empty)}</p> : null;
  const number = new Intl.NumberFormat(resolveUiLanguage(language));
  const counts = new Map<string, { label: string; count: number }>();
  for (const { status, label } of states) {
    const group = counts.get(status);
    if (group) group.count++;
    else counts.set(status, { label, count: 1 });
  }
  return <ul className="work-summary-execution-states">
    {[...counts].map(([status, { label, count }]) => <li key={status} data-status={status}>
      {counts.size === 1 ? label : t('conversationWorkSummary.statusCount', { count: number.format(count), status: label })}
    </li>)}
  </ul>;
}

export function ConversationWorkSummarySections({
  language, outputs, onOpenOutput, onOutputContextMenu,
  changes, onOpenChangeReview, threadStates, teamStates, teamLoadFailed, threads, runs, tasks, sessionId, onOpenTask,
}: {
  language: AppLanguage;
  outputs: WorkSummaryOutput[];
  onOpenOutput(output: WorkSummaryOutput): void;
  onOutputContextMenu?(event: MouseEvent<HTMLButtonElement>, output: WorkSummaryOutput): void;
  changes: ConversationChangeSummary | null;
  onOpenChangeReview?(): void;
  threads: ReturnType<typeof summaryThreads>;
  tasks: SubagentTaskSnapshot[];
  runs: ReturnType<typeof summaryRuns>;
  sessionId: string;
  onOpenTask(detail: WorkSummaryInspectorDetail): void;
  threadStates: SummaryStatus[];
  teamStates: SummaryStatus[];
  teamLoadFailed: boolean;
}) {
  const t = uiText(language);
  const locale = resolveUiLanguage(language);
  const number = new Intl.NumberFormat(locale);
  const signed = new Intl.NumberFormat(locale, { signDisplay: 'always' });
  return <>
    <SummarySection className="work-summary-subagents" title={t('conversationWorkSummary.threads')} count={number.format(threads.current.length)}
      stats={<SummaryStatuses states={threadStates} empty="conversationWorkSummary.noThreads" language={language} />}>
      {!!threads.current.length && <SummaryItems items={threads.current} limit={Math.max(5, threads.activeCount)} language={language}>
        {visible => <SummaryThreads threads={visible} states={threadStates} language={language} sessionId={sessionId} onOpenTask={onOpenTask}/>}
      </SummaryItems>}
      <ExecutionHistory items={threads.history} language={language} onOpenTask={onOpenTask} describe={task => {
        const title = subagentTaskTitle(task, language);
        return { key: childConversationKey(task), title, status: subagentTaskPresentation(task, language).label, at: task.updatedAt,
          detail: { kind: 'subagent-task', sessionId, task, title } };
      }}/>
    </SummarySection>
    <SummarySection className="work-summary-team-runs" title={t('conversationWorkSummary.team')} count={number.format(runs.current.length)}
      stats={<SummaryStatuses states={teamStates} empty={teamLoadFailed ? undefined : 'conversationWorkSummary.noTeamRuns'} language={language} />}>
      {teamLoadFailed && <p className="work-summary-empty" role="status">{t('teamWorkSummary.loadFailed')}</p>}
      <SummaryItems items={runs.current} limit={Math.max(2, runs.activeCount)} language={language}>
        {visible => visible.map(run => <SummaryTeamRun key={run.id} run={run} tasks={tasks} language={language} sessionId={sessionId} onOpenTask={onOpenTask}/>)}
      </SummaryItems>
      <ExecutionHistory items={runs.history} language={language} onOpenTask={onOpenTask} describe={run => ({
        key: run.id, title: run.name, status: teamStatusLabel(run.status, language), at: run.updatedAt,
        detail: { kind: 'team-run', sessionId, runId: run.id, title: run.name },
      })}/>
    </SummarySection>
    <SummarySection className="outputs" title={t('conversationWorkSummary.outputs')} count={number.format(outputs.length)}>
      {outputs.length ? <SummaryItems items={outputs} limit={5} language={language}>
        {visible => <div className="work-summary-file-list">{visible.map(output => <button type="button" key={output.key}
          title={output.path.startsWith('data:') ? output.name : output.path}
          onClick={() => onOpenOutput(output)}
          onContextMenu={onOutputContextMenu && (event => onOutputContextMenu(event, output))}>
          <FileTypeIcon path={output.path} fileName={output.name} mediaType={output.type === 'document' ? undefined : output.type}/>
          <span className="work-summary-file-name">{output.name}</span>
          <small>{t(`output.type.${output.type}`)}</small>
        </button>)}</div>}
      </SummaryItems> : <p className="work-summary-empty">{t('conversationWorkSummary.noOutputs')}</p>}
    </SummarySection>
    <SummarySection className="changes" title={t('conversationWorkSummary.changes')} count={number.format(changes?.fileCount ?? 0)}>
      {changes?.fileCount ? <div className="work-summary-change-details">
        <span className="work-summary-diff-stats" role="group"
          aria-label={t('conversationWorkSummary.changedLines', { additions: number.format(changes.additions), deletions: number.format(changes.deletions) })}>
          <b aria-hidden="true">{signed.format(changes.additions)}</b>
          <i aria-hidden="true">{signed.format(-changes.deletions)}</i>
        </span>
        {onOpenChangeReview && <button type="button" onClick={() => onOpenChangeReview()}>
          {t('conversationWorkSummary.reviewAllChanges')}
        </button>}
      </div> : <p className="work-summary-empty">{t('conversationWorkSummary.noChanges')}</p>}
    </SummarySection>
  </>;
}
