import { useEffect, useMemo, useState, type CSSProperties } from 'react';
import { ArrowUpRight, Circle, CircleAlert, CircleCheck, LoaderCircle } from 'lucide-react';
import type { TeamRunOverview } from '@cardbush/bush-protocol';
import { resolveUiLanguage, uiText } from '../../i18n';
import { dependencyColumns } from '../../shared/dependencyColumns';
import type { SubagentTaskSnapshot } from '../../types';
import { formatCompactDuration } from '../chatMessages/assistantTurnTiming';
import type { WorkSummaryInspectorDetail } from '../subagents/subagentObservabilityEvents';
import { subagentTaskTitle } from '../subagents/subagentTaskPresentation';
import { teamDeliveryLabel, teamStatusLabel } from '../team/teamFlowGraph';

type ExecutionProps = {
  language: string;
  sessionId: string;
  onOpenTask(detail: WorkSummaryInspectorDetail): void;
};
export type SummaryStatus = { status: string; label: string };

function ExecutionState({ status }: { status: string }) {
  const Icon = status === 'running' ? LoaderCircle : status === 'completed' ? CircleCheck
    : status === 'failed' || status === 'blocked' ? CircleAlert : Circle;
  return <Icon className="summary-state" aria-hidden="true" data-status={status}/>;
}

function brief(task?: SubagentTaskSnapshot) {
  return (task?.errorMessage || task?.responsePrompt || task?.requestPrompt || '').trim().slice(0, 160).replace(/\s+/g, ' ');
}

export function SummaryThreads({ threads, states, language, sessionId, onOpenTask }: ExecutionProps & {
  threads: SubagentTaskSnapshot[]; states: SummaryStatus[];
}) {
  const [now, setNow] = useState(Date.now);
  const running = threads.some(task => !task.terminal);
  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [running]);
  return <div className="summary-thread-list">
    {threads.map((task, index) => {
      const title = subagentTaskTitle(task, language);
      const { status, label } = states[index];
      const end = task.terminal ? Date.parse(task.completedAt || task.updatedAt || '') : now;
      const duration = formatCompactDuration(end - Date.parse(task.startedAt || task.createdAt || ''));
      const description = brief(task) || label;
      return <button type="button" key={JSON.stringify([task.remote?.connectionId, task.childSessionId || task.taskId || task.toolCallId])}
        title={uiText(language)('conversationWorkSummary.threadDetail', { name: title, status: label, description })}
        onClick={() => onOpenTask({ kind: 'subagent-task', sessionId, task, title })}>
        <ExecutionState status={status}/>
        <span className="summary-thread-copy"><strong>{title}</strong><small>{description}</small></span>
        <small>{duration}</small>
      </button>;
    })}
  </div>;
}

type RunNode = TeamRunOverview['nodes'][number];

function nodeIconState({ status, delivery }: RunNode) {
  if (delivery === 'blocked') return 'blocked';
  if (status === 'completed' && delivery !== 'submitted') return delivery ?? 'unsubmitted';
  return status;
}

function flowLayout(nodes: RunNode[]) {
  const columns = dependencyColumns(nodes, node => node.dependsOn);
  const rows = Math.max(1, ...Array.from(columns.values(), group => group.length));
  const positions = new Map<string, { x: number; y: number }>();
  for (const [x, group] of columns) group.forEach((node, row) => {
    positions.set(node.id, { x, y: row + (rows - group.length) / 2 });
  });
  const edges = nodes.flatMap(node => node.dependsOn.map(id => {
    const from = positions.get(id), to = positions.get(node.id);
    if (!from || !to) return '';
    const mid = (from.x + to.x + 1) / 2;
    return `M${from.x + 0.5} ${from.y + 0.5} C${mid} ${from.y + 0.5} ${mid} ${to.y + 0.5} ${to.x + 0.5} ${to.y + 0.5}`;
  }));
  return { columns: Math.max(1, columns.size), rows, positions, path: edges.join(' ') };
}

export function SummaryTeamRun({ run, tasks, language, sessionId, onOpenTask }: ExecutionProps & {
  run: TeamRunOverview; tasks: SubagentTaskSnapshot[];
}) {
  const t = uiText(language);
  const [selected, select] = useState('');
  const graph = useMemo(() => flowLayout(run.nodes), [run.nodes]);
  const number = new Intl.NumberFormat(resolveUiLanguage(language));
  const progress = t('conversationWorkSummary.progress', {
    done: number.format(run.nodes.filter(node => node.status === 'completed').length), total: number.format(run.nodes.length),
  });
  const open = (nodeId?: string) => onOpenTask({ kind: 'team-run', sessionId, runId: run.id, nodeId, title: run.name });
  const current = run.nodes.find(node => node.id === selected) ?? run.nodes.find(node => node.status === 'running')
    ?? run.nodes.find(node => node.status === 'failed') ?? run.nodes.at(-1);
  const description = (node: RunNode) => {
    const snapshot = tasks.find(task => node.taskId ? task.taskId === node.taskId : !!node.sessionId && task.childSessionId === node.sessionId);
    const execution = teamStatusLabel(node.status, language);
    const status = node.delivery ? t('teamDelivery.states', { execution, delivery: teamDeliveryLabel(node.delivery, language) }) : execution;
    return t('conversationWorkSummary.threadDetail', { name: node.name, status, description: brief(snapshot) });
  };
  return <div className="summary-team-run">
    <button type="button" className="summary-team-link" onClick={() => open()}>
      <strong>{run.name}</strong><small>{progress}</small><ArrowUpRight aria-hidden="true"/>
    </button>
    {!!run.nodes.length && <div className="summary-graph-scroll">
      <div className="summary-graph" style={{ '--columns': graph.columns, '--rows': graph.rows } as CSSProperties}
        onPointerLeave={() => select('')} onBlur={() => select('')}>
        <svg aria-hidden="true" viewBox={`0 0 ${graph.columns} ${graph.rows}`} preserveAspectRatio="none">
          <path d={graph.path} vectorEffect="non-scaling-stroke"/>
        </svg>
        {run.nodes.map(node => {
          const position = graph.positions.get(node.id)!;
          return <button type="button" key={node.id} style={{ '--x': position.x, '--y': position.y } as CSSProperties}
            data-current={node === current} title={description(node)} onFocus={() => select(node.id)}
            onPointerEnter={() => select(node.id)} onClick={() => open(node.id)}>
            <ExecutionState status={nodeIconState(node)}/>
            <span>{node.name}</span>
          </button>;
        })}
      </div>
    </div>}
    {current && <small className="summary-node-description">{description(current)}</small>}
  </div>;
}
