import { useLayoutEffect, useRef, useState, type RefObject } from 'react';

/** Keep the toolbar below the draft once it wraps, until the input is cleared. */
export function useComposerMultiline(
  surfaceRef: RefObject<HTMLDivElement | null>,
  value: string,
  mode: 'simple' | 'input-only' | null,
) {
  const [expanded, setExpanded] = useState(false);
  const measureRef = useRef<(() => void) | null>(null);
  const hasDraft = value.length > 0;
  const hasNewline = value.includes('\n');
  const needsMeasurement = hasDraft && !hasNewline && !expanded;

  useLayoutEffect(() => {
    if (!hasDraft) setExpanded(false);
    else if (mode && hasNewline) setExpanded(true);
  }, [hasDraft, hasNewline, mode]);

  useLayoutEffect(() => {
    const surface = surfaceRef.current;
    if (!mode || !surface || !needsMeasurement) return;
    const actions = surface.querySelector<HTMLElement>('.composer-actions');
    if (!actions) return;

    const measure = () => {
      const input = surface.querySelector<HTMLElement>('[data-composer-input]');
      if (!input || !surface.clientWidth) return;
      // A rendered table is multiline even though textContent joins its cells.
      // Measuring it at the compact width reflows every cell and shifts its scroll.
      if (input.hasAttribute('data-markdown-table')) { setExpanded(true); return; }
      const text = input instanceof HTMLTextAreaElement ? input.value : input.textContent ?? '';
      if (!text) return;
      if (text.includes('\n')) { setExpanded(true); return; }
      const style = getComputedStyle(surface);
      const gap = parseFloat(style.columnGap) || 0;
      const leadingWidth = mode === 'simple' ? parseFloat(style.gridTemplateColumns) : 0;
      const width = surface.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
        - actions.getBoundingClientRect().width - leadingWidth - gap * (mode === 'simple' ? 2 : 1);
      if (!Number.isFinite(width) || width <= 0) return;

      // The same mounted editor measures rich chips and text with native font
      // metrics; restore its styles and scroll before the browser paints.
      const { width: previousWidth, whiteSpace } = input.style;
      const { scrollTop, scrollLeft } = input;
      try {
        input.style.width = `${width}px`;
        input.style.whiteSpace = 'pre';
        const oneLineHeight = input.scrollHeight;
        input.style.whiteSpace = whiteSpace;
        if (input.scrollHeight > oneLineHeight + 1) setExpanded(true);
      } finally {
        input.style.width = previousWidth;
        input.style.whiteSpace = whiteSpace;
        input.scrollTop = scrollTop;
        input.scrollLeft = scrollLeft;
      }
    };
    measureRef.current = measure;
    let frame = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    });
    observer.observe(surface);
    observer.observe(actions);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      measureRef.current = null;
    };
  }, [mode, needsMeasurement, surfaceRef]);

  useLayoutEffect(() => { measureRef.current?.(); }, [value, mode, needsMeasurement]);
  return Boolean(mode && hasDraft && (hasNewline || expanded));
}
