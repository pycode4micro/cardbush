import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type FocusEvent, type PointerEvent, type ReactNode } from 'react';
import { createPortal, flushSync } from 'react-dom';
import './hover-preview.css';

/** Delayed previews share one interaction policy; they never fetch or steal focus. */
export function useHoverPreview(disabled = false, { interactive = false, immediateSwitch = false }: {
  interactive?: boolean; immediateSwitch?: boolean;
} = {}) {
  const id = useId();
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const pending = useRef<HTMLElement | null>(null);
  const dismissed = useRef<HTMLElement | null>(null);
  const heldOpen = useRef(0);
  const openTimer = useRef(0), closeTimer = useRef(0);
  const stopWatching = useRef<(() => void) | undefined>(undefined);
  const reset = useCallback(() => {
    window.clearTimeout(openTimer.current);
    window.clearTimeout(closeTimer.current);
    pending.current = null;
    stopWatching.current?.();
    stopWatching.current = undefined;
  }, []);
  const close = useCallback(() => { reset(); setAnchor(null); }, [reset]);
  // A focused webview receives its own clicks without another host blur or
  // pointerleave. Watch from the start of the delay, never for idle rows.
  const watch = useCallback((element: HTMLElement) => {
    stopWatching.current?.();
    const interrupt = () => {
      if (heldOpen.current) return;
      dismissed.current = element;
      close();
    };
    const offGuest = window.cardbushDesktop?.onInspectorGuestActivated?.(interrupt);
    window.addEventListener('blur', interrupt);
    document.addEventListener('visibilitychange', interrupt);
    stopWatching.current = () => {
      offGuest?.();
      window.removeEventListener('blur', interrupt);
      document.removeEventListener('visibilitychange', interrupt);
    };
  }, [close]);
  const keepOpen = useCallback(() => window.clearTimeout(closeTimer.current), []);
  const open = useCallback((element: HTMLElement) => {
    if (disabled || !element.isConnected || element.closest('[inert]')) return;
    window.clearTimeout(openTimer.current); window.clearTimeout(closeTimer.current);
    watch(element);
    pending.current = null; dismissed.current = null; setAnchor(element);
  }, [disabled, watch]);
  const dismiss = useCallback(() => {
    if (heldOpen.current) return;
    dismissed.current = anchor ?? pending.current; close();
  }, [anchor, close]);
  const leave = useCallback(() => {
    dismissed.current = null;
    window.clearTimeout(openTimer.current);
    pending.current = null;
    window.clearTimeout(closeTimer.current);
    if (heldOpen.current) return;
    if (!anchor) { close(); return; }
    closeTimer.current = window.setTimeout(close, 120);
  }, [anchor, close]);
  const keepOpenUntil = useCallback((completion: Promise<unknown>) => {
    // Native menus temporarily own pointer/focus events. Keep their parent card
    // mounted and avoid recording that handoff as an explicit hover dismissal.
    heldOpen.current += 1;
    window.clearTimeout(closeTimer.current);
    dismissed.current = null;
    const release = () => {
      heldOpen.current -= 1;
      if (heldOpen.current || !anchor?.isConnected) return;
      dismissed.current = null;
      if (document.visibilityState === 'hidden') { close(); return; }
      const card = document.getElementById(id);
      // Closing a native menu can leave the pointer outside a click-opened panel.
      if (card?.dataset.clickOnly) return;
      if (!anchor.matches(':hover') && !card?.matches(':hover') && !card?.contains(document.activeElement)) leave();
    };
    void completion.then(release, release);
  }, [anchor, close, id, leave]);
  const requestOpen = useCallback((element: HTMLElement) => {
    keepOpen();
    if (disabled || dismissed.current === element || anchor === element || pending.current === element) return;
    watch(element);
    pending.current = element;
    window.clearTimeout(openTimer.current);
    // Dense navigation keeps the initial hover delay, then follows the next
    // trigger without leaving the previous selection highlighted behind it.
    if (immediateSwitch && anchor) {
      pending.current = null;
      // Replace a stale adjacent excerpt before the next paint. Its body
      // still resolves in idle time, independently of this pointer event.
      flushSync(() => setAnchor(element));
      return;
    }
    openTimer.current = window.setTimeout(() => {
      pending.current = null;
      if (element.isConnected && !element.closest('[inert]')) setAnchor(element);
      else close();
    }, 280);
  }, [anchor, close, disabled, immediateSwitch, keepOpen, watch]);
  const pointer = useCallback((event: PointerEvent<HTMLElement>) => {
    if (event.pointerType === 'touch' || event.buttons) return;
    const action = event.target instanceof Element
      ? event.target.closest('button, input, textarea, [contenteditable="true"]') : null;
    if (action && action !== event.currentTarget) {
      // An open interactive card must remain reachable across the row's actions.
      // Hovering an action alone still does not open it; pointerdown dismisses it.
      if (interactive && anchor === event.currentTarget) keepOpen();
      else close();
      return;
    }
    requestOpen(event.currentTarget);
  }, [anchor, close, interactive, keepOpen, requestOpen]);
  const focus = useCallback((event: FocusEvent<HTMLElement>) => {
    if (event.target === event.currentTarget && event.currentTarget.matches(':focus-visible')) requestOpen(event.currentTarget);
    else if (!heldOpen.current) close();
  }, [close, requestOpen]);
  useEffect(() => { if (disabled) close(); }, [close, disabled]);
  useEffect(() => reset, [reset]);
  return { id, anchor, open, close, dismiss, keepOpen, keepOpenUntil, leave, triggerProps: {
    onPointerEnter: pointer, onPointerMove: pointer, onPointerLeave: leave,
    onFocus: focus, onBlur: leave, onPointerDown: dismiss,
    'aria-describedby': anchor ? id : undefined,
  } };
}

