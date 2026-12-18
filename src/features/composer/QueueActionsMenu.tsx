import { ArrowDown, ArrowUp, Check, LockKeyhole, MoreHorizontal, Pencil } from 'lucide-react';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { AppLanguage } from '../../types';
import { uiText } from '../../i18n';
import { useKeyboardShortcuts } from '../shortcuts/useKeyboardShortcuts';
import './queueActions.css';

export function QueueActionsMenu({ language, locked, lockPending = false, onToggleLock,
  busy = false, onEdit, onMoveUp, onMoveDown,
}: {
  language: AppLanguage;
  locked: boolean;
  lockPending?: boolean;
  onToggleLock?: () => void;
  busy?: boolean;
  onEdit?: () => void;
  onMoveUp?: () => void;
  onMoveDown?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const shortcuts = useKeyboardShortcuts();
  const t = uiText(language);
  const label = t('queue.actions');
  const close = (focus = false) => {
    menu.current?.hidePopover();
    setOpen(false);
    if (focus) trigger.current?.focus({ preventScroll: true });
  };
  const choose = (action?: () => void) => { close(true); action?.(); };

  useLayoutEffect(() => {
    if (!open || !trigger.current || !menu.current) return;
    const button = trigger.current, panel = menu.current;
    panel.style.maxHeight = '';
    panel.showPopover();
    const place = () => {
      if (!panel.matches(':popover-open')) return;
      const rect = button.getBoundingClientRect();
      const { width, height } = panel.getBoundingClientRect();
      const margin = 10, gap = 4;
      const above = rect.top - gap - margin, below = window.innerHeight - rect.bottom - gap - margin;
      const upwards = Math.max(height, panel.scrollHeight) > below && above > below;
      panel.dataset.placement = upwards ? 'above' : 'below';
      Object.assign(panel.style, {
        left: `${Math.max(margin, Math.min(rect.right - width, window.innerWidth - width - margin))}px`,
        top: `${upwards ? rect.top - gap : rect.bottom + gap}px`,
        maxHeight: `${Math.max(0, upwards ? above : below)}px`,
      });
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(panel);
    panel.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true });
    return () => observer.disconnect();
  }, [open]);
  useEffect(() => {
    const node = menu.current;
    const sync = (event: Event) => { if ((event as ToggleEvent).newState === 'closed') setOpen(false); };
    node?.addEventListener('toggle', sync);
    return () => node?.removeEventListener('toggle', sync);
  }, []);
  useEffect(() => {
    if (!open) return;
    const dismiss = (event: Event) => {
      if (!(event.target instanceof Node) || !menu.current?.contains(event.target)) close();
    };
    window.addEventListener('resize', dismiss);
    document.addEventListener('scroll', dismiss, true);
    return () => { window.removeEventListener('resize', dismiss); document.removeEventListener('scroll', dismiss, true); };
  }, [open]);

  return <>
    <button ref={trigger} type="button" className="queue-actions-trigger" data-locked={locked}
      aria-label={label} title={t(locked ? 'queue.lockedActions' : 'queue.actions')}
      aria-haspopup="menu" aria-controls={menuId} aria-expanded={open}
      onClick={() => open ? close() : setOpen(true)} onKeyDown={event => {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); setOpen(true); }
      }}><MoreHorizontal size={16} aria-hidden="true" /></button>
    <div ref={menu} id={menuId} popover="auto" role="menu" aria-label={label} className="queue-actions-popover"
      onKeyDown={event => {
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(true); return; }
        if (event.key === 'Tab') { close(true); return; }
        if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault(); event.stopPropagation();
        const items = [...(menu.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])];
        const index = items.indexOf(document.activeElement as HTMLButtonElement);
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
          : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
        items[next]?.focus();
      }}>
      {open && <>
        {onToggleLock && <button type="button" role="menuitemcheckbox" aria-checked={locked}
          data-queue-action="lock" disabled={lockPending} aria-busy={lockPending}
          aria-keyshortcuts={shortcuts.aria('toggleQueueLock')}
          title={[t('queue.lockHint'), shortcuts.label('toggleQueueLock')].filter(Boolean).join(' · ')}
          onClick={() => choose(onToggleLock)}>
          <LockKeyhole aria-hidden="true" />
          <span className="queue-menu-label">{t('queue.lock')}</span>
          {locked && <Check className="queue-menu-check" aria-hidden="true" />}
        </button>}
        {onEdit && <button type="button" role="menuitem" data-queue-action="edit" disabled={busy} onClick={() => choose(onEdit)}>
          <Pencil aria-hidden="true" />
          <span className="queue-menu-label">{t('common.edit')}</span>
        </button>}
        {(onMoveUp || onMoveDown) && <>
          <div className="queue-menu-divider" role="separator" />
          <button type="button" role="menuitem" data-queue-action="up" disabled={busy || !onMoveUp} onClick={() => choose(onMoveUp)}>
            <ArrowUp aria-hidden="true" />
            <span className="queue-menu-label">{t('common.moveUp')}</span>
          </button>
          <button type="button" role="menuitem" data-queue-action="down" disabled={busy || !onMoveDown} onClick={() => choose(onMoveDown)}>
            <ArrowDown aria-hidden="true" />
            <span className="queue-menu-label">{t('common.moveDown')}</span>
          </button>
        </>}
      </>}
    </div>
  </>;
}
