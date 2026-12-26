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
import type { HistoryMark, TurnPreview } from './historyWindow';
import { scrollDebug, scrollDebugEnabled } from './scrollDebug';

type PreviewReader = (id: string, signal: AbortSignal) => Promise<TurnPreview | undefined>;

export const QuickContextRail = memo(function QuickContextRail({
  language,
  messages,
  sessionId = '',
  onBeforeJump,
  marks, onLocate, onPreview,
  maxVisibleTicks = 96,
  traceViewport = false,
}: {
  language: AppLanguage;
  messages: ChatMessage[];
  sessionId?: string;
  onBeforeJump?: (reason: string) => void;
  marks?: HistoryMark[];
  onPreview?: PreviewReader;
  onLocate?: (id: string) => Promise<boolean>;
  maxVisibleTicks?: number;
  traceViewport?: boolean;
}) {
  const body = useMemo(() => indexContextTurns(messages), [messages]);
  const bodySignature = useMemo(() => body.turns.map(message => message.id).join('\0'), [body]);
  // Keep the address map stable during streaming. Page bodies entering/leaving
  // the transcript only change the local source of a hover, never its slot.
  const indexed = useMemo(() => new Map(marks?.map((mark, index) => [mark.id, index])), [marks]);
  const tail = useMemo(() => indexed.size ? body.turns.filter(turn => !indexed.has(turn.id)) : body.turns, [body, indexed]);
  const livePositions = useMemo(() => indexed.size
    ? new Map(tail.map((item, index) => [item.id, indexed.size + index])) : body.positions, [body, indexed, tail]);
  const positionOf = (id: string) => indexed.get(id) ?? livePositions.get(id);
  const turnAt = (index: number) => index < indexed.size ? marks![index] : tail[index - indexed.size];
  const turnCount = indexed.size + tail.length;
  const preview = useHoverPreview(false, { immediateSwitch: true });
  const hoveredIndex = positionOf(preview.anchor?.dataset.turnMessageId ?? '');
  const hovered = hoveredIndex === undefined ? undefined : turnAt(hoveredIndex);
  const localIndex = hovered && body.positions.get(hovered.id);
  const localPrompt = localIndex === undefined ? undefined : body.turns[localIndex];
  useLayoutEffect(() => preview.close, [sessionId, marks, preview.close]);
  useLayoutEffect(() => {
    if (preview.anchor && (!hovered || !preview.anchor.isConnected)) preview.close();
  }, [hovered, preview.anchor, preview.close]);
  const userSignature = useMemo(() => tail.map(message => message.id).join('\0'), [tail]);
  const lastUserMessage = body.turns.at(-1);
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
  const windowAnchorRef = useRef<{ id: string; index: number; offset: number } | null>(null);
  const layoutRef = useRef<{ session: string; current: string; signature: string } | null>(null);
  const currentRailIndex = positionOf(visibleUserMessageId) ?? turnCount - 1;
  const tickWindow = contextTickWindow(turnCount, railCapacity, railOffset, tickStepRef.current);
  const visibleRailTurns = Array.from({ length: tickWindow.end - tickWindow.start }, (_, slot) => turnAt(tickWindow.start + slot));
  const hasRailTurns = turnCount > 0;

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

  useEffect(() => {
    const ticks = ticksRef.current;
    if (!ticks) return;
    let settled = 0;
    const cancel = () => window.clearTimeout(settled);
    const wheel = (event: WheelEvent) => {
      if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.shiftKey ||
        !Number.isFinite(event.deltaY) || !event.deltaY || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
      event.stopPropagation();
      browsingRef.current = true;
      cancel();
      settled = window.setTimeout(() => {
        const target = ticks.querySelector<HTMLElement>('.quick-context-tick:hover');
        if (target && document.visibilityState === 'visible') preview.open(target);
      }, 280);
    };
    ticks.addEventListener('wheel', wheel, { passive: true });
    ticks.addEventListener('pointerleave', cancel);
    ticks.addEventListener('pointerdown', cancel);
    ticks.addEventListener('keydown', cancel);
    return () => {
      cancel();
      ticks.removeEventListener('wheel', wheel);
      ticks.removeEventListener('pointerleave', cancel);
      ticks.removeEventListener('pointerdown', cancel);
      ticks.removeEventListener('keydown', cancel);
    };
  }, [hasRailTurns, sessionId, preview.open]);

  const rememberWindow = () => {
    const ticks = ticksRef.current;
    if (!ticks) return;
    const index = Math.max(0, Math.floor(ticks.scrollTop / tickStepRef.current));
    const turn = turnAt(index);
    if (turn) windowAnchorRef.current = { id: turn.id, index,
      offset: ticks.scrollTop - index * tickStepRef.current };
    setRailOffset(ticks.scrollTop);
  };

  useLayoutEffect(() => {
    const ticks = ticksRef.current;
    if (!ticks || !turnCount) return;
    const previous = layoutRef.current, anchor = windowAnchorRef.current;
    const current = positionOf(visibleUserMessageId) !== undefined ? visibleUserMessageId : '';
    const step = tickStepRef.current;
    // The reading anchor is measured after mount. Place its first window just
    // as for a restored session, keeping earlier turns visible when they fit.
    if (!previous || previous.session !== sessionId || (!previous.current && current && !browsingRef.current)) {
      browsingRef.current = false;
      ticks.scrollTop = Math.max(0, currentRailIndex - railCapacity + 1) * step;
    } else {
      const newIndex = anchor ? positionOf(anchor.id) : undefined;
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
  }, [sessionId, currentRailIndex, visibleUserMessageId, userSignature, marks, railCapacity]);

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
      total: turnCount, capacity: railCapacity, mounted: mounted.length, visible: visible.length,
      firstTurn: visible.length ? Number(visible[0].dataset.turnIndex) + 1 : null,
      lastTurn: visible.length ? Number(visible[visible.length - 1].dataset.turnIndex) + 1 : null,
      scrollTop: track.scrollTop, maxScrollTop: track.scrollHeight - track.clientHeight, viewportHeight: track.clientHeight,
    };
    if (traceViewport && !scrollDebugEnabled()) console.debug('[cardbush:quick-context-viewport]', sample);
    else scrollDebug('quick-context-viewport', sample);
  }, [traceViewport, sessionId, turnCount, railCapacity, railOffset, tickWindow.start, tickWindow.end]);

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
    setVisibleUserMessageId(''); pendingJump.current = null; focusRequestRef.current = null;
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

  if (!hasRailTurns) return null;

  return (
    <aside
      ref={railRef}
      className="quick-context-rail"
      aria-label={uiText(language)('quickContextRail.quickContext')}
    >
      <div ref={railHandleRef} className="quick-context-handle"
        style={{ '--context-visible-count': Math.min(turnCount, railCapacity) } as CSSProperties}>
        <div
          ref={ticksRef}
          className="quick-context-ticks"
          data-more-above={railOffset > 0}
          data-more-below={railOffset < (turnCount - railCapacity) * tickStepRef.current}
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
              focusTurn(event.key === 'Home' ? 0 : event.key === 'End' ? turnCount - 1
                : Math.max(0, Math.min(turnCount - 1, index + offset!)));
            }
          }}
        >
          <div className="quick-context-items" style={{ height: turnCount * tickStepRef.current }}>
          {visibleRailTurns.map((message, slot) => {
            const index = tickWindow.start + slot, isCurrentTurn = index === currentRailIndex;
            return (
              <QuickContextTick
                key={message.id}
                {...preview.triggerProps}
                aria-describedby={hovered === message ? preview.id : undefined}
                messageId={message.id} language={language} index={index} count={turnCount}
                top={index * tickStepRef.current}
                current={isCurrentTurn}
              />
            );
          })}
          </div>
        </div>
      </div>
      {hovered && <HoverPreview preview={preview} className="turn-hover-preview" boundarySelector=".chat-body">
        <TurnExcerpt key={JSON.stringify([sessionId, hovered.id])}
          messageId={hovered.id} prompt={localPrompt} replyFor={body.replyFor} onPreview={onPreview} language={language} />
      </HoverPreview>}
    </aside>
  );
});