export function HoverPreview({ preview, className = '', boundarySelector, alignSelector, interactiveLabel, placement = 'side', clickOnly = false, onEscape, children }: {
  preview: ReturnType<typeof useHoverPreview>;
  className?: string;
  boundarySelector?: string;
  alignSelector?: string;
  interactiveLabel?: string;
  placement?: 'side' | 'top' | 'bottom-start';
  clickOnly?: boolean;
  onEscape?: () => boolean;
  children: ReactNode;
}) {
  const node = useRef<HTMLDivElement>(null);
  const { anchor, dismiss: close } = preview;
  useLayoutEffect(() => {
    const element = node.current;
    if (!anchor || !element) return;
    if (!element.matches(':popover-open')) element.showPopover?.();
    const boundary = boundarySelector ? anchor.closest(boundarySelector) : null;
    const position = () => {
      const trigger = (alignSelector && anchor.closest(alignSelector) || anchor).getBoundingClientRect();
      if (!anchor.isConnected || !trigger.width || !trigger.height) { close(); return; }
      const area = boundary?.getBoundingClientRect() ?? { left: 0, right: innerWidth, top: 0, bottom: innerHeight };
      element.style.maxWidth = `${Math.max(0, Math.min(innerWidth, area.right) - Math.max(0, area.left) - 24)}px`;
      if (placement === 'bottom-start') {
        const leftEdge = Math.max(0, area.left) + 12, rightEdge = Math.min(innerWidth, area.right) - 12;
        const above = Math.max(0, trigger.top - Math.max(0, area.top) - 20);
        const below = Math.max(0, Math.min(innerHeight, area.bottom) - trigger.bottom - 20);
        element.style.maxHeight = '';
        const natural = element.getBoundingClientRect();
        const useBelow = natural.height <= below || below >= above;
        element.style.maxHeight = (useBelow ? below : above) + 'px';
        const bounds = element.getBoundingClientRect();
        element.style.left = Math.max(leftEdge, Math.min(trigger.left, rightEdge - bounds.width)) + 'px';
        element.style.top = (useBelow ? trigger.bottom + 8 : trigger.top - bounds.height - 8) + 'px';
        element.dataset.side = useBelow ? 'bottom' : 'top';
        element.style.setProperty('--hover-preview-gap', '8px');
        return;
      }
      const bounds = element.getBoundingClientRect();
      if (placement === 'top') {
        const above = trigger.top - bounds.height - 8;
        const top = above >= area.top + 12 ? above : trigger.bottom + 8;
        const positionedTop = Math.max(area.top + 12, Math.min(area.bottom - bounds.height - 12, top));
        element.style.left = `${Math.max(area.left + 12, Math.min(area.right - bounds.width - 12, trigger.left + (trigger.width - bounds.width) / 2))}px`;
        element.style.top = `${positionedTop}px`;
        const gap = positionedTop >= trigger.bottom ? positionedTop - trigger.bottom : trigger.top - positionedTop - bounds.height;
        element.dataset.side = gap < 0 ? 'overlap' : positionedTop >= trigger.bottom ? 'bottom' : 'top';
        element.style.setProperty('--hover-preview-gap', `${Math.max(0, gap)}px`);
        return;
      }
      const right = trigger.right + 12;
      const left = right + bounds.width <= area.right - 12 ? right : trigger.left - bounds.width - 12;
      const positionedLeft = Math.max(area.left + 12, Math.min(area.right - bounds.width - 12, left));
      element.style.left = `${positionedLeft}px`;
      element.style.top = `${Math.max(area.top + 12, Math.min(area.bottom - bounds.height - 12, trigger.top + trigger.height / 2 - bounds.height / 2))}px`;
      const gap = positionedLeft >= trigger.right ? positionedLeft - trigger.right
        : trigger.left - (positionedLeft + bounds.width);
      element.dataset.side = gap < 0 ? 'overlap' : positionedLeft >= trigger.right ? 'right' : 'left';
      element.style.setProperty('--hover-preview-gap', `${Math.max(0, gap)}px`);
    };
    position();
    const observer = new ResizeObserver(position);
    observer.observe(anchor);
    observer.observe(element);
    if (boundary) observer.observe(boundary);
    return () => observer.disconnect();
  }, [anchor, alignSelector, boundarySelector, children, close, placement]);
  // A visible preview must already respond to Escape and outside input.
  useLayoutEffect(() => {
    if (!anchor) return;
    const pointerDown = (event: globalThis.PointerEvent) => {
      if (interactiveLabel && event.target instanceof Node &&
        (node.current?.contains(event.target) || ((clickOnly || alignSelector) && anchor.contains(event.target)))) return;
      close();
    };
    const key = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing) return;
      if (interactiveLabel) { event.preventDefault(); event.stopPropagation(); }
      if (onEscape?.()) return;
      const restoreFocus = interactiveLabel && node.current?.contains(document.activeElement);
      close();
      if (restoreFocus) anchor.focus({ preventScroll: true });
    };
    const scroll = (event: Event) => {
      // A long preview may scroll internally; only surrounding content moving
      // invalidates its anchor and dismisses it.
      if (event.target instanceof Node && node.current?.contains(event.target)) return;
      // Scrolling a sibling transcript does not move a fixed caption.
      if (alignSelector && event.target instanceof Element && !event.target.contains(anchor)) return;
      close();
    };
    document.addEventListener('pointerdown', pointerDown, true);
    document.addEventListener('keydown', key, true);
    window.addEventListener('resize', close);
    window.addEventListener('scroll', scroll, true);
    return () => {
      document.removeEventListener('pointerdown', pointerDown, true);
      document.removeEventListener('keydown', key, true);
      window.removeEventListener('resize', close);
      window.removeEventListener('scroll', scroll, true);
    };
  }, [anchor, alignSelector, close, clickOnly, interactiveLabel, onEscape]);
  if (!anchor) return null;
  const hoverEvents = clickOnly ? undefined : {
    onPointerEnter: preview.keepOpen,
    onPointerMove: preview.keepOpen,
    onPointerLeave: () => {
      if (interactiveLabel && node.current?.contains(document.activeElement)) return;
      preview.leave();
    },
    onFocus: preview.keepOpen,
    onBlur: (event: FocusEvent<HTMLDivElement>) => {
      if (!event.currentTarget.contains(event.relatedTarget as Node | null)) preview.leave();
    },
  };
  return createPortal(<div ref={node} id={preview.id} popover="manual" role={interactiveLabel ? 'dialog' : 'tooltip'} aria-label={interactiveLabel}
    className={`hover-preview ${className}`} data-click-only={clickOnly || undefined} data-interactive={!!interactiveLabel && !clickOnly} {...hoverEvents}>
    {children}
  </div>, anchor.closest(':popover-open') ?? anchor.closest('.app') ?? document.body);
}
