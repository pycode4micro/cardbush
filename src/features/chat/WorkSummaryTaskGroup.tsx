import { useId, useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { CheckCircle2, ChevronRight, CircleStop, LoaderCircle, TriangleAlert, X } from 'lucide-react';
import { uiText } from '../../i18n';
import type { AppLanguage, SubagentTaskSnapshot } from '../../types';
import { subagentTaskPresentation } from '../subagents/subagentTaskPresentation';
import { EmployeeIcon, employeeTaskTitle } from '../team/employeePresentation';
import './workSummaryTaskGroup.css';

function placeTaskHistory(list: HTMLElement, summary: Element) {
  const box = summary.getBoundingClientRect();
  const leftRoom = box.left, rightRoom = window.innerWidth - box.right;
  const right = rightRoom > leftRoom;
  list.style.setProperty('--side-room', Math.max(leftRoom, rightRoom) + 'px');
  list.style.setProperty('--side-edge', (right ? box.right : box.left) + 'px');
  list.dataset.side = right ? 'right' : 'left';
}

export function WorkSummaryTaskGroup({ tasks, employees = false, language, onOpen }: {
  tasks: SubagentTaskSnapshot[]; employees?: boolean; language: AppLanguage;
  onOpen(task: SubagentTaskSnapshot, title: string): void;
}) {
  const t = uiText(language);
  const id = useId();
  const history = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [latest, ...earlier] = tasks;
  const hasHistory = earlier.length > 0;
  useLayoutEffect(() => {
    if (!hasHistory && open) {
      setOpen(false);
      return;
    }
    const list = history.current, summary = list?.closest('.conversation-work-summary');
    if (!open || !list || !summary) return;
    const place = () => placeTaskHistory(list, summary);
    const observer = new ResizeObserver(place);
    observer.observe(summary);
    const pane = summary.closest('.chat-body');
    if (pane) observer.observe(pane);
    window.addEventListener('resize', place);
    summary.addEventListener('transitionend', place);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', place);
      summary.removeEventListener('transitionend', place);
    };
  }, [open, hasHistory]);
  if (!latest) return null;
  const title = t(employees ? 'teamWorkSummary.employeeRuns' : 'conversationWorkSummary.subagentDispatches');
  const row = (task: SubagentTaskSnapshot) => {
    const label = employees ? employeeTaskTitle(task, language) : subagentTaskTitle(task, language);
    const status = subagentTaskPresentation(task, language);
    const Icon = employees ? EmployeeIcon : task.status === 'running' ? LoaderCircle : task.status === 'failed' ? TriangleAlert :
      task.status === 'stopped' ? CircleStop : CheckCircle2;
    return <button type="button" className="work-summary-subagent-task" key={task.taskId || task.toolCallId || task.childSessionId || task.parentTurnId}
      onClick={() => { history.current?.hidePopover(); onOpen(task, label); }}>
      <span className={`work-summary-subagent-state ${status.tone}`}><Icon aria-hidden="true" className={!employees && task.status === 'running' ? 'spin' : undefined}/></span>
      <span className="work-summary-subagent-main"><strong>{label}</strong>
        {!employees && task.origin === 'team' && <span className="work-summary-subagent-tags">
          {task.teamId && <em>{t('conversationWorkSummary.team')}{task.teamId}</em>}
          {task.teamMemberId && <em>{t('conversationWorkSummary.member')} · {task.teamMemberId}</em>}
          {task.agentProfileId && <em>{t('conversationWorkSummary.profile')}{task.agentProfileId}</em>}
        </span>}
        <small title={task.requestPrompt || task.errorMessage}>{task.requestPrompt || task.errorMessage || status.label}</small>
      </span>
      <span className={`work-summary-subagent-status ${status.tone}`}>{status.label}</span><ChevronRight size={14} aria-hidden="true"/>
    </button>;
  };
  return <div className={`work-summary-section ${employees ? 'work-summary-employee-runs' : 'work-summary-subagents'}`}
    data-testid={employees ? 'work-summary-employee-runs' : 'work-summary-subagents'}>
    <div className="work-summary-section-title"><strong>{title}</strong><span>{tasks.length}</span></div>
    <div className="work-summary-subagent-list">{row(latest)}</div>
    {hasHistory && <>
      <button type="button" className="work-summary-history-more" popoverTarget={id} aria-haspopup="dialog"
        aria-controls={id} aria-label={t('conversationWorkSummary.moreRuns', { group: title, count: earlier.length })}>
        {t('common.more')}<ChevronRight size={13} aria-hidden="true"/>
      </button>
      <div ref={history} id={id} className="work-summary-task-history" role="dialog" popover="auto" aria-label={title}
        onBeforeToggle={event => {
          if (event.newState === 'closed') { setOpen(false); return; }
          const list = event.currentTarget, summary = list.closest('.conversation-work-summary');
          if (!summary) return;
          placeTaskHistory(list, summary);
          // Commit the lazy rows before the native popover becomes visible and takes focus.
          flushSync(() => setOpen(true));
        }}
        onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); history.current?.hidePopover(); } }}>
        <header><strong>{title}</strong><button type="button" popoverTarget={id} popoverTargetAction="hide" autoFocus
          aria-label={t('common.close')}><X aria-hidden="true"/></button></header>
        {open && <div className="work-summary-subagent-list">{earlier.map(row)}</div>}
      </div>
    </>}
  </div>;
}

function subagentTaskTitle(task: SubagentTaskSnapshot, language: AppLanguage) {
  if (task.agentName?.trim()) return task.agentName.trim();
  if (task.origin === 'team' && task.teamMemberId?.trim()) return task.teamMemberId.trim();
  if (task.taskId?.trim()) {
    const compact = task.taskId.trim().replace(/^subagent[_:-]?/i, '').slice(0, 8);
    return uiText(language)('conversationWorkSummary.task', { compact });
  }
  return uiText(language)('conversationWorkSummary.dispatchingSubagent');
}
