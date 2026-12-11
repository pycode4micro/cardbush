import { createPortal } from 'react-dom';
import { FloatingAssistantCapsule } from './FloatingAssistantCapsule';
import { useFloatingAssistant } from './useFloatingAssistant';
import { AssistantEventsDialog } from './events/AssistantEventsDialog';
import { uiText } from '../../i18n';
import { readUserPrompt, type UserPromptInput } from '@cardbush/bush-protocol';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from 'react';
import { PERSONAL_ASSISTANT_SESSION, isAssistantPageMessage, type ConversationEntry, type AssistantReaction } from '@cardbush/bush-protocol';
import type { ChatStreamRequest } from '../../backend/api';
import { assistantVoiceMessages, journalMessages, type ConversationJournalSnapshot } from '../../backend/conversationJournal';
import { assistantBackend } from './assistantBackend';
import { assistantErrorText } from './assistantError';
import { VoiceConversation, applicationVoiceSession } from '../voice/VoiceConversation';
import type { VoiceTarget } from '../voice/voiceSession';
import { MarkdownContent, MessageFileAttachmentStrip, MessageFileReferenceScope, MessageImageStrip, preloadMessageMarkdown, UserMessageContent } from '../chatMessages/MessageBubble';
import { UserMessageDisclosure, UserTextBubble } from '../chatMessages/UserMessageDisclosure';
import { LiveReply } from '../chatMessages/richBlockReveal';
import { conversationWorkspaceRoot } from '../conversationWorkspace';
import { FileMemoScope } from '../chatMessages/FileMemoScope';
import { AssistantComposer, type AssistantComposerControls } from './AssistantComposer';
import { AssistantCharacter } from './AssistantCharacter';
import { setAssistantActivity, useAssistantEventExecution, useAssistantTool } from './assistantActivity';
import { readAssistantProfile, saveAssistantProfile, useAssistantProfile } from './assistantProfile';
import { TopBar } from '../../components/TopBar';
import { ScrollBottomButton } from '../chat/ScrollBottomButton';
import { ConversationConnectionNotice, RuntimeStatusBanner } from '../chat/ChatStatusViews';
import { ConversationWorkSummary } from '../chat/ConversationWorkSummary';
import { useConversationWorkSummary } from '../chat/useConversationWorkSummary';
import { useAssistantViewport } from './useAssistantViewport';
import { ComposerPortalContext } from '../composer/ComposerPortalContext';
import { QuickInputStatus } from '../composer/QuickInputStatus';
import type { BrowserPromptReference } from '../../shared/promptReferences';
import '../chat/conversationComposerLayout.css';
import './assistant.css';
import { useLoopSubagentTasks } from '../subagents/useLoopSubagentTasks';
import { childConversationSummaries, isQueuedSubagentTask } from '../subagents/subagentTaskPresentation';
import { usePublishRegionConversation } from '../inspector/RegionConversationContext';
import { localInspectorWorkspace } from '../inspector/inspectorSessions';
import { assistantInputEntry, assistantTimeLabel, assistantTimeSeparators } from './assistantTimeline';
import { AssistantPermissionCard } from './AssistantPermissionCard';
import { AssistantMessageMenu, AssistantQuote, assistantQuoteText, reactionName, type AssistantMessageMenuTarget } from './AssistantMessageActions';
import { copyText } from '../messageFeedback';

