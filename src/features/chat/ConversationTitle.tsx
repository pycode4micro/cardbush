import type { ComponentProps } from 'react';
import { ChevronDown } from 'lucide-react';
import { HoverPreview, useHoverPreview } from '../../components/HoverPreview';
import { uiText } from '../../i18n';
import { ConversationWorkSummary } from './ConversationWorkSummary';
import './conversationTitle.css';

export type TitleSummary = Omit<ComponentProps<typeof ConversationWorkSummary>, 'language' | 'keepOpenUntil' | 'onNavigate'>;

export function ConversationTitle({ title, status, activity = 'idle', language, summary }: {
  title: string; language: string; status?: string; activity?: string; summary?: TitleSummary;
}) {
  const t = uiText(language);
  const preview = useHoverPreview(!summary, { interactive: true });
  const open = !!preview.anchor;
  const focusSummary = () => requestAnimationFrame(() => {
    document.getElementById(preview.id)?.querySelector<HTMLElement>('.work-summary-overview')?.focus({ preventScroll: true });
  });
  const state = <span className="window-conversation-status" role="status" data-activity={activity}>
    {status && <span>{status}</span>}
  </span>;
  return <div className="window-conversation-identity" data-summary={!!summary}>
    <h1 className="window-conversation-name" title={title}>{title}</h1>
    {summary ? <button type="button" className="conversation-summary-trigger no-drag" data-work-summary-toggle
      {...preview.triggerProps} aria-describedby={undefined} onPointerDown={undefined} onFocus={undefined}
      aria-label={t('topBar.showOrHideWorkSummary')} aria-haspopup="dialog" aria-expanded={open}
      aria-controls={open ? preview.id : undefined}
      onKeyDown={event => {
        if (event.key !== 'ArrowDown') return;
        event.preventDefault(); preview.open(event.currentTarget); focusSummary();
      }}
      onClick={event => {
        if (open) { preview.dismiss(); return; }
        preview.open(event.currentTarget);
        if (!event.detail) focusSummary();
      }}>
      {state}<ChevronDown aria-hidden="true"/>
    </button> : state}
    {summary && <HoverPreview preview={preview} placement="bottom-start" className="conversation-summary-popup"
      alignSelector=".window-conversation-identity" interactiveLabel={t('conversationWorkSummary.workSummary')}>
      <ConversationWorkSummary {...summary} language={language} onNavigate={preview.close} keepOpenUntil={preview.keepOpenUntil}/>
    </HoverPreview>}
  </div>;
}
