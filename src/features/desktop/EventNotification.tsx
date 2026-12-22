import { Bell, Check, ChevronDown } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { uiText } from '../../i18n';
import type { AppLanguage } from '../../types';
import type { ConversationEventResult } from '../automations/conversationEventResults';
import { EventResultDisclosure } from '../automations/EventResultDisclosure';
import { MarkdownContent } from '../chatMessages/MessageBubble';

function EventReadButton({ item, language }: { item: ConversationEventResult; language: AppLanguage }) {
  const t = uiText(language);
  const [saving, setSaving] = useState(false), [failed, setFailed] = useState(false);
  async function acknowledge() {
    setSaving(true); setFailed(false);
    try { await window.cardbushDesktop!.automationCommand({ action: 'mark_read', id: item.jobId, runIds: [item.runId] }); }
    catch { setFailed(true); }
    finally { setSaving(false); }
  }
  return <><button type="button" className="event-result-ack" disabled={saving} onClick={() => void acknowledge()}
    aria-label={t('automationPanel.markRead')} title={t('automationPanel.markRead')}><Check aria-hidden="true"/></button>
    {failed && <span className="event-read-error" role="alert">{t('conversationEvents.readFailed')}</span>}</>;
}

// List summaries are flattened excerpts. Keep the full Markdown renderer and
// its links, images and file lookups out of the collapsed notification.
function previewText(summary: string) {
  return summary.trim().replace(/^#{1,6}\s+/, '')
    .replace(/!?\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/(\*\*|`)(.+?)\1/g, '$2');
}

export function EventNotification({ item, language, time, onOpenSource }: {
  item: ConversationEventResult; language: AppLanguage; time: ReactNode; onOpenSource(): void;
}) {
  const t = uiText(language);
  const status = t(item.status === 'awaiting_user_action' ? 'automationPanel.needsAttention' : `automationPanel.${item.status}`);
  const origin = <details className="event-notification-origin">
    <summary>{t('recentBar.eventOrigin')}</summary>
    <p>{item.title}</p>
    <button type="button" onClick={onOpenSource}>{t('common.openSourceConversation')}</button>
  </details>;
  return <li className="recent-notification event-notification" data-event-result={item.runId}>
    <EventResultDisclosure jobId={item.jobId} runId={item.runId} summary={item.summary}
      language={language} ResultContent={MarkdownContent} afterResult={origin}>
      <span className="event-notification-meta">
        <Bell aria-hidden="true"/>{t('recentBar.eventResult', { status })}{time}<ChevronDown aria-hidden="true"/>
      </span>
      {item.summary && <span className="event-notification-preview">{previewText(item.summary)}</span>}
    </EventResultDisclosure>
    <EventReadButton item={item} language={language}/>
  </li>;
}
