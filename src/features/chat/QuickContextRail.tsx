import { uiText } from '../../i18n';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  memo,
  type CSSProperties,
} from 'react';

import type { AppLanguage, ChatMessage } from '../../types';
import { HoverPreview, useHoverPreview } from '../../components/HoverPreview';
import { conversationDisplayTitle } from '../../shared/conversationTitle';
import { contextTickWindow, indexContextTurns, scrollToTurnMessage } from './quickContextIndex';
import type { HistoryMark } from './historyWindow';
import { scrollDebug, scrollDebugEnabled } from './scrollDebug';

export const QuickContextRail = memo(function QuickContextRail({
  language,
  messages,
  sessionId = '',
  onBeforeJump,
  hasEarlier = false,
  loadingEarlier = false,
  onLoadEarlier,
  marks, onLocate,
  maxVisibleTicks = 96,
  traceViewport = false,
}: {
  language: AppLanguage;
  messages: ChatMessage[];
  sessionId?: string;
  onBeforeJump?: (reason: string) => void;
  hasEarlier?: boolean;
  loadingEarlier?: boolean;
  onLoadEarlier?: () => void | Promise<unknown>;
  marks?: HistoryMark[];
  onLocate?: (id: string) => Promise<boolean>;
  maxVisibleTicks?: number;
  traceViewport?: boolean;
}) {
  const body = useMemo(() => indexContextTurns(messages), [messages]);
  const bodySignature = useMemo(() => body.turns.map(message => message.id).join('\0'), [body]);
  const transcript = useMemo(() => {
    if (!marks?.length) return body;
    const positions = new Map<string, number>();
    const turns = marks.map(({ prompt }, index) => {
      positions.set(prompt.id, index);
      return prompt;
    });
    for (const prompt of body.turns) {
      const index = positions.get(prompt.id);
      if (index === undefined) { positions.set(prompt.id, turns.length); turns.push(prompt); }
    }
    return { turns, positions, replyFor: (prompt: ChatMessage) => body.positions.has(prompt.id)
      ? body.replyFor(prompt) : marks[positions.get(prompt.id)!]?.reply ?? '' };
  }, [body, marks]);
  const railTurns = transcript.turns;
  const preview = useHoverPreview(false, { immediateSwitch: true });
  const hoveredIndex = transcript.positions.get(preview.anchor?.dataset.turnMessageId ?? '');
  const hovered = hoveredIndex === undefined ? undefined : railTurns[hoveredIndex];
  useLayoutEffect(() => preview.close, [sessionId, preview.close]);
  useLayoutEffect(() => {
    if (preview.anchor && (!hovered || !preview.anchor.isConnected)) preview.close();
  }, [hovered, preview.anchor, preview.close]);
  const userSignature = useMemo(() => railTurns.map(message => message.id).join('\0'), [railTurns]);
  const lastUserMessage = railTurns.at(-1);
  const tickLimit = Number.isFinite(maxVisibleTicks) ? Math.max(1, Math.min(96, Math.floor(maxVisibleTicks))) : 96;
  const [railCapacity, setRailCapacity] = useState(Math.min(72, tickLimit));
  const [railOffset, setRailOffset] = useState(0);
  const [visibleUserMessageId, setVisibleUserMessageId] = useState('');
  const railRef = useRef<HTMLElement>(null);
  const railHandleRef = useRef<HTMLDivElement>(null);
  const ticksRef = useRef<HTMLDivElement>(null);
  const tickStepRef = useRef(9);
  const browsingRef = useRef(false);
  const focusRequestRef = useRef<number | null>(null);
  const labelsRef = useRef(new WeakMap<ChatMessage, string>());
  const windowAnchorRef = useRef<{ id: string; index: number; offset: number } | null>(null);
  const layoutRef = useRef<{ session: string; current: string; signature: string } | null>(null);
  const pageRef = useRef({ hasEarlier, loadingEarlier, onLoadEarlier });
  pageRef.current = { hasEarlier, loadingEarlier, onLoadEarlier };
  const pagePendingRef = useRef<symbol | null>(null);
  const currentRailIndex = transcript.positions.get(visibleUserMessageId) ?? railTurns.length - 1;
  const tickWindow = contextTickWindow(railTurns.length, railCapacity, railOffset, tickStepRef.current);
  const visibleRailTurns = railTurns.slice(tickWindow.start, tickWindow.end);
  const hasRailTurns = railTurns.length > 0 || Boolean(hasEarlier);

  useLayoutEffect(() => {
    const rail = railRef.current;
    const handle = railHandleRef.current;
    const chatBody = rail?.closest<HTMLElement>('.chat-body');
    if (!rail || !handle || !chatBody) return undefined;
    const updateCapacity = () => {
      // Match the rail's actual visibility, including a docked work summary.
      // Reserve the same reading margin for the transcript and composer.
      if (getComputedStyle(handle).display !== 'none') {
        chatBody.style.setProperty('--chat-reading-gutter', 'max(56px, var(--chat-inline-gutter, 16px))');
      } else {
        chatBody.style.removeProperty('--chat-reading-gutter');
      }
      const availableHeight = Math.max(0, handle.clientHeight - 20);
      const step = parseFloat(getComputedStyle(handle).getPropertyValue('--context-tick-step')) || 9;
      tickStepRef.current = step;
      const nextCapacity = Math.min(tickLimit, Math.max(2, Math.floor(availableHeight / step)));
      setRailCapacity((current) => current === nextCapacity ? current : nextCapacity);
    };
    const resizeObserver = new ResizeObserver(() => {
      // A pending hover may no longer be under the pointer after a resize.
      preview.close();
      updateCapacity();
    });
    resizeObserver.observe(rail);
    resizeObserver.observe(handle);
    updateCapacity();
    return () => {
      resizeObserver.disconnect();
      chatBody.style.removeProperty('--chat-reading-gutter');
    };
  }, [hasRailTurns, tickLimit, preview.close]);

  const fetchEarlier = useCallback(() => {
    const page = pageRef.current;
    if (!page.hasEarlier || page.loadingEarlier || pagePendingRef.current || !page.onLoadEarlier) return;
    const token = Symbol(); pagePendingRef.current = token;
    void Promise.resolve().then(page.onLoadEarlier).catch(() => undefined).finally(() => {
      if (pagePendingRef.current === token) pagePendingRef.current = null;
    });
  }, []);
  useEffect(() => {
    const ticks = ticksRef.current, handle = railHandleRef.current;
    if (!ticks || !handle) return;
    const wheel = (event: WheelEvent) => {
      if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.shiftKey ||
        !Number.isFinite(event.deltaY) || !event.deltaY || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
      event.stopPropagation();
      browsingRef.current = true;
      const delta = event.deltaY * (event.deltaMode === 1 ? tickStepRef.current : event.deltaMode === 2 ? ticks.clientHeight : 1);
      // A short first page occupies only a few pixels. The entire rail is a wheel target.
      if (!ticks.contains(event.target as Node)) {
        event.preventDefault();
        ticks.scrollTop += delta;
      }
      if (delta < 0 && ticks.scrollTop <= Math.max(-delta, tickStepRef.current * 2)) fetchEarlier();
    };
    handle.addEventListener('wheel', wheel, { passive: false });
    return () => handle.removeEventListener('wheel', wheel);
  }, [hasRailTurns, sessionId, fetchEarlier]);

  const rememberWindow = useCallback(() => {
    const ticks = ticksRef.current;
    if (!ticks) return;
    const index = Math.max(0, Math.floor(ticks.scrollTop / tickStepRef.current));
    if (railTurns[index]) windowAnchorRef.current = { id: railTurns[index].id, index,
      offset: ticks.scrollTop - index * tickStepRef.current };
    setRailOffset(ticks.scrollTop);
  }, [railTurns]);

  useLayoutEffect(() => {
    const ticks = ticksRef.current;
    if (!ticks || !railTurns.length) return;
    const previous = layoutRef.current, anchor = windowAnchorRef.current;
    const current = transcript.positions.has(visibleUserMessageId) ? visibleUserMessageId : '';
    const step = tickStepRef.current;
    // The reading anchor is measured after mount. Place its first window just
    // as for a restored session, keeping earlier turns visible when they fit.
    if (!previous || previous.session !== sessionId || (!previous.current && current && !browsingRef.current)) {
      browsingRef.current = false;
      ticks.scrollTop = Math.max(0, currentRailIndex - railCapacity + 1) * step;
    } else {
      const newIndex = anchor ? transcript.positions.get(anchor.id) : undefined;
      if (newIndex !== undefined && anchor && newIndex !== anchor.index) {
        // Prepending a history page keeps the same tick under the pointer.
        ticks.scrollTop = newIndex * step + anchor.offset;
      } else {
        if (previous.current !== current && previous.signature === userSignature) browsingRef.current = false;
        if (!browsingRef.current) {
          const first = Math.floor(ticks.scrollTop / step);
          if (currentRailIndex < first) ticks.scrollTop = currentRailIndex * step;
          else if (currentRailIndex >= first + railCapacity) ticks.scrollTop = (currentRailIndex - railCapacity + 1) * step;
        }
      }
    }
    layoutRef.current = { session: sessionId, current, signature: userSignature };
    rememberWindow();
  }, [sessionId, currentRailIndex, visibleUserMessageId, userSignature, railCapacity]);

  useEffect(() => {
    if (!traceViewport && !scrollDebugEnabled()) return;
    const track = ticksRef.current;
    if (!track || !track.clientHeight) return;
    const bounds = track.getBoundingClientRect();
    const mounted = Array.from(track.querySelectorAll<HTMLElement>('[data-turn-index]'));
    const visible = mounted.filter(tick => {
      const rect = tick.getBoundingClientRect();
      const center = (rect.top + rect.bottom) / 2;
      return center >= bounds.top && center < bounds.bottom;
    });
    const sample = {
      total: railTurns.length, capacity: railCapacity, mounted: mounted.length, visible: visible.length,
      firstTurn: visible.length ? Number(visible[0].dataset.turnIndex) + 1 : null,
      lastTurn: visible.length ? Number(visible[visible.length - 1].dataset.turnIndex) + 1 : null,
      scrollTop: track.scrollTop, maxScrollTop: track.scrollHeight - track.clientHeight, viewportHeight: track.clientHeight,
    };
    if (traceViewport && !scrollDebugEnabled()) console.debug('[cardbush:quick-context-viewport]', sample);
    else scrollDebug('quick-context-viewport', sample);
  }, [traceViewport, sessionId, railTurns.length, railCapacity, railOffset, tickWindow.start, tickWindow.end]);

  useLayoutEffect(() => {
    const index = focusRequestRef.current;
    if (index === null) return;
    const button = ticksRef.current?.querySelector<HTMLButtonElement>(`[data-turn-index="${index}"]`);
    if (button) { focusRequestRef.current = null; button.focus({ preventScroll: true }); }
  }, [tickWindow.start, tickWindow.end, railCapacity]);

  useEffect(() => {
    const chatBody = railRef.current?.closest('.chat-body');
    const scroller = chatBody?.querySelector<HTMLElement>('.message-list');
    if (!scroller) {
      setVisibleUserMessageId(lastUserMessage?.id ?? '');
      return undefined;
    }

    // Message order changes with bodySignature; scrolling only needs a few
    // positional reads, not a full-history scan on every animation frame.
    const userItems = Array.from(
      scroller.querySelectorAll<HTMLElement>('[data-message-role="user"]'),
    ).filter(item => body.positions.has(item.dataset.messageId ?? ''));
    let frame = 0;
    const updateVisibleTurn = () => {
      if (frame) return;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        const scrollerRect = scroller.getBoundingClientRect();
        const readingAnchor =
          scrollerRect.top + Math.min(180, Math.max(72, scrollerRect.height * 0.28));
        let low = 0;
        let high = userItems.length - 1;
        while (low <= high) {
          const middle = (low + high) >>> 1;
          if (userItems[middle].getBoundingClientRect().top <= readingAnchor) low = middle + 1;
          else high = middle - 1;
        }
        const currentId = userItems[Math.max(0, high)]?.dataset.messageId ?? lastUserMessage?.id ?? '';
        setVisibleUserMessageId((current) => current === currentId ? current : currentId);
      });
    };

    const content = scroller.querySelector<HTMLElement>('.message-list-content');
    const resizeObserver = new ResizeObserver(updateVisibleTurn);
    resizeObserver.observe(scroller);
    if (content) resizeObserver.observe(content);
    scroller.addEventListener('scroll', updateVisibleTurn, { passive: true });
    window.addEventListener('resize', updateVisibleTurn);
    updateVisibleTurn();
    return () => {
      window.cancelAnimationFrame(frame);
      resizeObserver.disconnect();
      scroller.removeEventListener('scroll', updateVisibleTurn);
      window.removeEventListener('resize', updateVisibleTurn);
    };
  }, [lastUserMessage?.id, sessionId, bodySignature]);

  const pendingJump = useRef<{ id: string } | null>(null);
  useLayoutEffect(() => {
    setVisibleUserMessageId(''); pagePendingRef.current = null; pendingJump.current = null;
  }, [sessionId]);
  useLayoutEffect(() => {
    const id = pendingJump.current?.id;
    const scroller = railRef.current?.closest('.chat-body')?.querySelector<HTMLElement>('.message-list');
    if (id && scroller && scrollToTurnMessage(scroller, id, onBeforeJump)) pendingJump.current = null;
  }, [bodySignature, onBeforeJump]);

  const jumpToTurn = useCallback((id: string) => {
    preview.dismiss();
    const scroller = railRef.current?.closest('.chat-body')?.querySelector<HTMLElement>('.message-list');
    if (!scroller) return;
    browsingRef.current = false;
    pendingJump.current = null;
    if (scrollToTurnMessage(scroller, id, onBeforeJump) || !onLocate) return;
    onBeforeJump?.('turn-navigation');
    const target = { id };
    pendingJump.current = target;
    void onLocate(id).then(found => {
      if (!found && pendingJump.current === target) pendingJump.current = null;
    });
  }, [onBeforeJump, onLocate, preview.dismiss]);

  const focusTurn = (index: number) => {
    const ticks = ticksRef.current;
    if (!ticks) return;
    browsingRef.current = true;
    const first = Math.floor(ticks.scrollTop / tickStepRef.current);
    if (index < first) ticks.scrollTop = index * tickStepRef.current;
    else if (index >= first + railCapacity) ticks.scrollTop = (index - railCapacity + 1) * tickStepRef.current;
    const button = ticks.querySelector<HTMLButtonElement>(`[data-turn-index="${index}"]`);
    if (button) button.focus({ preventScroll: true }); else focusRequestRef.current = index;
    rememberWindow();
  };
  const turnLabel = (message: ChatMessage) => {
    let label = labelsRef.current.get(message);
    if (label === undefined) { label = compactText(message.content, 120); labelsRef.current.set(message, label); }
    return label;
  };

  if (!hasRailTurns) return null;

  return (
    <aside
      ref={railRef}
      className="quick-context-rail"
      aria-label={uiText(language)('quickContextRail.quickContext')}
    >
      <div ref={railHandleRef} className="quick-context-handle" data-scrollable={hasEarlier || railTurns.length > railCapacity}
        style={{ '--context-visible-count': Math.min(railTurns.length, railCapacity) } as CSSProperties}>
        {hasEarlier && <button type="button" className="quick-context-earlier" onClick={fetchEarlier}
          aria-label={uiText(language)('chatPanel.loadEarlierMessages')} disabled={loadingEarlier} />}
        <div
          ref={ticksRef}
          className="quick-context-ticks"
          data-loading={loadingEarlier} aria-busy={loadingEarlier}
          aria-label={uiText(language)('quickContextRail.quickContext')}
          aria-description={uiText(language)('quickContextRail.navigationHelp')}
          onScroll={() => { preview.close(); rememberWindow(); }}
          onClick={event => {
            const id = (event.target as Element).closest<HTMLElement>('[data-turn-message-id]')?.dataset.turnMessageId;
            if (id) jumpToTurn(id);
          }}
          onKeyDown={event => {
            if (event.key === 'Escape') preview.dismiss();
            const offsets: Record<string, number> = { ArrowUp: -1, ArrowDown: 1, PageUp: -10, PageDown: 10 };
            const offset = offsets[event.key];
            if (offset !== undefined || event.key === 'Home' || event.key === 'End') {
              event.preventDefault();
              const index = Number((event.target as HTMLElement).closest<HTMLElement>('[data-turn-index]')?.dataset.turnIndex ?? tickWindow.first);
              if (index === 0 && (event.key === 'Home' || (offset ?? 0) < 0)) fetchEarlier();
              focusTurn(event.key === 'Home' ? 0 : event.key === 'End' ? railTurns.length - 1
                : Math.max(0, Math.min(railTurns.length - 1, index + offset!)));
            }
          }}
        >
          <div className="quick-context-items" style={{ height: railTurns.length * tickStepRef.current }}>
          {visibleRailTurns.map((message, slot) => {
            const index = tickWindow.start + slot, isCurrentTurn = index === currentRailIndex;
            return (
              <QuickContextTick
                key={message.id}
                {...preview.triggerProps}
                aria-describedby={hovered === message ? preview.id : undefined}
                messageId={message.id} language={language} index={index} count={railTurns.length}
                top={index * tickStepRef.current} summary={turnLabel(message)}
                current={isCurrentTurn}
              />
            );
          })}
          </div>
        </div>
      </div>
      {hovered && <HoverPreview preview={preview} className="turn-hover-preview" boundarySelector=".chat-body">
        <TurnExcerpt key={JSON.stringify([sessionId, hovered.id])}
          prompt={hovered} replyFor={transcript.replyFor} language={language} />
      </HoverPreview>}
    </aside>
  );
});

