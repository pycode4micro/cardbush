import type { MouseEvent, ReactNode } from 'react';
import { resolveUiLanguage, uiText, type MessageKey } from '../../i18n';
import type { AppLanguage } from '../../types';
import type { ConversationChangeSummary } from '../tools/toolChangeReports';
import type { WorkSummaryOutput } from './workSummaryOutputs';

type SummaryStatus = { status: string; label: string };

function SummarySection({ className, title, count, children }: {
  className: string; title: string; count: string; children: ReactNode;
}) {
  return <section className={`work-summary-section ${className}`} aria-label={title}>
    <div className="work-summary-section-title">
      <h3>{title}</h3><span>{count}</span>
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
  language, outputs, outputCount, extraOutputCount, outputsExpanded, onToggleOutputs, onOpenOutput, onOutputContextMenu,
  changes, onOpenChangeReview, threadStates, teamStates, teamLoadFailed,
}: {
  language: AppLanguage;
  outputs: WorkSummaryOutput[];
  outputCount: number;
  extraOutputCount: number;
  outputsExpanded: boolean;
  onToggleOutputs(): void;
  onOpenOutput(output: WorkSummaryOutput): void;
  onOutputContextMenu?(event: MouseEvent<HTMLButtonElement>, output: WorkSummaryOutput): void;
  changes: ConversationChangeSummary | null;
  onOpenChangeReview?(): void;
  threadStates: SummaryStatus[];
  teamStates: SummaryStatus[];
  teamLoadFailed: boolean;
}) {
  const t = uiText(language);
  const locale = resolveUiLanguage(language);
  const number = new Intl.NumberFormat(locale);
  const signed = new Intl.NumberFormat(locale, { signDisplay: 'always' });
  return <>
    <SummarySection className="outputs" title={t('conversationWorkSummary.outputs')} count={number.format(outputCount)}>
      {outputs.length ? <div className="work-summary-file-list">
        {outputs.map(output => <button type="button" key={output.key}
          title={output.path.startsWith('data:') ? output.name : output.path}
          onClick={() => onOpenOutput(output)}
          onContextMenu={onOutputContextMenu && (event => onOutputContextMenu(event, output))}>
          <span className="work-summary-file-name">{output.name}</span>
          <small>{t(`output.type.${output.type}`)}</small>
        </button>)}
      </div> : <p className="work-summary-empty">{t('conversationWorkSummary.noOutputs')}</p>}
      {extraOutputCount > 0 && <div className="work-summary-output-actions">
        <button type="button" aria-expanded={outputsExpanded} onClick={onToggleOutputs}>
          {outputsExpanded ? t('conversationWorkSummary.showLess')
            : t('conversationWorkSummary.showMore', { value1: number.format(extraOutputCount) })}
        </button>
      </div>}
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
    <SummarySection className="work-summary-subagents" title={t('conversationWorkSummary.threads')} count={number.format(threadStates.length)}>
      <SummaryStatuses states={threadStates} empty="conversationWorkSummary.noThreads" language={language} />
    </SummarySection>
    <SummarySection className="work-summary-team-runs" title={t('conversationWorkSummary.team')} count={number.format(teamStates.length)}>
      <SummaryStatuses states={teamStates} empty={teamLoadFailed ? undefined : 'conversationWorkSummary.noTeamRuns'} language={language} />
      {teamLoadFailed && <p className="work-summary-empty" role="status">{t('teamWorkSummary.loadFailed')}</p>}
    </SummarySection>
  </>;
}
