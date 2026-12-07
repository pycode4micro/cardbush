import { createContext, useContext, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import type { Root, Element } from 'hast';

export const LiveReplyContext = createContext(false);
const richBlockOpening = 'cardbush:rich-block-opening';

/** A large atomic insertion can carry the bottom edge past a table the
 * reader just started. Let the scroll owner retain its current position. */
export function watchRichBlockOpening(scroller: HTMLElement, retain: () => void) {
  const opening = (event: Event) => {
    const block = event.target;
    if (!(block instanceof HTMLElement) || getComputedStyle(block).visibility !== 'visible') return;
    const viewport = scroller.getBoundingClientRect();
    const bounds = block.getBoundingClientRect();
    // Later paragraphs already occupy their final (currently hidden) space.
    // Following their bottom would skip the first block in a multi-block reply.
    const reply = block.closest('.assistant-bubble,.assistant-text-bubble') ?? block;
    if (bounds.top >= viewport.top - 1 && bounds.top < viewport.bottom && reply.getBoundingClientRect().bottom > viewport.bottom) retain();
  };
  scroller.addEventListener(richBlockOpening, opening);
  return () => scroller.removeEventListener(richBlockOpening, opening);
}

export function LiveReply({ live, children }: { live: boolean; children: ReactNode }) {
  // Keep the final delivery live even when its Markdown module mounts after
  // the completion receipt. A history mount starts with a fresh boundary.
  const delivered = useRef(false);
  useLayoutEffect(() => { if (live) delivered.current = true; }, [live]);
  return <LiveReplyContext.Provider value={live || delivered.current}>{children}</LiveReplyContext.Provider>;
}

export function useRichBlockReveal(ref: RefObject<HTMLElement | null>, readiness: 'buffering' | 'waiting' | 'ready' | 'skip') {
  const live = useContext(LiveReplyContext);
  const [finished, setFinished] = useState(!live);
  const phase = live && !finished && readiness !== 'skip'
    ? readiness === 'ready' ? 'entering' : 'waiting'
    : undefined;
  useLayoutEffect(() => {
    if (!live) return;
    // A corrected stream may start a new table in a previously committed
    // Markdown slot. Suspending/reopening an existing guest is not a new block.
    if (readiness === 'buffering') { setFinished(false); return; }
    if (readiness === 'skip') { setFinished(true); return; }
    if (readiness === 'waiting') return;
    if (phase !== 'entering') return;
    ref.current?.dispatchEvent(new Event(richBlockOpening, { bubbles: true }));
    // Follow the applied animation, including cancellation and reduced motion.
    // A second block can be paused behind the first one's reading boundary.
    const animation = ref.current?.getAnimations().find(item =>
      item instanceof CSSAnimation && item.animationName === 'chat-rich-block-appear');
    if (!animation) { setFinished(true); return; }
    let mounted = true;
    const finish = () => { if (mounted) setFinished(true); };
    void animation.finished.then(finish, finish);
    return () => { mounted = false; };
  }, [live, phase, readiness, ref]);
  return phase;
}

/** Give same-paragraph text following an authored embed an element on which
 * visibility can act. Preserve the Markdown hierarchy and inline whitespace. */
export function rehypeRichBlockTails() {
  function visit(parent: Root | Element): boolean {
    let hasImage = false;
    for (const [index, child] of parent.children.entries()) {
      if (child.type === 'element') {
        if (child.tagName === 'img' || visit(child)) hasImage = true;
      } else if (child.type === 'text' && hasImage && parent.type === 'element') {
        parent.children[index] = { type: 'element', tagName: 'span', properties: {}, children: [child] };
      }
    }
    return hasImage;
  }
  return (tree: Root) => { visit(tree); };
}
