import { uiText } from '../../i18n';
import { ConversationRetryButton, ConversationStatusText, connectionSummary } from './ConversationStatusText';
import { CheckCircle2, LoaderCircle, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { AppLanguage, RuntimeConnectionUpdate } from '../../types';

export function BackendLoading({
  language,
  history = false,
  children,
}: {
  language: AppLanguage;
  history?: boolean;
  children?: React.ReactNode;
}) {
  return (
    <div className="loading-view">
      <div className="loading-brand" aria-label={uiText(language)('windowSidebarToggle.cardbush')}>
        <img className="loading-logo-mark" src="./cardbush-logo.png" alt="" />
        <strong>{uiText(language)('windowSidebarToggle.cardbush')}</strong>
      </div>
      <div className="loading-rhythm" aria-hidden="true">
        <span />
        <span />
        <span />
        <span />
        <span />
      </div>
      <p>
        {history
          ? uiText(language)('chatStatusViews.loadingConversation')
          : uiText(language)('chatStatusViews.connectingToTheRuntime')}
      </p>
      {children}
    </div>
  );
}

export function RuntimeStatusBanner({
  language,
  tone,
  message,
  summary,
  actionLabel,
  onAction,
  onDismiss,
}: {
  language: AppLanguage;
  tone: 'notice' | 'error';
  message: string;
  summary?: string;
  actionLabel?: string;
  onAction?: () => Promise<void>;
  onDismiss?: () => void;
}) {
  const controls = <>
    {onAction && actionLabel && <ConversationRetryButton language={language} label={actionLabel}
      onRetry={onAction} showLabel={tone === 'notice'} />}
    {onDismiss && <button className="runtime-status-dismiss" type="button"
      aria-label={uiText(language)('chatStatusViews.dismissNotification')}
      title={uiText(language)('chatStatusViews.dismiss')} onClick={onDismiss}>
      <X aria-hidden="true" />
    </button>}
  </>;
  return (
    <div
      className={`runtime-status-banner ${tone === 'error' ? 'conversation-status failed' : 'notice-banner'}`}
      role={tone === 'error' ? 'alert' : 'status'}
      aria-live={tone === 'error' ? 'assertive' : 'polite'}
    >
      {tone === 'error' ? (
        <ConversationStatusText language={language} label={summary ?? connectionSummary(language, undefined, message) ?? message}
          detail={message}>{controls}</ConversationStatusText>
      ) : <>
        <CheckCircle2 size={16} />
        <span className="runtime-status-message">{message}</span>
        {controls}
      </>}
    </div>
  );
}

export function ConversationConnectionNotice({
  language,
  update,
}: {
  language: AppLanguage;
  update: RuntimeConnectionUpdate;
}) {
  const isFailed = update.state === 'failed';
  const isSyncing = update.state === 'syncing';
  const [now, setNow] = useState(Date.now);
  const retryAt = Date.parse(update.createdAt) + (update.nextRetryMs ?? 0);
  useEffect(() => {
    setNow(Date.now());
    if (update.state !== 'retrying' || !Number.isFinite(retryAt) || retryAt <= Date.now()) return;
    const timer = window.setInterval(() => {
      const current = Date.now();
      setNow(current);
      if (current >= retryAt) window.clearInterval(timer);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [retryAt, update.state]);
  const t = uiText(language);
  const attempt = update.attempt && update.attempt > 0
    ? t('chatStatusViews.retryAttempt', { attempt: update.attempt })
    : t('chatStatusViews.retrying');
  const remainingSeconds = Number.isFinite(retryAt) ? Math.max(0, Math.ceil((retryAt - now) / 1000)) : 0;
  const retryDelay = update.state === 'retrying' && remainingSeconds > 0
    ? uiText(language)('chatStatusViews.retryingInS', { remainingSeconds })
    : '';
  const title = isFailed
    ? connectionSummary(language, update.reason, update.message) ?? t('chatStatusViews.connectionFailed')
    : isSyncing ? t('chatStatusViews.connectedSynchronizingTheRunningTurn') : attempt;
  const retryStatus = update.state === 'retrying' && update.source === 'provider'
    ? retryDelay || (uiText(language)('chatStatusViews.requestingTheModelAgain'))
    : retryDelay;
  const keepTrying = update.state === 'retrying' && update.source === 'provider' && update.maxAttempts === null
    ? uiText(language)('chatStatusViews.willKeepRetryingUseStopToCancel')
    : '';
  const summary = [title, retryStatus].filter(Boolean).join(' · ');
  const diagnostic = isFailed
    ? t(update.source === 'provider' ? 'chatStatusViews.modelProviderRetryFailed' : 'chatStatusViews.connectionRecoveryFailedCheckTheRuntimeOr')
    : update.state === 'retrying'
      ? t(update.source === 'provider' ? 'chatStatusViews.modelProviderIssueRetrying' : 'chatStatusViews.connectionInterruptedRecovering')
      : '';
  const detail = [diagnostic, update.message || update.reason, keepTrying].filter(Boolean).join(' · ');

  return (
    <div
      className={`conversation-status conversation-connection-notice ${isFailed ? 'failed' : 'working'}`}
      role={isFailed ? 'alert' : 'status'}
      aria-live={isFailed ? 'assertive' : 'polite'}
    >
      {!isFailed && <LoaderCircle aria-hidden="true" />}
      {isFailed ? <ConversationStatusText language={language} label={summary} detail={detail} />
        : detail ? <details className="conversation-status-text" key={update.state}>
          <summary title={t('common.details')}><span className="runtime-status-message">{summary}</span></summary>
          <small>{detail}</small>
        </details> : <span className="runtime-status-message">{summary}</span>}
    </div>
  );
}
