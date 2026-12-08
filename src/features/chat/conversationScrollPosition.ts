import { absoluteBottomScrollTop } from '../chatScroll';
import { cssEscape } from '../../shared/cssEscape';
import { captureResponseSpacer, rememberConversationMessageSizes, responseFollowScrollTop, restoreResponseSpacer } from './responseSpacer';

export type ConversationScrollPosition = {
  scrollTop: number;
  followLatest: boolean;
  responseAnchorKey: string;
  responseSpace?: ReturnType<typeof captureResponseSpacer>;
  anchor: { messageId: string; renderKey?: string; offset: number } | null;
};

// Survives switching between local and remote views without retaining their DOM.
export const conversationScrollPositions = new Map<string, ConversationScrollPosition>();
export function saveConversationScrollPosition(key: string, value: ConversationScrollPosition) {
  conversationScrollPositions.delete(key);
  conversationScrollPositions.set(key, value);
  if (conversationScrollPositions.size > 128) conversationScrollPositions.delete(conversationScrollPositions.keys().next().value!);
}

export function firstMessageBelow(rows: ArrayLike<HTMLElement>, y: number) {
  let low = 0, high = rows.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (rows[middle].getBoundingClientRect().bottom <= y) low = middle + 1;
    else high = middle;
  }
  return rows[low];
}

// Capture while the old list is still attached. A message anchor survives
// changes above the viewport; the pixel position is a fallback if it was removed.
export function captureConversationScrollPosition(
  scroller: HTMLElement,
  followLatest: boolean,
): ConversationScrollPosition {
  const viewportTop = scroller.getBoundingClientRect().top;
  const item = firstMessageBelow(scroller.querySelectorAll<HTMLElement>('.message-list-item'), viewportTop);
  const anchor = item?.dataset.messageId
    ? { messageId: item.dataset.messageId, renderKey: item.dataset.messageRenderKey,
        offset: item.getBoundingClientRect().top - viewportTop } : null;
  return {
    scrollTop: scroller.scrollTop,
    followLatest,
    responseAnchorKey: scroller.querySelector<HTMLElement>('.assistant-response-spacer')?.dataset.anchorKey ?? '',
    responseSpace: captureResponseSpacer(scroller),
    anchor,
  };
}

export function restoreConversationScrollPosition(
  scroller: HTMLElement,
  position: ConversationScrollPosition | undefined,
) {
  // Keyed remounts forget Chromium's measured auto intrinsic size. Restore it
  // before returning history to lazy layout, using the same row measurement.
  rememberConversationMessageSizes(scroller);
  restoreResponseSpacer(scroller, position?.responseAnchorKey ?? '', position?.responseSpace);
  const maximum = absoluteBottomScrollTop(scroller);
  let top = position?.scrollTop ?? maximum;
  if (!position) {
    top = maximum;
  } else {
    const saved = position.anchor;
    const anchor = saved && (
      (saved.renderKey && scroller.querySelector<HTMLElement>(`[data-message-render-key="${cssEscape(saved.renderKey)}"]`))
      || scroller.querySelector<HTMLElement>(`[data-message-id="${cssEscape(saved.messageId)}"]`)
    );
    const viewport = scroller.getBoundingClientRect();
    if (anchor && position.anchor) {
      top = scroller.scrollTop + anchor.getBoundingClientRect().top - viewport.top - position.anchor.offset;
    }
    if (position.followLatest) top = responseFollowScrollTop(scroller, top);
  }
  // Session restoration is a layout operation, never a user scroll animation.
  scroller.scrollTo({ top: Math.max(0, Math.min(maximum, top)), behavior: 'instant' });
}
