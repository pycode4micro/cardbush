import { uiText } from '../../i18n';
import { useContext } from 'react';
import { Bot, ChevronRight, UsersRound } from 'lucide-react';
import type { AppLanguage } from '../../types';
import { ConversationHostContext } from '../conversationHost';
import { openWorkSummaryInspector } from '../subagents/subagentObservabilityEvents';
import { WorkSummaryCountGroup } from '../chat/WorkSummaryCountGroup';
import type { DefinitionActivity } from './toolAgentActivity';

export function TeamWorkSummary({ registrations, sessionId, language }: {
  registrations: DefinitionActivity[]; sessionId: string; language: AppLanguage;
}) {
  const host = useContext(ConversationHostContext);
  const open = host?.openWorkSummary ?? openWorkSummaryInspector;
  return <>
    {(['employee', 'team'] as const).map(kind => {
      const rows = registrations.filter(activity => activity.kind === kind);
      if (!rows.length) return null;
      const Icon = kind === 'employee' ? Bot : UsersRound;
      return <WorkSummaryCountGroup key={kind} className={`work-summary-${kind}-registrations`} language={language} count={rows.length} icon={<Icon aria-hidden="true" />}
        title={uiText(language)(kind === 'employee' ? 'registrationPreviews.agentConfigurations' : 'registrationPreviews.teamRegistrations')}>
        {close => <div className="work-summary-file-list">{rows.map(row => <button type="button" key={row.id}
          title={row.name || row.id} onClick={() => { close(); open({ kind: 'agent-definition', sessionId, entity: kind, entityId: row.id, title: row.name || row.id }); }}>
          <Icon size={17} /><span className="work-summary-file-name">{row.name || row.id}</span><ChevronRight size={14} />
        </button>)}</div>}
      </WorkSummaryCountGroup>;
    })}
  </>;
}
