import { uiText } from '../i18n';
import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import type { fetchSessionMessages, SessionMessagesResult } from '../backend/api';
import type { ChatMessage } from '../types';
import { mergeConversationHistoryPage, type ConversationHistoryPage } from '../shared/conversationHistoryPage';
import { HistoryWindow, historyPageSize, type TurnPreview } from '../features/chat/historyWindow';

type Request = 'older' | 'newer' | { messageId: string };

/** Paging is UI state; the Runtime journal and existing read fences still own facts. */
export function useConversationHistoryPages(input: {
  read: typeof fetchSessionMessages; activeId: string; messages: Record<string, ChatMessage[]>;
  setMessages: Dispatch<SetStateAction<Record<string, ChatMessage[]>>>;
  refresh?: (id: string) => Promise<unknown>;
}) {
  const current = useRef(input); current.current = input;
  const pages = useRef(new Map<string, ConversationHistoryPage>());
  const windows = useRef(new Map<string, HistoryWindow>());
  const epochs = useRef(new Map<string, number>());
  const sequence = useRef(0);
  const previousMessages = useRef(input.messages);
  const pending = useRef(new Map<string, AbortController>());
  const prependAnchors = useRef(new Map<string, () => void>());
  const registerPrependAnchor = useCallback((id: string, capture: () => void) => {
    prependAnchors.current.set(id, capture);
    return () => { if (prependAnchors.current.get(id) === capture) prependAnchors.current.delete(id); };
  }, []);
  const invalidated = useRef(new Set<string>());
  const [, setRevision] = useState(0);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const changed = useCallback(() => setRevision(value => value + 1), []);
  const advance = (id: string) => { const next = ++sequence.current; epochs.current.set(id, next); return next; };
  const read = useCallback(async (id: string, options: Parameters<typeof fetchSessionMessages>[1] = {}): Promise<SessionMessagesResult> => {
    const epoch = advance(id), baseline = current.current.messages[id], previous = pages.current.get(id);
    // Reopening the transcript also refreshes its tail. Keep both reads small;
    // merge retains the already loaded turns, and scrolling fetches a full page.
    const result = await current.current.read(id, { ...options, page: options.page ?? { limit: 4 } });
    if (epochs.current.get(id) !== epoch || current.current.messages[id] !== baseline) return result;
    const merged = mergeConversationHistoryPage(baseline ?? [], result, previous);
    if (merged.historyPage) pages.current.set(id, merged.historyPage); else pages.current.delete(id);
    if (!merged.historyPage) windows.current.delete(id);
    else if (!windows.current.has(id) || previous?.historyRevision !== merged.historyPage.historyRevision ||
      previous.firstTurnSequence !== merged.historyPage.firstTurnSequence) {
      windows.current.set(id, new HistoryWindow(merged.historyPage.turnIndex ?? []));
    }
    invalidated.current.delete(id);
    setErrors(value => { if (!value[id]) return value; const next = { ...value }; delete next[id]; return next; });
    changed();
    return merged;
  }, [changed]);
  const readMessages = useCallback(async (id: string, options?: Parameters<typeof fetchSessionMessages>[1]) => (await read(id, options)).messages, [read]);

  const load = useCallback(async (request: Request, beforeApply?: () => void) => {
    const id = current.current.activeId;
    const page = pages.current.get(id), first = current.current.messages[id]?.[0];
    if (!page?.nextCursor || !current.current.messages[id]) return false;
    const view = windows.current.get(id);
    if (!view) return false;
    const index = request === 'newer' ? view.newer
      : request === 'older' ? view.older : view.pageOf(request.messageId, page);
    const cursor = index >= 0 && view.cursor(index, page);
    if (!cursor) return false;
    if (typeof request === 'object' && view.contains(index) && !invalidated.current.has(id)) return true;
    if (pending.current.has(id)) {
      if (typeof request === 'string') return false;
      pending.current.get(id)?.abort();
    }
    const controller = new AbortController(), epoch = advance(id);
    pending.current.set(id, controller); changed();
    setErrors(value => ({ ...value, [id]: '' }));
    try {
      if (invalidated.current.has(id) && current.current.refresh) {
        await current.current.refresh(id); return false;
      }
      const result = await current.current.read(id, { includeSuperseded: true, page: { cursor, limit: historyPageSize }, signal: controller.signal });
      if (controller.signal.aborted || epochs.current.get(id) !== epoch || current.current.activeId !== id ||
        !current.current.messages[id] || current.current.messages[id][0] !== first) return false;
      const info = result.historyPage;
      if (!info || info.historyRevision !== page.historyRevision || result.conversation.id !== id ||
        !Number.isSafeInteger(info.firstTurnSequence) || info.firstTurnSequence < 1 ||
        info.firstTurnSequence >= cursor.beforeTurnSequence ||
        (typeof request === 'object' && !result.messages.some(message => message.id === request.messageId)) ||
        (info.nextCursor && (info.nextCursor.historyRevision !== page.historyRevision ||
          info.nextCursor.beforeTurnSequence !== info.firstTurnSequence))) {
        invalidated.current.add(id);
        throw Error(uiText()('useConversationHistoryPages.session_history_changed_refresh_the_conversation'));
      }
      if (typeof request === 'string') (beforeApply ?? prependAnchors.current.get(id))?.();
      const apply = view.move(index, result.messages, !info.nextCursor);
      current.current.setMessages(value => {
        const messages = value[id];
        if (!messages || messages[0] !== first) return value;
        return { ...value, [id]: apply(messages) };
      });
      return true;
    } catch (error) {
      if (!controller.signal.aborted && epochs.current.get(id) === epoch) {
        if (/session_history_changed|Session history changed/.test(String(error))) invalidated.current.add(id);
        setErrors(value => ({ ...value, [id]: String(error) }));
      }
      return false;
    } finally { if (pending.current.get(id) === controller) pending.current.delete(id); changed(); }
  }, [changed]);

  const cancelPending = useCallback(() => {
    const id = current.current.activeId;
    if (!pending.current.has(id)) return;
    pending.current.get(id)?.abort();
    pending.current.delete(id);
    changed();
  }, [changed]);
  const releaseHistory = useCallback(() => {
    const id = current.current.activeId, view = windows.current.get(id);
    if (!view?.hasBodies) return;
    const drop = view.move(null);
    current.current.setMessages(value => value[id] ? { ...value, [id]: drop(value[id]) } : value);
  }, []);

  useEffect(() => {
    for (const [id, controller] of pending.current) if (id !== input.activeId) controller.abort();
  }, [input.activeId]);
  useEffect(() => {
    for (const id of Object.keys(previousMessages.current)) if (!input.messages[id]) {
      pages.current.delete(id); epochs.current.delete(id); pending.current.get(id)?.abort(); pending.current.delete(id);
      windows.current.delete(id); invalidated.current.delete(id);
    }
    previousMessages.current = input.messages;
  }, [input.messages]);
  useEffect(() => () => { for (const controller of pending.current.values()) controller.abort(); }, []);
  const loadOlder = useCallback((beforeApply?: () => void) => load('older', beforeApply), [load]);
  const loadNewer = useCallback((beforeApply?: () => void) => load('newer', beforeApply), [load]);
  // Hover never owns a transcript read epoch, loading indicator, or body page.
  const previewTurn = useCallback(async (messageId: string, signal: AbortSignal): Promise<TurnPreview | undefined> => {
    const id = current.current.activeId, view = windows.current.get(id), page = pages.current.get(id);
    if (!view || !page || signal.aborted || invalidated.current.has(id)) return;
    const cached = view.preview(messageId);
    if (cached) return cached;
    const mark = view.marks.find(item => item.id === messageId);
    if (!mark) return;
    const cursor = { beforeTurnSequence: mark.turnSequence + 1, historyRevision: page.historyRevision };
    const result = await current.current.read(id, { page: { cursor, limit: 1, previewOnly: true }, signal });
    if (signal.aborted || current.current.activeId !== id || windows.current.get(id) !== view ||
        invalidated.current.has(id) || result.conversation.id !== id || result.historyPage?.historyRevision !== page.historyRevision ||
        result.historyPage.firstTurnSequence !== mark.turnSequence) return;
    const prompt = result.messages.find(item => item.role === 'user' && item.id === messageId && item.turnId === mark.turnId);
    if (!prompt) return;
    const reply = result.messages.slice().reverse().find(item => item.role === 'assistant' && item.turnId === mark.turnId);
    return view.rememberPreview(messageId, prompt.content, reply?.content ?? '');
  }, []);
  const locate = useCallback((messageId: string) => load({ messageId }), [load]);
  const id = input.activeId, page = pages.current.get(id), view = windows.current.get(id);
  return { read, readMessages, loadOlder, registerPrependAnchor, loadNewer, previewTurn, locate, releaseHistory, cancelPending,
    marks: view?.marks, hasBodies: !!view?.hasBodies, display: view?.hasBodies ? view.display : undefined,
    gapBefore: view && view.newer >= 0 ? page?.firstTurnSequence : undefined,
    hasMore: !!(page && (view ? view.cursor(view.older, page) : page.nextCursor)),
    loadingOlder: pending.current.has(id), historyError: errors[id] ?? '', needsRefresh: invalidated.current.has(id) };
}

export type ConversationHistoryControls = Omit<ReturnType<typeof useConversationHistoryPages>, 'read' | 'readMessages'>;
