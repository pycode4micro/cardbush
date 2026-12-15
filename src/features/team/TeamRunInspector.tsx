import { useContext, useEffect, useState } from 'react';
import { TEAM_WORKFLOW_COMMAND, teamRunSchema, type TeamRun } from '@cardbush/bush-protocol';
import { X } from 'lucide-react';
import { uiText } from '../../i18n';
import { conversationRuntime } from '../../backend/conversationRuntime';
import { ConversationHostContext } from '../conversationHost';
import { MarkdownContent } from '../chatMessages';
import type { WorkSummaryInspectorDetail } from '../subagents/subagentObservabilityEvents';
import { TeamFlowDiagram } from './TeamFlowDiagram';
import { TeamNodeDelivery } from './TeamNodeDelivery';
import { TeamRunResults } from './TeamRunResults';
import { teamNodeTitle, teamStatusLabel } from './teamFlowGraph';
import './team-workspace.css';

type Detail = Extract<WorkSummaryInspectorDetail, { kind: 'team-run' }>;

// Load only this historical run, independently of the editable workflow and current team selection.
export function TeamRunInspector({ detail, language, active }: { detail: Detail; language: string; active: boolean }) {
  const host = useContext(ConversationHostContext);
  const t = uiText(language);
  const [run, setRun] = useState<TeamRun>();
  const [failed, setFailed] = useState(false);
  const [retry, refresh] = useState(0);
  const [selection, select] = useState({ detail, id: detail.nodeId });
  const selected = selection.detail === detail ? selection.id : detail.nodeId;
  useEffect(() => {
    if (!active || (host && !host.runtime)) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function update() {
      try {
        const runtime = conversationRuntime(host?.runtime);
        try {
          const next = await runtime.client.command({ kind: TEAM_WORKFLOW_COMMAND,
            payload: { action: 'status', run_id: detail.runId } }, value => teamRunSchema.parse(value), controller.signal);
          if (controller.signal.aborted) return;
          if (next.id !== detail.runId || next.parentSessionId !== detail.sessionId) { setFailed(true); return; }
          setRun(next);
          setFailed(false);
          if (next.status === 'running' || next.status === 'paused') timer = setTimeout(update, 2500);
        } finally { if (!host?.runtime) runtime.dispose(); }
      } catch { if (!controller.signal.aborted) setFailed(true); }
    }
    void update();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [detail.sessionId, detail.runId, active, host, retry]);

  const agents = run?.agents.map(item => item.definition) ?? [];
  const node = run?.workflow.nodes.find(item => item.id === selected);
  const state = run?.nodes.find(item => item.id === selected);
  return <section className="work-summary-inspector team-run-inspector" aria-label={detail.title}>
    {failed && <div role="alert">{t('teamWorkSummary.loadFailed')}
      <button type="button" onClick={() => refresh(value => value + 1)}>{t('common.retry')}</button></div>}
    {!run && !failed && <p role="status">{t('workSummaryInspector.loadingExecutionDetails')}</p>}
    {run && <>
      <header className="team-flow-run-caption"><strong>{run.workflow.name}</strong><span>{teamStatusLabel(run.status, language)}</span></header>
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
