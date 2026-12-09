import { CheckCircle2, ChevronRight, CircleStop, LoaderCircle, TriangleAlert } from 'lucide-react';
import { uiText } from '../../i18n';
import type { AppLanguage, SubagentTaskSnapshot } from '../../types';
import { subagentTaskPresentation } from '../subagents/subagentTaskPresentation';
import { EmployeeIcon, employeeTaskTitle, isEmployeeTask } from '../team/employeePresentation';
import { WorkSummaryCountGroup } from './WorkSummaryCountGroup';

export function WorkSummaryTaskGroup({ tasks, language, onOpen }: {
  tasks: SubagentTaskSnapshot[]; language: AppLanguage;
  onOpen(task: SubagentTaskSnapshot, title: string): void;
}) {
  if (!tasks.length) return null;
  return <WorkSummaryCountGroup className="work-summary-subagents" count={tasks.length} language={language}
    title={uiText(language)('conversationWorkSummary.subagentDispatches')}>{close => tasks.map(task => {
    const employee = isEmployeeTask(task);
    const label = employee ? employeeTaskTitle(task, language) : subagentTaskTitle(task, language);
    const status = subagentTaskPresentation(task, language);
    const Icon = employee ? EmployeeIcon : task.status === 'running' ? LoaderCircle : task.status === 'failed' ? TriangleAlert :
      task.status === 'stopped' ? CircleStop : CheckCircle2;
    return <button type="button" className="work-summary-subagent-task" key={task.taskId || task.toolCallId || task.childSessionId || task.parentTurnId}
      onClick={() => { close(); onOpen(task, label); }}>
      <span className={`work-summary-subagent-state ${status.tone}`}><Icon aria-hidden="true" className={!employee && task.status === 'running' ? 'spin' : undefined}/></span>
      <span className="work-summary-subagent-main"><strong>{label}</strong>
        <small title={task.requestPrompt || task.errorMessage}>{task.requestPrompt || task.errorMessage || status.label}</small>
      </span>
      <span className={`work-summary-subagent-status ${status.tone}`}>{status.label}</span><ChevronRight size={14} aria-hidden="true"/>
    </button>;
  })}</WorkSummaryCountGroup>;
}

function subagentTaskTitle(task: SubagentTaskSnapshot, language: AppLanguage) {
  if (task.agentName?.trim()) return task.agentName.trim();
  if (task.taskId?.trim()) {
    const compact = task.taskId.trim().replace(/^subagent[_:-]?/i, '').slice(0, 8);
    return uiText(language)('conversationWorkSummary.task', { compact });
  }
  return uiText(language)('conversationWorkSummary.dispatchingSubagent');
}
