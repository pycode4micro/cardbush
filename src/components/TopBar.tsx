import { ConversationTitle, type TitleSummary } from '../features/chat/ConversationTitle';
import { createPortal } from 'react-dom';
import { uiText } from '../i18n';
import { PanelRight } from 'lucide-react';
import type { AppLanguage } from '../types';
import type { ReactNode } from 'react';
import { conversationDisplayTitle } from '../shared/conversationTitle';

export function TopBar({
  title,
  language,
  summary,
  inspectorOpen,
  onToggleInspector,
  workspaceControl,
  actionsTarget,
  showActionTooltips = false,
}: {
  title?: string;
  language: AppLanguage;
  summary?: TitleSummary;
  inspectorOpen: boolean;
  onToggleInspector?: () => void;
  workspaceControl?: ReactNode;
  actionsTarget?: HTMLElement | null;
  showActionTooltips?: boolean;
}) {
  const t = uiText(language);
  const inspectorLabel = t(inspectorOpen ? 'app.closeInspector' : 'topBar.expandSidebar');
  const actions = (
    <>
      {workspaceControl}
      {onToggleInspector && <button
        className={`topbar-inspector-action icon-only${inspectorOpen ? ' active' : ''}`}
        type="button"
        data-inspector-toggle
        data-shortcut="toggleInspector"
        onClick={() => onToggleInspector()}
        aria-label={inspectorLabel}
        data-tooltip={showActionTooltips ? inspectorLabel : undefined}
        aria-expanded={inspectorOpen}
        aria-controls="right-inspector"
      >
        <PanelRight size={15} aria-hidden="true" />
      </button>}
    </>
  );
  if (actionsTarget !== undefined) return actionsTarget ? createPortal(actions, actionsTarget) : null;
  const displayTitle = title === undefined ? undefined : conversationDisplayTitle(title);
  return <div className="topbar" data-titleless={displayTitle === undefined || undefined}>
    {displayTitle !== undefined && (summary ? <ConversationTitle key={summary.sessionId} language={language} title={displayTitle} summary={summary}/> : <h1 title={displayTitle}>{displayTitle}</h1>)}
    {actions}
  </div>;
}
