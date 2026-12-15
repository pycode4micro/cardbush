import type { TeamRunOverview } from '@cardbush/bush-protocol';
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
  threads: SubagentTaskSnapshot[];
  tasks: SubagentTaskSnapshot[];
  runs: TeamRunOverview[];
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
    <SummarySection className="work-summary-subagents" title={t('conversationWorkSummary.threads')} count={number.format(threads.length)}
      stats={<SummaryStatuses states={threadStates} empty="conversationWorkSummary.noThreads" language={language} />}>
      {!!threads.length && <SummaryItems items={threads} limit={5} language={language}>
        {visible => <SummaryThreads threads={visible} states={threadStates} language={language} sessionId={sessionId} onOpenTask={onOpenTask}/>}
      </SummaryItems>}
    </SummarySection>
    <SummarySection className="work-summary-team-runs" title={t('conversationWorkSummary.team')} count={number.format(runs.length)}
      stats={<SummaryStatuses states={teamStates} empty={teamLoadFailed ? undefined : 'conversationWorkSummary.noTeamRuns'} language={language} />}>
      {teamLoadFailed && <p className="work-summary-empty" role="status">{t('teamWorkSummary.loadFailed')}</p>}
      <SummaryItems items={runs} limit={2} language={language}>
        {visible => visible.map(run => <SummaryTeamRun key={run.id} run={run} tasks={tasks} language={language} sessionId={sessionId} onOpenTask={onOpenTask}/>)}
      </SummaryItems>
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
