import { type ReactNode, useId, useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { ChevronRight, X } from 'lucide-react';
import { resolveUiLanguage, uiText } from '../../i18n';
import './workSummaryTaskGroup.css';

function placeTaskHistory(list: HTMLElement, summary: Element) {
  const box = summary.getBoundingClientRect();
  const leftRoom = box.left, rightRoom = window.innerWidth - box.right;
  const right = rightRoom > leftRoom;
  list.style.setProperty('--side-room', Math.max(leftRoom, rightRoom) + 'px');
  list.style.setProperty('--side-edge', (right ? box.right : box.left) + 'px');
  list.dataset.side = right ? 'right' : 'left';
}

export function WorkSummaryCountGroup({ title, count, className, language, icon, overview, children }: {
  title: string; count: number; className: string; language: string; icon: ReactNode; overview?: ReactNode;
  children(close: () => void): ReactNode;
}) {
  const t = uiText(language), id = useId();
  const history = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    const list = history.current, summary = list?.closest('.conversation-work-summary');
    if (!open || !list || !summary) return;
    const place = () => placeTaskHistory(list, summary);
    const observer = new ResizeObserver(place);
    observer.observe(summary);
    const pane = summary.closest('.chat-body');
    if (pane) observer.observe(pane);
    window.addEventListener('resize', place);
    summary.addEventListener('transitionend', place);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', place);
      summary.removeEventListener('transitionend', place);
    };
  }, [open]);
  return <section className={`work-summary-section ${className}`}>
    <button type="button" className="work-summary-section-title work-summary-count" popoverTarget={id}
      aria-haspopup="dialog" aria-expanded={open} aria-controls={id}
      aria-label={t('conversationWorkSummary.viewAllRuns', { group: title, count })}>
      {icon}<strong>{title}</strong><span>{new Intl.NumberFormat(resolveUiLanguage(language)).format(count)}</span>
      <ChevronRight aria-hidden="true"/>
    </button>
    {overview}
      <div ref={history} id={id} className="work-summary-task-history" role="dialog" popover="auto" aria-label={title}
        onBeforeToggle={event => {
          if (event.newState === 'closed') { setOpen(false); return; }
          const list = event.currentTarget, summary = list.closest('.conversation-work-summary');
          if (!summary) return;
          placeTaskHistory(list, summary);
          // Commit the lazy rows before the native popover becomes visible and takes focus.
          flushSync(() => setOpen(true));
        }}
        onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); history.current?.hidePopover(); } }}>
        <header><strong>{title}</strong><button type="button" popoverTarget={id} popoverTargetAction="hide" autoFocus
          aria-label={t('common.close')}><X aria-hidden="true"/></button></header>
        {open && <div className="work-summary-subagent-list">{children(() => history.current?.hidePopover())}</div>}
      </div>
  </section>;
}
