import { ChevronDown, CircleAlert, LoaderCircle, RotateCw } from 'lucide-react';
import { useId, useState, type ReactNode } from 'react';
import { uiText } from '../../i18n';
import type { AppLanguage } from '../../types';

// Some journal snapshots retain only the localized message with a trailing (code).
// Match protocol identifiers, never the wording of the surrounding explanation.
export function connectionSummary(language: AppLanguage, code?: string, message?: string) {
  const t = uiText(language);
  const identifier = /(?:^|\()([\w-]+)\)?$/.exec(message?.trim() ?? '')?.[1];
  for (const value of [code, identifier]) {
    switch (value) {
      case 'UND_ERR_CONNECT_TIMEOUT':
      case 'ETIMEDOUT': return t('chatStatusViews.connectionTimeout');
      case 'UND_ERR_SOCKET':
      case 'ECONNRESET': return t('chatStatusViews.connectionLost');
      case 'chatgpt_auth_unavailable': return t('chatStatusViews.authUnavailable');
      case 'ECONNREFUSED':
      case 'ENOTFOUND': return t('chatStatusViews.connectionFailed');
    }
  }
}

export function ConversationRetryButton({ language, label, onRetry, disabled, showLabel }: {
  language: AppLanguage;
  label: string;
  onRetry: () => Promise<void>;
  disabled?: boolean;
  showLabel?: boolean;
}) {
  const [state, setState] = useState<'idle' | 'running' | 'failed'>('idle');
  const running = state === 'running';
  const retry = async () => {
    if (running || disabled) return;
    setState('running');
    try {
      await onRetry();
      setState('idle');
    } catch {
      setState('failed');
    }
  };
  const title = running ? uiText(language)('chatStatusViews.retrying')
    : state === 'failed' ? uiText(language)('chatStatusViews.retryFailed') : label;
  return (
    <button className="runtime-status-action" type="button" disabled={disabled || running}
      title={title} aria-label={title} aria-busy={running} onClick={() => void retry()}>
      {running ? <LoaderCircle aria-hidden="true" /> : !showLabel && <RotateCw aria-hidden="true" />}
      {showLabel && title}
    </button>
  );
}

// The disclosure and actions are siblings: retrying never expands diagnostics.
export function ConversationStatusText({ language, label, detail, technicalDetails, children }: {
  language: AppLanguage;
  label: string;
  detail: ReactNode;
  technicalDetails?: string;
  children?: ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  const detailsId = useId();
  const hint = uiText(language)('common.details');
  return (
    <>
      <div className="conversation-status-line">
        <div className="conversation-status-capsule">
          <button type="button" className="conversation-status-summary" title={hint} aria-description={hint}
            aria-expanded={expanded} aria-controls={detailsId} onClick={() => setExpanded(value => !value)}>
            <CircleAlert className="conversation-status-icon" aria-hidden="true" />
            <span className="runtime-status-message">{label}</span>
            <ChevronDown className="conversation-status-chevron" aria-hidden="true" />
          </button>
          {children}
        </div>
      </div>
      <div className="conversation-status-details" hidden={!expanded} id={detailsId}>
        <small>{detail}</small>
        {technicalDetails && <pre>{technicalDetails}</pre>}
      </div>
    </>
  );
}
