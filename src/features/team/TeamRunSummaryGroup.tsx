import type { TeamRunOverview } from '@cardbush/bush-protocol';
import { useMemo } from 'react';
import { Workflow } from 'lucide-react';
import { uiText } from '../../i18n';
import type { SubagentTaskSnapshot } from '../../types';
import { WorkSummaryCountGroup } from '../chat/WorkSummaryCountGroup';
import { MdGraphThumbnail } from '../mdPresentation/MdGraphOverview';
import { teamDeliveryLabel, teamStatusLabel } from './teamFlowGraph';

export function TeamRunSummaryGroup({ runs, tasks, language, onOpen }: {
  runs: TeamRunOverview[]; tasks: SubagentTaskSnapshot[]; language: string;
  onOpen(task: SubagentTaskSnapshot, title: string): void;
}) {
  if (!runs.length) return null;
  return <WorkSummaryCountGroup title={uiText(language)('teamWorkSummary.teamRuns')} count={runs.length} language={language}
    className="work-summary-team-runs" icon={<Workflow aria-hidden="true" />}>{close => runs.map(run => <RunCard key={run.id} run={run} tasks={tasks} language={language}
      onOpen={(task, title) => { close(); onOpen(task, title); }}/>)}</WorkSummaryCountGroup>;
}

function RunCard({ run, tasks, language, onOpen }: {
  run: TeamRunOverview; tasks: SubagentTaskSnapshot[]; language: string;
  onOpen(task: SubagentTaskSnapshot, title: string): void;
}) {
  const t = uiText(language);
  const document = useMemo(() => ({ attributes: {}, introduction: '', nodes: run.nodes.map(node => ({
    id: node.id, body: '', attributes: { name: node.name, depends_on: node.dependsOn },
  })) }), [run]);
  const states = new Map(run.nodes.map(node => [node.id, { status: node.delivery === 'blocked' ? 'failed' : node.status,
    label: node.delivery === 'blocked' ? teamDeliveryLabel(node.delivery, language) : teamStatusLabel(node.status, language) }]));
  return <article className="work-summary-run" aria-label={run.name}>
    <header><strong>{run.name}</strong><span>{teamStatusLabel(run.status, language)}</span></header>
    <time dateTime={run.createdAt}>{new Intl.DateTimeFormat(language, { dateStyle: 'short', timeStyle: 'medium' }).format(new Date(run.createdAt))}</time>
    <div className="md-graph-overview"><MdGraphThumbnail document={document} flow states={states}/></div>
    <details><summary>{t('teamWorkSummary.nodes', { count: run.nodes.length })}</summary>
      <ul>{run.nodes.map(node => {
        const task = tasks.find(item => (node.taskId && item.taskId === node.taskId) || (node.sessionId && item.childSessionId === node.sessionId));
        return <li key={node.id}>{task ? <button type="button" onClick={() => onOpen(task, node.name)}>{node.name}</button> : <strong>{node.name}</strong>}
          <span>{node.delivery ? t('teamDelivery.states', { execution: teamStatusLabel(node.status, language), delivery: teamDeliveryLabel(node.delivery, language) }) : teamStatusLabel(node.status, language)}</span>
        </li>;
      })}</ul>
    </details>
  </article>;
}
