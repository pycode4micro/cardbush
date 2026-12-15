import { useCallback, useState } from 'react';
import { TEAM_WORKFLOW_COMMAND, teamRunSchema, hasUnsettledTeamNodes } from '@cardbush/bush-protocol';
import { X } from 'lucide-react';
import { uiText } from '../../i18n';
import type { ConversationRuntime } from '../../backend/conversationRuntime';
import { useTeamQuery } from './useTeamQuery';
import { MarkdownContent } from '../chatMessages';
import type { WorkSummaryInspectorDetail } from '../subagents/subagentObservabilityEvents';
import { TaskRecoveryActions, type RecoveryParent } from '../chat/TaskRecoveryActions';
import { TeamFlowDiagram } from './TeamFlowDiagram';
import { TeamNodeDelivery } from './TeamNodeDelivery';
import { TeamRunResults } from './TeamRunResults';
import { teamNodeTitle, teamStatusLabel } from './teamFlowGraph';
import './team-workspace.css';

type Detail = Extract<WorkSummaryInspectorDetail, { kind: 'team-run' }>;

// Load only this historical run, independently of the editable workflow and current team selection.
export function TeamRunInspector({ detail, language, active, recovery }: { detail: Detail; language: string; active: boolean; recovery?: RecoveryParent }) {
  const t = uiText(language);
  const query = useCallback(async (runtime: ConversationRuntime, signal: AbortSignal, checkRemote: boolean) => {
    const data = await runtime.client.command({ kind: TEAM_WORKFLOW_COMMAND,
      payload: { action: 'status', run_id: detail.runId,
        ...(checkRemote ? { refresh_remote: true, session_id: detail.sessionId } : {}) } }, value => teamRunSchema.parse(value), signal);
    if (data.id !== detail.runId || data.parentSessionId !== detail.sessionId) throw Error('Team run scope mismatch.');
    return { data, running: data.status === 'running' || data.status === 'paused' };
  }, [detail.sessionId, detail.runId]);
  const { data: run, failed, retry, checking, checkRemote } = useTeamQuery(active, query);
  const [selection, select] = useState({ detail, id: detail.nodeId });
  const selected = selection.detail === detail ? selection.id : detail.nodeId;

  const agents = run?.agents.map(item => item.definition) ?? [];
  const node = run?.workflow.nodes.find(item => item.id === selected);
  const state = run?.nodes.find(item => item.id === selected);
  return <section className="work-summary-inspector team-run-inspector" aria-label={detail.title}>
    {failed && <div role="alert">{t('teamWorkSummary.loadFailed')}
      <button type="button" onClick={retry}>{t('common.retry')}</button></div>}
    {!run && !failed && <p role="status">{t('workSummaryInspector.loadingExecutionDetails')}</p>}
    {run && <>
      <header className="team-flow-run-caption"><strong>{run.workflow.name}</strong><span>{teamStatusLabel(run.status, language)}</span>
        {run.recoveredFromRunId && <span title={run.recoveredFromRunId}>{t('taskRecovery.source', { id: run.recoveredFromRunId })}</span>}
        {active && !failed && recovery && run.status !== 'running' && (hasUnsettledTeamNodes(run)
          ? <button type="button" disabled={checking} onClick={checkRemote}>{t('taskRecovery.checkRemote')}</button>
          : <TaskRecoveryActions kind="team" id={run.id} parent={recovery} language={language} canResume={run.status !== 'completed'}/>)}
      </header>
      <TeamRunResults run={run} language={language}/>
      <TeamFlowDiagram language={language} readOnly run={run} workflow={run.workflow} agents={agents}
        selectedId={selected ?? ''} onSelect={id => select({ detail, id: selected === id ? undefined : id })}/>
      {node && <section className="team-flow-detail" aria-label={t('teamGraphWorkspace.stepDetails')}>
        <header><strong>{teamNodeTitle(node, agents)}</strong><span>{teamStatusLabel(state?.status ?? 'pending', language)}</span>
          <button type="button" aria-label={t('teamGraphWorkspace.closeStepDetails')} onClick={() => select({ detail, id: undefined })}><X/></button>
        </header>
        <div className="team-flow-detail-content">
          <p>{node.prompt}</p>
          {state && <TeamNodeDelivery node={state} language={language}/>}
          {state?.error && <p role="alert">{state.error}</p>}
          {state?.output && <MarkdownContent content={state.output} language={language}/>}
        </div>
      </section>}
    </>}
  </section>;
}
