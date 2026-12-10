import { CheckCircle2, ChevronRight, CircleStop, LoaderCircle, TriangleAlert } from 'lucide-react';
import { uiText } from '../../i18n';
import type { AppLanguage, SubagentTaskSnapshot } from '../../types';
import { subagentTaskPresentation, subagentTaskTitle } from '../subagents/subagentTaskPresentation';
import { WorkSummaryCountGroup } from './WorkSummaryCountGroup';

export function WorkSummaryTaskGroup({ tasks, language, onOpen }: {
  tasks: SubagentTaskSnapshot[]; language: AppLanguage;
  onOpen(task: SubagentTaskSnapshot, title: string): void;
}) {
  if (!tasks.length) return null;
  return <WorkSummaryCountGroup className="work-summary-subagents" count={tasks.length} language={language}
    title={uiText(language)('conversationWorkSummary.childThreads')}>{close => tasks.map(task => {
    const label = subagentTaskTitle(task, language);
    const status = subagentTaskPresentation(task, language);
    const Icon = task.status === 'running' ? LoaderCircle : task.status === 'failed' ? TriangleAlert :
      task.status === 'stopped' ? CircleStop : CheckCircle2;
    return <button type="button" className="work-summary-subagent-task" key={task.taskId || task.toolCallId || task.childSessionId || task.parentTurnId}
      onClick={() => { close(); onOpen(task, label); }}>
      <span className={`work-summary-subagent-state ${status.tone}`}><Icon aria-hidden="true" className={task.status === 'running' ? 'spin' : undefined}/></span>
      <span className="work-summary-subagent-main"><strong>{label}</strong>
        <small title={task.requestPrompt || task.errorMessage}>{task.requestPrompt || task.errorMessage || status.label}</small>
      </span>
      <span className={`work-summary-subagent-status ${status.tone}`}>{status.label}</span><ChevronRight size={14} aria-hidden="true"/>
    </button>;
  })}</WorkSummaryCountGroup>;
}
