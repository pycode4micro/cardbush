import { useContext, useLayoutEffect, useRef, type ReactNode } from 'react';
import { InspectorPageVisible } from './inspectorPageVisibility';

/** Resize the cheap outer viewport immediately; reflow the document once the
 * pointer settles. The mounted document, scroll position and guest survive. */
export function DeferredResizePreview({ children, className = '' }: {
  children: ReactNode;
  className?: string;
}) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const visible = useContext(InspectorPageVisible);
  const lastWidth = useRef(0);
  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    const content = contentRef.current;
    if (!visible || !viewport || !content) return;
    let timer = 0;
    const commit = (width: number) => {
      if (width > 0 && Math.abs(width - lastWidth.current) >= 0.5) {
        lastWidth.current = width;
        content.style.width = `${width}px`;
      }
      viewport.removeAttribute('data-resizing');
    };
    // On tab activation clientWidth can force layout of a still-hidden subtree.
    // Use the observer's first visible size immediately, then debounce resizing.
    let firstSize = true;
    const observer = new ResizeObserver(([entry]) => {
      const width = entry.contentRect.width;
      window.clearTimeout(timer);
      if (firstSize && width > 0) {
        firstSize = false;
        commit(width);
        return;
      }
      if (Math.abs(width - lastWidth.current) < 0.5 || width <= 0) {
        viewport.removeAttribute('data-resizing');
        return;
      }
      viewport.dataset.resizing = 'true';
      timer = window.setTimeout(() => commit(width), 120);
    });
    observer.observe(viewport);
    return () => {
      observer.disconnect();
      window.clearTimeout(timer);
      viewport.removeAttribute('data-resizing');
    };
  }, [visible]);
  return <div ref={viewportRef} className={`deferred-resize-preview ${className}`}>
    <div ref={contentRef} className="deferred-resize-content">{children}</div>
  </div>;
}