const sessionId = PERSONAL_ASSISTANT_SESSION;
type SubmittedMessage = { entry: ConversationEntry; prompt: UserPromptInput; state: 'preparing' | 'sending' | 'accepted' | 'failed' };
export function AssistantView({ active, language, floating, prepare, observeActivity, ownsConfiguration = true, composerControls,
  workSummaryAvailable = true, transcriptFooter, headerActionsTarget, inspectorOpen = false, onToggleInspector, noticeTarget, onNoticeLocated, transcriptVisible = active,
  browserTabs = [], composerPortalTarget = null, windowMaximized = false, subagentObservabilityAvailable = false }: {
  active: boolean; language: string; observeActivity?: boolean; floating?: { retainDraft?(value: boolean): void };
  prepare(): Promise<ChatStreamRequest>; ownsConfiguration?: boolean;
  composerControls?: AssistantComposerControls;
  noticeTarget?: { id: string }; onNoticeLocated?(): void; transcriptVisible?: boolean;
  transcriptFooter?: ReactNode;
  headerActionsTarget?: HTMLElement | null;
  workSummaryAvailable?: boolean;
  inspectorOpen?: boolean; onToggleInspector?(): void; browserTabs?: BrowserPromptReference[];
  composerPortalTarget?: HTMLElement | null; windowMaximized?: boolean; subagentObservabilityAvailable?: boolean;
}) {
  const profile = useAssistantProfile();
  useEffect(() => { if (active) preloadMessageMarkdown(); }, [active]);
  const hasOpened = useRef(active);
  useEffect(() => { if (active) hasOpened.current = true; }, [active]);
  const [entries, setEntries] = useState<ConversationEntry[]>([]), [ready, setReady] = useState(false);
  const [workingTasks, setWorkingTasks] = useState(0);
  const [submitted, setSubmitted] = useState<SubmittedMessage[]>([]);
  const [pendingInputs, setPendingInputs] = useState<NonNullable<ConversationJournalSnapshot['pendingInputs']>>([]);
  const [messageMenu, setMessageMenu] = useState<AssistantMessageMenuTarget>();
  const closeMessageMenu = useCallback(() => setMessageMenu(undefined), []);
  const [quote, setQuote] = useState<ConversationEntry['replyTo']>();
  const quoteRef = useRef(quote); quoteRef.current = quote;
  const quoteRevision = useRef(0);
  const [reactions, setReactions] = useState<Record<string, AssistantReaction>>({});
  const [reacting, setReacting] = useState(false), reactionPending = useRef(false);
  const [highlighted, setHighlighted] = useState<{ id: string; quick: boolean; revision: number }>();
  const locatorRef = useCallback((element: HTMLSpanElement | null) => {
    if (!element) return;
    const clear = () => setHighlighted(current => current === highlighted ? undefined : current);
    const animation = element.getAnimations()[0];
    if (animation) void animation.finished.then(clear, clear);
    else clear();
  }, [highlighted]);
  useEffect(() => { if (!active) closeMessageMenu(); }, [active, closeMessageMenu]);
  useEffect(() => {
    setHighlighted(current => !active || (current?.quick && !composerPortalTarget) ? undefined : current);
  }, [active, composerPortalTarget]);
  const submittedRef = useRef(submitted); submittedRef.current = submitted;
  const sendingRequest = useRef<string | undefined>(undefined);
  const queuedMessages = useMemo(() => {
    const pendingIds = new Set(pendingInputs.map(item => item.id));
    return [
      ...pendingInputs.filter(item => item.delivery === 'queue'),
      ...submitted.filter(({ entry, state }) => entry.delivery === 'queue' && state !== 'failed' && !pendingIds.has(entry.id))
        .map(({ entry }) => ({ id: entry.id, text: entry.content, createdAt: entry.createdAt })),
    ].map(item => ({ ...item, readOnly: true, waitFor: 'turn' as const }));
  }, [pendingInputs, submitted]);
  const pageEntries = useMemo(() => {
    const queuedIds = new Set(queuedMessages.map(item => item.id));
    return [...entries.filter(entry => isAssistantPageMessage(entry) && !queuedIds.has(entry.id)), ...submitted
      .filter(item => !queuedIds.has(item.entry.id) && !entries.some(entry => entry.id === item.entry.id)).map(item => item.entry)];
  }, [entries, submitted, queuedMessages]);
  const allTasks = useLoopSubagentTasks(sessionId, active && !floating && ready, active && !floating, workingTasks);
  // Reset removes the journal; do not resurrect old tasks in a fresh conversation.
  const firstEntryAt = entries[0]?.createdAt;
  const currentTasks = useMemo(() => allTasks.filter(task => task.taskId && firstEntryAt &&
    (task.createdAt || task.startedAt || '') >= firstEntryAt), [allTasks, firstEntryAt]);
  const taskSummaries = useMemo(() => childConversationSummaries(currentTasks), [currentTasks]);
  const activeTasks = taskSummaries.filter(task => !task.terminal);
  const activeTool = useAssistantTool();
  const lastEntry = pageEntries.at(-1);
  const lastRequest = lastEntry?.role === 'user' ? lastEntry : undefined;
  const waitingForChild = activeTasks.some(task => task.origin !== 'team' && (activeTool === 'await' ||
    (lastRequest?.originTurnId && task.parentTurnId === lastRequest.originTurnId) ||
    (Array.isArray(task.raw?.originMessageIds) && task.raw.originMessageIds.includes(lastRequest?.id))));
  // The Runtime journal cursor orders published messages. Timestamps label them.
  const timeline = useMemo(() => pageEntries.map(entry => ({ key: entry.id, at: entry.createdAt, entry })), [pageEntries]);
  const lastPageEntry = timeline.at(-1)?.key;
  const pageMessages = useMemo(() => journalMessages(pageEntries, sessionId), [pageEntries]);
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [draft, setDraft] = useState('');
  const draftRef = useRef(draft); draftRef.current = draft;
  const [runtimeError, setRuntimeError] = useState('');
  const [canRetry, setCanRetry] = useState(false);
  const [reportIssues, setReportIssues] = useState<NonNullable<ConversationJournalSnapshot['reportIssues']>>([]);
  const [submission, setSubmission] = useState<'send' | 'retry'>();
  const submitting = submission !== undefined;
  const [userMessagePrediction, setUserMessagePrediction] = useState<ConversationJournalSnapshot['userMessagePrediction']>();
  const [eventNeedsResponse, setEventNeedsResponse] = useState(false);
  const [management, setManagement] = useState<ConversationJournalSnapshot['management']>();
  const overallPlan = management?.plan?.plan;
  const taskPlan = useMemo(() => overallPlan && { ...overallPlan, planId: overallPlan.plan_id, sessionId: overallPlan.session_id }, [overallPlan]);
  // Keep the indicator with its submitted bubble until the journal takes over.
  const pendingReply = submission === 'retry' || submitted.some(item => item.state !== 'failed');
  const replying = (busy || pendingReply) && !error && !runtimeError;
  const [retry, setRetry] = useState<ConversationJournalSnapshot['retry']>(null);
  const prepareRef = useRef(prepare); prepareRef.current = prepare;
  useEffect(() => {
    let cancelled = false;
    if (!ownsConfiguration) return;
    void prepareRef.current().then(config => {
      if (!cancelled) return window.cardbushDesktop?.embodied?.command({ action: 'assistant.save', input: {
        profile, language, modelId: config.modelConfig?.id || config.model,
        permissionMode: config.permissionMode || 'ask_for_approval',
        subagentPermissionRouting: config.subagentPermissionRouting, planEnabled: config.referencePlanMode !== 'off',
        disabledTools: config.disabledTools || [], disabledSkills: config.disabledSkills || [],
      } });
    }).catch(() => { /* Model/configuration startup can complete after this render. */ });
    return () => { cancelled = true; };
  }, [ownsConfiguration, profile, language, composerControls ? undefined : prepare, composerControls?.selectedModel, composerControls?.availableModels, composerControls?.permissionMode, composerControls?.subagentPermissionRouting, composerControls?.referencePlanMode, composerControls?.disabledSkillNames]);
  const entriesRef = useRef(entries); entriesRef.current = entries;
  const busyRef = useRef(busy); busyRef.current = busy;
  const cursor = useRef(0);
  const generation = useRef<number | undefined>(undefined);
  const refreshing = useRef<Promise<void> | undefined>(undefined);
  const capsule = useFloatingAssistant(Boolean(floating), transcriptVisible, entries, generation.current);
  const [capsuleFiles, setCapsuleFiles] = useState<string[]>([]);
  const retainDraft = floating?.retainDraft;
  useEffect(() => {
    retainDraft?.(Boolean(draft || capsuleFiles.length || submitting));
  }, [retainDraft, draft, capsuleFiles.length, submitting]);
  const chatBody = useRef<HTMLDivElement>(null), activeRef = useRef(active); activeRef.current = active;
  const scroller = useRef<HTMLDivElement>(null), composerDock = useRef<HTMLDivElement>(null);
  const viewport = useAssistantViewport({ active: active && !floating, bodyRef: chatBody, dockRef: composerDock, scrollerRef: scroller, revision: lastPageEntry, portaled: Boolean(composerPortalTarget) });
  const activeEvent = useAssistantEventExecution();
  const summaryAvailable = active && Boolean(composerControls) && workSummaryAvailable &&
    (timeline.length > 0 || taskSummaries.length > 0 || Boolean(activeEvent));
  const summary = useConversationWorkSummary(chatBody, sessionId, inspectorOpen, summaryAvailable);
  const historyLoaded = useRef(false), animationTimers = useRef<ReturnType<typeof setTimeout>[]>([]);
  const [arriving, setArriving] = useState<Set<string>>(() => new Set());
  const animateEntries = useCallback((ids: string[]) => {
    if (!ids.length) return;
    setArriving(current => new Set([...current, ...ids]));
    const timer = setTimeout(() => { setArriving(current => new Set([...current].filter(id => !ids.includes(id)))); animationTimers.current = animationTimers.current.filter(item => item !== timer); }, 420);
    animationTimers.current.push(timer);
  }, []);
  useEffect(() => () => animationTimers.current.forEach(clearTimeout), []);
  useEffect(() => { if (!active) setArriving(new Set()); }, [active]);
  const voice = applicationVoiceSession();
  const callHere = useSyncExternalStore(voice.subscribe, () => voice.snapshot().mode === 'call' && Boolean(voice.snapshot().assistant));
  useEffect(() => {
    if (capsule.surface === 'voice' && !callHere) void window.cardbushDesktop?.assistantSurface?.('capsule');
  }, [capsule.surface, callHere]);
  const voiceInUse = useSyncExternalStore(voice.subscribe, () => voice.snapshot().mode !== 'idle');
  const [workspaceRoot, setWorkspaceRoot] = useState('');
  const initialize = useRef<Promise<void> | undefined>(undefined);
  const ensure = useCallback(() => initialize.current ??= assistantBackend.ensure(profile.name)
    .then(async conversation => {
      // A session created by the voice host can predate desktop workspace metadata.
      const root = conversationWorkspaceRoot(conversation) || await window.cardbushDesktop?.ensureTaskWorkspace?.(conversation.id);
      setWorkspaceRoot(root ?? '');
    })
    .catch(error => { initialize.current = undefined; throw error; }), [profile.name]);
  const refresh = useCallback(() => {
    if (refreshing.current) return refreshing.current;
    refreshing.current = (async () => {
      let result = await assistantBackend.read(cursor.current, language);
      const reset = result.cursor < cursor.current || result.generation !== generation.current;
      if (reset) result = await assistantBackend.read(0, language);
      generation.current = result.generation;
      setPendingInputs(result.pendingInputs ?? []);
      if (!reactionPending.current) setReactions(current => JSON.stringify(current) === JSON.stringify(result.reactions ?? {}) ? current : result.reactions ?? {});
      if (reset && historyLoaded.current) { quoteRevision.current++; quoteRef.current = undefined; setQuote(undefined); setReactions(result.reactions ?? {}); setHighlighted(undefined); closeMessageMenu(); }
      if (historyLoaded.current && !reset && activeRef.current && result.entries.length) {
        const ids = result.entries.filter(entry => entry.delivery !== 'insert' && isAssistantPageMessage(entry)
          && !submittedRef.current.some(item => item.entry.id === entry.id)).map(entry => entry.id);
        animateEntries(ids);
      }
      historyLoaded.current = true;
      cursor.current = result.cursor;
      if (reset) setEntries(result.entries);
      else if (result.entries.length) setEntries(current => [...current, ...result.entries.filter(entry => !current.some(old => old.id === entry.id))]);
      if (result.entries.length) setSubmitted(current => current.filter(item => !result.entries.some(entry => entry.id === item.entry.id)));
      setEventNeedsResponse(result.eventNeedsResponse === true);
      setBusy(result.busy);
      setWorkingTasks(result.workingTasks ?? 0);
      setAssistantActivity(result.activity ?? (result.busy ? 'thinking' : result.workingTasks ? 'working' : 'idle'), result.expression, result.toolName, result.activeEvent);
      setRuntimeError(result.error); setRetry(result.retry);
      setUserMessagePrediction(current => JSON.stringify(current) === JSON.stringify(result.userMessagePrediction) ? current : result.userMessagePrediction);
      setManagement(current => JSON.stringify(current) === JSON.stringify(result.management) ? current : result.management);
      setCanRetry(result.canRetry === true);
      setReportIssues(current => JSON.stringify(current) === JSON.stringify(result.reportIssues ?? []) ? current : result.reportIssues ?? []);
    })().finally(() => { refreshing.current = undefined; });
    return refreshing.current;
  }, [animateEntries, closeMessageMenu, language]);
  useEffect(() => {
    if (!ready || capsule.surface !== 'replies') return;
    let closed = false;
    const syncOnOpen = async () => {
      // A poll started before the click may have captured an older journal cursor.
      await refreshing.current?.catch(() => {});
      if (!closed) await refresh();
    };
    void syncOnOpen().catch(reason => { if (!closed) setError(String(reason)); });
    return () => { closed = true; };
  }, [ready, capsule.surface, refresh]);
  useEffect(() => {
    const reset = () => { sendingRequest.current = undefined; setSubmission(undefined); setSubmitted([]); setManagement(undefined); setCapsuleFiles([]); setDraft(''); setQuote(undefined); setReactions({}); closeMessageMenu(); setError(''); setRuntimeError(''); setRetry(null); setArriving(new Set()); void refresh().then(() => refresh()).catch(error => setError(String(error))); };
    window.addEventListener('cardbush:assistant-reset', reset);
    return () => window.removeEventListener('cardbush:assistant-reset', reset);
  }, [refresh, closeMessageMenu]);
  useEffect(() => {
    if (!active && !callHere && observeActivity !== undefined) {
      if (!observeActivity) { setAssistantActivity('idle'); return; }
      let disposed = false, pending = false;
      const observe = async () => {
        if (pending || document.hidden) return;
        pending = true;
        try {
          const state = await assistantBackend.activity();
          if (!disposed) setAssistantActivity(state.activity, state.expression, state.toolName, state.activeEvent);
        } catch { if (!disposed) setAssistantActivity('idle'); }
        finally { pending = false; }
      };
      void observe();
      const timer = setInterval(observe, 1500);
      document.addEventListener('visibilitychange', observe);
      return () => { disposed = true; clearInterval(timer); document.removeEventListener('visibilitychange', observe); };
    }
    if (!active && !ready) return;
    let disposed = false, pending = false;
    const tick = async () => {
      if (pending) return; pending = true;
      try { await ensure(); if (!disposed) { setReady(true); await refresh(); } }
      catch (error) { if (!disposed) { initialize.current = undefined; setError(error instanceof Error ? error.message : String(error)); } }
      finally { pending = false; }
    };
    void tick(); const timer = setInterval(() => void tick(), 1000);
    return () => { disposed = true; clearInterval(timer); };
  }, [active, ready, callHere, observeActivity, ensure, refresh]);
  const submit = useCallback(async (text: UserPromptInput, spoken = false, identity?: ConversationEntry, contextVersion = assistantBackend.contextVersion()) => {
    await ensure();
    const config = await prepareRef.current();
    await assistantBackend.send(text, config, spoken, contextVersion, identity, () => {
      if (identity) setSubmitted(current => current.map(item => item.entry.id === identity.id && item.state === 'preparing'
        ? { ...item, state: 'sending' } : item));
    });
    // Admission succeeded; a later journal read failure is not a send failure.
    void refresh().catch(() => {}); return true;
  }, [ensure, refresh]);
  const agent = useMemo(() => assistantBackend.voice(async () => { await ensure(); return { ...await prepareRef.current(), sessionId }; }), [ensure]);
  // Typed messages and recording transcripts share positioning, acceptance and errors.
  const send = async (text: UserPromptInput, failed?: SubmittedMessage, delivery: 'insert' | 'queue' = 'insert') => {
    if (!readUserPrompt(text).text.trim() || sendingRequest.current || submitting) return false;
    const request = crypto.randomUUID(), contextVersion = assistantBackend.contextVersion();
    const quoteVersion = quoteRevision.current;
    const replyTo = failed ? failed.entry.replyTo : quoteRef.current;
    if (!failed) { setQuote(undefined); quoteRef.current = undefined; }
    sendingRequest.current = request;
    viewport.prepareSend();
    setSubmission('send'); setError(''); setRuntimeError('');
    let entry: ConversationEntry | undefined;
    try {
      const prior = failed?.entry ? failed : submittedRef.current.find(item => item.state === 'failed' && JSON.stringify(item.prompt) === JSON.stringify(text) && JSON.stringify(item.entry.replyTo) === JSON.stringify(replyTo));
      entry = prior?.entry ?? { ...await assistantInputEntry(text), ...(replyTo ? { replyTo } : {}),
        ...(busyRef.current ? { delivery } : {}) };
      if (contextVersion !== assistantBackend.contextVersion()) return true;
      const message: SubmittedMessage = { entry, prompt: text, state: 'preparing' };
      setSubmitted(current => [...current.filter(item => item.entry.id !== entry!.id), message]);
      if (entry.delivery !== 'insert') animateEntries([entry.id]);
      await submit(text, false, entry, contextVersion);
      setSubmitted(current => current.map(item => item.entry.id === entry!.id ? { ...item, state: 'accepted' } : item));
      return true;
    } catch (error) {
      // Reset explicitly discards the pending input, including its draft snapshot.
      if (contextVersion !== assistantBackend.contextVersion()) return true;
      const received = entry && (entriesRef.current.some(item => item.id === entry!.id) ||
        await assistantBackend.read().then(result => result.entries.some(item => item.id === entry!.id)).catch(() => false));
      if (contextVersion !== assistantBackend.contextVersion()) return true;
      if (received) {
        setSubmitted(current => current.map(item => item.entry.id === entry!.id ? { ...item, state: 'accepted' } : item));
        void refresh().catch(() => {}); return true;
      }
      setSubmitted(current => current.map(item => item.entry.id === entry?.id ? { ...item, state: 'failed' } : item));
      if (!failed && !quoteRef.current && !draftRef.current && quoteVersion === quoteRevision.current) setQuote(replyTo);
      setError(error instanceof Error ? error.message : String(error)); return false;
    } finally {
      if (sendingRequest.current === request) { sendingRequest.current = undefined; setSubmission(undefined); }
    }
  };
  const focusComposer = () => (composerPortalTarget ?? composerDock.current)?.querySelector<HTMLElement>('.composer-surface textarea,.composer-prompt-editor[contenteditable=true]')?.focus();
  const { scrollToMessage } = viewport;
  const jumpToMessage = useCallback((id: string, moveFocus = false) => {
    const quickTranscript = composerPortalTarget?.querySelector('.quick-input-transcript:not([hidden])');
    const row = [...(quickTranscript?.querySelectorAll<HTMLElement>('[data-message-id]') ?? [])].find(node => node.dataset.messageId === id)
      ?? [...(scroller.current?.querySelectorAll<HTMLElement>('[data-message-id]') ?? [])].find(node => node.dataset.messageId === id);
    if (!row) return false;
    scrollToMessage(row);
    if (moveFocus) row.querySelector<HTMLElement>('article')?.focus({ preventScroll: true });
    setHighlighted(current => ({ id, quick: quickTranscript?.contains(row) === true, revision: (current?.revision ?? 0) + 1 }));
    return true;
  }, [composerPortalTarget, scrollToMessage]);
  useEffect(() => {
    if (noticeTarget && jumpToMessage(noticeTarget.id)) onNoticeLocated?.();
  }, [noticeTarget, pageEntries, jumpToMessage, onNoticeLocated]);
  const reactToMessage = async (id: string, reaction: AssistantReaction | null) => {
    if (reactionPending.current) return;
    const version = assistantBackend.contextVersion(), contextGeneration = generation.current;
    reactionPending.current = true; setReacting(true); closeMessageMenu();
    try {
      const result = await assistantBackend.react(id, reaction);
      if (version === assistantBackend.contextVersion() && contextGeneration === generation.current) setReactions(result.reactions);
    } catch {
      if (version === assistantBackend.contextVersion()) setError(uiText(language)('assistantMessage.reactionFailed'));
    } finally { reactionPending.current = false; setReacting(false); }
  };
  usePublishRegionConversation({ scope: localInspectorWorkspace('personal-assistant'), busy, error: error || runtimeError, messages: pageMessages, fill: setDraft, send }, active && !floating);
  const retryReply = async (reportId?: string) => {
    if (!reportId) { viewport.prepareSend(); setError(''); setRuntimeError(''); }
    setSubmission('retry');
    try { await assistantBackend.retry(await prepareRef.current(), reportId); await refresh(); }
    catch (failure) {
      if (reportId) throw failure;
      setError(failure instanceof Error ? failure.message : String(failure));
    }
    finally { setSubmission(undefined); }
  };
  const voiceMessages = useMemo(() => assistantVoiceMessages(entries, sessionId), [entries]);
  const voiceMessagesRef = useRef(voiceMessages);
  voiceMessagesRef.current = voiceMessages;
  const target: VoiceTarget = { agent, environment: 'local', sessionId, contextGeneration: generation.current, ...voiceMessages, sending: busy, language,
    assistant: { name: profile.name, persona: profile.persona }, audioPreferences: readAssistantProfile,
    onMicrophoneMuteChange: microphoneMuted => saveAssistantProfile({ ...readAssistantProfile(), microphoneMuted }),
    send: text => voice.snapshot().mode === 'call' ? submit(text, true) : send(text) };
  target.refresh = () => ({ ...target, contextGeneration: generation.current, ...voiceMessagesRef.current, sending: busyRef.current });
  const [eventDialog, setEventDialog] = useState<{ eventId?: string }>();
  const renderTimelineMessage = (entry: ConversationEntry, quick: boolean) => {
    const pending = submitted.find(item => item.entry.id === entry.id);
    const openMenu = (trigger: HTMLElement, x: number, y: number) => {
      const selection = window.getSelection();
      const selected = selection && trigger.contains(selection.anchorNode) && trigger.contains(selection.focusNode) ? selection.toString().trim() : '';
      setMessageMenu({ entry, trigger, x, y, selection: selected, disabled: Boolean(pending && pending.state !== 'accepted') });
    };
    const reaction = Object.hasOwn(reactions, entry.id) ? reactions[entry.id] : undefined;
    const locator = highlighted?.id === entry.id && highlighted.quick === quick ? highlighted : undefined;
    return <div className="message-list-item assistant-message-row" data-message-role={entry.role} data-message-id={entry.id} key={entry.id}><article tabIndex={0}
      aria-label={uiText(language)('assistantMessage.messageFrom', { name: entry.role === 'user' ? uiText(language)('assistantMessage.you') : profile.name })}
      onContextMenu={event => {
        if (event.defaultPrevented || (event.target as HTMLElement).closest('a,button,input,textarea,video,audio,[contenteditable=true]')) return;
        event.preventDefault(); event.stopPropagation(); openMenu(event.currentTarget, event.clientX, event.clientY);
      }} onKeyDown={event => {
        if (event.target !== event.currentTarget || (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10'))) return;
        event.preventDefault(); const rect = event.currentTarget.getBoundingClientRect(); openMenu(event.currentTarget, rect.left, rect.bottom);
      }} className={`assistant-message assistant-message-${entry.role}${arriving.has(entry.id) ? ' assistant-message-arriving' : ''}`}>
    {entry.replyTo && <AssistantQuote source={pageEntries.find(item => item.id === entry.replyTo!.messageId)} excerpt={entry.replyTo.excerpt} paraphrase={entry.replyTo.paraphrase}
      language={language} assistantName={profile.name} onJump={moveFocus => jumpToMessage(entry.replyTo!.messageId, moveFocus)}/>}
    {entry.role === 'user' && Boolean(entry.attachments?.length) && <section className="user-message-attachments" aria-label={uiText(language)('image.scope.attachments')}>
      <MessageImageStrip thumbnails images={(entry.attachments ?? []).flatMap(file =>
        file.type === 'image' && file.path ? [{ id: file.id, name: file.name, path: file.path }] : [])} language={language}/>
      <MessageFileAttachmentStrip attachments={(entry.attachments ?? []).filter(file => file.type !== 'image')} language={language}/>
    </section>}
    {entry.content && (entry.role === 'assistant'
      ? <div className="assistant-text-bubble"><LiveReply live={arriving.has(entry.id)}><FileMemoScope sessionId={sessionId}><MarkdownContent content={entry.content} language={language} sourceFootnotes/></FileMemoScope></LiveReply></div>
      : <UserTextBubble className="assistant-text-bubble"><UserMessageDisclosure language={language}><UserMessageContent content={entry.content} language={language}/></UserMessageDisclosure></UserTextBubble>)}
    {reaction && <button type="button" className="assistant-message-reaction" disabled={reacting}
      title={uiText(language)('assistantMessage.removeReaction', { reaction: reactionName(language, reaction) })}
      aria-label={uiText(language)('assistantMessage.removeReaction', { reaction: reactionName(language, reaction) })}
      onClick={() => void reactToMessage(entry.id, null)}>{reaction}</button>}
    {(pending?.state === 'preparing' || pending?.state === 'sending') && <span className="assistant-message-delivery" role="status">
      {uiText(language)(pending.state === 'preparing' ? 'assistantView.preparingMessage' : 'assistantView.sendingMessage')}
    </span>}
    {pending?.state === 'failed' && <button type="button" className="assistant-message-retry" disabled={submitting} onClick={() => void send(pending.prompt, pending)}>{uiText(language)('assistantView.retryMessage')}</button>}
    {locator && <span key={locator.revision} ref={locatorRef} className="assistant-message-locator" aria-hidden="true"/>}
  </article></div>;
  };
  const renderTimeline = (items: typeof timeline, quick = false) => {
    const reportRows = new Map<string | undefined, Array<{ key: string; at: string; issue: typeof reportIssues[number] }>>();
    for (const issue of [...reportIssues].sort((a, b) => (a.createdAt ?? '').localeCompare(b.createdAt ?? ''))) {
      const at = issue.createdAt;
      if (quick && items.length < timeline.length && at && at < items[0].at) continue;
      // A report is its own timeline event. The source request is context for
      // the notice, even if other tasks finished while this report was running.
      let target = at ? items.find(item => item.at > at) : undefined;
      if (!at) {
        const message = items.filter(item => issue.messageIds.includes(item.entry.id)).at(-1);
        const relatedTurns = message ? [] : currentTasks.filter(task => task.taskId && issue.taskIds.includes(task.taskId)).map(task => task.parentTurnId);
        const anchor = message ?? items.filter(item => item.entry.originTurnId && relatedTurns.includes(item.entry.originTurnId)).at(-1);
        if (anchor) target = items[items.indexOf(anchor) + 1];
      }
      const group = reportRows.get(target?.key) ?? [];
      group.push({ key: 'report:' + issue.id, at: issue.createdAt ?? '', issue });
      reportRows.set(target?.key, group);
    }
    const rows = [...items.flatMap(item => [...reportRows.get(item.key) ?? [], item]), ...reportRows.get(undefined) ?? []];
    const separators = assistantTimeSeparators(rows);
    const renderReport = (issue: typeof reportIssues[number]) => {
      const origin = issue.createdAt && pageEntries.filter(entry => issue.messageIds.includes(entry.id)).at(-1);
      const preview = origin ? Array.from(origin.content.trim().replace(/\s+/g, ' ')) : [];
      const request = preview.length > 48 ? preview.slice(0, 48).join('') + '…' : preview.join('');
      const message = request ? uiText(language)('assistantView.reportForRequest', { request, status: issue.error }) : issue.error;
      return <div className="message-list-item assistant-message-row assistant-report-row" data-report-id={issue.id}>
        <RuntimeStatusBanner language={language} tone={issue.state === 'interrupted' ? 'notice' : 'error'} message={message}
          actionLabel={!busy && !submitting ? uiText(language)(issue.failureCategory === 'quota_exhausted'
            ? 'assistantView.retryReportWithSelectedModel' : 'assistantView.retryReport') : undefined}
          onAction={!busy && !submitting ? () => retryReply(issue.id) : undefined}/>
      </div>;
    };
    return <>{rows.map(row => <Fragment key={row.key}>
      {separators.has(row.key) && <div className="assistant-time-separator"><time dateTime={row.at}>{assistantTimeLabel(row.at, language)}</time></div>}
      {'issue' in row ? renderReport(row.issue) : renderTimelineMessage(row.entry, quick)}
    </Fragment>)}</>;
  };
  const typingBubble = replying && <div className="message-list-item assistant-message-row assistant-activity-row" data-message-role="status">
    {waitingForChild ? <div className="assistant-background-progress" role="status">
      {uiText(language)('assistantView.childWorkInProgress')}
    </div> : <div className="assistant-typing-bubble" role="status" aria-label={uiText(language)('assistantView.replying')}>
      <span aria-hidden="true"/><span aria-hidden="true"/><span aria-hidden="true"/>
    </div>}
  </div>;
  const floatingView = floating && capsule.host && createPortal(
      <FloatingAssistantCapsule language={language} composing={capsule.surface === 'compose'} unread={capsule.unread}
        ready={ready} sending={submitting} calling={callHere} voiceOpen={capsule.surface === 'voice'} voiceBlocked={voiceInUse && !callHere} draft={draft} changeDraft={setDraft}
        files={capsuleFiles} changeFiles={setCapsuleFiles} compose={() => void capsule.show('compose')}
        collapse={() => void capsule.show('capsule')} open={() => void capsule.show('replies')} send={send}
        repliesOpen={capsule.surface === 'replies'} replyWidth={capsule.replyWidth} targetId={capsule.messageId} replies={capsule.replies} error={error || runtimeError ? assistantErrorText(error || runtimeError, language) : ''}
        openVoice={() => {
          if (!callHere) { voice.update(target); void voice.start('call'); }
          void capsule.show('voice');
        }}/>, capsule.host);
  if (!active && !hasOpened.current) return null;
  const view = !composerControls ? <VoiceConversation target={target} disabled={!ready} active={active}>{floatingView}</VoiceConversation>
    : <section className={`assistant-view chat-panel composer-layout-managed${summary.workSummaryPresence.mounted ? ' work-summary-requested' : ''}${summary.workSummaryPresence.visible ? ' work-summary-visible' : ''} ${summary.workSummaryDocked ? 'work-summary-docked' : 'work-summary-overlay'} ${windowMaximized ? 'window-maximized' : 'window-restored'}`}
    hidden={!active} aria-label={profile.name}>
    {floatingView}
    <TopBar language={language} inspectorOpen={inspectorOpen} onToggleInspector={onToggleInspector}
      actionsTarget={headerActionsTarget} showActionTooltips={Boolean(headerActionsTarget)}
      conversationContentAvailable={summaryAvailable} workSummaryVisible={summary.showWorkSummary}
      workSummarySubagents={{ active: activeTasks.length, spinning: activeTasks.some(task => !isQueuedSubagentTask(task)) }}
      workSummaryHoverProps={summary.workSummaryHoverProps} onToggleWorkSummary={summary.toggleWorkSummary}/>
    {eventDialog && active && <AssistantEventsDialog language={language} initialEventId={eventDialog.eventId} close={() => setEventDialog(undefined)}/>}
    {active && management?.permissions[0] && <AssistantPermissionCard key={management.permissions[0].permissionId}
      permission={management.permissions[0]} language={language} onResolved={refresh}/>}
    {messageMenu && active && <AssistantMessageMenu key={messageMenu.entry.id} target={messageMenu} language={language} reaction={reactions[messageMenu.entry.id]} pending={reacting}
      onClose={closeMessageMenu} onReply={excerpt => {
        const replyTo = { messageId: messageMenu.entry.id, ...(excerpt ? { excerpt } : {}) };
        quoteRevision.current++; quoteRef.current = replyTo; setQuote(replyTo); closeMessageMenu(); focusComposer();
      }} onCopy={() => {
        const text = messageMenu.selection || assistantQuoteText(messageMenu.entry, language);
        closeMessageMenu(); void copyText(text).catch(() => setError(uiText(language)('assistantMessage.copyFailed')));
      }} onReact={reaction => void reactToMessage(messageMenu.entry.id, reactions[messageMenu.entry.id] === reaction ? null : reaction)}/>}
    {(error || runtimeError) && <RuntimeStatusBanner language={language} tone="error" message={assistantErrorText(error || runtimeError, language)}
      actionLabel={canRetry ? uiText(language)('assistantView.retryReply') : undefined} onAction={canRetry ? () => retryReply() : undefined}
      onDismiss={() => { setError(''); setRuntimeError(''); }}/>}
    {eventNeedsResponse && <div className="assistant-event-response" role="status"><button type="button" onClick={() => setEventDialog({ eventId: activeEvent?.eventId })}>{uiText(language)('assistant.events.respond')}</button></div>}
    {retry && !error && !runtimeError && <ConversationConnectionNotice language={language}
      update={{ ...retry, sessionId, state: 'retrying', source: 'provider', reason: retry.code }}/>}
    <div className="assistant-body"><div className="assistant-chat chat-body" ref={chatBody} style={{ '--work-summary-anchor-right': `${summary.workSummaryAnchorRight}px` } as CSSProperties}>
      {summary.workSummaryPresence.mounted && <ConversationWorkSummary language={language} sessionId={sessionId} workspaceRoot={workspaceRoot} messages={pageMessages} changeReports={[]}
          taskPlan={taskPlan} eventExecution={activeEvent} onOpenEvent={eventId => setEventDialog({ eventId })}
          teamRunsSince={firstEntryAt} onOpenChangeReview={() => {}} subagentTaskSnapshots={subagentObservabilityAvailable && firstEntryAt ? currentTasks : undefined}
        hoverProps={summary.workSummaryPanelProps} keepOpenUntil={summary.keepWorkSummaryOpenUntil}
        running={busy} softVisible={summary.workSummaryPresence.visible}/>}
      <div className="chat-content-frame">
      <div className="assistant-messages message-list" ref={scroller} tabIndex={-1} role="log" aria-label={uiText(language)('assistantView.assistantConversation')}>
      <div className="message-list-content">
        {!timeline.length && !reportIssues.length && <div className="assistant-welcome"><AssistantCharacter/><h2>{uiText(language)('assistantView.letSTalk')}</h2><p>{uiText(language)('assistantView.shareAThoughtOrHandOverA')}</p></div>}
        {renderTimeline(timeline)}
        {typingBubble}
        {transcriptFooter}
      </div></div>
      <VoiceConversation target={target} disabled={!ready} active={active}>
        <div className="assistant-composer-dock composer-dock" ref={composerDock}>
          <ComposerPortalContext.Provider value={composerPortalTarget}>
          <QuickInputStatus language={language} messages={pageMessages} sending={busy || activeTasks.some(task => task.origin === 'subagent')}
            submitting={submitting} error={error || runtimeError}
            recovery={retry ? { ...retry, sessionId, state: 'retrying', source: 'provider' } : null} sessionId={sessionId}>
            {renderTimeline(timeline.slice(-12), true)}
            {typingBubble}
          </QuickInputStatus>
          <AssistantComposer controls={composerControls} language={language} draft={draft} onDraftChange={setDraft}
            quote={quote && <AssistantQuote source={pageEntries.find(item => item.id === quote.messageId)} excerpt={quote.excerpt}
              language={language} assistantName={profile.name} onJump={moveFocus => jumpToMessage(quote.messageId, moveFocus)} onCancel={() => { quoteRevision.current++; quoteRef.current = undefined; setQuote(undefined); focusComposer(); }}/>}
            userMessagePrediction={userMessagePrediction} predictionPending={busy || submitting || Boolean(error || runtimeError)}
             ready={ready} submitting={submitting} busy={busy} queuedMessages={queuedMessages}
             onSend={(text, options) => send(text, undefined, options?.immediate === false ? 'queue' : 'insert')}
             onCancel={async () => { await assistantBackend.stop(); await refresh(); }}
             fileDropTarget={chatBody} messages={pageMessages} browserTabs={browserTabs}/>
          </ComposerPortalContext.Provider>
        </div>
      </VoiceConversation>
      </div><ScrollBottomButton language={language} visible={viewport.scrollBottomVisible && !management?.permissions.length} running={busy} onClick={viewport.scrollToBottom}/>
    </div></div>
  </section>;
  return <MessageFileReferenceScope workspaceRoot={workspaceRoot}>{view}</MessageFileReferenceScope>;
}