// Scrolling changes only the former/current tick. Keep labels, handlers and
// unchanged buttons out of the render path when the reading turn advances.
const QuickContextTick = memo(function QuickContextTick({ messageId, language, index, count, top, summary,
  current, ...trigger }: ReturnType<typeof useHoverPreview>['triggerProps'] & {
  messageId: string; language: AppLanguage; index: number; count: number; top: number; summary: string;
  current: boolean;
}) {
  return <button {...trigger} type="button" data-turn-index={index} data-turn-message-id={messageId}
    style={{ top }} className={`quick-context-tick${current ? ' current' : ''}`}
    aria-label={uiText(language)('quickContextRail.turnPosition', { number: index + 1, count, title: summary })}
    aria-current={current ? 'true' : undefined} />;
});

// The keyed preview is discarded on turn/session changes. Coalesce live
// transcript updates while an idle read is queued, without delaying it again.
function TurnExcerpt({ prompt, replyFor, language }: {
  prompt: ChatMessage; replyFor: (prompt: ChatMessage) => string; language: AppLanguage;
}) {
  const [excerpt, setExcerpt] = useState<{ title: string; reply: string }>();
  const latest = useRef({ prompt, replyFor });
  const pending = useRef<(() => void) | null>(null);
  useLayoutEffect(() => () => { pending.current?.(); pending.current = null; }, []);
  useLayoutEffect(() => {
    latest.current = { prompt, replyFor };
    if (pending.current) return;
    const read = () => {
      pending.current = null;
      const source = latest.current;
      setExcerpt({
        title: compactText(conversationDisplayTitle(source.prompt.content.slice(0, 4000)), 160),
        reply: source.replyFor(source.prompt).split(/\r?\n/).map(line => conversationDisplayTitle(line)
          .replace(/^#{1,6}\s+/, '').replace(/^>\s*/, '').replace(/^[-*]\s+/, '• ')
          .replace(/\*\*|__|`/g, '')).filter(Boolean).join('\n').slice(0, 600),
      });
    };
    if (typeof requestIdleCallback === 'function') {
      const id = requestIdleCallback(read, { timeout: 180 });
      pending.current = () => cancelIdleCallback(id);
    } else {
      const id = window.setTimeout(read, 0);
      pending.current = () => window.clearTimeout(id);
    }
  }, [prompt, replyFor]);
  if (!excerpt) return <div className="turn-hover-skeleton" role="status" aria-label={uiText(language)('common.loading')}>
    <span/><span/><span/><span/>
  </div>;
  return <>
    <div className="hover-preview-title"><strong>{excerpt.title}</strong></div>
    <p className="turn-hover-preview-reply">{excerpt.reply || uiText(language)('quickContextRail.noReplyYet')}</p>
  </>;
}

function compactText(value: string, limit: number) {
  const normalized = value.slice(0, 4000).replace(/\s+/g, ' ').trim();
  return normalized.length > limit ? `${normalized.slice(0, limit)}...` : normalized;
}
