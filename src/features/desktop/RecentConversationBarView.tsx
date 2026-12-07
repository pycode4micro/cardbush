import { useState, type ReactNode, type Ref } from 'react';
import { Bell, X, CircleAlert, CircleCheck, MessageCircleQuestion } from 'lucide-react';
import { EventReadButton } from '../automations/ConversationEventInbox';
import { sessionAttentionLabel } from '../sessionAttention';
import type { WorkspaceNotice } from './workspaceNotifications';
import type { AppLanguage } from '../../types';
import { uiText } from '../../i18n';

export function RecentConversationBarView({ actions, language, panelId, panelRef, expanded, unread, onToggle, children }: {
  language: AppLanguage; panelId: string; panelRef: Ref<HTMLElement>; expanded: boolean;
  actions?: ReactNode;
  unread: number;
  onToggle(value: boolean): void; children: ReactNode;
}) {
  const t = uiText(language);
  const listLabel = unread ? t('recentBar.inboxUnread', { count: unread }) : t('recentBar.notifications');
  return <div className="recent-bar">
    <button className="frame-chip conversation-inbox-trigger no-drag" type="button" popoverTarget={panelId}
      data-unread={unread > 0 || undefined} aria-haspopup="dialog" aria-controls={panelId} aria-expanded={expanded}
      aria-label={listLabel} title={listLabel}>
      <Bell aria-hidden="true"/>{unread > 0 && <i className="recent-unread-dot" aria-hidden="true"/>}
    </button>
    <aside className="recent-turn-drawer no-drag" ref={panelRef} id={panelId} popover="auto" role="dialog"
      aria-label={t('recentBar.notifications')} onToggle={event => {
        if (event.target === event.currentTarget) onToggle(event.newState === 'open');
      }}>
      <div className="recent-panel-header">
        <h2>{t('recentBar.notifications')}{unread > 0 && <span className="recent-unread-count">{new Intl.NumberFormat(language, { notation: 'compact' }).format(unread)}</span>}</h2>
        <div className="recent-bar-actions">
          {actions}
          <button className="recent-panel-close" type="button" popoverTarget={panelId} popoverTargetAction="hide"
            aria-label={t('common.close')} title={t('common.close')}><X aria-hidden="true"/></button>
        </div>
      </div>
      {children}
    </aside>
  </div>;
}

function RowTime({ at, language }: { at?: string; language: AppLanguage }) {
  if (!at) return null;
  const value = new Date(at);
  if (!Number.isFinite(+value)) return null;
  const today = new Date().toDateString() === value.toDateString();
  return <time dateTime={at} title={value.toLocaleString(language)}>{today
    ? value.toLocaleTimeString(language, { hour: '2-digit', minute: '2-digit' })
    : value.toLocaleDateString(language, { month: 'short', day: 'numeric' })}</time>;
}

export function NotificationListView({ notices, language, open }: {
  notices: WorkspaceNotice[]; language: AppLanguage; open(notice: WorkspaceNotice): void;
}) {
  const t = uiText(language);
  const [limit, setLimit] = useState(40);
  return <div className="recent-turn-scroll recent-notifications">
    {!notices.length ? <p className="recent-notifications-empty" role="status"><Bell aria-hidden="true"/>{t('recentBar.noNotifications')}</p> :
      <ol>{notices.slice(0, limit).map(notice => {
        const event = notice.type === 'event';
        const Icon = event ? Bell : notice.item.kind === 'error' ? CircleAlert : notice.item.kind === 'interaction' ? MessageCircleQuestion : CircleCheck;
        const status = event ? t('recentBar.eventResult', { status: t(notice.item.status === 'awaiting_user_action' ? 'automationPanel.needsAttention' : `automationPanel.${notice.item.status}`) }) : sessionAttentionLabel(notice.item, language);
        return <li key={notice.key} className="recent-notification">
          <button type="button" className="recent-notification-open" onClick={() => open(notice)}>
            <Icon aria-hidden="true"/><span className="recent-notification-copy"><small>{status}</small><strong>{notice.item.title}</strong>
              <span>{event ? notice.item.summary : notice.item.body}</span></span><RowTime at={notice.at} language={language}/>
          </button>
          {event && <EventReadButton item={notice.item} language={language}/>}
        </li>;
      })}</ol>}
    {notices.length > limit && <button className="recent-turn-more" type="button" onClick={() => setLimit(value => value + 40)}>{t('recentBar.moreNotifications')}</button>}
  </div>;
}