// Scrolling changes only the former/current tick. Keep labels, handlers and
// unchanged buttons out of the render path when the reading turn advances.
const QuickContextTick = memo(function QuickContextTick({ messageId, language, index, count, top,
  current, ...trigger }: ReturnType<typeof useHoverPreview>['triggerProps'] & {
  messageId: string; language: AppLanguage; index: number; count: number; top: number;
  current: boolean;
}) {
  return <button {...trigger} type="button" data-turn-index={index} data-turn-message-id={messageId}
    style={{ top }} className={`quick-context-tick${current ? ' current' : ''}`}
    aria-label={uiText(language)('quickContextRail.turnPosition', { number: index + 1, count })}
    aria-current={current ? 'true' : undefined} />;
});

// The keyed preview is discarded on turn/session changes. Coalesce live
// transcript updates while an idle read is queued, without delaying it again.
function TurnExcerpt({ messageId, prompt, replyFor, language, onPreview }: {
  messageId: string; prompt?: ChatMessage; replyFor: (prompt: ChatMessage) => string;
  language: AppLanguage; onPreview?: PreviewReader;
}) {
  const [remote, setRemote] = useState<TurnPreview | null>();
  const archived = !prompt;
  useEffect(() => {
    if (!archived || !onPreview) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void onPreview(messageId, controller.signal).catch(() => undefined).then(value => {
        if (!controller.signal.aborted) setRemote(value ?? null);
      });
    }, 65);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [messageId, archived, onPreview]);
  if (archived && (remote === null || !onPreview)) return <p>{uiText(language)('quickContextRail.previewUnavailable')}</p>;
  return <PreviewText prompt={prompt} replyFor={replyFor} remote={remote ?? undefined} language={language} />;
}

function PreviewText({ prompt, replyFor, remote, language }: {
  prompt?: ChatMessage; replyFor: (prompt: ChatMessage) => string; remote?: TurnPreview; language: AppLanguage;
}) {
  const [excerpt, setExcerpt] = useState<{ title: string; reply: string }>();
  const latest = useRef({ prompt, replyFor, remote });
  const pending = useRef<(() => void) | null>(null);
  useLayoutEffect(() => () => { pending.current?.(); pending.current = null; }, []);
  useLayoutEffect(() => {
    latest.current = { prompt, replyFor, remote };
    if (!prompt && !remote) return;
    if (pending.current) return;
    const read = () => {
      pending.current = null;
      const source = latest.current;
      const text = source.prompt ? source.prompt.content : source.remote?.prompt ?? '';
      const reply = source.prompt ? source.replyFor(source.prompt) : source.remote?.reply ?? '';
      setExcerpt({
        title: compactText(conversationDisplayTitle(text.slice(0, 4000)), 160),
        reply: reply.split(/\r?\n/).map(line => conversationDisplayTitle(line)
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
  }, [prompt, replyFor, remote]);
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
