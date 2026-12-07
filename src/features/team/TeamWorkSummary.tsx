import { uiText } from '../../i18n';
import { useContext, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, UsersRound } from 'lucide-react';
import type { AppLanguage, ChatMessage } from '../../types';
import { ConversationHostContext } from '../conversationHost';
import { openWorkSummaryInspector } from '../subagents/subagentObservabilityEvents';
import { EmployeeIcon } from './employeePresentation';
import { conversationRegistrations } from './toolAgentActivity';

export function TeamWorkSummary({ messages, sessionId, language }: {
  messages: ChatMessage[]; sessionId: string; language: AppLanguage;
}) {
  const host = useContext(ConversationHostContext);
  const open = host?.openWorkSummary ?? openWorkSummaryInspector;
  const registrations = useMemo(() => conversationRegistrations(messages), [messages]);
  const [expanded, setExpanded] = useState<string[]>([]);

  const more = (kind: string, count: number) => count > 3 && <button type="button" className="work-summary-history-more"
    aria-expanded={expanded.includes(kind)} onClick={() => setExpanded(values => values.includes(kind) ? values.filter(value => value !== kind) : [...values, kind])}>
    {expanded.includes(kind) ? (uiText(language)('conversationWorkSummary.showLess')) : uiText(language)('conversationWorkSummary.showMore', { value1: count - 3 })}<ChevronDown size={13} />
  </button>;
  return <>
    {(['employee', 'team'] as const).map(kind => {
      const rows = registrations.filter(activity => activity.kind === kind);
      if (!rows.length) return null;
      const Icon = kind === 'employee' ? EmployeeIcon : UsersRound;
      return <div key={kind} className={`work-summary-section work-summary-${kind}-registrations`}>
        <div className="work-summary-section-title"><strong>{kind === 'employee' ? (uiText(language)('registrationPreviews.employeeRegistrations')) : (uiText(language)('registrationPreviews.teamRegistrations'))}</strong><span>{rows.length}</span></div>
        <div className="work-summary-file-list">{(expanded.includes(kind) ? rows : rows.slice(0, 3)).map(row => <button type="button" key={row.id}
          title={row.name || row.id} onClick={() => open({ kind: 'agent-definition', sessionId, entity: kind, entityId: row.id, title: row.name || row.id })}>
          <Icon size={17} /><span className="work-summary-file-name">{row.name || row.id}</span><ChevronRight size={14} />
        </button>)}</div>{more(kind, rows.length)}
      </div>;
    })}
  </>;
}
