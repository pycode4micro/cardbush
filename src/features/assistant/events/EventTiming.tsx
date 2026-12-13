import { useEffect, useState } from 'react';
import type { EventReceipt } from '@cardbush/bush-protocol';
import { uiText } from '../../../i18n';
import './eventTiming.css';

const minute = 60_000;

// Only active upcoming reminders need a wake, at the next change of label.
// Once the target has passed the absolute date remains valid indefinitely.
function useMinutesUntil(targetAt?: string) {
  const target = targetAt ? Date.parse(targetAt) : 0;
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!target) return;
    let timer: number | undefined;
    const refresh = () => {
      window.clearTimeout(timer);
      const current = Date.now();
      setNow(current);
      const remaining = target - current;
      if (remaining <= 0) {
        document.removeEventListener('visibilitychange', refresh);
        return;
      }
      if (document.hidden) return;
      const next = remaining - Math.min(60, Math.ceil(remaining / minute) - 1) * minute;
      timer = window.setTimeout(refresh, Math.min(next, 2_147_483_647));
    };
    document.addEventListener('visibilitychange', refresh);
    refresh();
    return () => { window.clearTimeout(timer); document.removeEventListener('visibilitychange', refresh); };
  }, [target]);
  const minutes = Math.ceil((target - now) / minute);
  return minutes > 0 && minutes <= 60 ? minutes : undefined;
}

export function EventTiming({ receipt, language, details = false, timeZone }: {
  receipt: EventReceipt; language: string; details?: boolean; timeZone?: string;
}) {
  const t = uiText(language);
  const minutes = useMinutesUntil(details ? undefined : receipt.targetAt);
  const date = new Intl.DateTimeFormat(language, { dateStyle: 'medium', timeStyle: details ? 'medium' : 'short', timeZone });
  const format = (at: string) => date.format(new Date(at));
  const delivered = receipt.deliveredAt;
  const delayed = delivered && Math.floor(Date.parse(delivered) / minute) > Math.floor(Date.parse(receipt.scheduledAt) / minute);
  return <div className="assistant-event-timing" data-delayed={Boolean(delayed)}>
    {(details || delayed) && <time dateTime={receipt.scheduledAt}>{t('assistant.events.scheduled', { time: format(receipt.scheduledAt) })}</time>}
    {details && <time dateTime={receipt.triggeredAt}>{t('assistant.events.triggered', { time: format(receipt.triggeredAt) })}</time>}
    {delivered && (details || delayed || !receipt.targetAt) && <time dateTime={delivered}>
      {t(delayed ? 'assistant.events.delayed' : 'assistant.events.delivered', { time: format(delivered) })}
    </time>}
    {receipt.targetAt && <time dateTime={receipt.targetAt}>{t('assistant.events.targetTime', { time: format(receipt.targetAt) })}</time>}
    {minutes && <span>{new Intl.RelativeTimeFormat(language).format(minutes, 'minute')}</span>}
    {details && receipt.expiresAt && <time dateTime={receipt.expiresAt}>{t('assistant.events.expires', { time: format(receipt.expiresAt) })}</time>}
    {receipt.expiredAt && <time dateTime={receipt.expiredAt}>{t('assistant.events.missed', { time: format(receipt.expiredAt) })}</time>}
  </div>;
}
