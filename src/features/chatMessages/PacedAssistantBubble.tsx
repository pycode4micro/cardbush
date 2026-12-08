import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { prefersReducedMotion } from '../../shared/motionPreference';
import { isWindowVisible, watchWindowVisibility } from '../../shared/windowVisibility';
import './pacedAssistantBubble.css';

const highlightName = 'cardbush-pending-answer';
const normalRate = 20;
const catchUpRate = 34;
const tickMs = 50;
// A large snapshot should be available immediately except for its newest prose.
const maxAnimatedTail = 120;
const immediateContent = 'a, button, pre, code, table, svg, math, [contenteditable=true]';
const pendingLinkAttribute = 'data-paced-link-pending';
let sharedHighlight: Highlight | undefined;

function paceReply(root: HTMLElement, finished: () => void) {
  const highlight = sharedHighlight ??= new Highlight();
  const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  const ranges: { range: Range; start: number; end: number }[] = [];
  const pendingLinks = new Map<Element, number>();
  let text = '', shown = 0, ends: number[] = [];
  let live = true, lastTick = 0, credit = 0, rate = normalRate;
  let timer: number | undefined;
  let target: HTMLElement | null = null;

  function clearRanges() {
    for (const { range } of ranges) highlight.delete(range);
    ranges.length = 0;
    if (!highlight.size && CSS.highlights.get(highlightName) === highlight) CSS.highlights.delete(highlightName);
  }
  function settle() {
    window.clearTimeout(timer);
    timer = undefined;
    clearRanges();
    for (const link of pendingLinks.keys()) link.removeAttribute(pendingLinkAttribute);
    pendingLinks.clear();
    ends = [];
    shown = text.length;
    rate = normalRate;
    credit = 0;
    if (!live) {
      observer.disconnect();
      unwatch();
      finished();
    }
  }
  function tick() {
    if (!isWindowVisible() || prefersReducedMotion()) { settle(); return; }
    const now = performance.now();
    const seconds = Math.min(0.1, (now - lastTick) / 1000);
    lastTick = now;
    const target = Math.min(catchUpRate, normalRate + ends.length / 4);
    rate += (target - rate) * Math.min(1, seconds * 3);
    credit += seconds * rate;
    const count = Math.floor(credit);
    credit -= count;
    if (count >= ends.length) { settle(); return; }
    if (count) {
      shown = ends[count - 1];
      ends.splice(0, count);
      while (ranges.length && ranges[0].end <= shown) highlight.delete(ranges.shift()!.range);
      const head = ranges[0];
      if (head && head.start < shown) head.range.setStart(head.range.startContainer, shown - head.start);
      for (const [link, start] of pendingLinks) {
        if (start > shown) continue;
        link.removeAttribute(pendingLinkAttribute);
        pendingLinks.delete(link);
      }
    }
    timer = window.setTimeout(tick, tickMs);
  }
  function sync(records?: MutationRecord[]) {
    const nextTarget = root.querySelector<HTMLElement>('.assistant-final-answer') ?? (live
      ? root.querySelector<HTMLElement>('.assistant-active-transcript-segment:last-of-type .assistant-message-content > .message-inline-media-content:last-child')
      : null);
    if (nextTarget && nextTarget === target && records?.every(record => !nextTarget.contains(record.target))) return;
    target = nextTarget;
    const next = target?.textContent ?? '';
    // A corrected snapshot supersedes the visible prose. Never replay its prefix.
    if (!next.startsWith(text)) shown = next.length;
    text = next;
    if (!target || shown >= text.length || target.querySelector('[data-rich-block]') || !isWindowVisible() || prefersReducedMotion()) { settle(); return; }
    clearRanges();
    const start = Math.max(shown, text.length - maxAnimatedTail);
    ends = Array.from(graphemes.segment(text.slice(start)), part => start + part.index + part.segment.length);
    if (start > shown) shown = ends.shift()!; // Skip any grapheme clipped by the backlog bound.

    // Only walk the pending suffix. Highlight offsets affect paint, never Markdown
    // structure, text wrapping, selection, or the scroll anchor.
    const walker = document.createTreeWalker(target, NodeFilter.SHOW_TEXT);
    let end = text.length;
    const links = new Map<Element, { start: number; end: number }>();
    for (let node = walker.lastChild() as Text | null; node && end > shown; node = walker.previousNode() as Text | null) {
      const start = end - node.length;
      const immediate = node.parentElement?.closest(immediateContent);
      if (node.length && immediate?.matches('a') && !immediate.closest('table, pre')) {
        links.set(immediate, { start, end: links.get(immediate)?.end ?? end });
      } else if (node.length && !immediate) {
        const range = document.createRange();
        range.setStart(node, Math.max(0, shown - start));
        range.setEnd(node, node.length);
        ranges.unshift({ range, start, end });
        highlight.add(range);
      }
      end = start;
    }
    // Reveal the icon and its label together when the preceding prose is visible.
    // Visibility preserves the link's actual line box while the destination resolves.
    for (const link of pendingLinks.keys()) {
      if ((links.get(link)?.start ?? -1) > shown) continue;
      link.removeAttribute(pendingLinkAttribute);
      pendingLinks.delete(link);
    }
    for (const [link, span] of links) {
      ends = ends.filter(offset => offset <= span.start || offset >= span.end);
      if (span.start > shown) {
        link.setAttribute(pendingLinkAttribute, '');
        pendingLinks.set(link, span.start);
      }
    }
    if (!ranges.length) { settle(); return; }
    CSS.highlights.set(highlightName, highlight);
    if (timer === undefined) {
      lastTick = performance.now();
      timer = window.setTimeout(tick, tickMs);
    }
  }
  const observer = new MutationObserver(sync);
  const unwatch = watchWindowVisibility(() => { if (!isWindowVisible()) settle(); });
  observer.observe(root, { characterData: true, childList: true, subtree: true });
  sync();
  return {
    resume() { live = true; sync(); },
    complete() { live = false; sync(); },
    dispose() { live = false; settle(); },
  };
}

export function PacedAssistantBubble({ streaming, children }: { streaming: boolean; children: ReactNode }) {
  const root = useRef<HTMLDivElement>(null);
  const player = useRef<ReturnType<typeof paceReply> | undefined>(undefined);
  useLayoutEffect(() => {
    if (!streaming) {
      player.current?.complete();
    } else if (player.current) {
      player.current.resume();
    } else if (root.current && globalThis.CSS?.highlights && typeof Highlight !== 'undefined' && typeof Intl.Segmenter === 'function') {
      player.current = paceReply(root.current, () => { player.current = undefined; });
    }
  }, [streaming]);
  useLayoutEffect(() => () => { player.current?.dispose(); player.current = undefined; }, []);
  return <div className="assistant-bubble" ref={root}>{children}</div>;
}
