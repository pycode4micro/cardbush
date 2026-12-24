import { flushSync } from 'react-dom';
import { updateResponseSpacer } from './chat/responseSpacer';
import { suspendScrollAnchoring } from './scrollAnchoring';
import { cancelConversationWheel } from './chat/conversationWheelScrolling';

export const disclosureToggleEvent = 'cardbush:disclosure-toggle';

const pendingToggleGuards = new WeakMap<HTMLElement, {
  releaseAnchoring: () => void;
  frame: number;
}>();

export function preserveScrollPositionForToggle(
  element: HTMLElement | null,
  update: () => void,
) {
  if (!element) {
    update();
    return;
  }
  const scroller = disclosureScroller(element);
  if (!scroller) {
    flushSync(update);
    return;
  }
  cancelConversationWheel(scroller);
  const restore = captureScrollPosition(scroller, element);
  flushSync(update);
  restore(undefined, true);
  // Publish the settled reading position, including any new tail reserve.
  // Live tool insertions also use captureScrollPosition, but never detach.
  scroller.dispatchEvent(new Event(disclosureToggleEvent));
}

export function disclosureScroller(element: HTMLElement) {
  let scroller = element.closest('.message-list') as HTMLElement | null;
  // Inline previews also appear in compact conversation hosts. Their enclosing
  // scrolling surface uses the same disclosure anchoring as the main list.
  if (!scroller) {
    scroller = element.parentElement;
    while (scroller && !/(auto|scroll)/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
  }
  return scroller;
}

// Capture before React mutates the tree and restore synchronously before paint.
export function captureScrollPosition(scroller: HTMLElement, element: HTMLElement) {
  const messageItem = element.closest('[data-message-id]') as HTMLElement | null;
  const anchorElement =
    (element.querySelector(
      '.assistant-completed-summary, .tool-execution-summary, .tool-change-header, .assistant-loop-history-summary',
    ) as HTMLElement | null) ?? element;
  const scrollerRect = scroller.getBoundingClientRect();
  const beforeTop = anchorElement.getBoundingClientRect().top;
  const beforeOffset = beforeTop - scrollerRect.top;
  const beforeScrollTop = scroller.scrollTop;
  const beforeMessageTop = messageItem?.getBoundingClientRect().top ?? beforeTop;
  const pendingGuard = pendingToggleGuards.get(scroller);
  const releaseAnchoring = pendingGuard?.releaseAnchoring ?? suspendScrollAnchoring(scroller);
  if (pendingGuard) {
    window.cancelAnimationFrame(pendingGuard.frame);
    pendingToggleGuards.delete(scroller);
  }
  scroller.dataset.cardbushPreserveScroll = '1';
  return (replacement?: HTMLElement | null, userToggle = false) => {
    // A disclosure changes only its own React state, so ChatPanel's layout effect
    // does not run. Refill/consume the existing response space before measuring
    // the anchor: waiting for ResizeObserver lets collapse clamp scrollTop to a
    // temporarily shorter document and paint a jump before the space returns.
    const spacer = scroller.querySelector<HTMLElement>('.assistant-response-spacer');
    if (spacer?.dataset.anchorKey) {
      updateResponseSpacer(scroller, spacer.dataset.anchorKey, { preserveTop: beforeScrollTop });
    }
    const target = anchorElement.isConnected ? anchorElement : element.isConnected ? element : replacement;
    if (!target) {
      releaseAnchoring();
      delete scroller.dataset.cardbushPreserveScroll;
      return;
    }
    const nextScrollerRect = scroller.getBoundingClientRect();
    const nextTop = target.getBoundingClientRect().top;
    const nextOffset = nextTop - nextScrollerRect.top;
    const scale = nextScrollerRect.height / scroller.offsetHeight || 1;
    const delta = (nextOffset - beforeOffset) / scale;
    if (Math.abs(delta) > 0.5) {
      const requested = scroller.scrollTop + delta;
      // Restored or manually scrolled conversations may have spent their
      // entire reserve. Only refill the deficit caused by this user collapse.
      const key = messageItem?.dataset.messageRenderKey;
      if (userToggle && key && spacer && !spacer.dataset.anchorKey &&
          beforeTop >= scrollerRect.top && beforeTop < scrollerRect.bottom &&
          requested > scroller.scrollHeight - scroller.clientHeight + 0.5) {
        updateResponseSpacer(scroller, key, { preserveTop: requested });
      }
      scroller.scrollTop = Math.max(0, Math.min(scroller.scrollHeight - scroller.clientHeight, requested));
    }
    const nextMessageTop = messageItem?.getBoundingClientRect().top ?? nextTop;
    const finalDelta = (target.getBoundingClientRect().top - beforeTop) / scale;
    if (Math.abs(finalDelta) > 24) {
      void window.cardbushDesktop
        ?.writeDebugLog?.('scroll', {
          label: 'toggle-anchor-restore',
          beforeScrollTop: Math.round(beforeScrollTop),
          afterScrollTop: Math.round(scroller.scrollTop),
          beforeTop: Math.round(beforeTop),
          beforeOffset: Math.round(beforeOffset),
          beforeMessageTop: Math.round(beforeMessageTop),
          nextMessageTop: Math.round(nextMessageTop),
          finalDelta: Math.round(finalDelta),
          frames: 0,
        })
        .catch(() => undefined);
    }
    // Keep observers from interpreting the synchronous correction as user input,
    // but never write the scroll position again on later frames.
    const frame = window.requestAnimationFrame(() => {
      releaseAnchoring();
      delete scroller.dataset.cardbushPreserveScroll;
      pendingToggleGuards.delete(scroller);
    });
    // Several disclosures can change in one frame. Only the last cleanup may
    // release the guard, and it must restore the value before the first toggle.
    pendingToggleGuards.set(scroller, { releaseAnchoring, frame });
  };
}
