import { uiText } from '../../i18n';
import { useContext } from 'react';
import { Bot, ChevronRight, UsersRound } from 'lucide-react';
import type { AppLanguage, ChatToolExecution } from '../../types';
import { ConversationHostContext } from '../conversationHost';
import { openWorkSummaryInspector } from '../subagents/subagentObservabilityEvents';
import { isDefinitionActivity, toolAgentActivity } from './toolAgentActivity';
import { LoopPreviewGroup } from '../tools/LoopPreviewGroup';
import { RegisteredAgentLogo } from './RegisteredAgentLogo';

export function RegistrationPreviews({ executions, sessionId, language }: {
  executions: ChatToolExecution[]; sessionId: string; language: AppLanguage;
}) {
  const host = useContext(ConversationHostContext);
  const open = host?.openWorkSummary ?? openWorkSummaryInspector;

  return <>{(['employee', 'team'] as const).map(kind => {
    const rows = executions.flatMap(execution => {
      const activity = toolAgentActivity(execution);
      return isDefinitionActivity(activity) && activity.kind === kind ? [{ execution, activity }] : [];
    });
    if (!rows.length) return null;
    const Icon = kind === 'employee' ? Bot : UsersRound;
    const label = uiText(language)(kind === 'employee' ? 'registrationPreviews.agentConfigurations' : 'registrationPreviews.teamRegistrations');
    return <LoopPreviewGroup key={kind} kind={`${kind}-registration`} icon={<Icon size={15} />} label={`${label} · ${rows.length}`}>
      {rows.map(({ execution, activity }) => {
        const saved = execution.state === 'completed' && execution.success;
        const status = saved ? (uiText(language)('registrationPreviews.registered')) : execution.state === 'failed' ? (uiText(language)('registrationPreviews.registrationFailed')) :
          execution.state === 'cancelled' ? (uiText(language)('automationPanel.stopped')) : (uiText(language)('registrationPreviews.registering'));
        const title = activity.name || activity.id;
        return <button key={execution.id} type="button" className="tool-preview-card loop-registration-preview" data-execution-id={execution.id}
          title={`${title} · ${status}`} disabled={!saved} onClick={() => open({ kind: 'agent-definition', sessionId,
            entity: kind, entityId: activity.id, title })}>
          <span className="tool-preview-icon" aria-hidden="true">
            {kind === 'employee' ? <RegisteredAgentLogo id={activity.id}/> : <Icon size={16} />}
          </span>
          <span className="tool-preview-content"><strong>{title}</strong><small>{status}</small></span>
          {saved && <ChevronRight size={14} aria-hidden="true" />}
        </button>;
      })}
    </LoopPreviewGroup>;
  })}</>;
}
