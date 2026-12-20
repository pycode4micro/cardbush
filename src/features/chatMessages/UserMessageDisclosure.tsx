import { uiText } from '../../i18n';
import { ChevronDown } from 'lucide-react';
import { createContext, Suspense, type ReactNode, useContext, useId, useLayoutEffect, useRef, useState } from 'react';
import type { AppLanguage } from '../../types';
import { InspectorPageVisible } from '../inspector/inspectorPageVisibility';
import { preserveScrollPositionForToggle } from '../preserveScrollPosition';

export const UserTextBubbleContext = createContext(false);

// On a cold send, commit the bubble and its formatted content together. This
// also lets the disclosure measure the actual text on its first layout pass.
export function UserTextBubble({ className, children }: { className: string; children: ReactNode }) {
  return (
    <Suspense fallback={null}>
      <UserTextBubbleContext.Provider value={true}>
        <div className={className}>{children}</div>
      </UserTextBubbleContext.Provider>
    </Suspense>
  );
}

export function UserMessageDisclosure({ children, language }: {
  children: ReactNode;
  language: AppLanguage;
}) {
  const contentId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [overflowing, setOverflowing] = useState(false);
  const lastOverflow = useRef(false);
  const visible = useContext(InspectorPageVisible);

  useLayoutEffect(() => {
    if (!visible) return;
    const viewport = viewportRef.current;
    const content = contentRef.current;
    if (!viewport || !content) return;
    const measure = () => {
      const contentHeight = content.getBoundingClientRect().height;
      if (!viewport.clientWidth || !contentHeight) return;
      const style = getComputedStyle(viewport);
      const previewHeight = Number.parseFloat(style.lineHeight)
        * Number.parseFloat(style.getPropertyValue('--user-message-preview-lines'));
      const overflows = contentHeight > previewHeight + 1;
      if (lastOverflow.current === overflows) return;
      lastOverflow.current = overflows;
      setOverflowing(overflows);
      if (!overflows) setExpanded(false);
    };
    measure();
    // Media, pane width and font size can change after the first measurement.
    // Always measure the natural content height, even while collapsed.
    const observer = new ResizeObserver(measure);
    observer.observe(content);
    observer.observe(viewport);
    return () => observer.disconnect();
  }, [visible]);

  return (
    <div className="user-message-disclosure" ref={rootRef}>
      <div
        id={contentId}
        ref={viewportRef}
        className={`user-message-viewport${expanded ? ' expanded' : ''}${overflowing ? ' overflowing' : ''}`}
        onFocusCapture={(event) => {
          // Keyboard navigation to a clipped link/control should reveal it,
          // without creating a second scrollable area inside the bubble.
          if (!expanded && event.target.getBoundingClientRect().bottom > event.currentTarget.getBoundingClientRect().bottom) {
            preserveScrollPositionForToggle(rootRef.current, () => setExpanded(true));
            event.target.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
          }
        }}
      >
        <div className="user-message-body" ref={contentRef}>{children}</div>
      </div>
      {overflowing && (
        <button
          type="button"
          className="user-message-toggle"
          aria-expanded={expanded}
          aria-controls={contentId}
          onClick={(event) => preserveScrollPositionForToggle(
            expanded ? event.currentTarget : rootRef.current,
            () => setExpanded((value) => !value),
          )}
        >
          {(expanded ? uiText(language)('conversationWorkSummary.showLess') : uiText(language)('userMessageDisclosure.showMore'))}
          <ChevronDown size={13} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}
