import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type FocusEvent, type PointerEvent as ReactPointerEvent, type RefObject } from 'react';
import { useSoftPanelPresence } from '../../hooks/useSoftPanelPresence';
import { useHoverPreview } from '../../components/HoverPreview';
import { conversationViewKey, useConversationViewState } from '../../shared/conversationViewState';
import { ConversationHostContext } from '../conversationHost';

const dockMinWidth = 1100;

/** Shared header summary placement and dismissal for every conversation surface. */
export function useConversationWorkSummary(chatBodyRef: RefObject<HTMLDivElement | null>, activeConversationId: string, inspectorOpen: boolean, available: boolean) {
  const host = useContext(ConversationHostContext);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const [manualOpen, setManualOpen] = useConversationViewState<boolean | undefined>(
    conversationViewKey(host?.id, activeConversationId, 'work-summary'), () => undefined,
  );
  const [paneCanDock, setPaneCanDock] = useState(false);
  const [workSummaryAnchorRight, setWorkSummaryAnchorRight] = useState(12);
  const pinned = available && (manualOpen ?? paneCanDock);
  const hover = useHoverPreview(!available || pinned, { interactive: true });
  const preview = available && !pinned && Boolean(hover.anchor);
  const showWorkSummary = pinned || preview;
  const workSummaryDocked = paneCanDock && !preview;
  const presence = useSoftPanelPresence(showWorkSummary);
  const workSummaryPresence = { mounted: presence.mounted, visible: showWorkSummary && presence.visible };
  const updateWorkSummaryLayout = useCallback((anchor?: HTMLElement | null) => {
    const chatBody = chatBodyRef.current;
    if (!chatBody) return;
    const bodyBounds = chatBody.getBoundingClientRect();
    // Measure the entire pane, including the space reserved when the summary opens.
    setPaneCanDock(bodyBounds.width >= dockMinWidth);
    const toggle = anchor ?? toggleRef.current;
    if (!toggle) return;
    const toggleBounds = toggle.getBoundingClientRect();
    const maximumRight = Math.max(12, bodyBounds.width - 24);
    setWorkSummaryAnchorRight(Math.min(
      maximumRight,
      toggleBounds.width
        ? Math.max(12, Math.round(bodyBounds.right - toggleBounds.right)) : 12,
    ));
  }, [chatBodyRef]);
  useLayoutEffect(() => {
    const chatBody = chatBodyRef.current;
    if (!available || !chatBody) return undefined;
    updateWorkSummaryLayout();
    // Sidebars can resize the chat without a window resize.
    const observer = new ResizeObserver(() => updateWorkSummaryLayout());
    observer.observe(chatBody);
    return () => observer.disconnect();
  }, [available, inspectorOpen, updateWorkSummaryLayout]);
  useEffect(() => {
    if (!showWorkSummary || workSummaryDocked) {
      return undefined;
    }
    const closeOverlaySummary = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) {
        return;
      }
      if (
        target.closest('.conversation-work-summary') ||
        target.closest('[data-work-summary-toggle]') ||
        target.closest('[data-inspector-toggle]') ||
        target.closest('.right-inspector')
      ) {
        return;
      }
      if (pinned) setManualOpen(undefined);
      hover.dismiss();
    };
    const closeOverlaySummaryWithKeyboard = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !chatBodyRef.current?.querySelector('.work-summary-task-history:popover-open')) {
        if (pinned) setManualOpen(undefined);
        hover.dismiss();
      }
    };
    document.addEventListener('pointerdown', closeOverlaySummary);
    document.addEventListener('keydown', closeOverlaySummaryWithKeyboard);
    return () => {
      document.removeEventListener('pointerdown', closeOverlaySummary);
      document.removeEventListener('keydown', closeOverlaySummaryWithKeyboard);
    };
  }, [showWorkSummary, workSummaryDocked, pinned, setManualOpen, hover.dismiss, chatBodyRef]);
  useEffect(() => {
    hover.close();
  }, [activeConversationId, host?.id, hover.close]);
  useEffect(() => {
    if (!hover.anchor) return;
    window.addEventListener('blur', hover.dismiss);
    document.addEventListener('visibilitychange', hover.dismiss);
    return () => {
      window.removeEventListener('blur', hover.dismiss);
      document.removeEventListener('visibilitychange', hover.dismiss);
    };
  }, [hover.anchor, hover.dismiss]);

  return { showWorkSummary, workSummaryDocked, workSummaryAnchorRight, workSummaryPresence,
    toggleWorkSummary: (anchor: HTMLElement) => {
      updateWorkSummaryLayout(anchor);
      hover.close();
      setManualOpen(!pinned);
    },
    workSummaryHoverProps: { ref: toggleRef, ...hover.triggerProps, 'aria-describedby': undefined,
      'aria-controls': showWorkSummary ? hover.id : undefined,
      'data-summary-preview': preview },
    keepWorkSummaryOpenUntil: hover.keepOpenUntil,
    workSummaryPanelProps: {
      id: hover.id,
      onPointerEnter: hover.keepOpen, onPointerMove: hover.keepOpen,
      onPointerLeave: (event: ReactPointerEvent<HTMLElement>) => {
        if (!event.currentTarget.contains(document.activeElement)) hover.leave();
      },
      onFocus: hover.keepOpen,
      onBlur: (event: FocusEvent<HTMLElement>) => {
        if (!event.currentTarget.contains(event.relatedTarget)) hover.leave();
      },
    },
  };
}
