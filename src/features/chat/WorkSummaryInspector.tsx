import { uiText } from '../../i18n';
import { memo, Suspense } from 'react';
import type { AppLanguage, ChatMessage } from '../../types';
import { DeferredModuleNotice, recoverableLazy } from '../../shared/recoverableLazy';
import type { WorkSummaryInspectorDetail } from '../subagents/subagentObservabilityEvents';
import type { SubagentConversationOptions } from '../subagents/SubagentConversation';

// Reading a turn's history must not initialize a child conversation or its
// local/remote execution adapters. Each panel owns its own deferred boundary.
const TurnHistoryInspector = recoverableLazy('turn-history',
  async () => ({ default: (await import('./TurnHistoryInspector')).TurnHistoryInspector }),
  (props, retry) => <DeferredModuleNotice language={props.language} retry={retry}/>);
const SubagentTaskInspector = recoverableLazy('subagent-task',
  async () => ({ default: (await import('../subagents/SubagentTaskInspector')).SubagentTaskInspector }),
  (props, retry) => <DeferredModuleNotice language={props.language} retry={retry}/>);
const AgentDefinitionInspector = recoverableLazy('agent-definition',
  async () => ({ default: (await import('../team/AgentDefinitionInspector')).AgentDefinitionInspector }),
  (props, retry) => <DeferredModuleNotice language={props.language} retry={retry}/>);

const TeamRunInspector = recoverableLazy('team-run',
  async () => ({ default: (await import('../team/TeamRunInspector')).TeamRunInspector }),
  (props, retry) => <DeferredModuleNotice language={props.language} retry={retry}/>);

const emptyMessages: ChatMessage[] = [];

export const WorkSummaryInspector = memo(function WorkSummaryInspector({ detail, messages = emptyMessages, language, active = true, conversationOptions, recovery }: {
  detail: WorkSummaryInspectorDetail;
  messages?: ChatMessage[];
  language: AppLanguage;
  active?: boolean;
  conversationOptions?: SubagentConversationOptions;
  recovery?: SubagentConversationOptions['recovery'];
}) {
  return <Suspense fallback={<div className="deferred-module-notice" role="status">{uiText(language)('workSummaryInspector.loadingExecutionDetails')}</div>}>
    {detail.kind === 'turn-history'
      ? <TurnHistoryInspector detail={detail} messages={messages} language={language} active={active}/>
      : detail.kind === 'team-run'
        ? <TeamRunInspector key={detail.runId} detail={detail} language={language} active={active} recovery={recovery}/>
      : detail.kind === 'agent-definition'
        ? <AgentDefinitionInspector detail={detail} language={language} active={active}/>
        : <SubagentTaskInspector detail={detail} language={language} active={active} conversationOptions={{ ...conversationOptions, recovery }}/>}
  </Suspense>;
});
