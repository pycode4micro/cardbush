import { uiText } from './i18n';
import {
  ArrowDown,
  ArrowUp,
  GitFork,
  Lock,
  Minus,
  Square,
  X,
} from 'lucide-react';
import {
  type CSSProperties,
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import {
  closeShadowConversation,
  createShadowConversation,
  fetchSessionMessages,
  streamShadowConversationMessage,
  updateShadowConversationMode,
  type ShadowConversationRecord,
} from './backend/api';
import {
  MessageBubble,
  MessageFileReferenceScope,
  projectRenderableChatMessages,
} from './features/chatMessages';
import {
  normalizeActiveTurnTranscriptForDisplay,
  normalizeChatMessagesForDisplay,
} from './features/chatMessages/transcript/messageProjection';
import { useBatchedTranscript } from './features/chatMessages/useBatchedTranscript';
import { isSendingRow, TranscriptSending } from './features/chatMessages/transcriptSending';
import { InspectorPageVisible } from './features/inspector/inspectorPageVisibility';
import { ShadowCloneIcon } from './components/ShadowCloneIcon';
import { GlobalTooltip } from './components/GlobalTooltip';
import { useScrollBottomPresence } from './hooks/useScrollBottomPresence';
import { ImageGalleryProvider } from './features/chatMessages/ImageGalleryContext';
import {
  themeBackgroundColor,
  themeClassNames,
} from './features/appearance/themeRuntime';
import type { ChatMessage } from './types';

type ShadowMode = 'readonly' | 'fork';
export type ShadowConversationContext = Awaited<
  ReturnType<NonNullable<Window['cardbushDesktop']>['shadowWindowContext']>
>;

type ShadowWindowProps = {
  context?: ShadowConversationContext;
  embedded?: boolean;
  onClose?: () => void;
};

function historyThroughTurn(messages: ChatMessage[], sourceTurnId: string) {
  if (!sourceTurnId) return messages;
  let lastIndex = -1;
  messages.forEach((message, index) => {
    if (message.turnId === sourceTurnId) lastIndex = index;
  });
  return lastIndex >= 0 ? messages.slice(0, lastIndex + 1) : messages;
}

// A frozen live turn has no final assistant segment yet. Group its tool
// history once at capture, independently of Shadow's own mode and stream.
function projectFrozenSource(sourceMessages: ChatMessage[], sourceActiveTurnId?: string) {
  const normalized = normalizeChatMessagesForDisplay(sourceMessages);
  return projectRenderableChatMessages(sourceActiveTurnId
    ? normalizeActiveTurnTranscriptForDisplay(normalized, sourceActiveTurnId)
    : normalized);
}

const ignoreAsync = async () => undefined;
const shadowScrollBottomTolerance = 42;

function shadowTranscriptIsAtBottom(target: HTMLElement) {
  return target.scrollHeight - target.clientHeight - target.scrollTop <=
    shadowScrollBottomTolerance;
}

export const ShadowWindow = memo(function ShadowWindow({
  context: providedContext,
  embedded = false,
  onClose,
}: ShadowWindowProps = {}) {
  const visible = useContext(InspectorPageVisible);
  const [windowContext, setWindowContext] = useState<ShadowConversationContext | null>(null);
  const context = providedContext ?? windowContext;
  const { windowId, sessionId, sourceTurnId, initialMode, projectDir } = context ?? {};
  const [mode, setMode] = useState<ShadowMode>('readonly');
  const [conversation, setConversation] = useState<ShadowConversationRecord | null>(null);
  const [sourceMessages, setSourceMessages] = useState<ChatMessage[]>([]);
  const [sourceActiveTurnId, setSourceActiveTurnId] = useState<string>();
  const [shadowMessages, publishMessages] = useState<ChatMessage[]>([]);
  // The stream belongs to the conversation, not the visible inspector page.
  // Coalesce hidden updates into one snapshot without scheduling React work.
  const latestMessages = useRef(shadowMessages);
  const pageVisible = useRef(visible);
  useLayoutEffect(() => {
    pageVisible.current = visible;
    if (visible) publishMessages(latestMessages.current);
  }, [visible]);
  const updateMessages = useCallback((update: (messages: ChatMessage[]) => ChatMessage[]) => {
    latestMessages.current = update(latestMessages.current);
    if (pageVisible.current) publishMessages(latestMessages.current);
  }, []);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [activeAssistantMessageId, setActiveAssistantMessageId] = useState('');
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const [modeSwitching, setModeSwitching] = useState(false);
  const [initializing, setInitializing] = useState(true);
  const [error, setError] = useState('');
  const [maximized, setMaximized] = useState(false);
  const [closing, setClosing] = useState(false);
  const closingRef = useRef(false);
  const conversationRef = useRef<ShadowConversationRecord | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const busyRef = useRef(false);
  const modeSwitchingRef = useRef(false);
  const initializationGenerationRef = useRef(0);
  const transcriptRef = useRef<HTMLDivElement | null>(null);
  const autoFollowTranscriptRef = useRef(true);
  const visibleShadowMessages = useBatchedTranscript(shadowMessages, conversation?.id ?? '',
    activeAssistantMessageId, busy, initializing || closing || Boolean(error));

  const closeRuntimeConversation = useCallback(async () => {
    const current = conversationRef.current;
    conversationRef.current = null;
    setConversation(null);
    if (current) await closeShadowConversation(current.id).catch(() => undefined);
  }, []);

  const requestClose = useCallback(async () => {
    if (closingRef.current) return;
    closingRef.current = true;
    setClosing(true);
    abortRef.current?.abort();
    abortRef.current = null;
    await closeRuntimeConversation();
    if (embedded) onClose?.();
    else await window.cardbushDesktop?.closeShadowWindow?.();
  }, [closeRuntimeConversation, embedded, onClose]);

  useEffect(() => {
    if (providedContext) return undefined;
    const desktop = window.cardbushDesktop;
    let active = true;
    if (!desktop?.shadowWindowContext) {
      setError('Shadow window bridge is unavailable.');
      setInitializing(false);
      return undefined;
    }
    void desktop.shadowWindowContext().then((payload) => {
      if (!active) return;
      setWindowContext(payload);
      const background = themeBackgroundColor(payload.theme);
      document.documentElement.dataset.startTheme = payload.theme;
      document.documentElement.lang = payload.language;
      document.documentElement.style.backgroundColor = background;
      document.documentElement.style.setProperty('--cardbush-window-bg', background);
      document.documentElement.style.setProperty('--shadow-accent', payload.accentColor);
      for (const [name, value] of Object.entries(payload.themeVariables ?? {})) {
        document.documentElement.style.setProperty(name, value);
      }
      document.body.style.backgroundColor = background;
      document.getElementById('root')?.style.setProperty('background', background);
      void desktop.isShadowWindowMaximized?.().then((value) => {
        if (active) setMaximized(value);
      });
    }).catch((reason) => {
      if (active) {
        setError(reason instanceof Error ? reason.message : String(reason));
        setInitializing(false);
      }
    });
    const offClose = desktop.onShadowCloseRequest?.(() => void requestClose());
    const onResize = () => {
      void desktop.isShadowWindowMaximized?.().then(setMaximized).catch(() => undefined);
    };
    window.addEventListener('resize', onResize);
    return () => {
      active = false;
      offClose?.();
      window.removeEventListener('resize', onResize);
    };
  }, [providedContext, requestClose]);

  const initializeConversation = useCallback(async (payload: Pick<ShadowConversationContext, 'sessionId' | 'sourceTurnId' | 'initialMode'>) => {
    const generation = ++initializationGenerationRef.current;
    const previous = conversationRef.current;
    conversationRef.current = null;
    abortRef.current?.abort();
    abortRef.current = null;
    busyRef.current = false;
    modeSwitchingRef.current = false;
    setModeSwitching(false);
    setConversation(null);
    setSourceMessages([]);
    setSourceActiveTurnId(undefined);
    latestMessages.current = [];
    publishMessages(latestMessages.current);
    setMode(payload.initialMode);
    setDraft('');
    setBusy(false);
    setActiveAssistantMessageId('');
    autoFollowTranscriptRef.current = true;
    setShowScrollBottom(false);
    setInitializing(true);
    setError('');
    try {
      if (previous) await closeShadowConversation(previous.id);
      if (generation !== initializationGenerationRef.current) return;
      const next = await createShadowConversation({
        sessionId: payload.sessionId,
        sourceTurnId: payload.sourceTurnId,
        clientConversationId: crypto.randomUUID(),
        mode: payload.initialMode,
      });
      if (generation !== initializationGenerationRef.current) {
        await closeShadowConversation(next.id).catch(() => undefined);
        return;
      }
      conversationRef.current = next;
      setConversation(next);
      setMode(next.mode);
      setSourceActiveTurnId(next.sourceActiveTurnId);
      if (next.sourceMessages) {
        setSourceMessages(next.sourceMessages);
        return;
      }
      const history = await fetchSessionMessages(payload.sessionId, {
        includeSuperseded: false,
      });
      if (generation !== initializationGenerationRef.current) return;
      setSourceMessages(historyThroughTurn(history.messages, next.sourceTurnId));
    } catch (reason) {
      if (generation === initializationGenerationRef.current) {
        setError(reason instanceof Error ? reason.message : String(reason));
      }
    } finally {
      if (generation === initializationGenerationRef.current) setInitializing(false);
    }
  }, []);

  useEffect(() => {
    if (sessionId !== undefined && sourceTurnId !== undefined && initialMode !== undefined) {
      void initializeConversation({ sessionId, sourceTurnId, initialMode });
    }
    // The frozen source and workspace define identity. Theme, model and other
    // presentation updates must not close the conversation or reset its mode.
  }, [windowId, sessionId, sourceTurnId, initialMode, projectDir, initializeConversation]);

  useEffect(() => () => {
    initializationGenerationRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    busyRef.current = false;
    const current = conversationRef.current;
    conversationRef.current = null;
    if (current) void closeShadowConversation(current.id).catch(() => undefined);
  }, []);

  const syncTranscriptScrollState = useCallback((target: HTMLDivElement) => {
    if (!pageVisible.current) return;
    const atBottom = shadowTranscriptIsAtBottom(target);
    autoFollowTranscriptRef.current = atBottom;
    setShowScrollBottom(
      !atBottom && target.scrollHeight > target.clientHeight + 1,
    );
  }, []);

  const scrollTranscriptToBottom = useCallback(() => {
    const target = transcriptRef.current;
    if (!target || !pageVisible.current) return;
    autoFollowTranscriptRef.current = true;
    setShowScrollBottom(false);
    target.scrollTop = target.scrollHeight;
    window.requestAnimationFrame(() => {
      if (pageVisible.current && transcriptRef.current === target) {
        target.scrollTop = target.scrollHeight;
      }
    });
  }, []);

  useEffect(() => {
    const target = transcriptRef.current;
    if (!visible || !target) return undefined;
    const frame = window.requestAnimationFrame(() => {
      if (!pageVisible.current) return;
      if (autoFollowTranscriptRef.current) {
        target.scrollTop = target.scrollHeight;
      }
      setShowScrollBottom(
        !shadowTranscriptIsAtBottom(target) &&
          target.scrollHeight > target.clientHeight + 1,
      );
    });
    return () => window.cancelAnimationFrame(frame);
  }, [visible, busy, visibleShadowMessages, sourceMessages]);

  useEffect(() => {
    if (!visible) return;
    const target = transcriptRef.current;
    const content = target?.querySelector('.shadow-window-transcript-content');
    if (!target || !(content instanceof HTMLElement)) return undefined;
    const observer = new ResizeObserver(() => {
      if (!pageVisible.current) return;
      if (autoFollowTranscriptRef.current) {
        target.scrollTop = target.scrollHeight;
      }
      setShowScrollBottom(
        !shadowTranscriptIsAtBottom(target) &&
          target.scrollHeight > target.clientHeight + 1,
      );
    });
    observer.observe(target);
    observer.observe(content);
    return () => observer.disconnect();
  }, [visible]);

  const switchMode = useCallback(async (nextMode: ShadowMode) => {
    const current = conversationRef.current;
    if (
      !current || nextMode === current.mode || busyRef.current || initializing ||
      modeSwitchingRef.current
    ) return;
    const previousMode = current.mode;
    modeSwitchingRef.current = true;
    setModeSwitching(true);
    setError('');
    setMode(nextMode);
    try {
      const updated = await updateShadowConversationMode(current.id, nextMode);
      if (conversationRef.current?.id !== current.id) return;
      conversationRef.current = updated;
      setConversation(updated);
      setMode(updated.mode);
    } catch (reason) {
      if (conversationRef.current?.id === current.id) {
        setMode(previousMode);
        setError(reason instanceof Error ? reason.message : String(reason));
      }
    } finally {
      if (conversationRef.current?.id === current.id) {
        modeSwitchingRef.current = false;
        setModeSwitching(false);
      }
    }
  }, [initializing]);

  const send = useCallback(async () => {
    const content = draft.trim();
    const current = conversationRef.current;
    if (
      !context || !current || !content || busyRef.current || initializing ||
      modeSwitchingRef.current
    ) return;
    const userMessage: ChatMessage = {
      id: crypto.randomUUID(),
      role: 'user',
      content,
      conversationId: current.id,
      createdAt: new Date().toISOString(),
    };
    const assistantId = crypto.randomUUID();
    updateMessages((messages) => [
      ...messages,
      userMessage,
      {
        id: assistantId,
        role: 'assistant',
        content: '',
        conversationId: current.id,
        createdAt: new Date().toISOString(),
      },
    ]);
    setDraft('');
    setError('');
    setActiveAssistantMessageId(assistantId);
    autoFollowTranscriptRef.current = true;
    setShowScrollBottom(false);
    busyRef.current = true;
    setBusy(true);
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      await streamShadowConversationMessage({
        conversationId: current.id,
        content,
        clientMessageId: userMessage.id,
        modelConfig: context.modelConfig,
        reasoningLevel: context.reasoningLevel,
        projectDir: current.workspaceDir || context.projectDir,
        signal: controller.signal,
        onDelta: (delta) => {
          if (conversationRef.current?.id !== current.id) return;
          updateMessages((messages) => messages.map((message) =>
            message.id === assistantId
              ? { ...message, content: `${message.content}${delta}` }
              : message
          ));
        },
        onDone: (message) => {
          if (conversationRef.current?.id !== current.id) return;
          updateMessages((messages) => messages.map((entry) =>
            entry.id === assistantId
              ? { ...entry, content: message.content || entry.content, createdAt: message.createdAt }
              : entry
          ));
        },
      });
    } catch (reason) {
      if (!controller.signal.aborted && conversationRef.current?.id === current.id) {
        setError((reason as { code?: string })?.code === 'shadow_runtime_update_required'
          ? uiText(context.language)('shadow.runtimeUpdate')
          : reason instanceof Error ? reason.message : String(reason));
      }
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
        busyRef.current = false;
        setBusy(false);
        setActiveAssistantMessageId((current) => current === assistantId ? '' : current);
      }
    }
  }, [context, draft, initializing, updateMessages]);

  const stop = () => {
    abortRef.current?.abort();
  };
  const language = context?.language ?? 'zh';
  const renderedSourceMessages = useMemo(
    () => projectFrozenSource(sourceMessages, sourceActiveTurnId),
    [sourceMessages, sourceActiveTurnId],
  );
  const renderedShadowMessages = useMemo(
    () => projectRenderableChatMessages(normalizeChatMessagesForDisplay(visibleShadowMessages)),
    [visibleShadowMessages],
  );
  const allMessages = useMemo(
    () => [...renderedSourceMessages, ...renderedShadowMessages],
    [renderedShadowMessages, renderedSourceMessages],
  );
  const scrollBottomVisible = useScrollBottomPresence({
    scrollerRef: transcriptRef, requestedVisible: showScrollBottom,
    scope: conversation?.id ?? '', enabled: visible && !initializing && !closing,
  });

  return (
    <main
      className={`app ${themeClassNames(context?.theme ?? 'dark')} shadow-window-shell shadow-mode-${mode}${embedded ? ' shadow-inspector-shell' : ''}`}
      style={context
        ? {
            ...context.themeVariables,
            '--shadow-accent': context.accentColor,
          } as CSSProperties
        : undefined}
    >
      {!embedded && <GlobalTooltip/>}
      <header className={`shadow-window-titlebar${embedded ? ' shadow-inspector-titlebar' : ''}`}>
        <div className={`shadow-window-title${embedded ? '' : ' window-drag'}`}>
          <ShadowCloneIcon size={15} />
          <strong>{context ? uiText(language)('reference.shadowTitle', { title: context.title }) : uiText(language)('shadowRuntime.shadow')}</strong>
        </div>
        <div className={`shadow-window-mode-switch mode-${mode}`} role="group" aria-label={uiText(language)('shadowWindow.shadow_mode')}>
          <span className="shadow-window-mode-indicator" aria-hidden="true" />
          <button
            type="button"
            className={mode === 'readonly' ? 'active' : ''}
            disabled={busy || initializing || modeSwitching}
            onClick={() => void switchMode('readonly')}
            title={uiText(language)('shadowWindow.analysisOnlyNoChanges')}
          >
            <Lock size={13} />
            {uiText(language)('messageBubble.readOnly')}
          </button>
          <button
            type="button"
            className={mode === 'fork' ? 'active' : ''}
            disabled={busy || initializing || modeSwitching}
            onClick={() => void switchMode('fork')}
            title={uiText(language)('shadowWindow.continueWorkingOnTheAttachedWorkspaceIn')}
          >
            <GitFork size={13} />
            {uiText(language)('shadowWindow.fork')}</button>
        </div>
        {!embedded && (
          <div className="shadow-window-caption-actions">
            <button type="button" onClick={() => window.cardbushDesktop?.minimizeShadowWindow?.()} aria-label={uiText(language)('shadowWindow.minimize')}>
              <Minus size={15} />
            </button>
            <button type="button" onClick={() => void window.cardbushDesktop?.toggleMaximizeShadowWindow?.()} aria-label={uiText(language)('shadowWindow.maximize')}>
              <Square className="shadow-maximize-icon" data-maximized={maximized} />
            </button>
            <button type="button" className="close" onClick={() => void requestClose()} aria-label={uiText(language)('shadowWindow.close')}>
              <X size={15} />
            </button>
          </div>
        )}
      </header>

      <section className="shadow-window-context-bar">
        <span>{mode === 'readonly'
          ? (uiText(language)('shadowWindow.frozenHistoryAnalysisOnly'))
          : (uiText(language)('shadowWindow.frozenHistoryAttachedWorkspaceChangesAllowed'))}</span>
      </section>

      <div className="shadow-window-transcript-frame">
        <div
          className="shadow-window-transcript message-list"
          ref={transcriptRef}
          aria-busy={busy || initializing}
          onScroll={(event) => syncTranscriptScrollState(event.currentTarget)}
        >
          <ImageGalleryProvider sessionId={conversation?.id ?? ''} messages={allMessages}
            workspaceRoot={conversation?.workspaceDir || context?.projectDir} language={language}>
          <MessageFileReferenceScope workspaceRoot={conversation?.workspaceDir || context?.projectDir}>
          <TranscriptSending.Provider value={busy}>
            <div className="shadow-window-transcript-content message-list-content">
              {allMessages.map((message, index) => (
                <div
                  className={`shadow-window-message message-list-item${index === 0 ? ' first' : ''}${index < renderedSourceMessages.length ? ' source' : ' shadow'}${busy && message.id === activeAssistantMessageId ? ' streaming' : ''}`}
                  key={`${message.conversationId ?? 'source'}:${message.id}`}
                >
                  {index === renderedSourceMessages.length && renderedSourceMessages.length > 0 && (
                    <div className="shadow-window-history-divider">
                      <span>{uiText(language)('shadowWindow.shadowConversation')}</span>
                    </div>
                  )}
                  <MessageBubble
                    message={message}
                    frozenProcess={index < renderedSourceMessages.length && message.role === 'assistant' &&
                      !!sourceActiveTurnId && message.turnId === sourceActiveTurnId}
                    language={language}
                    sending={isSendingRow(message, busy, '', activeAssistantMessageId)}
                    activeTurnId=""
                    activeAssistantMessageId={activeAssistantMessageId}
                    selectedModel={context?.modelConfig.modelName ?? ''}
                    onRegenerate={ignoreAsync}
                    onEditUserMessage={ignoreAsync}
                    onRetryMessage={ignoreAsync}
                    onRetryGuidance={ignoreAsync}
                    onRevertChangeReport={ignoreAsync}

                  />
                </div>
              ))}
              {initializing && <div className="shadow-window-loading">{uiText(language)('shadowWindow.freezingConversationHistory')}</div>}
              {error && <div className="shadow-window-error">{error}</div>}
            </div>
          </TranscriptSending.Provider>
          </MessageFileReferenceScope>
          </ImageGalleryProvider>
        </div>
        <button
          className={`scroll-bottom shadow-window-scroll-bottom${busy ? ' loop-running' : ''}${scrollBottomVisible ? '' : ' hidden'}`}
          type="button"
          aria-label={uiText(language)('shadowWindow.scrollToBottom')}
          aria-hidden={!scrollBottomVisible}
          tabIndex={scrollBottomVisible ? 0 : -1}
          onClick={scrollTranscriptToBottom}
        >
          <ArrowDown size={16} strokeWidth={1.8} />
        </button>
      </div>

      <footer className="shadow-window-composer composer-surface">
        <textarea
          value={draft}
          disabled={!conversation || initializing || closing}
          placeholder={mode === 'readonly'
            ? (uiText(language)('shadowWindow.askAboutThisConversationWithoutChangingThe'))
            : (uiText(language)('shadowWindow.continueInTheForkWithWorkspaceChanges'))}
          rows={1}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void send();
            }
          }}
        />
        <div className="shadow-window-composer-footer composer-footer">
          <span>{context?.modelConfig.modelName ?? ''}</span>
          {busy ? (
            <button type="button" className="shadow-window-send send-button stop" onClick={stop} aria-label={uiText(language)('shadowWindow.stop')}>
              <Square fill="currentColor" />
            </button>
          ) : (
            <button type="button" className="shadow-window-send send-button" disabled={!draft.trim() || !conversation || initializing || modeSwitching} onClick={() => void send()} aria-label={uiText(language)('shadowWindow.send')}>
              <ArrowUp />
            </button>
          )}
        </div>
      </footer>
    </main>
  );
});
