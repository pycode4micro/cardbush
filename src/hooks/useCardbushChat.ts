import { conversationAgentModel, modelConfigFor, selectedModelName, readInitialReferencePlanMode, readInitialPermissionMode, readInitialSubagentPermissionRouting, normalizeReferencePlanMode, normalizeSubagentPermissionRouting } from '../features/settings/agentRequestPreferences';
export { modelConfigFor, selectedModelName } from '../features/settings/agentRequestPreferences';
import { isDefaultConversationTitle } from '@cardbush/platform/i18n';
import { uiText } from '../i18n';
import { PERSONAL_ASSISTANT_SESSION, readUserPrompt, promptContextMetadata, type UserPromptInput, type PromptContext } from '@cardbush/bush-protocol';
import { readAssistantPermissions } from '../features/assistant/assistantPermissions';
import { splitStreamAttachmentMentions, chatAttachmentsFromOutbound, streamAttachmentsForVision, streamAttachmentsFromChatAttachments } from '../shared/chatAttachments';
import { createRealtimeAgentExecutor } from '../backend/realtimeAgent';
import { journalMessages } from '../backend/conversationJournal';
import { useConversationEventInbox, observeConversationEvents, type ConversationEventResult } from '../features/automations/conversationEventResults';
import { subscribeWorkspaceInteractionAttention, workspaceInbox } from '../features/desktop/workspaceNotifications';
import type { ConversationEntry } from '@cardbush/bush-protocol';
import type { VoiceTarget } from '../features/voice/voiceSession';
import { adoptDraftConversationSource, resolveConversationSource } from '../features/settings/conversationSource';
import { adoptDraftConversationStyle } from '../features/settings/conversationStyle';
import { adoptConversationDraft, notifyConversationDeleted } from '../shared/conversationDraft';
import { useConversationViewState } from '../shared/conversationViewState';
import { submissionReceipt } from '../shared/submissionReceipt';
import { selectedTeamReference, teamReferenceInstructions } from '../shared/promptReferences';
import { localConversationBackend, type ConversationBackend } from '../backend/conversationBackend';
import { DEFAULT_MAX_CONTEXT_TOKENS } from '@cardbush/bush-product-agent';
import { resolveModelReasoningEffort, type ReasoningEffort } from '@cardbush/bush-protocol';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { confirmWithOption } from '../components/confirmAction';
import { SESSION_RETENTION_DAYS } from '@cardbush/bush-protocol';
import { RuntimeRemoteError } from '@cardbush/bush-runtime-electron';

import { useCapabilityCatalogRefresh } from './useCapabilityCatalogRefresh';
import {
  isPendingInteractionConflictError,
  type TeamWorkflowStreamEvent,
  type ExperimentalGoal,
  type SessionLatestTurn,
} from '../backend/api';
import type {
  AppLanguage,
  AssistantRevision,
  AssistantStreamChunk,
  ChatMessage,
  ConversationSummary,
  ManagedModelConfig,
  SkillDetail,
  SkillSummary,
  ChatToolExecution,
  PendingInteraction,
  InteractionReplyAnswer,
  PermissionMode,
  SubagentPermissionRouting,
  ReasoningLevel,
  ReferencePlanMode,
  RuntimeContextWindowUsage,
  RuntimeConnectionUpdate,
  SessionAttentionKind,
  SessionAttentionState,
  TerminalRuntime,
  TeamFlowActionType,
  TeamFlowActionOption,
  TeamFlowLayer,
  TeamFlowNode,
  TeamFlowState,
  TeamFlowStreamEvent,
  TaskPlanStreamUpdate,
  StreamExecutionUpdate,
  SubagentDispatchEvent,
  TurnTerminalSnapshot,
} from '../types';
import { keepFirstPendingInteraction } from '../features/interactions/pendingInteractionQueue';
import { emitSubagentDispatch } from '../features/subagents/subagentObservabilityEvents';

// Reopened child views may observe the same terminal event. Only one observer
// may advance their shared local queue after that turn.
const continuedLocalQueueTurns = new Set<string>();
const dispatchingLocalQueues = new Set<string>();
import {
  assistantTurnTimingFingerprint,
  persistAssistantTurnTiming,
  pruneAssistantTurnTiming,
} from '../features/chatMessages/assistantTurnTiming';
import {
  isCardbushForeground,
  persistSessionAttentionState,
  readSessionAttentionState,
  sessionAttentionNeedsNotification,
} from '../features/sessionAttention';
import { notifyAttentionSound } from '../features/notificationSound';
import { watchWindowVisibility } from '../shared/windowVisibility';
import {
  samePath,
} from '../shared/localPaths';
import { truncateText } from '../shared/text';
import { normalizePermissionMode } from '../shared/permissionModes';
import { conversationTitleFromUserText } from '../shared/conversationTitle';
import { SessionReadFence, canApplySessionSnapshot } from '../shared/sessionReadFence';
import { adoptDraftConversationModel, readConversationModel, resolveConversationModelId, selectConversationModel, useConversationModel } from '../features/settings/conversationModel';
import {
  applyGoalToolUpdate,
  goalToolUpdateFromExecution,
} from '../shared/goalState';
import {
  conversationProjectDir,
  conversationWorkspaceRoot,
} from '../features/conversationWorkspace';
import { reorderScopedQueue } from '../features/composer/queueOrdering';
import {
  conversationProjectId,
  conversationProjectPathAliases,
  conversationMatchesScope,
  remapProjectPath,
  type ConversationScope,
} from '../features/conversationScope';

import {
  mergeLoadedMessagesPreservingLocalState,
  mergeFinalStreamMessages,
  mergeMessages,
  mergePolledMessagesPreservingLocalState,
} from '../features/chatMessages/transcript/messageProjection';
import {
  mergeWorkspaceChangeExecutions,
} from '../features/chatMessages/transcript/toolExecutionMerge';
import {
  ensureBackgroundTurnAssistant,
  appendAssistantDelta,
  applyAssistantSegmentBoundary,
  replaceAssistantStreamContent,
  applyAssistantRevision,
  appendToolExecution,
  applyTaskPlanUpdate,
  markLocalAssistantTurnCompleted,
  markOptimisticChatRequestAccepted,
  assignTurnToLocalMessages,
  applyTurnTerminalSnapshot,
  markOptimisticChatRequestFailed,
  markLocalMessageTurnStarted,
  applyAssistantStreamRoute,
  optimisticGuidanceMessage,
  reconcileOptimisticGuidance,
  removeOptimisticGuidance,
  markOptimisticGuidanceFailed,
  markOptimisticGuidancePending,
} from '../features/chatMessages/transcript/liveMessageUpdates';
import {
  createFrameStreamBuffers,
  type FrameStreamCheckpoint,
} from '../features/chatMessages/transcript/frameStreamBuffer';
import {
  chatMessageTurnId,
  findUserMessageForAssistantRegenerate,
  persistedChatMessageId,
  messageIdentityMatches,
  uniqueMessageIds,
  findPersistedEditableUserMessage,
} from '../features/chatMessages/transcript/messageFacts';
import { trimConversationCache } from '../shared/conversationCache';
import { useConversationHistoryPages } from './useConversationHistoryPages';

// Keep existing helper imports working; new consumers should use the transcript modules.
export {
  markOptimisticChatRequestAccepted,
  markOptimisticChatRequestFailed,
  appendAssistantDelta,
  appendAssistantTextAfterToolBoundary,
  applyAssistantSegmentBoundary,
  optimisticGuidanceMessage,
  reconcileOptimisticGuidance,
  applyAssistantRevision,
  applyTurnTerminalSnapshot,
  appendToolExecution,
} from '../features/chatMessages/transcript/liveMessageUpdates';
export {
  createAssistantStreamDeltaBuffer,
} from '../features/chatMessages/transcript/assistantStreamBuffer';
export {
  mergeFinalStreamMessages,
  mergeLoadedMessagesPreservingLocalState,
  normalizeChatMessagesForDisplay,
  normalizeActiveTurnTranscriptForDisplay,
} from '../features/chatMessages/transcript/messageProjection';

export type QueuedChatMessage = {
  /** Observed host work is displayed in the rail but is not a locally editable queue item. */
  readOnly?: boolean;
  waitFor?: 'turn' | 'step';
  promptContext?: PromptContext[];
  sourceEnabled?: boolean;
  id: string;
  text: string;
  conversation?: ConversationSummary;
  createdAt: string;
  teamId?: string;
  teamName?: string;
  modelId?: string;
  reasoningLevel?: ReasoningLevel;
};

export function useCardbushChat(
  managedModelConfigs: ManagedModelConfig[] = [],
  availableModels: ManagedModelConfig[] = [],
  requestContext: {
    defaultModelId?: string;
    modelsReady?: boolean;
    runtimeReady?: boolean;
    // A remote host owns its selected session; selection is immediate and does
    // not wait for a metadata mutation or restart this controller.
    activeConversationId?: string;
    // Embedded editors may reserve an ID without creating a runtime session.
    // The normal first-send persistence path owns the draft from then on.
    initialPreparedConversation?: ConversationSummary;
    viewActive?: boolean;
    deferSkillDiscovery?: boolean;
    language?: AppLanguage;
    disabledSkillNames?: Set<string>;
    disabledToolNames?: Set<string>;
    standardImageInputEnabled?: boolean;
    browserPrivacyMode?: boolean;
    teamModeEnabled?: boolean;
    selectedTeamId?: string;
    selectedTeamName?: string;
    selectedTeamInstructions?: string;
    terminalRuntime?: TerminalRuntime;
    reasoningTraceVisible?: boolean;
    interactiveRequestsAvailable?: boolean;
    onModelReasoningChange?: (modelId: string, effort: ReasoningEffort | null) => void | Promise<unknown>;
    contextWindowUsageAvailable?: boolean;
    workspaceChangesAvailable?: boolean;
  } = {},
  backend: ConversationBackend = localConversationBackend,
) {
  const { cancelInteraction, createConversation, deleteConversationApi, editMessage, fetchConversations, fetchGoalRuntimeStatus, fetchExperimentalGoals, fetchPendingInteraction, fetchSessionContextWindowUsage, fetchSessionWorkspaceChanges, fetchSkillDetail, fetchSkills, fetchTeamFlow, replyInteraction, sendGuidance, sendTeamFlowAction, stopTurn, streamChat, streamTurnEvents, updateConversation, switchConversationWorkspace, updateExperimentalGoal, onRuntimeInteractionsChanged } = backend;
  // A host is fixed for this hook lifetime; changing it remounts the conversation.
  const preferenceStorage = useMemo(() => ({
    getItem: (key: string) => window.localStorage.getItem(backend.scope ? `${backend.scope}:${key}` : key),
    setItem: (key: string, value: string) => window.localStorage.setItem(backend.scope ? `${backend.scope}:${key}` : key, value),
    removeItem: (key: string) => window.localStorage.removeItem(backend.scope ? `${backend.scope}:${key}` : key),
  }), [backend.scope]);
  const languageRef = useRef<AppLanguage>(requestContext.language ?? 'zh');
  languageRef.current = requestContext.language ?? 'zh';
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [preparedConversationsById, setPreparedConversationsById] = useState<
    Record<string, ConversationSummary>
  >(() => requestContext.initialPreparedConversation ? { [requestContext.initialPreparedConversation.id]: requestContext.initialPreparedConversation } : {});
  const [localActiveConversationId, setActiveConversationId] = useState('');
  const activeConversationId = requestContext.activeConversationId ?? localActiveConversationId;
  const viewActiveRef = useRef(true);
  viewActiveRef.current = requestContext.viewActive !== false;
  const navigationRevisionRef = useRef(0);
  const conversationListRevisionRef = useRef(0);
  const [messagesByConversation, setMessagesByConversation] = useState<
    Record<string, ChatMessage[]>
  >(() => requestContext.initialPreparedConversation ? { [requestContext.initialPreparedConversation.id]: [] } : {});
  const [skills, setSkills] = useState<SkillSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [initialListSettled, setInitialListSettled] = useState(false);
  const [messageHistoryLoadingIds, setMessageHistoryLoadingIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [runningByConversation, setRunningByConversation] = useState<
    Record<string, { activeTurnId: string; stopping: boolean }>
  >({});
  const [processingConversationIds, setProcessingConversationIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [attentionByConversation, setAttentionByConversation] = useState<
    Record<string, SessionAttentionState>
  >(() => backend.scope ? {} : readSessionAttentionState());
  const [teamFlowsByConversation, setTeamFlowsByConversation] = useState<
    Record<string, TeamFlowState | null>
  >({});
  const [teamFlowLoadingByConversation, setTeamFlowLoadingByConversation] = useState<
    Record<string, boolean>
  >({});
  const [teamFlowActionByConversation, setTeamFlowActionByConversation] = useState<
    Record<string, TeamFlowActionType | ''>
  >({});
  const [contextWindowUsageByConversation, setContextWindowUsageByConversation] =
    useState<Record<string, RuntimeContextWindowUsage>>({});
  const [goalByConversation, setGoalByConversation] = useState<
    Record<string, ExperimentalGoal | null>
  >({});
  const [goalAvailable, setGoalAvailable] = useState(false);
  const [goalCancellingByConversation, setGoalCancellingByConversation] = useState<
    Record<string, boolean>
  >({});
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  useEffect(() => { setError(null); setNotice(null); }, [activeConversationId]);
  const [connectionRecoveryByConversation, setConnectionRecoveryByConversation] =
    useState<Record<string, RuntimeConnectionUpdate | undefined>>({});
  const [pendingInteraction, setPendingInteraction] =
    useState<PendingInteraction | null>(null);
  const storedConversationModel = useConversationModel(activeConversationId, backend.scope);
  const defaultModelId = requestContext.defaultModelId ?? readInitialSelectedModel(availableModels, preferenceStorage);
  const selectedModel = resolveConversationModelId(availableModels, activeConversationId, backend.scope, defaultModelId);
  useEffect(() => {
    if (requestContext.modelsReady !== false && activeConversationId && selectedModel && !storedConversationModel && !readConversationModel(activeConversationId, backend.scope)) {
      selectConversationModel(selectedModel, activeConversationId, backend.scope);
    }
  }, [activeConversationId, backend.scope, selectedModel, storedConversationModel, requestContext.modelsReady]);
  const [referencePlanMode, setReferencePlanModeState] = useState<ReferencePlanMode>(
    () => readInitialReferencePlanMode(preferenceStorage),
  );
  const [permissionMode, setPermissionModeState] = useState<PermissionMode>(
    () => readInitialPermissionMode(preferenceStorage),
  );
  const [subagentPermissionRouting, setSubagentPermissionRoutingState] =
    useState<SubagentPermissionRouting>(() => readInitialSubagentPermissionRouting(preferenceStorage));
  const selectedReasoningConfig = modelConfigFor(managedModelConfigs, selectedModel) ?? modelConfigFor(availableModels, selectedModel);
  const reasoningLevel: ReasoningLevel = resolveModelReasoningEffort(selectedReasoningConfig ?? {}) ?? 'default';
  const controllersRef = useRef<Record<string, AbortController>>({});
  const goalByConversationRef = useRef(goalByConversation);
  goalByConversationRef.current = goalByConversation;
  const goalTurnControllersRef = useRef<
    Record<string, { turnId: string; controller: AbortController; resultInSource: boolean }>
  >({});
  const goalTurnCursorRef = useRef<
    Record<string, { sequence: number; lastEventId: string }>
  >({});
  const activeTurnIdsRef = useRef<Record<string, string>>({});
  const terminalTurnIdsRef = useRef<Set<string>>(new Set());
  const stoppingRequestsRef = useRef<Set<string>>(new Set());
  const contextWindowUsageRequestsRef = useRef<Map<string, {
    promise: Promise<void>;
    ticket: ReturnType<SessionReadFence['begin']>;
  }>>(new Map());
  const contextUsageReadsRef = useRef(new SessionReadFence());
  const historyReadsRef = useRef(new SessionReadFence());
  const goalStreamCheckpointsRef = useRef<Record<string, { turnId: string; checkpoint: FrameStreamCheckpoint }>>({});
  const messagesByConversationRef = useRef(messagesByConversation);
  messagesByConversationRef.current = messagesByConversation;
  const historyPages = useConversationHistoryPages({ read: backend.fetchSessionMessages, activeId: activeConversationId,
    messages: messagesByConversation, setMessages: setMessagesByConversation, refresh: id => loadSessionHistory(id) });
  const fetchSessionMessages = historyPages.read, fetchMessages = historyPages.readMessages;
  const liveTranscriptSessionsRef = useRef(new Set<string>());
  const historyLoadingRequestsRef = useRef(new Map<string, Set<symbol>>());
  const activeConversationIdRef = useRef(activeConversationId);
  const conversationsRef = useRef(conversations);
  const preparedConversationsRef = useRef(preparedConversationsById);
  const conversationCreationPromisesRef = useRef<
    Map<string, Promise<ConversationSummary>>
  >(new Map());
  const attentionByConversationRef = useRef(attentionByConversation);
  activeConversationIdRef.current = activeConversationId;
  conversationsRef.current = conversations;
  preparedConversationsRef.current = preparedConversationsById;
  attentionByConversationRef.current = attentionByConversation;
  const sendingSessionsRef = useRef<Set<string>>(new Set());
  const workspaceSwitchesRef = useRef(new Map<string, Promise<void>>());
  const queueInstance = useRef(crypto.randomUUID());
  const queueScope = backend.keepRunningOnUnmount ? backend.scope : queueInstance.current;
  const [queuedMessages, setQueuedMessages, getQueuedMessages] = useConversationViewState<QueuedChatMessage[]>(
    `chat-queue:${queueScope}`, () => [],
    value => Boolean(backend.keepRunningOnUnmount && value.length));
  const [queueLocks, setQueueLocks, getQueueLocks] = useConversationViewState<Record<string, boolean>>(
    `chat-queue-locks:${queueScope}`, () => ({}), value => Object.values(value).some(Boolean));
  const [queueLockPending, setQueueLockPending] = useState(false);
  const queueLockRequests = useRef(new Set<string>());
  const queueLockRevisions = useRef(new Map<string, number>());
  const queuedMessagesRef = useMemo(() => ({ get current() { return getQueuedMessages(); },
    set current(value: QueuedChatMessage[]) { setQueuedMessages(value); } }), [getQueuedMessages, setQueuedMessages]);
  const guidanceFallbackIdsRef = useRef<Set<string>>(new Set());
  const guidanceRequestIdsRef = useRef<Set<string>>(new Set());
  const sendMessageRef = useRef<
    (text: UserPromptInput, conversation?: ConversationSummary, teamId?: string, teamName?: string, sourceSnapshot?: boolean, queuedDelivery?: { item: QueuedChatMessage; automatic: boolean }, onAccepted?: () => void) => Promise<void>
  >(async () => undefined);
  const activeConversationIdForState = activeConversationId.trim();
  const messagesLoading = Boolean(
    activeConversationIdForState &&
      messageHistoryLoadingIds.has(activeConversationIdForState),
  );
  const activeQueuedMessages = queuedMessages.filter(
    (item) => queuedMessageConversationId(item) === activeConversationIdForState,
  ).map(item => {
    const prompt = readUserPrompt(item.text, { promptContext: item.promptContext });
    return prompt.text === item.text ? item : { ...item, text: prompt.text, promptContext: prompt.context };
  });
  const sending = Boolean(
    activeConversationIdForState &&
      sendingSessionsRef.current.has(activeConversationIdForState),
  );
  const activeTurnId = activeConversationIdForState
    ? runningByConversation[activeConversationIdForState]?.activeTurnId ?? ''
    : '';
  const stopping = Boolean(
    activeConversationIdForState &&
      runningByConversation[activeConversationIdForState]?.stopping,
  );
  const activeConnectionRecovery = activeConversationIdForState
    ? connectionRecoveryByConversation[activeConversationIdForState]
    : undefined;
  const setMessageHistoryLoading = useCallback((sessionId: string, pending: boolean) => {
    const normalized = sessionId.trim();
    if (!normalized) return;
    setMessageHistoryLoadingIds((current) => {
      const alreadyPending = current.has(normalized);
      if (alreadyPending === pending) return current;
      const next = new Set(current);
      if (pending) next.add(normalized);
      else next.delete(normalized);
      return next;
    });
  }, []);
  const beginHistoryRead = useCallback((sessionId: string) => ({
    ticket: historyReadsRef.current.begin(sessionId),
    baseline: messagesByConversationRef.current[sessionId],
  }), []);
  const beginHistoryLoading = useCallback((sessionId: string) => {
    const identity = Symbol(sessionId);
    const pending = historyLoadingRequestsRef.current.get(sessionId) ?? new Set<symbol>();
    pending.add(identity);
    historyLoadingRequestsRef.current.set(sessionId, pending);
    setMessageHistoryLoading(sessionId, true);
    return () => {
      if (!pending.delete(identity) || pending.size > 0) return;
      historyLoadingRequestsRef.current.delete(sessionId);
      setMessageHistoryLoading(sessionId, false);
    };
  }, [setMessageHistoryLoading]);
  const isHistoryReadCurrent = useCallback((
    read: ReturnType<typeof beginHistoryRead>,
    current = messagesByConversationRef.current,
    allowLive = false,
  ) => (allowLive || !liveTranscriptSessionsRef.current.has(read.ticket.sessionId))
    && canApplySessionSnapshot(
      historyReadsRef.current, read.ticket, read.baseline, current[read.ticket.sessionId],
    ), []);
  const applyHistoryRead = useCallback((
    read: ReturnType<typeof beginHistoryRead>,
    loaded: ChatMessage[],
    merge = mergeLoadedMessagesPreservingLocalState,
    allowLive = false,
  ) => {
    setMessagesByConversation((current) => {
      if (!isHistoryReadCurrent(read, current, allowLive)) return current;
      const sessionId = read.ticket.sessionId;
      return { ...current, [sessionId]: merge(current[sessionId] ?? [], loaded) };
    });
  }, [isHistoryReadCurrent]);
  const assistantTimingFingerprint = useMemo(
    () => assistantTurnTimingFingerprint(messagesByConversation),
    [messagesByConversation],
  );

  useEffect(() => {
    if (!assistantTimingFingerprint) return;
    persistAssistantTurnTiming(messagesByConversation);
  }, [assistantTimingFingerprint]);

  const clearSessionAttention = useCallback((
    sessionId: string,
    expectedKind?: SessionAttentionKind,
    expectedInteractionId?: string,
  ) => {
    const normalized = sessionId.trim();
    const currentAttention = attentionByConversationRef.current[normalized];
    if (!normalized || !currentAttention || (expectedKind && currentAttention.kind !== expectedKind)
      || (expectedInteractionId && currentAttention.interactionId !== expectedInteractionId)) {
      return;
    }
    const next = { ...attentionByConversationRef.current };
    delete next[normalized];
    attentionByConversationRef.current = next;
    setAttentionByConversation(next);
  }, []);

  const markSessionAttention = useCallback((
    sessionId: string,
    kind: SessionAttentionKind,
    body: string,
    turnId = '',
    notificationId?: string,
    receiptOwner: 'session' | 'event' = 'session',
  ) => {
    const normalized = sessionId.trim();
    if (!normalized || !sessionAttentionNeedsNotification({ kind, interactionId: notificationId })) return;
    const existing = attentionByConversationRef.current[normalized];
    const normalizedTurnId = turnId.trim();
    // An actual pending interaction can outlive its originating model turn.
    if (existing?.kind === 'interaction' && existing.interactionId
      && existing.turnId === normalizedTurnId && kind === 'completed') return;
    notifyAttentionSound({ sessionId: normalized, scope: backend.scope, kind, turnId, notificationId });
    if (existing?.kind === kind && normalizedTurnId && existing.turnId === normalizedTurnId
      && existing.body === body.trim() && existing.interactionId === (kind === 'interaction' ? notificationId : undefined)) {
      return;
    }
    const conversation = conversationsRef.current.find((item) => item.id === normalized);
    const title = conversation?.title?.trim() || uiText(languageRef.current)('useCardbushChat.cardbushSession');
    const attention: SessionAttentionState = {
      sessionId: normalized,
      kind,
      ...(kind === 'interaction' ? { interactionId: notificationId } : {}),
      title,
      body: body.trim() || (kind === 'interaction'
        ? uiText(languageRef.current)('useCardbushChat.aSolutionOrApprovalRequestNeedsYour')
        : kind === 'error'
          ? uiText(languageRef.current)('useCardbushChat.theTaskNeedsAttentionClickToView')
          : uiText(languageRef.current)('useCardbushChat.taskCompleteClickToViewTheResult')),
      turnId: normalizedTurnId || undefined,
      updatedAt: new Date().toISOString(),
    };
    // Native window state decides toast delivery. Chromium can still report
    // focus/visibility while a minimize event is on its way to this renderer.
    if (!backend.scope) void window.cardbushDesktop?.notifySessionAttention?.(attention).catch(() => undefined);
    if (receiptOwner === 'event') return;
    if (
      kind === 'completed' &&
      viewActiveRef.current &&
      activeConversationIdRef.current === normalized &&
      isCardbushForeground()
    ) {
      clearSessionAttention(normalized);
      return;
    }
    const next = {
      ...attentionByConversationRef.current,
      [normalized]: attention,
    };
    attentionByConversationRef.current = next;
    setAttentionByConversation(next);
  }, [clearSessionAttention]);

  const syncInteractionAttention = useCallback((
    sessionId: string,
    interaction: PendingInteraction | null,
    fallbackTurnId = '',
  ) => {
    if (!interaction) {
      clearSessionAttention(sessionId, 'interaction');
    } else if ((interaction.type === 'solution_selection' || interaction.type === 'path_permission_request')
      && (!interaction.sessionId || interaction.sessionId === sessionId)) {
      markSessionAttention(sessionId, 'interaction', truncateText(
        interaction.reason || interaction.questions?.[0]?.question || interaction.description || '', 180),
      interaction.turnId || fallbackTurnId, interaction.id);
    }
  }, [clearSessionAttention, markSessionAttention]);

  // Interaction lifecycle events also clear badges on inactive/local or remote sessions.
  useEffect(() => backend.scope ? onRuntimeInteractionsChanged(syncInteractionAttention)
    : subscribeWorkspaceInteractionAttention(onRuntimeInteractionsChanged,
      sessionId => sessionId === PERSONAL_ASSISTANT_SESSION || Boolean(preparedConversationsRef.current[sessionId]) ||
        conversationsRef.current.some(conversation => conversation.id === sessionId),
      fetchConversations, syncInteractionAttention),
  [backend.scope, fetchConversations, onRuntimeInteractionsChanged, syncInteractionAttention]);

  useEffect(() => {
    if (backend.scope) return;
    persistSessionAttentionState(attentionByConversation);
  }, [attentionByConversation]);

  const pruneSessionAttention = useCallback((knownIds: Set<string>) => {
    const staleIds = Object.keys(attentionByConversationRef.current).filter(
      (sessionId) => sessionId !== PERSONAL_ASSISTANT_SESSION && !knownIds.has(sessionId),
    );
    if (staleIds.length === 0) return;
    const next = { ...attentionByConversationRef.current };
    for (const sessionId of staleIds) delete next[sessionId];
    attentionByConversationRef.current = next;
    setAttentionByConversation(next);
  }, []);

  useEffect(() => {
    const clearVisibleCompletion = () => {
      if (!viewActiveRef.current || !isCardbushForeground()) return;
      clearSessionAttention(activeConversationIdRef.current, 'completed');
    };
    window.addEventListener('focus', clearVisibleCompletion);
    const unwatchVisibility = watchWindowVisibility(clearVisibleCompletion);
    clearVisibleCompletion();
    return () => {
      window.removeEventListener('focus', clearVisibleCompletion);
      unwatchVisibility();
    };
  }, [activeConversationId, requestContext.viewActive, clearSessionAttention]);

  useEffect(() => () => {
    if (backend.scope && !backend.keepRunningOnUnmount) for (const controller of Object.values(controllersRef.current)) controller.abort();
    for (const [sessionId, { controller }] of Object.entries(goalTurnControllersRef.current)) {
      // Keep an observer long enough to deliver accepted queued child input.
      if (backend.keepRunningOnUnmount && queuedMessagesRef.current.some(item => queuedMessageConversationId(item) === sessionId)) continue;
      controller.abort();
      delete goalTurnControllersRef.current[sessionId];
      delete goalStreamCheckpointsRef.current[sessionId];
    }
  }, []);

  const applyConnectionRecoveryUpdate = useCallback((
    fallbackSessionId: string,
    update: RuntimeConnectionUpdate,
  ) => {
    const targetSessionId = update.sessionId.trim() || fallbackSessionId;
    setConnectionRecoveryByConversation((current) => ({
      ...current,
      [targetSessionId]: update.state === 'recovered'
        ? undefined
        : {
            ...update,
            sessionId: targetSessionId,
          },
    }));
  }, []);

  const clearConnectionRecovery = useCallback((sessionId: string, failedOnly = false) => {
    const normalized = sessionId.trim();
    if (!normalized) return;
    setConnectionRecoveryByConversation((current) => {
      if (!current[normalized] || (failedOnly && current[normalized].state !== 'failed')) return current;
      const next = { ...current };
      delete next[normalized];
      return next;
    });
  }, []);

  const enqueueMessage = useCallback((item: QueuedChatMessage) => {
    queuedMessagesRef.current = [...queuedMessagesRef.current, item];
    setQueuedMessages(queuedMessagesRef.current);
  }, []);

  const removeQueuedMessage = useCallback((queuedId: string) => {
    if (backend.queue) { void backend.queue.remove(queuedId).catch(caught => setError(errorMessage(caught))); return; }
    queuedMessagesRef.current = queuedMessagesRef.current.filter(
      (item) => item.id !== queuedId,
    );
    setQueuedMessages(queuedMessagesRef.current);
  }, []);

  const reorderQueuedMessage = useCallback((queuedId: string, targetQueuedId: string) => {
    if (backend.queue) { void backend.queue.reorder(queuedId, targetQueuedId).catch(caught => setError(errorMessage(caught))); return; }
    const reordered = reorderScopedQueue(
      queuedMessagesRef.current,
      queuedId,
      targetQueuedId,
      (item) => item.id,
      queuedMessageConversationId,
    );
    if (reordered === queuedMessagesRef.current) {
      return;
    }
    queuedMessagesRef.current = reordered;
    setQueuedMessages(reordered);
  }, []);

  const nextAutomaticQueuedMessage = useCallback((conversationId: string, completedTurnId?: string) => {
    if (backend.queue) return undefined;
    const normalized = conversationId.trim();
    if (getQueueLocks()[normalized]) return undefined;
    const terminalKey = backend.keepRunningOnUnmount && completedTurnId ? JSON.stringify([backend.scope, normalized, completedTurnId]) : '';
    if (terminalKey && continuedLocalQueueTurns.has(terminalKey)) return undefined;
    const index = queuedMessagesRef.current.findIndex(
      (item) => queuedMessageConversationId(item) === normalized,
    );
    if (index < 0) {
      return undefined;
    }
    if (terminalKey) {
      continuedLocalQueueTurns.add(terminalKey);
      if (continuedLocalQueueTurns.size > 512) continuedLocalQueueTurns.delete(continuedLocalQueueTurns.values().next().value!);
    }
    return queuedMessagesRef.current[index];
  }, []);

  const scheduleQueuedMessage = useCallback((sessionId: string, completedTurnId?: string) => {
    if (backend.queue) return;
    // Check the live lock inside the scheduled callback, not when the turn ends.
    window.setTimeout(() => {
      const key = JSON.stringify([queueScope, sessionId]);
      if (getQueueLocks()[sessionId] || sendingSessionsRef.current.has(sessionId) || dispatchingLocalQueues.has(key)) return;
      const next = nextAutomaticQueuedMessage(sessionId, completedTurnId);
      if (!next) return;
      dispatchingLocalQueues.add(key);
      void sendMessageRef.current({ text: next.text, context: next.promptContext }, next.conversation, next.teamId, next.teamName, next.sourceEnabled, { item: next, automatic: true })
        .catch(caught => {
          setQueuedMessages(current => current.some(item => item.id === next.id) ? current : [next, ...current]);
          setError(errorMessage(caught));
        }).finally(() => { dispatchingLocalQueues.delete(key); });
    }, 0);
  }, [nextAutomaticQueuedMessage, getQueueLocks, queueScope, setQueuedMessages]);

  const applyQueueLockState = useCallback((sessionId: string, state: { locked: boolean; revision: number }) => {
    if (state.revision < (queueLockRevisions.current.get(sessionId) ?? -1)) return;
    queueLockRevisions.current.set(sessionId, state.revision);
    setQueueLocks(current => current[sessionId] === state.locked ? current : { ...current, [sessionId]: state.locked });
  }, [setQueueLocks]);

  const toggleQueueLock = useCallback(async () => {
    const sessionId = activeConversationIdRef.current.trim();
    if (!sessionId || queueLockRequests.current.has(sessionId)) return;
    const previous = Boolean(getQueueLocks()[sessionId]);
    const locked = !previous;
    // Local dispatch observes this synchronously, even before React renders.
    setQueueLocks(current => ({ ...current, [sessionId]: locked }));
    queueLockRequests.current.add(sessionId);
    setQueueLockPending(true);
    try {
      if (backend.queue) applyQueueLockState(sessionId, await backend.queue.setLocked(sessionId, locked));
      else if (!locked) scheduleQueuedMessage(sessionId);
    } catch (caught) {
      setQueueLocks(current => ({ ...current, [sessionId]: previous }));
      setError(errorMessage(caught));
    } finally {
      queueLockRequests.current.delete(sessionId);
      setQueueLockPending(queueLockRequests.current.has(activeConversationIdRef.current));
    }
  }, [getQueueLocks, setQueueLocks, applyQueueLockState, scheduleQueuedMessage]);

  const applyConversationTitle = useCallback((id: string, title: string, generation: 'generated' | 'fallback') => {
    setConversations(current => current.map(item => item.id === id && item.metadata?.titleGeneration === 'pending'
      ? { ...item, title, metadata: { ...item.metadata, titleGeneration: generation } } : item));
  }, []);

  const persistAutoConversationTitle = useCallback(
    (conversation: ConversationSummary, sourceText: string) => {
      const sessionId = conversation.id.trim();
      if (conversation.metadata?.titleGeneration) return;
      const nextTitle = conversationTitleFromUserText(sourceText);
      if (
        !sessionId ||
        !nextTitle ||
        shouldAutoTitleConversation(nextTitle, sessionId) ||
        !shouldAutoTitleConversation(conversation.title, sessionId)
      ) {
        return;
      }

      setConversations((current) =>
        current.map((item) =>
          item.id === sessionId && shouldAutoTitleConversation(item.title, item.id)
            ? { ...item, title: nextTitle }
            : item,
        ),
      );

      const sync = (attempt: number) => {
        void updateConversation({ sessionId, title: nextTitle })
          .then((synced) => {
            setConversations((current) =>
              current.map((item) =>
                item.id === sessionId
                  ? {
                      ...item,
                      ...synced,
                      id: sessionId,
                      title: mergeSyncedConversationTitle(item.title, synced.title, sessionId),
                    }
                  : item,
              ),
            );
          })
          .catch(() => {
            if (attempt >= 2) {
              return;
            }
            window.setTimeout(() => sync(attempt + 1), 250 * (attempt + 1));
          });
      };
      sync(0);
    },
    [],
  );

  useEffect(() => {
    let cancelled = false;
    if (requestContext.runtimeReady === false) {
      setInitialListSettled(false);
      setLoading(false);
      return () => {
        cancelled = true;
      };
    }
    async function load() {
      const revision = ++conversationListRevisionRef.current;
      setLoading(true);
      const startedWith = new Map(conversationsRef.current.map(item => [item.id, item]));
      const activeAtStart = activeConversationIdRef.current;
      const messagesAtStart = messagesByConversationRef.current;
      try {
        const loadedConversations = await fetchConversations();
        if (cancelled || conversationListRevisionRef.current !== revision) {
          return;
        }
        // A dormant or failed runtime has no session list yet. Only a successful listing can retire unread hints.
        pruneSessionAttention(new Set([...loadedConversations.map(item => item.id), ...Object.keys(preparedConversationsRef.current),
          ...conversationsRef.current.filter(item => item !== startedWith.get(item.id)).map(item => item.id)]));
        setConversations((current) =>
          mergeLoadedConversationsPreservingLocalTitles(current, loadedConversations, startedWith),
        );
        setActiveConversationId((current) =>
          current !== activeAtStart || loadedConversations.some((item) => item.id === current)
            ? current
            : Object.values(preparedConversationsRef.current).some(
                (item) => item.id === current,
              )
              ? current
              : '',
        );
        setMessagesByConversation((current) => {
          const validIds = new Set(loadedConversations.map((item) => item.id));
          return Object.fromEntries(
            Object.entries(current).filter(([conversationId]) =>
              validIds.has(conversationId) || !!preparedConversationsRef.current[conversationId] || current[conversationId] !== messagesAtStart[conversationId],
            ),
          );
        });
        setError(null);
      } catch (caught) {
        if (!cancelled) {
          setError(errorMessage(caught));
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
          setInitialListSettled(true);
        }
      }
    }
    void load();
    return () => {
      cancelled = true;
    };
  }, [requestContext.runtimeReady, pruneSessionAttention]);

  const setSelectedModel = useCallback((model: string) => {
    const config = modelConfigFor(availableModels, model);
    if (config) selectConversationModel(config.id, activeConversationId, backend.scope);
  }, [availableModels, activeConversationId, backend.scope]);


  const setReferencePlanMode = useCallback((mode: ReferencePlanMode) => {
    const normalized = normalizeReferencePlanMode(mode);
    setReferencePlanModeState(normalized);
    preferenceStorage.setItem('cardbush.reference_plan_mode', normalized);
    preferenceStorage.setItem('cardbush.reference_plan_mode_explicit', 'true');
  }, []);

  const setPermissionMode = useCallback((mode: PermissionMode) => {
    const normalized = normalizePermissionMode(mode);
    setPermissionModeState(normalized);
    preferenceStorage.setItem('cardbush.permission_mode', normalized);
  }, []);

  const setSubagentPermissionRouting = useCallback((routing: SubagentPermissionRouting) => {
    const normalized = normalizeSubagentPermissionRouting(routing);
    setSubagentPermissionRoutingState(normalized);
    preferenceStorage.setItem('cardbush.subagent_permission_routing', normalized);
  }, []);

  const setReasoningLevel = useCallback((level: ReasoningLevel) => {
    if (!selectedReasoningConfig || !requestContext.onModelReasoningChange) return;
    const effort = resolveModelReasoningEffort(selectedReasoningConfig, level) ?? null;
    // Capture the model identity before awaiting persistence; switching models
    // while saving must never apply this selection to the new model.
    const save = requestContext.onModelReasoningChange;
    void Promise.resolve().then(() => save(selectedReasoningConfig.id, effort)).catch(error => {
      setError(uiText(languageRef.current)('useCardbushChat.unableToSaveReasoningEffort') + String(error instanceof Error ? error.message : error));
    });
  }, [selectedReasoningConfig, requestContext.onModelReasoningChange]);

  const refreshMeasuredContextWindowUsage = useCallback((
    sessionId: string,
    latestTurn?: SessionLatestTurn,
  ) => {
    const normalizedSessionId = sessionId.trim();
    const turnId = latestTurn?.turnId.trim() ?? '';
    if (!normalizedSessionId || requestContext.contextWindowUsageAvailable !== true) {
      return Promise.resolve();
    }
    if (!turnId) {
      // An empty old history response cannot clear an active request's meter.
      if (liveTranscriptSessionsRef.current.has(normalizedSessionId)) return Promise.resolve();
      const ticket = contextUsageReadsRef.current.begin(normalizedSessionId);
      setContextWindowUsageByConversation((current) => {
        if (!contextUsageReadsRef.current.isCurrent(ticket)) return current;
        if (!(normalizedSessionId in current)) return current;
        const next = { ...current };
        delete next[normalizedSessionId];
        return next;
      });
      return Promise.resolve();
    }

    const requestKey = `${normalizedSessionId}:${turnId}`;
    const pending = contextWindowUsageRequestsRef.current.get(requestKey);
    if (pending && contextUsageReadsRef.current.isCurrent(pending.ticket)) return pending.promise;
    // History has no facts for an uncommitted active Turn. Its final stream
    // receipt remains authoritative until that Turn has settled.
    if (liveTranscriptSessionsRef.current.has(normalizedSessionId)) return Promise.resolve();
    const ticket = contextUsageReadsRef.current.begin(normalizedSessionId);

    const request = fetchSessionContextWindowUsage(normalizedSessionId)
      .then((usage) => {
        const targetSessionId = (usage.sessionId || normalizedSessionId).trim();
        if (targetSessionId !== normalizedSessionId) return;
        setContextWindowUsageByConversation((current) =>
          contextUsageReadsRef.current.isCurrent(ticket) ? {
            ...current,
            [targetSessionId]: { ...usage, sessionId: targetSessionId },
          } : current,
        );
      })
      .catch(() => undefined)
      .finally(() => {
        if (contextWindowUsageRequestsRef.current.get(requestKey)?.promise === request) {
          contextWindowUsageRequestsRef.current.delete(requestKey);
        }
      });
    contextWindowUsageRequestsRef.current.set(requestKey, { promise: request, ticket });
    return request;
  }, [requestContext.contextWindowUsageAvailable]);

  const historyRequestsRef = useRef(new Map<string, {
    read: ReturnType<typeof beginHistoryRead>;
    promise: Promise<Awaited<ReturnType<typeof fetchSessionMessages>> | null>;
  }>());
  const transcriptVisitsRef = useRef(new Map<string, number>());
  const transcriptVisitSequenceRef = useRef(0);
  const transcriptCount = Object.keys(messagesByConversation).length;
  useEffect(() => {
    transcriptVisitsRef.current.set(activeConversationId, ++transcriptVisitSequenceRef.current);
    const protectedIds = new Set([activeConversationId, ...liveTranscriptSessionsRef.current,
      ...sendingSessionsRef.current, ...historyRequestsRef.current.keys(),
      ...queuedMessagesRef.current.map(queuedMessageConversationId), ...Object.keys(runningByConversation)]);
    setMessagesByConversation(current => trimConversationCache(current, transcriptVisitsRef.current, protectedIds));
  }, [activeConversationId, transcriptCount, runningByConversation]);
  const loadSessionHistory = useCallback((sessionId: string) => {
    transcriptVisitsRef.current.set(sessionId, ++transcriptVisitSequenceRef.current);
    if (preparedConversationsRef.current[sessionId]) return Promise.resolve(null);
    const pending = historyRequestsRef.current.get(sessionId);
    if (pending && isHistoryReadCurrent(pending.read)) return pending.promise;
    const read = beginHistoryRead(sessionId);
    const changes = requestContext.workspaceChangesAvailable === true
      ? fetchSessionWorkspaceChanges(sessionId).catch(() => []) : Promise.resolve([]);
    const promise = fetchSessionMessages(sessionId, { includeSuperseded: true }).then(result => {
      if (!isHistoryReadCurrent(read)) return null;
      // Publish the transcript first. A slow diff must not block reading a chat.
      // The supplement may only enrich this exact snapshot, never a newer stream.
      let applied: ChatMessage[] | undefined;
      setMessagesByConversation(current => {
        // The request was accepted above. React may process this queued update
        // after streaming has started; later stream updates must follow it,
        // rather than retroactively discarding this session's initial history.
        if (current[sessionId] !== read.baseline) return current;
        applied = mergeLoadedMessagesPreservingLocalState(current[sessionId] ?? [], result.messages);
        return { ...current, [sessionId]: applied };
      });
      void changes.then(workspaceChanges => {
        if (!workspaceChanges.length) return;
        setMessagesByConversation(current => {
          if (!applied || current[sessionId] !== applied || !historyReadsRef.current.isCurrent(read.ticket)
            || liveTranscriptSessionsRef.current.has(sessionId)) return current;
          return { ...current, [sessionId]: mergeWorkspaceChangeExecutions(applied, workspaceChanges) };
        });
      });
      setConversations(current => current.some(item => item.id === sessionId)
        ? current.map(item => item.id === sessionId ? { ...item,
          projectDir: result.conversation.projectDir, workspaceContext: result.conversation.workspaceContext,
          projectId: result.conversation.projectId } : item)
        : [...current, result.conversation]);
      persistAutoConversationTitle(result.conversation, firstUserTitleSource(result.messages, ''));
      void refreshMeasuredContextWindowUsage(sessionId, result.latestTurn);
      return result;
    }).catch(caught => {
      if (!isHistoryReadCurrent(read)) return null;
      throw caught;
    }).finally(() => {
      if (historyRequestsRef.current.get(sessionId)?.promise === promise) historyRequestsRef.current.delete(sessionId);
    });
    historyRequestsRef.current.set(sessionId, { read, promise });
    return promise;
  }, [requestContext.workspaceChangesAvailable, beginHistoryRead, isHistoryReadCurrent,
    persistAutoConversationTitle, refreshMeasuredContextWindowUsage]);

  const activeHistoryLoaded = messagesByConversation[activeConversationId] !== undefined;
  useEffect(() => {
    const sessionId = activeConversationId.trim();
    if (!sessionId || activeHistoryLoaded || requestContext.runtimeReady === false) return;
    const finishLoading = beginHistoryLoading(sessionId);
    // Reads remain owned by their session when the user navigates elsewhere.
    // Returning to it can reuse this request or the completed snapshot.
    void loadSessionHistory(sessionId).catch(caught => {
      if (activeConversationIdRef.current === sessionId) setError(errorMessage(caught));
    }).finally(finishLoading);
  }, [activeConversationId, activeHistoryLoaded, requestContext.runtimeReady, loadSessionHistory, beginHistoryLoading]);

  const activeConversation = useMemo(
    () =>
      conversations.find((item) => item.id === activeConversationId) ??
      Object.values(preparedConversationsById).find(
        (item) => item.id === activeConversationId,
      ) ?? (requestContext.activeConversationId ? { id: activeConversationId, title: '', updatedAt: '', preview: '' } : undefined),
    [activeConversationId, conversations, preparedConversationsById, requestContext.activeConversationId],
  );

  const activeMessages = activeConversationId
    ? messagesByConversation[activeConversationId] ?? []
    : [];
  const activeTeamFlow = activeConversationId
    ? teamFlowsByConversation[activeConversationId] ?? null
    : null;
  const activeTeamFlowLoading = activeConversationId
    ? teamFlowLoadingByConversation[activeConversationId] === true
    : false;
  const activeTeamFlowAction = activeConversationId
    ? teamFlowActionByConversation[activeConversationId] ?? ''
    : '';
  const activeContextWindowUsage = activeConversationId
    ? contextWindowUsageByConversation[activeConversationId]
    : undefined;
  const activeGoal = activeConversationId
    ? goalByConversation[activeConversationId] ?? null
    : null;
  const activeGoalCancelling = activeConversationId
    ? goalCancellingByConversation[activeConversationId] === true
    : false;
  const activeGoalWaiting =
    activeGoal?.status === 'active' &&
    !sending;

  useEffect(() => {
    let cancelled = false;
    void fetchGoalRuntimeStatus()
      .then((status) => {
        if (!cancelled) {
          setGoalAvailable(status.enabled === true);
          if (status.enabled !== true) {
            setGoalByConversation({});
          }
        }
      })
      .catch(() => {
        if (!cancelled) {
          setGoalAvailable(false);
          setGoalByConversation({});
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const refreshGoal = useCallback(async (sessionId: string) => {
    const normalized = sessionId.trim();
    if (!normalized || !goalAvailable) {
      return null;
    }
    try {
      const goals = await fetchExperimentalGoals(normalized);
      const current = currentExperimentalGoal(goals) ?? null;
      setGoalByConversation((state) => ({ ...state, [normalized]: current }));
      return current;
    } catch {
      // Preserve the last confirmed state across transient sidecar failures.
      return goalByConversationRef.current[normalized] ?? null;
    }
  }, [goalAvailable]);

  const markTurnAttention = useCallback(async (
    sessionId: string,
    terminal: TurnTerminalSnapshot | null | undefined,
    body: string,
    knownGoal?: ExperimentalGoal | null,
  ) => {
    if (!terminal?.turnId.trim() || terminal.stopped || terminal.status === 'stopped') return;
    if (terminal.status === 'failed') {
      markSessionAttention(sessionId, 'error', terminal.stopReason ||
        uiText(languageRef.current)('useCardbushChat.theTaskFailed'), terminal.turnId);
      return;
    }
    if (terminal.status !== 'completed') return;
    const goal = knownGoal === undefined ? await refreshGoal(sessionId) : knownGoal;
    if (goal?.status === 'active') return;
    markSessionAttention(sessionId, 'completed', truncateText(
      body.replace(/\s+/g, ' ').trim() || goal?.statusReason || goal?.objective || '', 180), terminal.turnId);
  }, [markSessionAttention, refreshGoal]);

  const applyGoalExecution = useCallback((
    sessionId: string,
    execution: ChatToolExecution,
  ) => {
    const update = goalToolUpdateFromExecution(execution);
    if (!update) {
      return;
    }
    setGoalByConversation((state) => {
      const current = state[sessionId];
      const next = applyGoalToolUpdate(current, update);
      return next === current ? state : { ...state, [sessionId]: next };
    });
  }, []);

  useEffect(() => {
    const sessionId = activeConversationId.trim();
    if (!sessionId || !goalAvailable) {
      return;
    }
    void refreshGoal(sessionId);
  }, [activeConversationId, goalAvailable, refreshGoal]);

  const mergeContextWindowUsage = useCallback(
    (sessionId: string, usage: RuntimeContextWindowUsage) => {
      const normalized = (usage.sessionId || sessionId).trim();
      if (!normalized) {
        return;
      }
      contextUsageReadsRef.current.invalidate(normalized);
      setContextWindowUsageByConversation((current) => ({
        ...current,
        [normalized]: { ...usage, sessionId: normalized },
      }));
    },
    [],
  );

  const markSessionRunning = useCallback((sessionId: string, turnId = '', ownsTranscript = true) => {
    const normalized = sessionId.trim();
    if (!normalized) {
      return;
    }
    clearSessionAttention(normalized);
    if (ownsTranscript) {
      contextUsageReadsRef.current.invalidate(normalized);
      historyReadsRef.current.invalidate(normalized);
      liveTranscriptSessionsRef.current.add(normalized);
    }
    sendingSessionsRef.current.add(normalized);
    if (turnId.trim()) {
      activeTurnIdsRef.current[normalized] = turnId.trim();
    }
    setProcessingConversationIds((current) => {
      if (current.has(normalized)) return current;
      const next = new Set(current);
      next.add(normalized);
      return next;
    });
    setRunningByConversation((current) => ({
      ...current,
      [normalized]: {
        activeTurnId: turnId.trim() || current[normalized]?.activeTurnId || '',
        stopping: current[normalized]?.stopping ?? false,
      },
    }));
  }, [clearSessionAttention]);

  const markSessionDone = useCallback((sessionId: string) => {
    const normalized = sessionId.trim();
    if (!normalized) return;
    if (liveTranscriptSessionsRef.current.delete(normalized)) {
      // A read begun before the commit must not become eligible just because
      // the live flag has now cleared. A new terminal read can still proceed.
      historyReadsRef.current.invalidate(normalized);
      contextUsageReadsRef.current.invalidate(normalized);
    }
    setProcessingConversationIds((current) => {
      if (!current.has(normalized)) return current;
      const next = new Set(current);
      next.delete(normalized);
      return next;
    });
  }, []);

  const markSessionStopping = useCallback((sessionId: string, value: boolean) => {
    const normalized = sessionId.trim();
    if (!normalized) return;
    setRunningByConversation((current) => {
      const running = current[normalized];
      if (!running || running.stopping === value) return current;
      return {
        ...current,
        [normalized]: { ...running, stopping: value },
      };
    });
  }, []);

  const clearSessionRunning = useCallback((sessionId: string) => {
    const normalized = sessionId.trim();
    if (!normalized) {
      return;
    }
    sendingSessionsRef.current.delete(normalized);
    stoppingRequestsRef.current.delete(normalized);
    delete activeTurnIdsRef.current[normalized];
    markSessionDone(normalized);
    setRunningByConversation((current) => {
      if (!(normalized in current)) {
        return current;
      }
      const next = { ...current };
      delete next[normalized];
      return next;
    });
  }, [markSessionDone]);

  const isSessionSending = useCallback(
    (sessionId: string) => sendingSessionsRef.current.has(sessionId.trim()),
    [],
  );

  const reloadConversations = useCallback(async () => {
    const revision = ++conversationListRevisionRef.current;
    const navigation = navigationRevisionRef.current;
    const activeAtStart = activeConversationIdRef.current;
    const startedWith = new Map(conversationsRef.current.map(item => [item.id, item]));
    const loadedConversations = await fetchConversations();
    if (conversationListRevisionRef.current !== revision) return;
    const keep = new Set([...loadedConversations.map(item => item.id), ...Object.keys(preparedConversationsRef.current),
      ...sendingSessionsRef.current, ...liveTranscriptSessionsRef.current, activeConversationIdRef.current,
      ...conversationsRef.current.filter(item => item !== startedWith.get(item.id)).map(item => item.id)]);
    pruneAssistantTurnTiming(keep);
    const prune = <T,>(state: Record<string, T>): Record<string, T> => Object.fromEntries(Object.entries(state).filter(([id]) => keep.has(id)));
    for (const id of new Set([...conversationsRef.current.map(item => item.id), ...Object.keys(messagesByConversationRef.current)])) {
      if (keep.has(id)) continue;
      historyReadsRef.current.invalidate(id); contextUsageReadsRef.current.invalidate(id);
      historyLoadingRequestsRef.current.delete(id); liveTranscriptSessionsRef.current.delete(id);
    }
    messagesByConversationRef.current = prune(messagesByConversationRef.current);
    pruneSessionAttention(keep);
    setMessagesByConversation(prune);
    setRunningByConversation(prune);
    setTeamFlowsByConversation(prune); setTeamFlowLoadingByConversation(prune); setTeamFlowActionByConversation(prune);
    setContextWindowUsageByConversation(prune); setGoalByConversation(prune); setGoalCancellingByConversation(prune);
    setConnectionRecoveryByConversation(prune);
    setMessageHistoryLoadingIds(current => new Set([...current].filter(id => keep.has(id))));
    setConversations((current) =>
      mergeLoadedConversationsPreservingLocalTitles(current, loadedConversations, startedWith),
    );
    setActiveConversationId((current) =>
      navigationRevisionRef.current !== navigation || current !== activeAtStart || loadedConversations.some((item) => item.id === current)
        ? current
        : Object.values(preparedConversationsRef.current).some(
            (item) => item.id === current,
          )
          ? current
          : '',
    );
  }, [pruneSessionAttention]);

  const reloadSkills = useCallback(async () => {
    const loadedSkills = await fetchSkills();
    setSkills(loadedSkills);
    return loadedSkills;
  }, []);

  useCapabilityCatalogRefresh(useCallback(async (isCurrent: () => boolean) => {
    const loaded = await fetchSkills();
    if (isCurrent()) setSkills(loaded);
  }, [fetchSkills]), {
    enabled: requestContext.runtimeReady !== false && (!requestContext.deferSkillDiscovery || initialListSettled),
    initial: true,
  });


  const loadSkillDetail = useCallback(
    (skillName: string): Promise<SkillDetail> => fetchSkillDetail(skillName),
    [],
  );

  const loadTeamFlow = useCallback(
    async (sessionId = activeConversationId, options?: { silent?: boolean }) => {
      const normalized = sessionId.trim();
      if (!normalized || requestContext.teamModeEnabled !== true) {
        return null;
      }
      if (!options?.silent) {
        setTeamFlowLoadingByConversation((current) => ({
          ...current,
          [normalized]: true,
        }));
      }
      try {
        const flow = await fetchTeamFlow(normalized);
        setTeamFlowsByConversation((current) => ({
          ...current,
          [normalized]: flow,
        }));
        return flow;
      } catch (caught) {
        if (!isNotFoundLikeError(caught)) {
          if (!options?.silent) {
            setError(errorMessage(caught));
          }
        }
        setTeamFlowsByConversation((current) => ({
          ...current,
          [normalized]: null,
        }));
        return null;
      } finally {
        if (!options?.silent) {
          setTeamFlowLoadingByConversation((current) => ({
            ...current,
            [normalized]: false,
          }));
        }
      }
    },
    [activeConversationId, requestContext.teamModeEnabled],
  );

  const mergeTeamFlowStreamEvent = useCallback(
    (sessionId: string, event: TeamFlowStreamEvent) => {
      const normalized = (event.sessionId ?? sessionId).trim();
      if (!normalized) {
        return;
      }
      setTeamFlowsByConversation((current) => ({
        ...current,
        [normalized]: mergeTeamFlowEvent(current[normalized], event, normalized),
      }));
    },
    [],
  );

  const subscribeGoalTurn = useCallback((sessionId: string, turnId: string, resultInSource = false) => {
    const normalizedSessionId = sessionId.trim();
    const normalizedTurnId = turnId.trim();
    if (!normalizedSessionId || !normalizedTurnId || controllersRef.current[normalizedSessionId]) {
      return;
    }
    const current = goalTurnControllersRef.current[normalizedSessionId];
    if (current?.turnId === normalizedTurnId) {
      if (resultInSource) current.resultInSource = true;
      return;
    }
    current?.controller.abort();
    const controller = new AbortController();
    const subscription = { turnId: normalizedTurnId, controller, resultInSource };
    goalTurnControllersRef.current[normalizedSessionId] = subscription;
    const assistantId = `goal-turn-${normalizedTurnId}`;
    let terminalSnapshot: TurnTerminalSnapshot | null = null;
    let finalAssistantText = '';
    let terminalAttentionPromise: Promise<void> | undefined;
    const initialCursor = goalTurnCursorRef.current[normalizedTurnId] ?? {
      sequence: 0,
      lastEventId: '',
    };
    const ensureAssistant = (timing?: { createdAt?: string; startedAt?: string }) => {
      setMessagesByConversation((state) =>
        ensureBackgroundTurnAssistant(
          state,
          normalizedSessionId,
          assistantId,
          normalizedTurnId,
          timing,
        ),
      );
    };
    const streamBuffer = createFrameStreamBuffers(
      (delta, route, release) => {
        ensureAssistant({ createdAt: route.createdAt });
        setMessagesByConversation((state) =>
          appendAssistantDelta(
            state,
            normalizedSessionId,
            assistantId,
            delta,
            route,
            release,
          ),
        );
      },
      { shouldAnimate: () => viewActiveRef.current && activeConversationIdRef.current === normalizedSessionId,
        checkpoint: initialCursor.sequence > 0 && goalStreamCheckpointsRef.current[normalizedSessionId]?.turnId === normalizedTurnId
          ? goalStreamCheckpointsRef.current[normalizedSessionId].checkpoint : undefined,
        replace: (content, route) => setMessagesByConversation(state =>
          replaceAssistantStreamContent(state, normalizedSessionId, assistantId, content, route)),
      },
    );
    markSessionRunning(normalizedSessionId, normalizedTurnId);
    void streamTurnEvents({
      sessionId: normalizedSessionId,
      turnId: normalizedTurnId,
      afterSequence: initialCursor.sequence,
      lastEventId: initialCursor.lastEventId,
      signal: controller.signal,
      onEventCursor: (cursor) => {
        const previous = goalTurnCursorRef.current[normalizedTurnId];
        goalTurnCursorRef.current[normalizedTurnId] = {
          sequence: Math.max(previous?.sequence ?? 0, cursor.sequence),
          lastEventId: cursor.eventId || previous?.lastEventId || '',
        };
      },
      onConversationTitle: (title, generation) => applyConversationTitle(normalizedSessionId, title, generation),
      onStart: (start) => {
        const userMessages = start.userMessages;
        if (userMessages?.length) {
          setMessagesByConversation(state => mergeMessages(state, normalizedSessionId, userMessages));
        }
        ensureAssistant({ createdAt: start.createdAt, startedAt: start.createdAt });
        markSessionRunning(normalizedSessionId, start.turnId || normalizedTurnId);
      },
      onDelta: (delta, chunk) => streamBuffer.push(delta, chunk),
      onAssistantSegmentCompleted: (content, chunk) => {
        if (chunk.finalResponse) finalAssistantText = content;
        void streamBuffer.completeSegment(content, chunk);
      },
      onExecution: (update) => {
        if (isTurnGuidanceBoundary(update)) {
          streamBuffer.flushToolBoundary();
          ensureAssistant();
          setMessagesByConversation((state) =>
            applyAssistantSegmentBoundary(
              state,
              normalizedSessionId,
              assistantId,
              update,
            ),
          );
        }
      },
      onAssistantRevision: (revision) => {
        if (revision.channel && revision.channel !== 'assistant') return;
        if (revision.reason === 'assistant_final') finalAssistantText = revision.content ?? '';
        ensureAssistant();
        const route = {
          messageId: revision.messageId ?? '',
          assistantSegmentIndex: revision.assistantSegmentIndex,
          turnId: revision.turnId ?? normalizedTurnId,
        };
        const animateFinal = revision.reason === 'assistant_final' && Boolean(revision.content);
        streamBuffer.flushToolBoundary(animateFinal ? route : undefined);
        streamBuffer.reset(route, animateFinal ? '' : revision.content ?? '');
        setMessagesByConversation((state) =>
          applyAssistantRevision(
            state,
            normalizedSessionId,
            assistantId,
            animateFinal ? { ...revision, content: '' } : revision,
          ),
        );
        if (animateFinal) {
          void streamBuffer.completeRoute(revision.content ?? '', route);
        }
      },
      onToolExecution: (execution) => {
        streamBuffer.flushToolBoundary();
        ensureAssistant();
        applyGoalExecution(normalizedSessionId, execution);
        setMessagesByConversation((state) =>
          appendToolExecution(state, normalizedSessionId, assistantId, execution),
        );
      },
      onTaskPlanUpdate: (update) => {
        ensureAssistant();
        setMessagesByConversation((state) =>
          applyTaskPlanUpdate(
            state,
            normalizedSessionId,
            assistantId,
            update,
          ),
        );
      },
      onInteractiveRequest: (interaction) => {
        setPendingInteraction((current) => keepFirstPendingInteraction(
          current,
          {
            ...interaction,
            sessionId: interaction.sessionId ?? normalizedSessionId,
          },
          activeConversationIdRef.current,
        ));
        syncInteractionAttention(normalizedSessionId, interaction, normalizedTurnId);
      },
      onFinalAssistantText: (text, chunk) => {
        finalAssistantText = text;
        ensureAssistant({ createdAt: chunk.createdAt });
        void streamBuffer.completeRoute(text, chunk).then(() => {
          setMessagesByConversation((state) =>
            markLocalAssistantTurnCompleted(
              state,
              normalizedSessionId,
              assistantId,
              new Date().toISOString(),
              chunk,
              text,
            ),
          );
        });
      },
      onDone: (terminal) => {
        terminalSnapshot = withTerminalTurnId(terminal, normalizedTurnId);
        // Delivery must not wait for the transport's final history reconciliation.
        if (!controller.signal.aborted && !subscription.resultInSource) {
          terminalAttentionPromise ??= markTurnAttention(normalizedSessionId, terminalSnapshot, finalAssistantText);
        }
        terminalTurnIdsRef.current.add(normalizedTurnId);
        if (goalStreamCheckpointsRef.current[normalizedSessionId]?.turnId === normalizedTurnId) {
          delete goalStreamCheckpointsRef.current[normalizedSessionId];
        }
        clearConnectionRecovery(normalizedSessionId);
        markSessionDone(normalizedSessionId);
        setPendingInteraction((current) =>
          current?.sessionId === normalizedSessionId ? null : current,
        );
        if (!terminal.stopped && terminal.status === 'completed') {
          void streamBuffer.releaseTerminal();
        } else {
          void streamBuffer.flushAllStreaming();
        }
        setMessagesByConversation(state => applyTurnTerminalSnapshot(state, normalizedSessionId, assistantId, terminal));
      },
      onMessages: (nextMessages, finalSnapshot) => {
        void (finalSnapshot
          ? streamBuffer.releaseTerminal()
          : streamBuffer.flushAllStreaming()).then(() => {
          setMessagesByConversation((state) =>
            finalSnapshot
              ? mergeFinalStreamMessages(state, normalizedSessionId, nextMessages, {
                  turnId: normalizedTurnId,
                  temporaryMessageIds: [assistantId],
                  toolSourceMessageId: assistantId,
                })
              : mergeMessages(state, normalizedSessionId, nextMessages),
          );
        });
      },
      onTeamFlowEvent: (event) => mergeTeamFlowStreamEvent(normalizedSessionId, event),
      onSubagentDispatch: (event) => emitSubagentDispatch({
        ...event,
        parentSessionId: event.parentSessionId || normalizedSessionId,
      }),
      onThinking: (event) => {
        if (requestContext.reasoningTraceVisible !== true) return;
        window.dispatchEvent(new CustomEvent('cardbush:thinking', {
          detail: { ...event, sessionId: backend.scope && !backend.keepRunningOnUnmount ? `${backend.scope}:${normalizedSessionId}` : normalizedSessionId },
        }));
      },
      onConnectionState: (update) =>
        applyConnectionRecoveryUpdate(normalizedSessionId, update),
      onContextWindowUsage: (usage) =>
        mergeContextWindowUsage(normalizedSessionId, usage),
      onWorkflowEvent: (event) => {
        window.dispatchEvent(new CustomEvent('cardbush:workflow-event', {
          detail: { ...event, sessionId: event.sessionId || normalizedSessionId },
        }));
      },
      onReplayReset: () => {
        delete goalTurnCursorRef.current[normalizedTurnId];
      },
    })
      .catch((caught) => {
        if (!controller.signal.aborted) {
          console.warn('[cardbush:goal] turn event stream ended', {
            sessionId: normalizedSessionId,
            turnId: normalizedTurnId,
            error: errorMessage(caught),
          });
        }
      })
      .finally(async () => {
        await terminalAttentionPromise;
        await streamBuffer.flushAllStreaming();
        if (!terminalTurnIdsRef.current.has(normalizedTurnId) &&
            goalTurnControllersRef.current[normalizedSessionId]?.controller === controller) {
          goalStreamCheckpointsRef.current[normalizedSessionId] = { turnId: normalizedTurnId, checkpoint: streamBuffer.checkpoint() };
        }
        streamBuffer.dispose();
        const historyRead = beginHistoryRead(normalizedSessionId);
        const loaded = await fetchSessionMessages(normalizedSessionId, {
          includeSuperseded: true,
        }).catch(() => null);
        const allowLive = loaded?.latestTurn?.turnId === normalizedTurnId;
        if (loaded && isHistoryReadCurrent(historyRead, undefined, allowLive)) {
          applyHistoryRead(historyRead, loaded.messages, undefined, allowLive);
        }
        const refreshedGoal = await refreshGoal(normalizedSessionId);
        if (
          goalTurnControllersRef.current[normalizedSessionId]?.controller === controller
        ) {
          delete goalTurnControllersRef.current[normalizedSessionId];
          if (!controllersRef.current[normalizedSessionId]) {
            clearSessionRunning(normalizedSessionId);
          }
        }
        if (!terminalSnapshot && !controller.signal.aborted && !subscription.resultInSource) {
          await markTurnAttention(
            normalizedSessionId,
            matchingTerminalSnapshot(loaded?.latestTurn, normalizedTurnId),
            finalAssistantText || refreshedGoal?.statusReason || refreshedGoal?.objective || '',
            refreshedGoal,
          );
        }
        if (backend.keepRunningOnUnmount && terminalTurnIdsRef.current.has(normalizedTurnId) && !controllersRef.current[normalizedSessionId]) {
          scheduleQueuedMessage(normalizedSessionId, normalizedTurnId);
        }
      });
  }, [
    applyConnectionRecoveryUpdate,
    applyGoalExecution,
    applyConversationTitle,
    clearConnectionRecovery,
    clearSessionRunning,
    scheduleQueuedMessage,
    markSessionAttention,
    syncInteractionAttention,
    markTurnAttention,
    markSessionDone,
    markSessionRunning,
    mergeContextWindowUsage,
    mergeTeamFlowStreamEvent,
    refreshGoal,
    beginHistoryRead,
    isHistoryReadCurrent,
    applyHistoryRead,
  ]);

  const refreshActiveSession = useCallback(async (options?: { silent?: boolean }) => {
    const sessionId = activeConversationId.trim();
    if (!sessionId) {
      await reloadConversations();
      return;
    }
    const finishLoading = options?.silent ? () => undefined : beginHistoryLoading(sessionId);
    try {
      if (!await loadSessionHistory(sessionId)) return;
      void loadTeamFlow(sessionId, { silent: true }).catch(() => null);
      void refreshGoal(sessionId).catch(() => undefined);
      void reloadConversations().catch(() => undefined);
      if (!options?.silent && activeConversationIdRef.current === sessionId) {
        setError(null);
      }
    } catch (caught) {
      if (!options?.silent && activeConversationIdRef.current === sessionId) {
        setError(errorMessage(caught));
      }
      throw caught;
    } finally {
      finishLoading();
    }
  }, [
    activeConversationId,
    loadTeamFlow,
    refreshGoal,
    reloadConversations,
    loadSessionHistory,
    beginHistoryLoading,
  ]);

  // Editor and ordinary chat views share a session. Returning to either view
  // must refresh history even when that transcript was previously cached.
  const editorConversation = activeConversation?.metadata?.creation_workspace === true || activeConversation?.metadata?.team_workspace === true;
  useEffect(() => {
    if (!editorConversation || backend.watchSession || requestContext.viewActive === false || requestContext.runtimeReady === false) return;
    const sessionId = activeConversationId;
    if (!sessionId || controllersRef.current[sessionId]) return;
    let alive = true;
    void loadSessionHistory(sessionId).catch(caught => { if (alive) setError(errorMessage(caught)); });
    return () => { alive = false; };
  }, [editorConversation, backend, activeConversationId, requestContext.viewActive, requestContext.runtimeReady, loadSessionHistory]);

  // Reattach to work owned by the host, using the same stream handlers as local
  // background turns. Closing this view never cancels a service-owned job.
  useEffect(() => {
    if (!backend.watchSession || !activeConversationId || requestContext.viewActive === false || requestContext.runtimeReady === false) return;
    let alive = true, revision: string | undefined, reading = false;
    const sessionId = activeConversationId;
    let watchFailure: RuntimeConnectionUpdate | undefined;
    const clearWatchFailure = () => {
      const recovered = watchFailure;
      watchFailure = undefined;
      if (!recovered) return;
      setConnectionRecoveryByConversation(current => {
        // Status polling cannot prove that a separate provider/event stream has
        // recovered. Only dismiss the notice published by this watcher.
        if (current[sessionId] !== recovered) return current;
        const next = { ...current };
        delete next[sessionId];
        return next;
      });
    };
    const stop = backend.watchSession(sessionId, state => {
      if (!alive) return;
      // Idle/completed sessions may never change revision or emit another event.
      clearWatchFailure();
      // Host-owned work is already running while its history is being loaded.
      // Reflect that immediately so Stop and queue/guidance remain available.
      if (state.activeTurnId && !terminalTurnIdsRef.current.has(state.activeTurnId)
        && (activeTurnIdsRef.current[sessionId] !== state.activeTurnId || !sendingSessionsRef.current.has(sessionId))) {
        // Status alone does not own the transcript: load its existing history
        // before the event subscriber takes over snapshot protection.
        markSessionRunning(sessionId, state.activeTurnId, false);
      }
      if (backend.queue) {
        if (state.queueState && !queueLockRequests.current.has(sessionId)) applyQueueLockState(sessionId, state.queueState);
        queuedMessagesRef.current = state.queued;
        setQueuedMessages(current => JSON.stringify(current) === JSON.stringify(state.queued) ? current : state.queued);
      }
      if (reading) return;
      const changed = revision !== state.revision;
      const attach = state.activeTurnId && !controllersRef.current[sessionId] &&
        goalTurnControllersRef.current[sessionId]?.turnId !== state.activeTurnId;
      if (!changed && !attach) return;
      reading = true;
      void (async () => {
        if (changed && !controllersRef.current[sessionId]) await refreshActiveSession({ silent: true });
        if (!alive) return;
        revision = state.revision;
        if (state.activeTurnId) subscribeGoalTurn(sessionId, state.activeTurnId);
      })().catch(caught => { if (alive) setError(errorMessage(caught)); }).finally(() => { reading = false; });
    }, caught => {
      if (!alive) return;
      const failure: RuntimeConnectionUpdate = {
        state: 'retrying', source: 'network', sessionId,
        message: errorMessage(caught), createdAt: new Date().toISOString(),
      };
      watchFailure = failure;
      setConnectionRecoveryByConversation(current => ({ ...current, [sessionId]: failure }));
    });
    return () => { alive = false; stop(); clearWatchFailure(); };
  }, [backend, activeConversationId, requestContext.viewActive, requestContext.runtimeReady, refreshActiveSession, subscribeGoalTurn, markSessionRunning, applyQueueLockState]);

  // Notifications can arrive while the previous read is in flight, or after a
  // short turn has already finished. Preserve both updates and committed history.
  const automationHistoryRef = useRef(new Map<string, string>());
  const eventAttention = useCallback((item: ConversationEventResult) => {
    if (attentionByConversationRef.current[item.sourceId]?.kind === 'interaction') return;
    markSessionAttention(item.sourceId, item.status === 'failed' || item.status === 'interrupted' ? 'error' : 'completed',
      item.summary || item.title, item.turnId, undefined, 'event');
  }, [markSessionAttention]);
  const { receive: receiveEventResults, unreadEventResults, latestEventArrival } = useConversationEventInbox(eventAttention);
  const inbox = useMemo(() => workspaceInbox(attentionByConversation, unreadEventResults), [attentionByConversation, unreadEventResults]);
  useEffect(() => {
    if (backend.scope || requestContext.runtimeReady === false) return;
    return observeConversationEvents(async (state, reloadList, signal) => {
      receiveEventResults(state);
      let refreshHistory = false;
      for (const job of state.jobs) {
        // Older clients also persisted isolated results as session completion hints.
        const hint = attentionByConversationRef.current[job.sessionId];
        if (hint?.turnId && hint.kind !== 'interaction' && job.runs.some(run =>
          run.sessionId && run.sessionId !== job.sessionId && run.turnId === hint.turnId)) clearSessionAttention(job.sessionId, hint.kind);
        const run = job.runs.at(-1);
        const sessionId = run?.sessionId ?? job.sessionId;
        if (run?.status === 'running') {
          const resultInSource = sessionId !== job.sessionId && state.sessions.some(source => source.id === job.sessionId);
          subscribeGoalTurn(sessionId, run.turnId, resultInSource);
        }
        if (!run || run.status === 'running' || run.status === 'queued' || sessionId !== activeConversationId ||
            controllersRef.current[sessionId] || goalTurnControllersRef.current[sessionId]) continue;
        const key = `${run.id}:${run.status}`;
        if (automationHistoryRef.current.get(job.id) !== key) refreshHistory = true;
      }
      if (refreshHistory) {
        await refreshActiveSession({ silent: true });
        if (!signal.aborted) for (const job of state.jobs) {
          const run = job.runs.at(-1);
          if (run && (run.sessionId ?? job.sessionId) === activeConversationId && run.status !== 'running' && run.status !== 'queued') automationHistoryRef.current.set(job.id, `${run.id}:${run.status}`);
        }
      } else if (reloadList) await reloadConversations();
    });
  }, [backend.scope, requestContext.runtimeReady, activeConversationId, refreshActiveSession, subscribeGoalTurn, reloadConversations, receiveEventResults, clearSessionAttention]);

  useEffect(() => {
    const sessionId = activeConversationId.trim();
    if (!sessionId) {
      setPendingInteraction(null);
      return;
    }
    setPendingInteraction((current) =>
      current?.sessionId === sessionId ? current : null,
    );
    let cancelled = false;
    let revision = 0;
    const refresh = () => {
      const current = ++revision;
      void fetchPendingInteraction(sessionId)
      .then((interaction) => {
        if (!cancelled && current === revision) {
          setPendingInteraction(interaction);
          syncInteractionAttention(sessionId, interaction);
        }
      })
      .catch(() => undefined);
    };
    const unsubscribe = onRuntimeInteractionsChanged(changedSession => { if (changedSession === sessionId) refresh(); });
    refresh();
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [activeConversationId, syncInteractionAttention]);

  useEffect(() => {
    const sessionId = activeConversationId.trim();
    const goalId = activeGoal?.goalId.trim() ?? '';
    if (
      !goalAvailable ||
      !sessionId ||
      !goalId ||
      activeGoal?.status !== 'active'
    ) {
      return;
    }

    let cancelled = false;
    let timer: number | undefined;

    const schedule = (delay = goalPollingDelayMs()) => {
      if (cancelled) return;
      timer = window.setTimeout(() => void poll(), delay);
    };

    const poll = async () => {
      const historyRead = beginHistoryRead(sessionId);
      try {
        const [sessionRequest, goalsRequest, interactionRequest] =
          await Promise.allSettled([
            fetchSessionMessages(sessionId, { includeSuperseded: true }),
            fetchExperimentalGoals(sessionId),
            fetchPendingInteraction(sessionId),
          ]);
        if (cancelled) return;

        if (sessionRequest.status === 'fulfilled' && isHistoryReadCurrent(historyRead)) {
          const sessionResult = sessionRequest.value;
          applyHistoryRead(historyRead, sessionResult.messages, mergePolledMessagesPreservingLocalState);
          if (!controllersRef.current[sessionId]) {
            clearSessionRunning(sessionId);
          }
        }

        if (goalsRequest.status === 'fulfilled') {
          const goals = goalsRequest.value;
          const latestGoal =
            goals.find((item) => item.goalId === goalId) ??
            currentExperimentalGoal(goals) ??
            null;
          setGoalByConversation((current) => ({
            ...current,
            [sessionId]: latestGoal,
          }));
        }

        if (interactionRequest.status === 'fulfilled') {
          const interaction = interactionRequest.value;
          setPendingInteraction((current) =>
            !current || current.sessionId === sessionId ? interaction : current,
          );
        }
      } finally {
        schedule();
      }
    };

    const handleVisibilityChange = () => {
      if (timer) window.clearTimeout(timer);
      schedule(document.visibilityState === 'visible' ? 0 : goalPollingDelayMs());
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    schedule(goalPollingDelayMs());
    return () => {
      cancelled = true;
      if (timer) window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [
    activeConversationId,
    activeGoal?.goalId,
    activeGoal?.status,
    clearSessionRunning,
    goalAvailable,
    markSessionRunning,
    subscribeGoalTurn,
    beginHistoryRead,
    isHistoryReadCurrent,
    applyHistoryRead,
  ]);

  useEffect(() => {
    if (requestContext.teamModeEnabled !== true) {
      return;
    }
    void loadTeamFlow(activeConversationId, { silent: true });
  }, [activeConversationId, loadTeamFlow, requestContext.teamModeEnabled]);

  const openConversation = useCallback(
    (conversationId: string) => {
      const normalized = conversationId.trim();
      if (
        !normalized ||
        (!conversations.some((item) => item.id === normalized) &&
          !Object.values(preparedConversationsRef.current).some(
            (item) => item.id === normalized,
          ))
      ) {
        return;
      }
      setMessageHistoryLoading(
        normalized,
        conversations.some((item) => item.id === normalized) &&
          messagesByConversation[normalized] === undefined,
      );
      setActiveConversationId(normalized);
      navigationRevisionRef.current++;
      clearSessionAttention(normalized, 'completed');
    },
    [
      clearSessionAttention,
      conversations,
      messagesByConversation,
      setMessageHistoryLoading,
    ],
  );

  const clearConversationSelection = useCallback(() => {
    navigationRevisionRef.current++;
    const current = activeConversationIdRef.current.trim();
    if (current) setMessageHistoryLoading(current, false);
    setActiveConversationId('');
    selectConversationModel('', '', backend.scope);
    setPendingInteraction(null);
    setError(null);
  }, [setMessageHistoryLoading, backend.scope]);

  const prepareConversation = useCallback((
    projectDir?: string,
    initialTitle?: string,
    projectId?: string,
  ) => {
    const normalizedProjectDir = projectDir?.trim() || undefined;
    const normalizedProjectId = projectId?.trim() || undefined;
    const scope: ConversationScope = normalizedProjectDir
      ? {
          mode: 'project',
          projectId: normalizedProjectId,
          projectDir: normalizedProjectDir,
        }
      : { mode: 'task' };
    const existing = Object.values(preparedConversationsRef.current).find(
      (conversation) => conversationMatchesScope(conversation, scope),
    );
    const draft = existing ?? localConversation(
      normalizedProjectDir,
      initialTitle,
      normalizedProjectId,
    );
    if (!existing) {
      const next = {
        ...preparedConversationsRef.current,
        [draft.id]: draft,
      };
      preparedConversationsRef.current = next;
      setPreparedConversationsById(next);
    }
    setMessagesByConversation((current) => ({
      ...current,
      [draft.id]: current[draft.id] ?? [],
    }));
    setMessageHistoryLoading(draft.id, false);
    navigationRevisionRef.current++;
    if (!backend.scope && !activeConversationIdRef.current) adoptDraftConversationStyle(draft.id);
    if (!activeConversationIdRef.current) adoptDraftConversationSource(draft.id, backend.keepRunningOnUnmount ? undefined : backend.scope);
    if (!activeConversationIdRef.current) adoptDraftConversationModel(draft.id, selectedModel, backend.scope);
    if (!activeConversationIdRef.current) adoptConversationDraft(draft.id, backend.scope);
    setActiveConversationId(draft.id);
    setError(null);
    return draft;
  }, [backend.scope, setMessageHistoryLoading, selectedModel]);

  const persistPreparedConversation = useCallback(async (
    conversation: ConversationSummary,
    firstMessage?: string,
  ): Promise<ConversationSummary> => {
    const prepared = Object.values(preparedConversationsRef.current).find(
      (item) => item.id === conversation.id,
    );
    if (!prepared) return conversation;
    const inFlight = conversationCreationPromisesRef.current.get(prepared.id);
    if (inFlight) return inFlight;

    const creation = (async () => {
      let created: ConversationSummary;
      try {
        const autoTitle = shouldAutoTitleConversation(prepared.title, prepared.id);
        const provisionalTitle = autoTitle && firstMessage ? conversationTitleFromUserText(firstMessage) : undefined;
        created = await createConversation({
          sessionId: prepared.id,
          title: provisionalTitle || prepared.title,
          ...(autoTitle ? { metadata: { titleGeneration: 'pending' } } : {}),
          projectId: conversationProjectId(prepared) || undefined,
          projectDir: conversationProjectDir(prepared) || undefined,
        });
      } catch (caught) {
        const existing = (await fetchConversations().catch(() => []))
          .find((item) => item.id === prepared.id);
        if (!existing) throw caught;
        created = existing;
      }
      const synced: ConversationSummary = {
        ...prepared,
        ...created,
        id: prepared.id,
        projectId:
          created.projectId ?? (conversationProjectId(prepared) || undefined),
        projectDir:
          created.projectDir ?? (conversationProjectDir(prepared) || undefined),
        title: mergeSyncedConversationTitle(
          prepared.title,
          created.title,
          prepared.id,
        ),
      };
      setConversations((current) => [
        synced,
        ...current.filter((item) => item.id !== synced.id),
      ]);
      const nextPrepared = Object.fromEntries(
        Object.entries(preparedConversationsRef.current)
          .filter(([, item]) => item.id !== prepared.id),
      );
      preparedConversationsRef.current = nextPrepared;
      setPreparedConversationsById(nextPrepared);
      return synced;
    })();
    conversationCreationPromisesRef.current.set(prepared.id, creation);
    try {
      return await creation;
    } catch (caught) {
      if (activeConversationIdRef.current === prepared.id) setError(errorMessage(caught));
      throw caught;
    } finally {
      if (conversationCreationPromisesRef.current.get(prepared.id) === creation) {
        conversationCreationPromisesRef.current.delete(prepared.id);
      }
    }
  }, []);

  const startConversation = useCallback(async (
    projectDir?: string,
    initialTitle?: string,
    projectId?: string,
  ) => {
    const optimistic = localConversation(projectDir, initialTitle, projectId);
    if (!activeConversationIdRef.current) adoptDraftConversationModel(optimistic.id, selectedModel, backend.scope);
    if (!activeConversationIdRef.current) adoptConversationDraft(optimistic.id, backend.scope);
    setConversations((current) => [
      optimistic,
      ...current.filter((item) => item.id !== optimistic.id),
    ]);
    setMessagesByConversation((current) => ({
      ...current,
      [optimistic.id]: current[optimistic.id] ?? [],
    }));
    setMessageHistoryLoading(optimistic.id, false);
    navigationRevisionRef.current++;
    setActiveConversationId(optimistic.id);
    setError(null);

    void createConversation({
      sessionId: optimistic.id,
      title: optimistic.title,
      projectId,
      projectDir,
    })
      .then((created) => {
        const synced = {
          ...created,
          id: optimistic.id,
          projectId: created.projectId ?? projectId,
          projectDir: created.projectDir ?? projectDir,
        };
        setConversations((current) =>
          current.map((item) =>
            item.id === optimistic.id
              ? {
                  ...item,
                  ...synced,
                  id: optimistic.id,
                  title: mergeSyncedConversationTitle(item.title, synced.title, optimistic.id),
                }
              : item,
          ),
        );
      })
      .catch(() => undefined);

    return optimistic;
  }, [setMessageHistoryLoading, selectedModel, backend.scope]);

  const openStoredConversation = useCallback(async (conversationId: string, { allowPromotion = true } = {}) => {
    const normalized = conversationId.trim();
    if (!normalized) return false;
    const revision = ++navigationRevisionRef.current;
    try {
      // Visible sessions need no promotion write. A late promotion response may
      // update the list, but must not steal a newer navigation selection.
      const existing = conversationsRef.current.find(item => item.id === normalized);
      // An inbox click can precede list hydration. Resolve its visible source
      // without changing any stored session's visibility.
      const conversation = existing ?? (allowPromotion
        ? await updateConversation({ sessionId: normalized, metadata: { hidden: false } })
        : (await fetchConversations()).find(item => item.id === normalized));
      if (!conversation) return false;
      setConversations(current => [conversation, ...current.filter(item => item.id !== normalized)]);
      if (navigationRevisionRef.current !== revision) return false;
      setMessageHistoryLoading(normalized, messagesByConversationRef.current[normalized] === undefined);
      setActiveConversationId(normalized);
      clearSessionAttention(normalized, 'completed');
      setError(null);
      return true;
    } catch (caught) {
      if (navigationRevisionRef.current === revision) setError(errorMessage(caught));
      return false;
    }
  }, [clearSessionAttention, setMessageHistoryLoading]);

  const deleteConversation = useCallback(async (conversationId: string) => {
    const title = conversationsRef.current.find(item => item.id === conversationId)?.title || conversationId;
    const t = uiText(languageRef.current);
    const choice = await confirmWithOption({
      title: t('useCardbushChat.deleteConversation'),
      message: t('useCardbushChat.deleteScheduledTasksAreUnaffected', { title }),
      confirmLabel: t('sessionTrash.move'),
      cancelLabel: t('agentConnectionForm.cancel'),
      option: {
        label: t('sessionTrash.retain', { days: SESSION_RETENTION_DAYS }),
        uncheckedMessage: t('sessionTrash.warn', { title }),
        uncheckedConfirmLabel: t('sessionTrash.permanent'),
      },
    });
    if (!choice) return;
    const keep = choice === 'checked';
    setError(null);
    try {
      if (!await deleteConversationApi(conversationId, keep ? 'trash' : 'permanent')) throw new Error(t('sessionTrash.failed'));
    } catch (caught) {
      setError(errorMessage(caught));
      return;
    }
    if (!keep) selectConversationModel('', conversationId, backend.scope);
    notifyConversationDeleted(conversationId, backend.scope);
    transcriptVisitsRef.current.delete(conversationId);
    historyReadsRef.current.invalidate(conversationId.trim());
    contextUsageReadsRef.current.invalidate(conversationId.trim());
    clearSessionAttention(conversationId);
    setMessageHistoryLoading(conversationId, false);
    setConversations((current) => current.filter((item) => item.id !== conversationId));
    setActiveConversationId((active) => active === conversationId ? '' : active);
    setMessagesByConversation((current) => {
      const next = { ...current };
      delete next[conversationId];
      return next;
    });
  }, [clearSessionAttention, setMessageHistoryLoading, backend.scope]);

  const renameConversation = useCallback(async (conversationId: string, title: string) => {
    const normalizedId = conversationId.trim();
    const nextTitle = title.trim();
    if (!normalizedId || !nextTitle) return false;
    const previous = conversationsRef.current.find((item) => item.id === normalizedId);
    if (!previous) return false;
    if (previous.title.trim() === nextTitle) return true;
    setConversations((current) =>
      current.map((item) =>
        item.id === normalizedId ? { ...item, title: nextTitle, metadata: { ...item.metadata, titleGeneration: 'manual' } } : item,
      ),
    );
    try {
      const synced = await updateConversation({ sessionId: normalizedId, title: nextTitle });
      setConversations((current) =>
        current.map((item) =>
          item.id === normalizedId
            ? {
                ...item,
                ...synced,
                id: normalizedId,
                title: synced.title?.trim() || nextTitle,
              }
            : item,
        ),
      );
      setError(null);
      return true;
    } catch (caught) {
      setConversations((current) =>
        current.map((item) =>
          item.id === normalizedId && item.title === nextTitle
            ? { ...item, title: previous.title, metadata: previous.metadata }
            : item,
        ),
      );
      setError(errorMessage(caught));
      return false;
    }
  }, []);

  const setConversationProject = useCallback(async (
    conversationId: string,
    projectDir: string | null,
    projectId?: string | null,
  ) => {
    const sessionId = conversationId.trim();
    if (!sessionId) return;
    if (workspaceSwitchesRef.current.has(sessionId)) return workspaceSwitchesRef.current.get(sessionId);
    if (sendingSessionsRef.current.has(sessionId) || activeTurnIdsRef.current[sessionId] ||
      conversationCreationPromisesRef.current.has(sessionId) || queuedMessagesRef.current.some(item => queuedMessageConversationId(item) === sessionId)) {
      const caught = new Error(uiText()('useCardbushChat.wait_for_this_conversation_to_finish_before'));
      setError(caught.message);
      throw caught;
    }
    const normalizedProjectDir = projectDir?.trim() || undefined;
    const normalizedProjectId = projectId === undefined
      ? undefined
      : projectId?.trim() || null;
    const draft = preparedConversationsRef.current[sessionId];
    if (draft) {
      const updatedDraft: ConversationSummary = {
        ...draft,
        projectId: normalizedProjectId || undefined,
        projectDir: normalizedProjectDir,
        workspaceContext: undefined,
        metadata: {
          ...(draft.metadata ?? {}),
          workspace_mode: normalizedProjectDir ? 'project' : 'task',
          project_id: normalizedProjectId,
          projectDir: normalizedProjectDir ?? null, project_dir: normalizedProjectDir ?? null,
          user_project_dir: normalizedProjectDir ?? null, userProjectDir: normalizedProjectDir ?? null,
          workspace_dir: normalizedProjectDir ?? null, workspaceDir: normalizedProjectDir ?? null,
          task_dir: null, session_workspace_dir: null, runtimeWorkspace: null,
        },
      };
      const nextPrepared = { ...preparedConversationsRef.current, [sessionId]: updatedDraft };
      preparedConversationsRef.current = nextPrepared;
      setPreparedConversationsById(nextPrepared);
      setError(null);
      return;
    }
    const switching = (async () => {
      try {
        const synced = await switchConversationWorkspace(sessionId, normalizedProjectDir ?? null, normalizedProjectId ?? null);
        // Publish only the committed binding; errors cannot leave a misleading project label.
        conversationsRef.current = conversationsRef.current.map(item => item.id === sessionId ? synced : item);
        setConversations(current => current.map(item => item.id === sessionId ? synced : item));
        setError(null);
      } catch (caught) {
        setError(errorMessage(caught));
        throw caught;
      } finally { workspaceSwitchesRef.current.delete(sessionId); }
    })();
    workspaceSwitchesRef.current.set(sessionId, switching);
    return switching;
  }, []);

  const relocateProjectConversations = useCallback(async (
    projectId: string,
    previousProjectDir: string,
    nextProjectDir: string,
  ) => {
    const normalizedProjectId = projectId.trim();
    const previousRoot = previousProjectDir.trim();
    const nextRoot = nextProjectDir.trim();
    if (!normalizedProjectId || !previousRoot || !nextRoot) {
      throw new Error(uiText()('useCardbushChat.project_relocation_requires_an_id_and_both'));
    }
    const targets = conversationsRef.current.filter((conversation) => {
      const sessionProjectId = conversationProjectId(conversation);
      if (sessionProjectId) return sessionProjectId === normalizedProjectId;
      const sessionProjectDir = conversationProjectDir(conversation);
      return Boolean(sessionProjectDir && samePath(sessionProjectDir, previousRoot));
    });
    const completed: ConversationSummary[] = [];
    try {
      for (const snapshot of targets) {
        const aliases = appendProjectPathAlias(
          snapshot.metadata?.project_path_aliases,
          previousRoot,
          nextRoot,
        );
        const synced = await updateConversation({
          sessionId: snapshot.id,
          projectId: normalizedProjectId,
          projectDir: nextRoot,
          metadata: { project_path_aliases: aliases },
        });
        completed.push(snapshot);
        setConversations((current) => current.map((item) =>
          item.id === snapshot.id
            ? {
                ...item,
                ...synced,
                id: snapshot.id,
                projectId: normalizedProjectId,
                projectDir: nextRoot,
                workspaceContext: undefined,
              }
            : item,
        ));
      }
    } catch (caught) {
      for (const snapshot of completed.reverse()) {
        await updateConversation({
          sessionId: snapshot.id,
          projectId: conversationProjectId(snapshot) || null,
          projectDir: conversationProjectDir(snapshot) || null,
          metadata: {
            project_path_aliases: snapshot.metadata?.project_path_aliases ?? null,
          },
        }).catch(() => undefined);
      }
      setConversations((current) => current.map((item) =>
        completed.find((snapshot) => snapshot.id === item.id) ?? item,
      ));
      throw caught;
    }

    const nextPrepared = Object.fromEntries(
      Object.entries(preparedConversationsRef.current).map(([sessionId, draft]) => {
        const draftProjectId = conversationProjectId(draft);
        const draftProjectDir = conversationProjectDir(draft);
        if (
          draftProjectId !== normalizedProjectId &&
          !(draftProjectDir && samePath(draftProjectDir, previousRoot))
        ) {
          return [sessionId, draft];
        }
        const updated: ConversationSummary = {
          ...draft,
          projectId: normalizedProjectId,
          projectDir: nextRoot,
          metadata: {
            ...(draft.metadata ?? {}),
            project_id: normalizedProjectId,
          },
        };
        return [sessionId, updated];
      }),
    );
    preparedConversationsRef.current = nextPrepared;
    setPreparedConversationsById(nextPrepared);
    return targets.length;
  }, []);

  const recoverInterruptedSession = useCallback(async ({
    sessionId,
    turnId,
    signal,
    reason,
  }: {
    sessionId: string;
    turnId?: string;
    signal: AbortSignal;
    reason: string;
  }) => {
    let failedAttempts = 0;
    const deadline = Date.now() + 10 * 60 * 1000;
    while (!signal.aborted && Date.now() < deadline) {
      const nextRetryMs = failedAttempts > 0
        ? Math.min(800 * (2 ** (failedAttempts - 1)), 5000)
        : 0;
      setConnectionRecoveryByConversation((current) => ({
        ...current,
        [sessionId]: {
          state: 'retrying',
          source: 'network',
          sessionId,
          turnId,
          attempt: failedAttempts + 1,
          nextRetryMs,
          reason,
          createdAt: new Date().toISOString(),
        },
      }));
      if (nextRetryMs > 0) {
        await waitForRecoveryDelay(nextRetryMs);
      }
      if (signal.aborted) {
        return false;
      }
      try {
        const historyRead = beginHistoryRead(sessionId);
        const sessionResult = await fetchSessionMessages(sessionId, {
          includeSuperseded: true,
        });
        if (signal.aborted) return false;
        // A committed terminal for this exact Turn may reconcile a disconnected
        // live projection. An older Turn may not replace that projection.
        const allowLive = Boolean(turnId && sessionResult.latestTurn?.turnId === turnId);
        if (!isHistoryReadCurrent(historyRead, undefined, allowLive)) {
          failedAttempts += 1;
          if (failedAttempts >= 5) break;
          continue;
        }
        applyHistoryRead(historyRead, sessionResult.messages, undefined, allowLive);
        failedAttempts = 0;
        setConnectionRecoveryByConversation((current) => ({
          ...current,
          [sessionId]: undefined,
        }));
        void reloadConversations().catch(() => undefined);
        return sessionResult;
      } catch {
        failedAttempts += 1;
        if (failedAttempts >= 5) {
          break;
        }
      }
    }
    if (!signal.aborted) {
      setConnectionRecoveryByConversation((current) => ({
        ...current,
        [sessionId]: {
          state: 'failed',
          source: 'network',
          sessionId,
          turnId,
          attempt: Math.max(1, failedAttempts),
          reason,
          createdAt: new Date().toISOString(),
        },
      }));
    }
    return false;
  }, [reloadConversations, beginHistoryRead, isHistoryReadCurrent, applyHistoryRead]);

  const sendMessage = useCallback(
    async (text: UserPromptInput, queuedConversation?: ConversationSummary, queuedTeamId?: string, queuedTeamName?: string, sourceSnapshot?: boolean, queuedDelivery?: { item: QueuedChatMessage; automatic: boolean }, onAccepted?: () => void) => {
      // Capture the target conversation before attachment preparation can yield.
      const queuedModel = queuedDelivery?.item.modelId;
      if (queuedModel && !availableModels.some(config => config.id === queuedModel)) {
        setError(uiText(languageRef.current)('useCardbushChat.configureAModelInSettingsFirst'));
        return;
      }
      const turnModel = queuedModel ?? resolveConversationModelId(availableModels, queuedConversation?.id ?? activeConversationId, backend.scope, defaultModelId);
      const turnReasoningLevel = queuedDelivery?.item.reasoningLevel ?? resolveModelReasoningEffort(modelConfigFor(managedModelConfigs, turnModel) ?? {}) ?? 'default';
      const sourceEnabled = sourceSnapshot ?? resolveConversationSource(queuedConversation?.id ?? activeConversation?.id, backend.keepRunningOnUnmount ? undefined : backend.scope);
      const prompt = readUserPrompt(text);
      const trimmed = prompt.text.trim();
      if (!trimmed) {
        return;
      }
      const targetSessionId = queuedConversation?.id ?? activeConversationId;
      if (targetSessionId && turnModel && !queuedModel) selectConversationModel(turnModel, targetSessionId, backend.scope);
      const outbound = { ...splitStreamAttachmentMentions(trimmed), promptContext: prompt.context };
      const optimisticAttachments = await chatAttachmentsFromOutbound(outbound, !backend.scope);
      const attachments = streamAttachmentsForVision(
        outbound,
        requestContext.standardImageInputEnabled === true,
      );
      const visibleUserInput =
        outbound.displayInput ||
        optimisticAttachments.map((attachment) => attachment.name).join(', ') ||
        outbound.userInput;
      if (!turnModel.trim()) {
        setError(uiText(languageRef.current)('useCardbushChat.configureAModelInSettingsFirst'));
        return;
      }
      let candidate =
        queuedConversation ??
        activeConversation ??
        prepareConversation();
      const sessionId = candidate.id;
      if (!readConversationModel(sessionId, backend.scope)) selectConversationModel(turnModel, sessionId, backend.scope);
      const switching = workspaceSwitchesRef.current.get(sessionId);
      if (switching) {
        try { await switching; } catch { return; }
      }
      candidate = conversationsRef.current.find(item => item.id === sessionId) ?? preparedConversationsRef.current[sessionId] ?? candidate;
      const selectedTeam = selectedTeamReference(trimmed);
      const turnTeamId = (selectedTeam?.id ?? queuedTeamId ?? requestContext.selectedTeamId)?.trim() || undefined;
      const turnTeamName = (selectedTeam?.title ?? queuedTeamName ?? requestContext.selectedTeamName)?.trim() || undefined;
      setConnectionRecoveryByConversation((current) => ({
        ...current,
        [sessionId]: undefined,
      }));
      const previousMessages = messagesByConversation[sessionId] ?? [];
      const titleSource = firstUserTitleSource(previousMessages, visibleUserInput);
      // Keep the queue item until all async preparation finishes. A late lock,
      // edit, removal or competing turn must not consume or duplicate it.
      if (queuedDelivery && (!queuedMessagesRef.current.some(item => item.id === queuedDelivery.item.id) ||
          queuedDelivery.automatic && getQueueLocks()[sessionId] || isSessionSending(sessionId))) return;
      if (isSessionSending(sessionId)) {
        if (backend.queue) {
          try {
            await backend.queue.enqueue({ sessionId, userInput: outbound.userInput, promptContext: outbound.promptContext, model: selectedModelName(managedModelConfigs, turnModel),
              modelConfig: modelConfigFor(managedModelConfigs, turnModel), uiLanguage: languageRef.current,
              permissionMode, subagentPermissionRouting, reasoningLevel: turnReasoningLevel, referencePlanMode, sourceEnabled,
              files: attachments.files, images: attachments.images, attachments: optimisticAttachments,
              standardImageInputEnabled: requestContext.standardImageInputEnabled,
              disabledSkills: [...(requestContext.disabledSkillNames ?? [])] });
            onAccepted?.();
            setError(null);
          } catch (caught) { setError(errorMessage(caught)); }
          return;
        }
        enqueueMessage({
          id: `queued-${crypto.randomUUID()}`,
          text: trimmed,
          promptContext: outbound.promptContext,
          sourceEnabled,
          conversation: candidate,
          createdAt: new Date().toISOString(),
          teamId: turnTeamId,
          teamName: turnTeamName,
          modelId: turnModel,
          reasoningLevel: turnReasoningLevel,
        });
        onAccepted?.();
        return;
      }
      if (queuedDelivery) removeQueuedMessage(queuedDelivery.item.id);
      markSessionRunning(sessionId);
      const teamInstructions = turnTeamId ? teamReferenceInstructions(turnTeamId) : undefined;
      const retryMessage = backend.isSubmissionRetry?.(sessionId, outbound.userInput, outbound.promptContext)
        ? (messagesByConversationRef.current[sessionId] ?? []).filter(message => message.role === 'user' && message.metadata?.message_delivery === 'failed').at(-1)
        : undefined;
      const userMessageId = retryMessage?.id ?? `user-${crypto.randomUUID()}`;
      const submittedAt = new Date().toISOString();
      const userMessage: ChatMessage = {
        id: userMessageId,
        clientMessageId: userMessageId,
        role: 'user',
        content: outbound.displayInput,
        conversationId: sessionId,
        createdAt: submittedAt,
        attachments:
          optimisticAttachments.length > 0 ? optimisticAttachments : undefined,
        status: 'pending',
        metadata: {
          ...promptContextMetadata({ text: outbound.displayInput, context: outbound.promptContext }),
          message_delivery: 'pending',
          sourceEnabled,
          ...(turnTeamId ? { team_id: turnTeamId, team_name: turnTeamName ?? turnTeamId } : {}),
        },
      };
      const assistantId = `assistant-${crypto.randomUUID()}`;
      const assistantMessage: ChatMessage = {
        id: assistantId,
        role: 'assistant',
        content: '',
        conversationId: sessionId,
        createdAt: submittedAt,
        metadata: {
          optimistic_request_id: userMessage.id,
        },
      };

      setMessagesByConversation((current) => ({
        ...current,
        [sessionId]: [...(current[sessionId] ?? []).filter(message => message.id !== userMessageId), userMessage, assistantMessage],
      }));
      setConversations((current) =>
        upsertConversationPreview(
          current,
          candidate,
          visibleUserInput,
          titleSource,
        ),
      );
      setError(null);
      const controller = new AbortController();
      const streamBuffer = createFrameStreamBuffers(
        (delta, route, release) => {
          setMessagesByConversation((current) =>
            appendAssistantDelta(current, sessionId, assistantId, delta, route, release),
          );
        },
        { shouldAnimate: () => viewActiveRef.current && activeConversationIdRef.current === sessionId,
          replace: (content, route) => setMessagesByConversation(current =>
            replaceAssistantStreamContent(current, sessionId, assistantId, content, route)),
        },
      );
      controllersRef.current[sessionId] = controller;
      let finalSnapshotPromise: Promise<void> | null = null;
      let terminalAttentionPromise: Promise<void> | undefined;
      let finalAssistantText = '';
      let streamStarted = false;
      let terminalSnapshot: TurnTerminalSnapshot | null = null;

      try {
        // Paint the pending message and install its cancellation/read fences
        // before filesystem or remote session creation can delay the first send.
        const conversation = await persistPreparedConversation(candidate, titleSource);
        controller.signal.throwIfAborted();
        const projectDir = conversationProjectRequestDir(conversation);
        const workspaceDir = conversationWorkspaceRoot(conversation);
        persistAutoConversationTitle(conversation, titleSource);
        await streamChat({
          sessionId,
          userInput: outbound.userInput,
          promptContext: outbound.promptContext,
          sourceEnabled,
          submittedAt,
          model: selectedModelName(managedModelConfigs, turnModel),
          modelConfig: modelConfigFor(managedModelConfigs, turnModel),
          projectDir,
          workspaceDir,
          teamInstructions,
          uiLanguage: languageRef.current,
          disabledSkills: [...(requestContext.disabledSkillNames ?? [])],
          referencePlanMode,
          permissionMode,
          subagentPermissionRouting,
          reasoningLevel: turnReasoningLevel,
          reasoningTraceVisible: requestContext.reasoningTraceVisible === true,
          interactiveRequestsEnabled:
            requestContext.interactiveRequestsAvailable === true,
          standardImageInputEnabled: requestContext.standardImageInputEnabled === true,
          browserPrivacyMode: requestContext.browserPrivacyMode === true,
          teamModeEnabled: Boolean(turnTeamId),
          teamId: turnTeamId,
          terminalRuntime: requestContext.terminalRuntime,
          disabledTools: normalizeDisabledToolNames(requestContext.disabledToolNames),
          images: attachments.images,
          files: attachments.files,
          attachments: optimisticAttachments,
          signal: controller.signal,
          onConversationTitle: (title, generation) => applyConversationTitle(sessionId, title, generation),
          onStart: (start) => {
            streamStarted = true;
            onAccepted?.();
            markSessionRunning(sessionId, start.turnId);
            void refreshGoal(sessionId);
            setMessagesByConversation((current) =>
              markOptimisticChatRequestAccepted(
                assignTurnToLocalMessages(current, sessionId, start.turnId, [
                  userMessage.id,
                  assistantId,
                ], {
                  messageId: start.messageId ?? '',
                  assistantSegmentIndex: start.assistantSegmentIndex,
                  turnId: start.turnId,
                  createdAt: start.createdAt,
                }, start.userMessageId, start.userMessageMetadata),
                sessionId,
                userMessage.id,
              ),
            );
          },
          onDelta: (delta, chunk) => {
            streamBuffer.push(delta, chunk);
          },
          onAssistantSegmentCompleted: (content, chunk) => {
            void streamBuffer.completeSegment(content, chunk);
          },
          onExecution: (update) => {
            if (isTurnGuidanceBoundary(update)) {
              streamBuffer.flushToolBoundary();
              setMessagesByConversation((current) =>
                applyAssistantSegmentBoundary(
                  current,
                  sessionId,
                  assistantId,
                  update,
                ),
              );
            }
          },
          onAssistantRevision: (revision) => {
            if (revision.channel && revision.channel !== 'assistant') {
              return;
            }
            // A revision is a hard assistant-segment boundary. Drain any token
            // text already received for the prior segment before resetting its
            // animation buffer, otherwise a short pre-tool sentence can vanish.
            const route = {
              messageId: revision.messageId ?? '',
              assistantSegmentIndex: revision.assistantSegmentIndex,
              turnId: revision.turnId ?? activeTurnIdsRef.current[sessionId] ?? '',
            };
            const animateFinal = revision.reason === 'assistant_final' && Boolean(revision.content);
            streamBuffer.flushToolBoundary(animateFinal ? route : undefined);
            streamBuffer.reset(route, animateFinal ? '' : revision.content ?? '');
            setMessagesByConversation((current) =>
              applyAssistantRevision(
                current,
                sessionId,
                assistantId,
                animateFinal ? { ...revision, content: '' } : revision,
              ),
            );
            if (animateFinal) {
              finalSnapshotPromise = streamBuffer.completeRoute(revision.content ?? '', route);
            }
          },
          onToolExecution: (execution) => {
            streamBuffer.flushToolBoundary();
            applyGoalExecution(sessionId, execution);
            setMessagesByConversation((current) =>
              appendToolExecution(current, sessionId, assistantId, execution),
            );
          },
          onContextWindowUsage: (usage) => {
            mergeContextWindowUsage(sessionId, usage);
          },
          onTaskPlanUpdate: (update) => {
            setMessagesByConversation((current) =>
              applyTaskPlanUpdate(current, sessionId, assistantId, update),
            );
          },
          onInteractiveRequest: (interaction) => {
            setPendingInteraction((current) => keepFirstPendingInteraction(
              current,
              {
                ...interaction,
                sessionId: interaction.sessionId ?? sessionId,
              },
              activeConversationIdRef.current,
            ));
            syncInteractionAttention(sessionId, interaction, activeTurnIdsRef.current[sessionId]);
          },
          onFinalAssistantText: (text, chunk) => {
            finalAssistantText = text;
            finalSnapshotPromise = streamBuffer.completeRoute(text, chunk).then(() => {
              setMessagesByConversation((current) =>
                markLocalAssistantTurnCompleted(
                  current,
                  sessionId,
                  assistantId,
                  new Date().toISOString(),
                  chunk,
                  text,
                ),
              );
            });
          },
          onDone: (terminal) => {
            clearConnectionRecovery(sessionId);
            markSessionDone(sessionId);
            setPendingInteraction((current) =>
              current?.sessionId === sessionId ? null : current,
            );
            terminalSnapshot = withTerminalTurnId(
              terminal,
              activeTurnIdsRef.current[sessionId],
            );
            if (!controller.signal.aborted) {
              terminalAttentionPromise ??= markTurnAttention(sessionId, terminalSnapshot, finalAssistantText);
            }
            if (terminalSnapshot.turnId) {
              terminalTurnIdsRef.current.add(terminalSnapshot.turnId);
            }
            const terminalReveal = !terminalSnapshot.stopped && terminalSnapshot.status === 'completed'
              ? streamBuffer.releaseTerminal()
              : streamBuffer.flushAllStreaming();
            finalSnapshotPromise ??= terminalReveal;
            setMessagesByConversation((current) =>
              applyTurnTerminalSnapshot(
                current,
                sessionId,
                assistantId,
                terminalSnapshot!,
              ),
            );
          },
          onMessages: (nextMessages, finalSnapshot) => {
            if (finalSnapshot) {
              const turnId = activeTurnIdsRef.current[sessionId];
              finalSnapshotPromise = streamBuffer.releaseTerminal().then(() => {
                setMessagesByConversation((current) =>
                  mergeFinalStreamMessages(current, sessionId, nextMessages, {
                    turnId,
                    temporaryMessageIds: [userMessage.id, assistantId],
                    toolSourceMessageId: assistantId,
                  }),
                );
              });
              return;
            }
            void streamBuffer.flushAllStreaming().then(() => {
              setMessagesByConversation((current) =>
                mergeMessages(current, sessionId, nextMessages),
              );
            });
          },
          onTeamFlowEvent: (event) => {
            mergeTeamFlowStreamEvent(sessionId, event);
          },
          onSubagentDispatch: (event) => {
            emitSubagentDispatch({
              ...event,
              parentSessionId: event.parentSessionId || sessionId,
            });
          },
          onThinking: (event) => {
            if (requestContext.reasoningTraceVisible !== true) return;
            window.dispatchEvent(new CustomEvent('cardbush:thinking', {
              detail: { ...event, sessionId: backend.scope && !backend.keepRunningOnUnmount ? `${backend.scope}:${sessionId}` : sessionId },
            }));
          },
          onConnectionState: (update) => {
            applyConnectionRecoveryUpdate(sessionId, update);
          },
          onWorkflowEvent: (event) => {
            window.dispatchEvent(new CustomEvent('cardbush:workflow-event', {
              detail: { ...event, sessionId: event.sessionId || sessionId },
            }));
          },
        });
        await terminalAttentionPromise;
        if (finalSnapshotPromise) {
          await finalSnapshotPromise;
        }
        await loadTeamFlow(sessionId, { silent: true }).catch(() => null);
        const historyRead = beginHistoryRead(sessionId);
        const loadedMessages = await fetchMessages(sessionId, {
          includeSuperseded: true,
        }).catch(() => null);
        if (loadedMessages && loadedMessages.length > 0) {
          applyHistoryRead(historyRead, loadedMessages);
        }
        void reloadConversations().catch(() => undefined);
      } catch (caught) {
        if (isPendingInteractionConflictError(caught)) {
          setMessagesByConversation((current) => ({
            ...current,
            [sessionId]: (current[sessionId] ?? []).filter(
              (item) => item.id !== userMessage.id && item.id !== assistantId,
            ),
          }));
          if (activeConversationIdRef.current === sessionId) setError(null);
          return;
        }
        if (!streamStarted) {
          setMessagesByConversation((current) =>
            markOptimisticChatRequestFailed(
              current,
              sessionId,
              userMessage.id,
              assistantId,
            ),
          );
          if (!controller.signal.aborted) {
            if (activeConversationIdRef.current === sessionId) setError(errorMessage(caught));
            markSessionAttention(
              sessionId,
              'error',
              errorMessage(caught),
              activeTurnIdsRef.current[sessionId] ?? '',
            );
          }
          console.warn('[cardbush:chat] request ended before SSE start', {
            sessionId,
            clientMessageId: userMessage.id,
            aborted: controller.signal.aborted,
            error: errorMessage(caught),
          });
          return;
        }
        if (!controller.signal.aborted) {
          const turnId = activeTurnIdsRef.current[sessionId];
          if (isNetworkTransportError(caught)) {
            const recovered = await recoverInterruptedSession({
              sessionId,
              turnId,
              signal: controller.signal,
              reason: rawErrorMessage(caught),
            });
            if (activeConversationIdRef.current === sessionId) setError(recovered ? null : errorMessage(caught));
            if (recovered) {
              await markTurnAttention(sessionId,
                terminalSnapshot ?? matchingTerminalSnapshot(recovered.latestTurn, turnId), finalAssistantText);
            } else if (!controller.signal.aborted) {
              markSessionAttention(sessionId, 'error', errorMessage(caught), turnId);
            }
            return;
          }
          const historyRead = beginHistoryRead(sessionId);
          const loaded = await fetchSessionMessages(sessionId, {
            includeSuperseded: true,
          }).catch(() => null);
          const recoveredTerminal = terminalSnapshot ?? matchingTerminalSnapshot(loaded?.latestTurn, turnId);
          if (loaded && loaded.messages.length > 0) {
            applyHistoryRead(historyRead, loaded.messages, undefined, Boolean(recoveredTerminal));
            void reloadConversations().catch(() => undefined);
          }
          if (controller.signal.aborted) return;
          if (recoveredTerminal) {
            if (activeConversationIdRef.current === sessionId) setError(null);
            await markTurnAttention(sessionId, recoveredTerminal, finalAssistantText);
          } else {
            if (activeConversationIdRef.current === sessionId) setError(errorMessage(caught));
            markSessionAttention(sessionId, 'error', errorMessage(caught), turnId);
          }
        }
      } finally {
        await streamBuffer.flushAllStreaming();
        streamBuffer.dispose();
        const terminalTurnId = activeTurnIdsRef.current[sessionId] ?? '';
        if (controllersRef.current[sessionId] === controller) {
          delete controllersRef.current[sessionId];
          clearSessionRunning(sessionId);
        }
        if (terminalTurnId) terminalTurnIdsRef.current.delete(terminalTurnId);
        scheduleQueuedMessage(sessionId, terminalTurnId);
      }
    },
    [
      activeConversation,
      activeConversationId,
      availableModels,
      backend.scope,
      defaultModelId,
      applyGoalExecution,
      beginHistoryRead,
      applyHistoryRead,
      applyConnectionRecoveryUpdate,
      clearConnectionRecovery,
      clearSessionRunning,
      scheduleQueuedMessage,
      enqueueMessage,
      isSessionSending,
      loadTeamFlow,
      markSessionAttention,
      syncInteractionAttention,
      markTurnAttention,
      markSessionDone,
      markSessionRunning,
      mergeTeamFlowStreamEvent,
      mergeContextWindowUsage,
      reloadConversations,
      refreshGoal,
      recoverInterruptedSession,
      managedModelConfigs,
      messagesByConversation,
      applyConversationTitle,
      persistAutoConversationTitle,
      requestContext.disabledSkillNames,
      requestContext.disabledToolNames,
      requestContext.browserPrivacyMode,
      requestContext.interactiveRequestsAvailable,
      requestContext.reasoningTraceVisible,
      requestContext.teamModeEnabled,
      requestContext.selectedTeamId,
      requestContext.selectedTeamName,
      requestContext.selectedTeamInstructions,
      requestContext.standardImageInputEnabled,
      referencePlanMode,
      permissionMode,
      persistPreparedConversation,
      prepareConversation,
      subagentPermissionRouting,
      reasoningLevel,
      selectedModel,
      skills,
    ],
  );

  const voiceGuidanceRef = useRef<(message: ChatMessage, text: string) => Promise<boolean>>(async () => false);
  const prepareVoiceRequest = useCallback(async (fixedSessionId?: string) => {
    if (backend.scope) throw new Error(uiText()('useCardbushChat.realtime_delegation_requires_a_local_conversation'));
    const voiceModel = resolveConversationModelId(availableModels, fixedSessionId ?? activeConversationId, backend.scope, defaultModelId);
    if (!voiceModel.trim()) throw Object.assign(new Error(uiText()('useCardbushChat.configure_an_agent_model_first')), { code: 'realtime_model_required' });
    const conversation = fixedSessionId ? { id: fixedSessionId } as ConversationSummary
      : await persistPreparedConversation(activeConversation ?? prepareConversation(undefined, uiText()('useCardbushChat.voice_task')));
    return {
      ...conversationAgentModel(managedModelConfigs, voiceModel, conversation.id),
      projectDir: conversationProjectRequestDir(conversation), workspaceDir: conversationWorkspaceRoot(conversation),
      teamInstructions: requestContext.teamModeEnabled === true ? requestContext.selectedTeamInstructions : undefined, uiLanguage: languageRef.current,
      disabledSkills: [...(requestContext.disabledSkillNames ?? [])], referencePlanMode,
      ...(fixedSessionId === PERSONAL_ASSISTANT_SESSION ? readAssistantPermissions() : { permissionMode, subagentPermissionRouting }),
      interactiveRequestsEnabled: requestContext.interactiveRequestsAvailable === true,
      standardImageInputEnabled: requestContext.standardImageInputEnabled === true,
      teamModeEnabled: requestContext.teamModeEnabled === true, teamId: requestContext.selectedTeamId,
      disabledTools: normalizeDisabledToolNames(requestContext.disabledToolNames),
    };
  }, [backend.scope, activeConversationId, availableModels, defaultModelId, activeConversation, prepareConversation, persistPreparedConversation,
    managedModelConfigs, requestContext, referencePlanMode, permissionMode, subagentPermissionRouting, reasoningLevel]);
  const voiceAgent = useMemo(() => {
    const executor = createRealtimeAgentExecutor(prepareVoiceRequest, () => activeConversation?.id ?? '');
    executor.pin = async target => {
      const config = await prepareVoiceRequest();
      const conversation = conversationsRef.current.find(item => item.id === config.sessionId) ?? preparedConversationsRef.current[config.sessionId]
        ?? { id: config.sessionId, title: uiText()('useCardbushChat.voice_conversation'), preview: '', updatedAt: new Date().toISOString(), projectDir: config.projectDir };
      const pinned: VoiceTarget = { ...target, sessionId: config.sessionId,
        agent: createRealtimeAgentExecutor(async () => config, () => config.sessionId),
        send: (text, options) => {
          const turnId = activeTurnIdsRef.current[config.sessionId];
          if (options?.immediate && turnId && sendingSessionsRef.current.has(config.sessionId)) return voiceGuidanceRef.current({
            id: `voice-anchor-${turnId}`, role: 'assistant', content: '', conversationId: config.sessionId, turnId,
          }, text);
          return submissionReceipt(accepted => sendMessage(text, conversation, undefined, undefined, undefined, undefined, accepted));
        },
      };
      pinned.refresh = () => ({ ...pinned, messages: messagesByConversationRef.current[config.sessionId] ?? [],
        sending: sendingSessionsRef.current.has(config.sessionId), activeTurnId: activeTurnIdsRef.current[config.sessionId],
        stopping: stoppingRequestsRef.current.has(config.sessionId) });
      return pinned.refresh();
    };
    return executor;
  }, [prepareVoiceRequest, activeConversation?.id, sendMessage]);
  useEffect(() => {
    if (backend.scope) return;
    const append = (event: Event) => {
      const { sessionId, entry, streaming, discarded } = (event as CustomEvent<{sessionId: string; entry: ConversationEntry; streaming?: boolean; discarded?: string}>).detail;
      if (discarded) {
        setMessagesByConversation(current => ({...current, [sessionId]: (current[sessionId] ?? []).filter(item => item.id !== discarded || item.status !== 'streaming')}));
        return;
      }
      const additions = journalMessages([entry], sessionId, streaming);
      if (!additions.length) return;
      setMessagesByConversation(current => {
        const previous = current[sessionId] ?? [], index = previous.findIndex(item => item.id === entry.id);
        if (index >= 0 && streaming && previous[index].status !== 'streaming') return current;
        const next = previous.slice();
        if (index < 0) next.push(...additions); else next[index] = additions[0];
        return { ...current, [sessionId]: next };
      });
    };
    window.addEventListener('cardbush:conversation-entry', append);
    return () => window.removeEventListener('cardbush:conversation-entry', append);
  }, [backend.scope]);

  const sendVoiceMessage = useCallback((text: string) => submissionReceipt(accepted =>
    sendMessage(text, undefined, undefined, undefined, undefined, undefined, accepted)), [sendMessage]);

  const retryFailedUserMessage = useCallback(
    async (message: ChatMessage) => {
      if (String(message.metadata?.message_delivery ?? '').trim() !== 'failed') {
        return;
      }
      const sessionId =
        message.conversationId?.trim() || activeConversationId.trim();
      if (!sessionId || isSessionSending(sessionId)) {
        return;
      }
      const conversation =
        conversations.find((item) => item.id === sessionId) ??
        (activeConversation?.id === sessionId ? activeConversation : undefined);
      if (!conversation) {
        setError(uiText(languageRef.current)('useCardbushChat.theOriginalConversationWasNotFoundSo'));
        return;
      }
      const projectPathAliases = conversationProjectPathAliases(conversation);
      const attachmentMentions = (message.attachments ?? [])
        .map((attachment) => attachment.path?.trim() ?? '')
        .filter(Boolean)
        .map((pathValue) => `@${remapProjectPath(pathValue, projectPathAliases)}`);
      const retryText = [...attachmentMentions, message.content.trim()]
        .filter(Boolean)
        .join('\n');
      if (!retryText) {
        return;
      }
      setMessagesByConversation((current) => ({
        ...current,
        [sessionId]: (current[sessionId] ?? []).filter(
          (candidate) => candidate.id !== message.id,
        ),
      }));
      await sendMessage({ text: retryText, context: readUserPrompt(message.content, message.metadata).context }, conversation, undefined, undefined, message.metadata?.sourceEnabled !== false);
    },
    [
      activeConversation,
      activeConversationId,
      conversations,
      isSessionSending,
      sendMessage,
    ],
  );

  useEffect(() => {
    sendMessageRef.current = sendMessage;
  }, [sendMessage]);

  useEffect(() => {
    const listener = (event: Event) => {
      const { sessionId, hostId, text, resolve, reject } = (event as CustomEvent).detail;
      if ((hostId ?? '') !== (backend.scope ? `${backend.scope}:${sessionId}` : '')) return;
      const conversation = conversationsRef.current.find(item => item.id === sessionId);
      if (!conversation || typeof text !== 'string' || !text.trim() || text.length > 32_000) { reject(new Error(uiText()('useCardbushChat.the_conversation_is_unavailable'))); return; }
      if (sendingSessionsRef.current.has(sessionId)) { reject(new Error(uiText()('useCardbushChat.wait_for_the_current_task_to_finish'))); return; }
      // This event is dispatched only after confirmation in the host UI, outside the sandbox.
      void sendMessageRef.current(text, conversation).catch(reject);
      resolve();
    };
    window.addEventListener('cardbush:mcp-app-message', listener);
    return () => window.removeEventListener('cardbush:mcp-app-message', listener);
  }, []);

  const runControlAssistantStream = useCallback(
    async ({
      conversation,
      initialMessages,
      rollbackMessages,
      tempAssistant,
      startedMessageIds,
      temporaryMessageIds,
      stream,
    }: {
      conversation: ConversationSummary;
      initialMessages: ChatMessage[];
      rollbackMessages: ChatMessage[];
      tempAssistant: ChatMessage;
      startedMessageIds?: string[];
      temporaryMessageIds?: string[];
      stream: (
        controller: AbortController,
        handlers: {
          onStart: (start: import('../types').StreamStart) => void;
          onDelta: (delta: string, chunk: AssistantStreamChunk) => void;
          onAssistantSegmentCompleted: (
            content: string,
            chunk: AssistantStreamChunk,
          ) => void;
          onExecution: (update: StreamExecutionUpdate) => void;
          onAssistantRevision: (revision: AssistantRevision) => void;
          onToolExecution: (execution: ChatToolExecution) => void;
          onContextWindowUsage: (usage: RuntimeContextWindowUsage) => void;
          onTaskPlanUpdate: (update: TaskPlanStreamUpdate) => void;
          onInteractiveRequest: (interaction: PendingInteraction) => void;
          onFinalAssistantText: (text: string, chunk: AssistantStreamChunk) => void;
          onDone: (terminal: TurnTerminalSnapshot) => void;
          onMessages: (messages: ChatMessage[], finalSnapshot: boolean) => void;
          onTeamFlowEvent: (event: TeamFlowStreamEvent) => void;
          onSubagentDispatch: (event: SubagentDispatchEvent) => void;
          onThinking: (event: import('../types').ThinkingStreamEvent) => void;
          onConnectionState: (update: RuntimeConnectionUpdate) => void;
          onWorkflowEvent: (event: TeamWorkflowStreamEvent) => void;
        },
      ) => Promise<void>;
    }) => {
      const sessionId = conversation.id;
      const controller = new AbortController();
      let finalSnapshot: ChatMessage[] | null = null;
      const streamBuffer = createFrameStreamBuffers(
        (delta, route, release) => {
          setMessagesByConversation((current) =>
            appendAssistantDelta(
              current,
              sessionId,
              tempAssistant.id,
              delta,
              route,
              release,
            ),
          );
        },
        { shouldAnimate: () => viewActiveRef.current && activeConversationIdRef.current === sessionId,
          replace: (content, route) => setMessagesByConversation(current =>
            replaceAssistantStreamContent(current, sessionId, tempAssistant.id, content, route)),
        },
      );
      const startIds = new Set(startedMessageIds ?? [tempAssistant.id]);
      const replacementIds = temporaryMessageIds ?? [tempAssistant.id];
      let finalSnapshotPromise: Promise<void> | null = null;
      let terminalAttentionPromise: Promise<void> | undefined;
      let finalAssistantText = '';
      let streamStarted = false;
      let terminalSnapshot: TurnTerminalSnapshot | null = null;
      controllersRef.current[sessionId] = controller;
      markSessionRunning(sessionId);
      setError(null);
      setMessagesByConversation((current) => ({
        ...current,
        [sessionId]: initialMessages,
      }));
      setConversations((current) =>
        upsertConversationPreview(
          current,
          conversation,
          conversationPreviewFromMessages(initialMessages),
        ),
      );

      try {
        await stream(controller, {
          onStart: (start) => {
            streamStarted = true;
            markSessionRunning(sessionId, start.turnId);
            void refreshGoal(sessionId);
            const startedAt = start.createdAt;
            setMessagesByConversation((current) => ({
              ...current,
              [sessionId]: (current[sessionId] ?? initialMessages).map((item) =>
                startIds.has(item.id)
                  ? markLocalMessageTurnStarted(
                      applyAssistantStreamRoute(
                        { ...item, turnId: start.turnId, conversationId: sessionId,
                          ...(item.role === 'user' && start.userMessageId ? { messageId: start.userMessageId } : {}),
                          ...(item.role === 'user' && start.userMessageMetadata ? { metadata: { ...item.metadata, ...start.userMessageMetadata } } : {}) },
                        item.role === 'assistant'
                          ? {
                              messageId: start.messageId ?? '',
                              assistantSegmentIndex: start.assistantSegmentIndex,
                              turnId: start.turnId,
                              createdAt: start.createdAt,
                            }
                          : undefined,
                      ),
                      startedAt,
                    )
                  : item,
              ),
            }));
          },
          onDelta: (delta, chunk) => {
            streamBuffer.push(delta, chunk);
          },
          onAssistantSegmentCompleted: (content, chunk) => {
            void streamBuffer.completeSegment(content, chunk);
          },
          onExecution: (update) => {
            if (isTurnGuidanceBoundary(update)) {
              streamBuffer.flushToolBoundary();
              setMessagesByConversation((current) =>
                applyAssistantSegmentBoundary(
                  current,
                  sessionId,
                  tempAssistant.id,
                  update,
                ),
              );
            }
          },
          onAssistantRevision: (revision) => {
            if (revision.channel && revision.channel !== 'assistant') {
              return;
            }
            const route = {
              messageId: revision.messageId ?? '',
              assistantSegmentIndex: revision.assistantSegmentIndex,
              turnId: revision.turnId ?? activeTurnIdsRef.current[sessionId] ?? '',
            };
            const animateFinal = revision.reason === 'assistant_final' && Boolean(revision.content);
            streamBuffer.flushToolBoundary(animateFinal ? route : undefined);
            streamBuffer.reset(route, animateFinal ? '' : revision.content ?? '');
            setMessagesByConversation((current) =>
              applyAssistantRevision(
                current,
                sessionId,
                tempAssistant.id,
                animateFinal ? { ...revision, content: '' } : revision,
              ),
            );
            if (animateFinal) {
              finalSnapshotPromise = streamBuffer.completeRoute(revision.content ?? '', route);
            }
          },
          onToolExecution: (execution) => {
            streamBuffer.flushToolBoundary();
            applyGoalExecution(sessionId, execution);
            setMessagesByConversation((current) =>
              appendToolExecution(current, sessionId, tempAssistant.id, execution),
            );
          },
          onContextWindowUsage: (usage) => {
            mergeContextWindowUsage(sessionId, usage);
          },
          onTaskPlanUpdate: (update) => {
            setMessagesByConversation((current) =>
              applyTaskPlanUpdate(current, sessionId, tempAssistant.id, update),
            );
          },
          onInteractiveRequest: (interaction) => {
            setPendingInteraction((current) => keepFirstPendingInteraction(
              current,
              {
                ...interaction,
                sessionId: interaction.sessionId ?? sessionId,
              },
              activeConversationIdRef.current,
            ));
            syncInteractionAttention(sessionId, interaction, activeTurnIdsRef.current[sessionId]);
          },
          onFinalAssistantText: (text, chunk) => {
            finalAssistantText = text;
            finalSnapshotPromise = streamBuffer.completeRoute(text, chunk).then(() => {
              setMessagesByConversation((current) =>
                markLocalAssistantTurnCompleted(
                  current,
                  sessionId,
                  tempAssistant.id,
                  new Date().toISOString(),
                  chunk,
                  text,
                ),
              );
            });
          },
          onDone: (terminal) => {
            clearConnectionRecovery(sessionId);
            markSessionDone(sessionId);
            setPendingInteraction((current) =>
              current?.sessionId === sessionId ? null : current,
            );
            terminalSnapshot = withTerminalTurnId(
              terminal,
              activeTurnIdsRef.current[sessionId] ?? tempAssistant.turnId,
            );
            if (!controller.signal.aborted) {
              terminalAttentionPromise ??= markTurnAttention(sessionId, terminalSnapshot, finalAssistantText);
            }
            if (terminalSnapshot.turnId) {
              terminalTurnIdsRef.current.add(terminalSnapshot.turnId);
            }
            const terminalReveal = !terminalSnapshot.stopped && terminalSnapshot.status === 'completed'
              ? streamBuffer.releaseTerminal()
              : streamBuffer.flushAllStreaming();
            finalSnapshotPromise ??= terminalReveal;
            setMessagesByConversation((current) =>
              applyTurnTerminalSnapshot(
                current,
                sessionId,
                tempAssistant.id,
                terminalSnapshot!,
              ),
            );
          },
          onMessages: (nextMessages, finalSnapshotEvent) => {
            if (finalSnapshotEvent) {
              finalSnapshot = nextMessages;
              const turnId = activeTurnIdsRef.current[sessionId] ?? tempAssistant.turnId;
              finalSnapshotPromise = streamBuffer.releaseTerminal().then(() => {
                setMessagesByConversation((current) =>
                  mergeFinalStreamMessages(current, sessionId, nextMessages, {
                    turnId,
                    temporaryMessageIds: replacementIds,
                    toolSourceMessageId: tempAssistant.id,
                  }),
                );
              });
              return;
            }
            void streamBuffer.flushAllStreaming().then(() => {
              setMessagesByConversation((current) =>
                mergeMessages(current, sessionId, nextMessages),
              );
            });
          },
          onTeamFlowEvent: (event) => {
            mergeTeamFlowStreamEvent(sessionId, event);
          },
          onSubagentDispatch: (event) => {
            emitSubagentDispatch({
              ...event,
              parentSessionId: event.parentSessionId || sessionId,
            });
          },
          onThinking: (event) => {
            if (requestContext.reasoningTraceVisible !== true) return;
            window.dispatchEvent(new CustomEvent('cardbush:thinking', {
              detail: { ...event, sessionId: backend.scope && !backend.keepRunningOnUnmount ? `${backend.scope}:${sessionId}` : sessionId },
            }));
          },
          onConnectionState: (update) => {
            applyConnectionRecoveryUpdate(sessionId, update);
          },
          onWorkflowEvent: (event) => {
            window.dispatchEvent(new CustomEvent('cardbush:workflow-event', {
              detail: { ...event, sessionId: event.sessionId || sessionId },
            }));
          },
        });
        await terminalAttentionPromise;
        if (finalSnapshotPromise) {
          await finalSnapshotPromise;
        }

        await loadTeamFlow(sessionId, { silent: true }).catch(() => null);
        const historyRead = beginHistoryRead(sessionId);
        const loadedMessages = await fetchMessages(sessionId, {
          includeSuperseded: true,
        }).catch(() => finalSnapshot);
        if (loadedMessages && loadedMessages.length > 0) {
          applyHistoryRead(historyRead, loadedMessages);
        }
        void reloadConversations().catch(() => undefined);
      } catch (caught) {
        if (
          streamStarted &&
          !controller.signal.aborted &&
          isNetworkTransportError(caught)
        ) {
          const recovered = await recoverInterruptedSession({
            sessionId,
            turnId: activeTurnIdsRef.current[sessionId] ?? tempAssistant.turnId,
            signal: controller.signal,
            reason: rawErrorMessage(caught),
          });
          if (activeConversationIdRef.current === sessionId) setError(recovered ? null : errorMessage(caught));
          const turnId = activeTurnIdsRef.current[sessionId] ?? tempAssistant.turnId;
          if (recovered) {
            await markTurnAttention(sessionId,
              terminalSnapshot ?? matchingTerminalSnapshot(recovered.latestTurn, turnId), finalAssistantText);
          } else if (!controller.signal.aborted) {
            markSessionAttention(sessionId, 'error', errorMessage(caught), turnId);
          }
          return;
        }
        if (!controller.signal.aborted && !isPendingInteractionConflictError(caught)) {
          if (activeConversationIdRef.current === sessionId) setError(errorMessage(caught));
          markSessionAttention(
            sessionId,
            'error',
            errorMessage(caught),
            activeTurnIdsRef.current[sessionId] ?? tempAssistant.turnId,
          );
        } else if (isPendingInteractionConflictError(caught)) {
          if (activeConversationIdRef.current === sessionId) setError(null);
        }
        const terminalTurnId =
          activeTurnIdsRef.current[sessionId] ?? tempAssistant.turnId ?? '';
        const terminalAbort =
          controller.signal.aborted &&
          Boolean(terminalTurnId) &&
          terminalTurnIdsRef.current.has(terminalTurnId);
        if (!terminalAbort) {
          setMessagesByConversation((current) => ({
            ...current,
            [sessionId]: rollbackMessages,
          }));
        }
      } finally {
        await streamBuffer.flushAllStreaming();
        streamBuffer.dispose();
        const terminalTurnId =
          activeTurnIdsRef.current[sessionId] ?? tempAssistant.turnId ?? '';
        if (controllersRef.current[sessionId] === controller) {
          delete controllersRef.current[sessionId];
          clearSessionRunning(sessionId);
        }
        if (terminalTurnId) terminalTurnIdsRef.current.delete(terminalTurnId);
      }
    },
    [
      clearSessionRunning,
      applyConnectionRecoveryUpdate,
      beginHistoryRead,
      applyHistoryRead,
      applyGoalExecution,
      clearConnectionRecovery,
      loadTeamFlow,
      markSessionAttention,
      syncInteractionAttention,
      markTurnAttention,
      markSessionDone,
      markSessionRunning,
      mergeContextWindowUsage,
      mergeTeamFlowStreamEvent,
      reloadConversations,
      refreshGoal,
      recoverInterruptedSession,
    ],
  );

  const regenerateAssistantMessage = useCallback(
    async (message: ChatMessage) => {
      const conversationId = message.conversationId?.trim() || activeConversationId;
      if (isSessionSending(conversationId)) {
        return;
      }
      const conversation =
        conversations.find((item) => item.id === conversationId) ?? activeConversation;
      if (!conversation || !conversationId) {
        setError(uiText(languageRef.current)('useCardbushChat.thisResponseIsMissingConversationInformationAnd'));
        return;
      }
      if (!selectedModel.trim()) {
        setError(uiText(languageRef.current)('useCardbushChat.configureAModelInSettingsFirst'));
        return;
      }
      const expectedTurnId = chatMessageTurnId(message);
      if (message.role !== 'assistant' || !expectedTurnId) {
        setError(uiText(languageRef.current)('useCardbushChat.thisResponseIsMissingTurnInformationAnd'));
        return;
      }
      let messages = messagesByConversation[conversationId] ?? activeMessages;
      if (!messages.some((item) => messageIdentityMatches(item, message))) return;
      let sourceUserMessage = findUserMessageForAssistantRegenerate(message, messages);
      let messageId = persistedChatMessageId(sourceUserMessage);
      let refreshFailed = false;
      if (!messageId) {
        const historyRead = beginHistoryRead(conversationId);
        const loadedMessages = await fetchMessages(conversationId, {
          includeSuperseded: false,
        }).catch((caught) => {
          refreshFailed = true;
          setError(uiText(languageRef.current)('useCardbushChat.failedToRefreshConversationMessages', { value1: errorMessage(caught) }));
          return [] as ChatMessage[];
        });
        if (!isHistoryReadCurrent(historyRead)) return;
        if (loadedMessages.length > 0) {
          applyHistoryRead(historyRead, loadedMessages);
          messages = mergeLoadedMessagesPreservingLocalState(messages, loadedMessages);
          sourceUserMessage = findUserMessageForAssistantRegenerate(
            message,
            messages,
          );
          messageId = persistedChatMessageId(sourceUserMessage);
        }
      }
      if (refreshFailed && !messageId) {
        return;
      }
      if (!sourceUserMessage || !messageId) {
        setError(uiText(languageRef.current)('useCardbushChat.noEditableUserMessageWasFoundEdit'));
        return;
      }
      if (isSessionSending(conversationId)) return;
      const userIndex = messages.findIndex((item) =>
        messageIdentityMatches(item, sourceUserMessage),
      );
      if (userIndex < 0 || chatMessageTurnId(sourceUserMessage) !== expectedTurnId) {
        setError(uiText(languageRef.current)('useCardbushChat.theOriginalMessageForThisTurnWas'));
        return;
      }
      const keptMessages = messages.slice(0, userIndex);
      const createdAt = new Date().toISOString();
      const replayedUser: ChatMessage = {
        id: `user-regenerate-${crypto.randomUUID()}`,
        role: 'user',
        content: sourceUserMessage.content,
        metadata: promptContextMetadata(readUserPrompt(sourceUserMessage.content, sourceUserMessage.metadata)),
        attachments: sourceUserMessage.attachments,
        conversationId,
        createdAt,
      };
      const replayAttachments = streamAttachmentsFromChatAttachments(
        sourceUserMessage.attachments,
        requestContext.standardImageInputEnabled === true,
      );
      const tempAssistant: ChatMessage = {
        id: `assistant-regenerate-${crypto.randomUUID()}`,
        role: 'assistant',
        content: '',
        toolExecutions: [],
        taskPlan: undefined,
        loopHistory: [],
        conversationId,
        createdAt,
      };
      const initialMessages = [...keptMessages, replayedUser, tempAssistant];
      const projectDir = conversationProjectRequestDir(conversation);
      const workspaceDir = conversationWorkspaceRoot(conversation);
      const controlTeamId = teamIdFromMessage(sourceUserMessage) || undefined;
      const teamInstructions = controlTeamId ? teamReferenceInstructions(controlTeamId) : undefined;

      await runControlAssistantStream({
        conversation,
        initialMessages,
        rollbackMessages: messages,
        tempAssistant,
        startedMessageIds: [replayedUser.id, tempAssistant.id],
        temporaryMessageIds: uniqueMessageIds([
          message.id,
          replayedUser.id,
          tempAssistant.id,
        ]),
        stream: (controller, handlers) =>
          editMessage({
            sessionId: conversationId,
            messageId,
            expectedTurnId,
            content: sourceUserMessage.content,
            model: selectedModelName(managedModelConfigs, selectedModel),
            modelConfig: modelConfigFor(managedModelConfigs, selectedModel),
            projectDir,
            workspaceDir,
            teamInstructions,
            uiLanguage: languageRef.current,
            disabledSkills: [...(requestContext.disabledSkillNames ?? [])],
            referencePlanMode,
            permissionMode,
            subagentPermissionRouting,
            reasoningLevel,
            reasoningTraceVisible: requestContext.reasoningTraceVisible === true,
            interactiveRequestsEnabled:
              requestContext.interactiveRequestsAvailable === true,
            standardImageInputEnabled: requestContext.standardImageInputEnabled === true,
            browserPrivacyMode: requestContext.browserPrivacyMode === true,
            teamModeEnabled: Boolean(controlTeamId),
            teamId: controlTeamId,
            terminalRuntime: requestContext.terminalRuntime,
            disabledTools: normalizeDisabledToolNames(requestContext.disabledToolNames),
            images: replayAttachments.images,
            files: replayAttachments.files,
            attachments: sourceUserMessage.attachments,
            sourceEnabled: sourceUserMessage.metadata?.sourceEnabled !== false,
            signal: controller.signal,
            ...handlers,
          }),
      });
    },
    [
      activeConversation,
      activeConversationId,
      activeMessages,
      beginHistoryRead,
      isHistoryReadCurrent,
      applyHistoryRead,
      conversations,
      isSessionSending,
      managedModelConfigs,
      messagesByConversation,
      requestContext.disabledSkillNames,
      requestContext.disabledToolNames,
      requestContext.browserPrivacyMode,
      requestContext.interactiveRequestsAvailable,
      requestContext.reasoningTraceVisible,
      requestContext.teamModeEnabled,
      requestContext.selectedTeamId,
      requestContext.selectedTeamInstructions,
      requestContext.standardImageInputEnabled,
      requestContext.terminalRuntime,
      referencePlanMode,
      permissionMode,
      subagentPermissionRouting,
      reasoningLevel,
      runControlAssistantStream,
      sendMessage,
      selectedModel,
      skills,
    ],
  );

  const editUserMessageAndRegenerate = useCallback(
    async (message: ChatMessage, nextContent: string) => {
      const content = nextContent.trim();
      const outbound = splitStreamAttachmentMentions(content);
      const attachments = streamAttachmentsForVision(
        outbound,
        requestContext.standardImageInputEnabled === true,
      );
      const optimisticAttachments = await chatAttachmentsFromOutbound(outbound, !backend.scope);
      const conversationId = message.conversationId?.trim() || activeConversationId;
      if (isSessionSending(conversationId)) {
        return;
      }
      const conversation =
        conversations.find((item) => item.id === conversationId) ?? activeConversation;
      if (!conversation || !conversationId || !content) {
        return;
      }
      if (!selectedModel.trim()) {
        setError(uiText(languageRef.current)('useCardbushChat.configureAModelInSettingsFirst'));
        return;
      }
      const messages = messagesByConversation[conversationId] ?? activeMessages;
      const index = messages.findIndex((item) => item.id === message.id);
      if (index < 0) {
        return;
      }
      let editSourceMessage = findPersistedEditableUserMessage(message, messages);
      let messageId = persistedChatMessageId(editSourceMessage);
      let refreshFailed = false;
      if (!messageId) {
        const historyRead = beginHistoryRead(conversationId);
        const loadedMessages = await fetchMessages(conversationId, {
          includeSuperseded: true,
        }).catch((caught) => {
          refreshFailed = true;
          setError(uiText(languageRef.current)('useCardbushChat.failedToRefreshConversationMessages', { value1: errorMessage(caught) }));
          return [] as ChatMessage[];
        });
        if (!isHistoryReadCurrent(historyRead)) return;
        if (loadedMessages.length > 0) {
          applyHistoryRead(historyRead, loadedMessages);
          editSourceMessage = findPersistedEditableUserMessage(
            message,
            loadedMessages,
          );
          messageId = persistedChatMessageId(editSourceMessage);
        }
      }
      if (refreshFailed && !messageId) {
        return;
      }
      if (!editSourceMessage || !messageId) {
        setError(uiText(languageRef.current)('useCardbushChat.theOriginalMessageWasNotFoundUpdate'));
        return;
      }
      const editedAttachments = optimisticAttachments.length > 0
        ? optimisticAttachments
        : editSourceMessage.attachments?.map((attachment) => ({ ...attachment })) ?? [];
      const editedStreamAttachments = optimisticAttachments.length > 0
        ? attachments
        : streamAttachmentsFromChatAttachments(
            editedAttachments,
            requestContext.standardImageInputEnabled === true,
          );
      const createdAt = new Date().toISOString();
      const editedTeam = selectedTeamReference(outbound.userInput);
      const editedMetadata = { ...editSourceMessage.metadata };
      // Replaced prompt text is authoritative: removing a Team reference must
      // also remove the old badge and routing, including during optimistic UI.
      for (const key of ['team_id', 'team_name', 'teamId', 'teamName', 'composerReferenceContent']) delete editedMetadata[key];
      if (editedTeam) Object.assign(editedMetadata, { team_id: editedTeam.id, team_name: editedTeam.title });
      const editedUser: ChatMessage = {
        ...editSourceMessage,
        content: outbound.displayInput,
        metadata: editedMetadata,
        conversationId,
        turnId: undefined,
        createdAt,
        attachments: editedAttachments.length > 0 ? editedAttachments : undefined,
      };
      const tempAssistant: ChatMessage = {
        id: `assistant-edit-${crypto.randomUUID()}`,
        role: 'assistant',
        content: '',
        conversationId,
        createdAt,
      };
      const initialMessages = [
        ...messages.slice(0, index),
        editedUser,
        tempAssistant,
      ];
      const projectDir = conversationProjectRequestDir(conversation);
      const workspaceDir = conversationWorkspaceRoot(conversation);
      const controlTeamId = editedTeam?.id;
      const teamInstructions = controlTeamId ? teamReferenceInstructions(controlTeamId) : undefined;

      await runControlAssistantStream({
        conversation,
        initialMessages,
        rollbackMessages: messages,
        tempAssistant,
        startedMessageIds: [editedUser.id, tempAssistant.id],
        temporaryMessageIds: uniqueMessageIds([
          message.id,
          editedUser.id,
          tempAssistant.id,
        ]),
        stream: (controller, handlers) =>
          editMessage({
            sessionId: conversationId,
            messageId,
            content: outbound.userInput,
            model: selectedModelName(managedModelConfigs, selectedModel),
            modelConfig: modelConfigFor(managedModelConfigs, selectedModel),
            projectDir,
            workspaceDir,
            teamInstructions,
            uiLanguage: languageRef.current,
            disabledSkills: [...(requestContext.disabledSkillNames ?? [])],
            referencePlanMode,
            permissionMode,
            subagentPermissionRouting,
            reasoningLevel,
            reasoningTraceVisible: requestContext.reasoningTraceVisible === true,
            interactiveRequestsEnabled:
              requestContext.interactiveRequestsAvailable === true,
            standardImageInputEnabled: requestContext.standardImageInputEnabled === true,
            browserPrivacyMode: requestContext.browserPrivacyMode === true,
            teamModeEnabled: Boolean(controlTeamId),
            teamId: controlTeamId,
            terminalRuntime: requestContext.terminalRuntime,
            disabledTools: normalizeDisabledToolNames(requestContext.disabledToolNames),
            sourceEnabled: editSourceMessage.metadata?.sourceEnabled !== false,
            images: editedStreamAttachments.images,
            files: editedStreamAttachments.files,
            attachments: editedAttachments,
            signal: controller.signal,
            ...handlers,
          }),
      });
    },
    [
      activeConversation,
      activeConversationId,
      activeMessages,
      beginHistoryRead,
      isHistoryReadCurrent,
      applyHistoryRead,
      conversations,
      isSessionSending,
      managedModelConfigs,
      messagesByConversation,
      requestContext.disabledSkillNames,
      requestContext.disabledToolNames,
      requestContext.browserPrivacyMode,
      requestContext.interactiveRequestsAvailable,
      requestContext.reasoningTraceVisible,
      requestContext.teamModeEnabled,
      requestContext.selectedTeamId,
      requestContext.selectedTeamInstructions,
      requestContext.standardImageInputEnabled,
      requestContext.terminalRuntime,
      referencePlanMode,
      permissionMode,
      subagentPermissionRouting,
      reasoningLevel,
      runControlAssistantStream,
      selectedModel,
      skills,
    ],
  );

  const sendTurnGuidance = useCallback(
    async (
      message: ChatMessage,
      guidance: UserPromptInput,
      mode: 'append_context' | 'interrupt_and_continue',
    ) => {
      const sourceEnabled = resolveConversationSource(message.conversationId || activeConversationId, backend.keepRunningOnUnmount ? undefined : backend.scope);
      const prompt = readUserPrompt(guidance);
      const text = prompt.text.trim();
      if (!text) {
        return false;
      }
      const turnId = message.turnId?.trim() ?? '';
      const conversationId = message.conversationId?.trim() || activeConversationId;
      const active = activeTurnIdsRef.current[conversationId]?.trim() ?? '';
      // A lost send receipt can race a poll that already sees the original Turn.
      // Retry that request with its existing ID, never reinterpret it as guidance.
      const submissionRetry = backend.isSubmissionRetry?.(conversationId, splitStreamAttachmentMentions(text).userInput, prompt.context);
      if (submissionRetry || !isSessionSending(conversationId)) {
        const conversation =
          conversations.find((item) => item.id === conversationId) ?? activeConversation;
        return submissionReceipt(accepted => sendMessage({ ...prompt, text }, conversation, undefined, undefined, undefined, undefined, accepted));
      }
      if (!conversationId || !turnId || !active || active !== turnId) {
        setError(uiText(languageRef.current)('useCardbushChat.thisResponseIsNotReadyForGuidance'));
        return false;
      }
      const clientMessageId = `guidance-${crypto.randomUUID()}`;
      const optimisticMessage = optimisticGuidanceMessage({
        clientMessageId,
        conversationId,
        turnId,
        content: text,
        mode,
      });
      optimisticMessage.metadata = { ...optimisticMessage.metadata, ...promptContextMetadata({ ...prompt, text }), sourceEnabled };
      setMessagesByConversation((current) => ({
        ...current,
        [conversationId]: [...(current[conversationId] ?? []), optimisticMessage],
      }));
      try {
        guidanceRequestIdsRef.current.add(clientMessageId);
        const result = await sendGuidance({
          contextWindowTokens: modelConfigFor(managedModelConfigs, selectedModel)?.maxContextTokens ?? DEFAULT_MAX_CONTEXT_TOKENS,
          sessionId: conversationId,
          turnId,
          guidance: text,
          promptContext: prompt.context,
          sourceEnabled,
          clientMessageId,
          createdAt: optimisticMessage.createdAt,
          mode,
          terminalRuntime: requestContext.terminalRuntime,
          interactiveRequestsEnabled:
            requestContext.interactiveRequestsAvailable === true,
          onConnectionState: (update) => {
            applyConnectionRecoveryUpdate(conversationId, update);
          },
        });
        setMessagesByConversation((current) =>
          reconcileOptimisticGuidance(
            current,
            conversationId,
            clientMessageId,
            result.guidance.clientMessageId,
          ),
        );
        setError(null);
        return true;
      } catch (caught) {
        if (runtimeErrorCode(caught) === 'turn_not_active' || runtimeErrorCode(caught) === 'turn_guidance_closed') {
          setMessagesByConversation((current) =>
            removeOptimisticGuidance(current, conversationId, clientMessageId),
          );
          const conversation =
            conversations.find((item) => item.id === conversationId) ?? activeConversation;
          if (!guidanceFallbackIdsRef.current.has(clientMessageId)) {
            guidanceFallbackIdsRef.current.add(clientMessageId);
            return submissionReceipt(accepted => sendMessageRef.current({ ...prompt, text }, conversation, undefined, undefined, sourceEnabled, undefined, accepted));
          }
          setError(null);
          return true;
        }
        setMessagesByConversation((current) =>
          markOptimisticGuidanceFailed(current, conversationId, clientMessageId),
        );
        setError(uiText(languageRef.current)('useCardbushChat.failedToSendGuidance', { value1: errorMessage(caught) }));
        return false;
      } finally {
        guidanceRequestIdsRef.current.delete(clientMessageId);
      }
    },
    [
      activeConversation,
      activeConversationId,
      applyConnectionRecoveryUpdate,
      backend,
      conversations,
      isSessionSending,
      sendMessage,
      managedModelConfigs, selectedModel,
      requestContext.terminalRuntime,
      requestContext.interactiveRequestsAvailable,
    ],
  );

  voiceGuidanceRef.current = (message, text) => sendTurnGuidance(message, text, 'interrupt_and_continue');
  const sendQueuedMessageAsGuidance = useCallback(
    async (
      queuedId: string,
      mode: 'append_context' | 'interrupt_and_continue' = 'interrupt_and_continue',
    ) => {
      const queued = queuedMessagesRef.current.find((item) => item.id === queuedId);
      const text = queued?.text.trim() ?? '';
      const conversationId =
        queued?.conversation?.id?.trim() || activeConversationId.trim();
      if (!queued || !text) {
        return;
      }
      const active = activeTurnIdsRef.current[conversationId]?.trim() ?? '';
      if (backend.queue) {
        try { await backend.queue.guide(queuedId, active, mode); setError(null); }
        catch (caught) { setError(errorMessage(caught)); }
        return;
      }
      if (conversationId && !isSessionSending(conversationId)) {
        // Admission owns deduplication. Do not disable all queue actions for
        // the entire new turn: further manual guidance must remain available.
        void sendMessageRef.current({ text, context: queued.promptContext }, queued.conversation, queued.teamId, queued.teamName, queued.sourceEnabled, { item: queued, automatic: false }).catch(caught => {
          setQueuedMessages(current => current.some(item => item.id === queued.id) ? current : [queued, ...current]);
          setError(errorMessage(caught));
        });
        return;
      }
      if (!isSessionSending(conversationId) || !conversationId || !active) {
        setError(uiText(languageRef.current)('useCardbushChat.thisResponseIsNotReadyForGuidance'));
        return;
      }
      const clientMessageId = `guidance-${crypto.randomUUID()}`;
      const optimisticMessage = optimisticGuidanceMessage({
        clientMessageId,
        conversationId,
        turnId: active,
        content: text,
        mode,
      });
      optimisticMessage.metadata = { ...optimisticMessage.metadata, ...promptContextMetadata({ text, context: queued.promptContext }), sourceEnabled: queued.sourceEnabled !== false };
      setMessagesByConversation((current) => ({
        ...current,
        [conversationId]: [...(current[conversationId] ?? []), optimisticMessage],
      }));
      removeQueuedMessage(queuedId);
      try {
        guidanceRequestIdsRef.current.add(clientMessageId);
        const result = await sendGuidance({
          contextWindowTokens: modelConfigFor(managedModelConfigs, selectedModel)?.maxContextTokens ?? DEFAULT_MAX_CONTEXT_TOKENS,
          sessionId: conversationId,
          turnId: active,
          guidance: text,
          promptContext: queued.promptContext,
          sourceEnabled: queued.sourceEnabled,
          clientMessageId,
          createdAt: optimisticMessage.createdAt,
          mode,
          terminalRuntime: requestContext.terminalRuntime,
          interactiveRequestsEnabled:
            requestContext.interactiveRequestsAvailable === true,
          onConnectionState: (update) => {
            applyConnectionRecoveryUpdate(conversationId, update);
          },
        });
        setMessagesByConversation((current) =>
          reconcileOptimisticGuidance(
            current,
            conversationId,
            clientMessageId,
            result.guidance.clientMessageId,
          ),
        );
        setError(null);
      } catch (caught) {
        if (runtimeErrorCode(caught) === 'turn_not_active' || runtimeErrorCode(caught) === 'turn_guidance_closed') {
          setMessagesByConversation((current) =>
            removeOptimisticGuidance(current, conversationId, clientMessageId),
          );
          setError(null);
          if (!guidanceFallbackIdsRef.current.has(clientMessageId)) {
            guidanceFallbackIdsRef.current.add(clientMessageId);
            setQueuedMessages(current => current.some(item => item.id === queued.id) ? current : [queued, ...current]);
            await sendMessageRef.current({ text, context: queued.promptContext }, queued.conversation, queued.teamId,
              queued.teamName, queued.sourceEnabled, { item: queued, automatic: false });
          }
          return;
        }
        setMessagesByConversation((current) =>
          markOptimisticGuidanceFailed(current, conversationId, clientMessageId),
        );
        setError(uiText(languageRef.current)('useCardbushChat.failedToSendGuidance', { value1: errorMessage(caught) }));
      } finally {
        guidanceRequestIdsRef.current.delete(clientMessageId);
      }
    },
    [
      activeConversationId,
      applyConnectionRecoveryUpdate,
      isSessionSending,
      removeQueuedMessage,
      queuedMessagesRef,
      requestContext.interactiveRequestsAvailable,
      managedModelConfigs, selectedModel,
      requestContext.terminalRuntime,
    ],
  );

  const retryTurnGuidance = useCallback(
    async (message: ChatMessage, onAccepted?: () => void) => {
      const clientMessageId =
        message.clientMessageId?.trim() ||
        String(message.metadata?.client_message_id ?? '').trim() ||
        message.id.trim();
      const conversationId =
        message.conversationId?.trim() || activeConversationId.trim();
      const turnId = message.turnId?.trim() ?? '';
      const text = message.content.trim();
      const rawMode = String(
        message.metadata?.guidance_mode ?? message.metadata?.mode ?? 'append_context',
      );
      const mode = rawMode === 'interrupt_and_continue'
        ? 'interrupt_and_continue'
        : 'append_context';
      if (
        !clientMessageId ||
        !conversationId ||
        !turnId ||
        !text ||
        guidanceRequestIdsRef.current.has(clientMessageId)
      ) {
        return;
      }
      guidanceRequestIdsRef.current.add(clientMessageId);
      setMessagesByConversation((current) =>
        markOptimisticGuidancePending(current, conversationId, clientMessageId),
      );
      try {
        const result = await sendGuidance({
          contextWindowTokens: modelConfigFor(managedModelConfigs, selectedModel)?.maxContextTokens ?? DEFAULT_MAX_CONTEXT_TOKENS,
          sessionId: conversationId,
          turnId,
          guidance: text,
          promptContext: readUserPrompt(message.content, message.metadata).context,
          sourceEnabled: typeof message.metadata?.sourceEnabled === 'boolean' ? message.metadata.sourceEnabled : undefined,
          clientMessageId,
          createdAt: message.createdAt,
          mode,
          terminalRuntime: requestContext.terminalRuntime,
          interactiveRequestsEnabled:
            requestContext.interactiveRequestsAvailable === true,
          onConnectionState: (update) => {
            applyConnectionRecoveryUpdate(conversationId, update);
          },
        });
        setMessagesByConversation((current) =>
          reconcileOptimisticGuidance(
            current,
            conversationId,
            clientMessageId,
            result.guidance.clientMessageId,
          ),
        );
        setError(null);
        onAccepted?.();
      } catch (caught) {
        const shouldFallback = runtimeErrorCode(caught) === 'turn_not_active' ||
          runtimeErrorCode(caught) === 'turn_guidance_closed';
        if (shouldFallback) {
          setMessagesByConversation((current) =>
            removeOptimisticGuidance(current, conversationId, clientMessageId),
          );
          if (!guidanceFallbackIdsRef.current.has(clientMessageId)) {
            guidanceFallbackIdsRef.current.add(clientMessageId);
            const conversation =
              conversations.find((item) => item.id === conversationId) ?? activeConversation;
            await sendMessageRef.current({ text, context: readUserPrompt(message.content, message.metadata).context }, conversation, undefined, undefined, message.metadata?.sourceEnabled !== false);
          }
          setError(null);
          return;
        }
        setMessagesByConversation((current) =>
          markOptimisticGuidanceFailed(current, conversationId, clientMessageId),
        );
        setError(uiText(languageRef.current)('useCardbushChat.failedToSendGuidance', { value1: errorMessage(caught) }));
      } finally {
        guidanceRequestIdsRef.current.delete(clientMessageId);
      }
    },
    [
      activeConversation,
      activeConversationId,
      applyConnectionRecoveryUpdate,
      conversations,
      requestContext.interactiveRequestsAvailable,
      managedModelConfigs, selectedModel,
      requestContext.terminalRuntime,
    ],
  );

  const submitTeamFlowAction = useCallback(
    async (action: TeamFlowActionType, text?: string) => {
      const sessionId = activeConversationId.trim();
      const flow = sessionId ? teamFlowsByConversation[sessionId] : null;
      const flowId = (flow?.flowId || flow?.id || sessionId).trim();
      if (!sessionId || !flowId || requestContext.teamModeEnabled !== true) {
        return;
      }
      setTeamFlowActionByConversation((current) => ({
        ...current,
        [sessionId]: action,
      }));
      try {
        const result = await sendTeamFlowAction({
          flowId,
          action,
          text,
          metadata: { session_id: sessionId, source: 'cardbush_electron' },
        });
        setTeamFlowsByConversation((current) => ({
          ...current,
          [sessionId]: result,
        }));
        await loadTeamFlow(sessionId, { silent: true }).catch(() => null);
        setError(null);
      } catch (caught) {
        setError(errorMessage(caught));
      } finally {
        setTeamFlowActionByConversation((current) => ({
          ...current,
          [sessionId]: '',
        }));
      }
    },
    [
      activeConversationId,
      loadTeamFlow,
      requestContext.teamModeEnabled,
      teamFlowsByConversation,
    ],
  );

  const replyToInteraction = useCallback(
    async (reply: InteractionReplyAnswer[]) => {
      const interaction = pendingInteraction;
      if (!interaction) {
        return;
      }
      const sessionId = interaction.sessionId?.trim() || activeConversationId.trim();
      try {
        if (reply.length === 0) {
          return;
        }
        await replyInteraction({ interactionId: interaction.id, answers: reply });
        const nextInteraction = await fetchPendingInteraction(sessionId).catch(() => null);
        if (activeConversationIdRef.current.trim() === sessionId) {
          setPendingInteraction((current) =>
            current && current.id !== interaction.id
              ? current
              : nextInteraction,
          );
        }
        if (!nextInteraction) {
          clearSessionAttention(sessionId, 'interaction', interaction.id);
        }
        setError(null);
      } catch (caught) {
        if (isInteractionGoneError(caught)) {
          const nextInteraction = await fetchPendingInteraction(sessionId).catch(() => null);
          if (activeConversationIdRef.current.trim() === sessionId) {
            setPendingInteraction(nextInteraction);
          }
          if (!nextInteraction) {
            clearSessionAttention(sessionId, 'interaction', interaction.id);
          }
          setError(null);
          return;
        }
        setError(errorMessage(caught));
        if (interaction.type === 'solution_selection') throw caught;
      }
    },
    [activeConversationId, clearSessionAttention, pendingInteraction],
  );

  const cancelPendingInteraction = useCallback(async () => {
    const interaction = pendingInteraction;
    if (!interaction) {
      return;
    }
    const sessionId = interaction.sessionId?.trim() || activeConversationId.trim();
    try {
      await cancelInteraction(interaction.id);
      const nextInteraction = await fetchPendingInteraction(sessionId).catch(() => null);
      if (activeConversationIdRef.current.trim() === sessionId) {
        setPendingInteraction((current) =>
          current && current.id !== interaction.id
            ? current
            : nextInteraction,
        );
      }
      if (!nextInteraction) {
        clearSessionAttention(sessionId, 'interaction', interaction.id);
      }
      setError(null);
    } catch (caught) {
      if (isInteractionGoneError(caught)) {
        const nextInteraction = await fetchPendingInteraction(sessionId).catch(() => null);
        if (activeConversationIdRef.current.trim() === sessionId) {
          setPendingInteraction(nextInteraction);
        }
        if (!nextInteraction) {
          clearSessionAttention(sessionId, 'interaction', interaction.id);
        }
        setError(null);
        return;
      }
      setError(errorMessage(caught));
      if (interaction.type === 'solution_selection') throw caught;
    }
  }, [activeConversationId, clearSessionAttention, pendingInteraction]);

  const cancelActiveGoal = useCallback(async () => {
    const sessionId = activeConversationId.trim();
    const goal = sessionId ? goalByConversation[sessionId] : null;
    if (!sessionId || !goal || goal.status !== 'active') {
      return;
    }
    setGoalCancellingByConversation((current) => ({
      ...current,
      [sessionId]: true,
    }));
    try {
      const activeTurnId = activeTurnIdsRef.current[sessionId];
      if (activeTurnId) await stopTurn(activeTurnId);

      let latestGoal = goal;
      try {
        latestGoal = await updateExperimentalGoal({
          goalId: goal.goalId,
          status: 'cancelled',
          statusReason: uiText(languageRef.current)('useCardbushChat.cancelledByUser'),
          expectedRevision: goal.revision,
        });
      } catch {
        const refreshed = currentExperimentalGoal(
          await fetchExperimentalGoals(sessionId),
        );
        if (!refreshed || refreshed.status !== 'active') {
          latestGoal = refreshed ?? goal;
        } else {
          latestGoal = await updateExperimentalGoal({
            goalId: refreshed.goalId,
            status: 'cancelled',
            statusReason: uiText(languageRef.current)('useCardbushChat.cancelledByUser'),
            expectedRevision: refreshed.revision,
          });
        }
      }
      setGoalByConversation((current) => ({
        ...current,
        [sessionId]: latestGoal,
      }));
      clearSessionRunning(sessionId);
      setPendingInteraction((current) =>
        current?.sessionId === sessionId ? null : current,
      );
      setError(null);
    } catch (caught) {
      setError(errorMessage(caught));
      await refreshGoal(sessionId);
    } finally {
      setGoalCancellingByConversation((current) => ({
        ...current,
        [sessionId]: false,
      }));
    }
  }, [
    activeConversationId,
    clearSessionRunning,
    goalByConversation,
    refreshGoal,
  ]);

  const reconcileTerminalTurn = useCallback(async (
    sessionId: string,
    turnId: string,
    attempts: number,
    initialDelayMs = 0,
  ) => {
    if (initialDelayMs > 0) {
      await waitForRecoveryDelay(initialDelayMs);
    }
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      if (!stoppingRequestsRef.current.has(sessionId)) return false;
      const loaded = await fetchSessionMessages(sessionId, {
        includeSuperseded: true,
      }).catch(() => null);
      const latestTurn = loaded?.latestTurn;
      if (
        loaded &&
        latestTurn?.turnId === turnId
      ) {
        const terminal = terminalSnapshotFromLatestTurn(latestTurn);
        terminalTurnIdsRef.current.add(turnId);
        setMessagesByConversation((current) => {
          const withTerminal = applyTurnTerminalSnapshot(
            current,
            sessionId,
            '',
            terminal,
          );
          return {
            ...withTerminal,
            [sessionId]: mergeLoadedMessagesPreservingLocalState(
              withTerminal[sessionId] ?? [],
              loaded.messages,
            ),
          };
        });
        controllersRef.current[sessionId]?.abort();
        return true;
      }
      if (attempt + 1 < attempts) {
        await waitForRecoveryDelay(500);
      }
    }
    return false;
  }, []);

  const cancelSending = useCallback(async (conversationId?: string) => {
    const sessionId = (conversationId ?? activeConversationId).trim();
    if (!sessionId || stoppingRequestsRef.current.has(sessionId)) {
      return;
    }
    const turnId = activeTurnIdsRef.current[sessionId];
    if (!turnId) return;
    stoppingRequestsRef.current.add(sessionId);
    markSessionStopping(sessionId, true);
    try {
      const result = await stopTurn(turnId);
      if (result.accepted) {
        setError(null);
        void reconcileTerminalTurn(sessionId, turnId, 20, 750);
        return;
      }
      if (result.terminal || result.alreadyInactive) {
        if (await reconcileTerminalTurn(sessionId, turnId, 1)) {
          setError(null);
          return;
        }
      }
      stoppingRequestsRef.current.delete(sessionId);
      markSessionStopping(sessionId, false);
      setError(uiText(languageRef.current)('useCardbushChat.theStopRequestWasNotAcceptedThe'));
    } catch (caught) {
      stoppingRequestsRef.current.delete(sessionId);
      markSessionStopping(sessionId, false);
      setError(errorMessage(caught));
    }
  }, [
    activeConversationId,
    markSessionStopping,
    reconcileTerminalTurn,
  ]);

  const clearError = useCallback(() => {
    setError(null);
    const sessionId = activeConversationIdRef.current;
    clearSessionAttention(sessionId, 'error');
    clearConnectionRecovery(sessionId, true);
  }, [clearSessionAttention, clearConnectionRecovery]);
  const clearNotice = useCallback(() => setNotice(null), []);

  return {
    conversations,
    preparedConversations: Object.values(preparedConversationsById),
    activeConversation,
    activeConversationId,
    activeMessages,
    messagesByConversation,
    skills,
    loading,
    messagesLoading,
    historyPages,
    sending,
    stopping,
    activeTurnId,
    runningByConversation,
    processingConversationIds,
    attentionByConversation: inbox.attentionByConversation,
    workspaceNotices: inbox.notices,
    initialListSettled,
    unreadEventResults, latestEventArrival,
    clearSessionAttention,
    activeTeamFlow,
    activeTeamFlowLoading,
    activeTeamFlowAction,
    activeContextWindowUsage,
    goalAvailable,
    activeGoal,
    activeGoalCancelling,
    activeGoalWaiting,
    cancelActiveGoal,
    queuedMessages: activeQueuedMessages,
    queueLocked: Boolean(queueLocks[activeConversationIdForState]),
    queueLockPending: queueLockPending && queueLockRequests.current.has(activeConversationIdForState),
    toggleQueueLock,
    queuedMessageCount: activeQueuedMessages.length,
    queuedMessagePreview: activeQueuedMessages[0]?.text ?? '',
    pendingInteraction,
    activeConnectionRecovery,
    error,
    notice,
    selectedModel,
    setSelectedModel,
    referencePlanMode,
    setReferencePlanMode,
    permissionMode,
    setPermissionMode,
    subagentPermissionRouting,
    setSubagentPermissionRouting,
    reasoningLevel,
    setReasoningLevel,
    openConversation,
    openStoredConversation,
    clearConversationSelection,
    prepareConversation,
    startConversation,
    deleteConversation,
    renameConversation,
    setConversationProject,
    relocateProjectConversations,
    reloadConversations,
    reloadSkills,
    loadSkillDetail,
    refreshActiveSession,
    loadTeamFlow,
    submitTeamFlowAction,
    sendMessage,
    sendVoiceMessage,
    voiceAgent,
    prepareAssistantRequest: () => prepareVoiceRequest(PERSONAL_ASSISTANT_SESSION),
    retryFailedUserMessage,
    regenerateAssistantMessage,
    editUserMessageAndRegenerate,
    sendTurnGuidance,
    retryTurnGuidance,
    sendQueuedMessageAsGuidance,
    removeQueuedMessage,
    reorderQueuedMessage,
    replyToInteraction,
    cancelPendingInteraction,
    cancelSending,
    clearError,
    clearNotice,
  };
}

function readInitialSelectedModel(availableModels: ManagedModelConfig[], storage: Pick<Storage, 'getItem'> = window.localStorage) {
  const stored = storage.getItem('cardbush.selected_model')?.trim();
  const selected = stored ? modelConfigFor(availableModels, stored) : undefined;
  if (selected) {
    return selected.id;
  }
  return availableModels[0]?.id ?? '';
}

function normalizeDisabledToolNames(values?: Set<string>) {
  if (!values || values.size === 0) {
    return undefined;
  }
  const normalized = [...values]
    .map((item) => item.trim())
    .filter(Boolean)
    .filter((item, index, all) => all.indexOf(item) === index);
  return normalized.length > 0 ? normalized : undefined;
}

function queuedMessageConversationId(item: QueuedChatMessage) {
  return item.conversation?.id?.trim() ?? '';
}

function projectKey(projectDir: string) {
  return projectDir.trim().replace(/\\/g, '/').toLowerCase();
}

function appendProjectPathAlias(
  value: unknown,
  from: string,
  to: string,
): Array<{ from: string; to: string; movedAt: string }> {
  const aliases = Array.isArray(value)
    ? value.flatMap((candidate) => {
        if (candidate == null || typeof candidate !== 'object') return [];
        const record = candidate as Record<string, unknown>;
        const aliasFrom = String(record.from ?? '').trim();
        const aliasTo = String(record.to ?? '').trim();
        if (!aliasFrom || !aliasTo) return [];
        return [{
          from: aliasFrom,
          to: aliasTo,
          movedAt: String(record.movedAt ?? record.moved_at ?? '').trim(),
        }];
      })
    : [];
  const normalizedFrom = projectKey(from);
  const withoutDuplicate = aliases.filter((alias) => projectKey(alias.from) !== normalizedFrom);
  return [
    ...withoutDuplicate,
    { from: from.trim(), to: to.trim(), movedAt: new Date().toISOString() },
  ];
}

function teamIdFromMessage(message?: ChatMessage) {
  return selectedTeamReference(message?.content ?? '')?.id ?? String(message?.metadata?.team_id ?? message?.metadata?.teamId ?? '').trim();
}

function conversationProjectRequestDir(conversation: ConversationSummary) {
  return conversationProjectDir(conversation);
}

function withTerminalTurnId(
  terminal: TurnTerminalSnapshot,
  fallbackTurnId?: string,
): TurnTerminalSnapshot {
  const turnId = terminal.turnId.trim() || fallbackTurnId?.trim() || '';
  return turnId === terminal.turnId ? terminal : { ...terminal, turnId };
}

function terminalSnapshotFromLatestTurn(
  turn: SessionLatestTurn,
): TurnTerminalSnapshot {
  return {
    turnId: turn.turnId,
    status: turn.status || (turn.stopped ? 'stopped' : 'completed'),
    stopped: turn.stopped,
    stopReason: turn.stopReason,
    stopScenario: turn.stopScenario,
    stopDetails: turn.stopDetails,
    completedAt: turn.completedAt,
    durationMs: turn.durationMs,
    terminalEventSequence: turn.terminalEventSequence,
    raw: {},
  };
}

function matchingTerminalSnapshot(
  latestTurn: SessionLatestTurn | undefined,
  turnId: string | undefined,
): TurnTerminalSnapshot | null {
  if (!turnId?.trim() || latestTurn?.turnId !== turnId ||
      !['completed', 'failed', 'stopped', 'awaiting_user_action'].includes(latestTurn.status)) return null;
  return terminalSnapshotFromLatestTurn(latestTurn);
}

function isTurnGuidanceBoundary(update: StreamExecutionUpdate) {
  return update.reason === 'turn_guidance_queued' || update.reason === 'turn_guidance_pending' ||
    update.reason === 'turn_guidance_applied';
}

function upsertConversationPreview(
  current: ConversationSummary[],
  conversation: ConversationSummary,
  preview: string,
  titleSource = preview,
) {
  const existing = current.find((item) => item.id === conversation.id);
  const currentTitle = existing?.title ?? conversation.title;
  const nextTitle = shouldAutoTitleConversation(currentTitle, conversation.id)
    ? conversationTitleFromUserText(titleSource) || currentTitle || uiText()('conversationSearchDialog.newChat')
    : currentTitle;
  const updated = {
    ...conversation,
    ...existing,
    title: nextTitle,
    preview,
    updatedAt: new Date().toISOString(),
  };
  const without = current.filter((item) => item.id !== conversation.id);
  return [updated, ...without];
}

function mergeLoadedConversationsPreservingLocalTitles(
  current: ConversationSummary[],
  loaded: ConversationSummary[],
  startedWith?: ReadonlyMap<string, ConversationSummary>,
) {
  const localById = new Map(current.map((item) => [item.id, item]));
  const merged = loaded.filter(item => !startedWith?.has(item.id) || localById.has(item.id)).map((conversation) => {
    const local = localById.get(conversation.id);
    // A late startup snapshot must not undo a local create, rename, edit or deletion.
    if (startedWith && local && startedWith.get(local.id) !== local) return local;
    if (conversation.metadata?.titleGeneration === 'pending' &&
        (local?.metadata?.titleGeneration === 'generated' || local?.metadata?.titleGeneration === 'fallback')) {
      return { ...conversation, title: local.title, metadata: { ...conversation.metadata, titleGeneration: local.metadata.titleGeneration } };
    }
    if (
      local &&
      !shouldAutoTitleConversation(local.title, local.id) &&
      shouldAutoTitleConversation(conversation.title, conversation.id)
    ) {
      return { ...conversation, title: local.title };
    }
    return conversation;
  });
  if (!startedWith) return merged;
  const loadedIds = new Set(merged.map(item => item.id));
  return [...current.filter(item => !loadedIds.has(item.id) && startedWith.get(item.id) !== item), ...merged];
}

function conversationPreviewFromMessages(messages: ChatMessage[]) {
  const lastUser = [...messages].reverse().find((item) => item.role === 'user');
  return lastUser?.content.trim() || messages.at(-1)?.content.trim() || '';
}

function shouldAutoTitleConversation(title: string | undefined, sessionId?: string) {
  const normalized = String(title ?? '').trim();
  if (!normalized || isDefaultConversationTitle(normalized)) {
    return true;
  }
  const normalizedId = String(sessionId ?? '').trim();
  if (normalizedId && normalized === normalizedId) {
    return true;
  }
  const lower = normalized.toLowerCase();
  return (
    lower.startsWith('local-') ||
    /^cardbush-\d/.test(lower)
  );
}

function mergeSyncedConversationTitle(
  localTitle: string,
  syncedTitle: string,
  sessionId?: string,
) {
  if (!shouldAutoTitleConversation(localTitle, sessionId)) {
    return localTitle;
  }
  return syncedTitle;
}

function firstUserTitleSource(messages: ChatMessage[], fallback: string) {
  return (
    messages.find((message) => message.role === 'user')?.content.trim() ||
    fallback.trim()
  );
}

function localConversation(
  projectDir?: string,
  initialTitle?: string,
  projectId?: string,
): ConversationSummary {
  const id = `local-${crypto.randomUUID()}`;
  return {
    id,
    title: initialTitle?.trim() || uiText()('conversationSearchDialog.newChat'),
    preview: '',
    updatedAt: new Date().toISOString(),
    projectId: projectId?.trim() || undefined,
    projectDir,
    metadata: {
      ui_draft: true,
      ...(projectId?.trim() ? { project_id: projectId.trim() } : {}),
    },
  };
}

function mergeTeamFlowEvent(
  current: TeamFlowState | null | undefined,
  event: TeamFlowStreamEvent,
  sessionId: string,
): TeamFlowState {
  const flowId = event.flowId || current?.flowId || current?.id || sessionId;
  const currentLayerId =
    event.currentLayerId || event.layer?.id || event.node?.layerId || current?.currentLayerId;
  const currentLayerIndex =
    event.currentLayerIndex ??
    event.layer?.index ??
    event.node?.layerIndex ??
    current?.currentLayerIndex;
  const layers = mergeTeamFlowLayers(current?.layers ?? [], event.layer);
  const nodes = mergeTeamFlowNodes(current?.nodes ?? [], event.node);
  return {
    id: current?.id || flowId,
    flowId,
    sessionId: event.sessionId || current?.sessionId || sessionId,
    status: event.status || current?.status || '',
    currentLayerId,
    currentLayerIndex,
    layers: attachNodesToTeamFlowLayers(layers, nodes),
    nodes,
    suggestedActions:
      event.suggestedActions.length > 0
        ? event.suggestedActions
        : current?.suggestedActions ?? [],
    actionOptions:
      event.actionOptions.length > 0
        ? event.actionOptions
        : event.suggestedActions.length > 0
          ? event.suggestedActions.map(teamFlowActionOptionFromAction)
          : current?.actionOptions ?? [],
    raw: {
      ...(current?.raw ?? {}),
      last_event: event.raw,
      lastEvent: event.raw,
    },
  };
}

function teamFlowActionOptionFromAction(
  action: TeamFlowActionType,
): TeamFlowActionOption {
  return {
    id: action,
    action,
    raw: { action },
  };
}

function mergeTeamFlowLayers(
  layers: TeamFlowLayer[],
  nextLayer?: TeamFlowLayer,
) {
  if (!nextLayer) {
    return layers;
  }
  const existingIndex = layers.findIndex((layer) => layer.id === nextLayer.id);
  if (existingIndex < 0) {
    return [...layers, nextLayer];
  }
  return layers.map((layer, index) =>
    index === existingIndex
      ? {
          ...layer,
          ...nextLayer,
          nodes: mergeLayerNodeList(layer.nodes, nextLayer.nodes),
        }
      : layer,
  );
}

function mergeTeamFlowNodes(nodes: TeamFlowNode[], nextNode?: TeamFlowNode) {
  if (!nextNode) {
    return nodes;
  }
  const existingIndex = nodes.findIndex((node) => node.id === nextNode.id);
  if (existingIndex < 0) {
    return [...nodes, nextNode];
  }
  return nodes.map((node, index) =>
    index === existingIndex ? { ...node, ...nextNode } : node,
  );
}

function attachNodesToTeamFlowLayers(
  layers: TeamFlowLayer[],
  nodes: TeamFlowNode[],
) {
  if (layers.length === 0) {
    return layers;
  }
  return layers.map((layer) => {
    const attached = nodes.filter(
      (node) =>
        node.layerId === layer.id ||
        (node.layerIndex != null && node.layerIndex === layer.index),
    );
    return attached.length > 0
      ? { ...layer, nodes: mergeLayerNodeList(layer.nodes, attached) }
      : layer;
  });
}

function mergeLayerNodeList(nodes: TeamFlowNode[], attached: TeamFlowNode[]) {
  const byId = new Map<string, TeamFlowNode>();
  for (const node of [...nodes, ...attached]) {
    byId.set(node.id, { ...(byId.get(node.id) ?? node), ...node });
  }
  return Array.from(byId.values());
}

function currentExperimentalGoal(goals: ExperimentalGoal[]) {
  return goals.find((goal) => goal.status === 'active') ?? goals[0];
}

function goalPollingDelayMs() {
  return document.visibilityState === 'hidden' ? 7_000 : 2_000;
}

function isNotFoundLikeError(error: unknown) {
  const code = runtimeErrorCode(error);
  return code === 'not_found' || code === 'team_flow_not_found';
}

function isInteractionGoneError(error: unknown) {
  const code = runtimeErrorCode(error);
  return code === 'permission_not_pending' || code === 'interaction_not_pending' || code === 'solution_not_pending';
}

function waitForRecoveryDelay(delayMs: number) {
  return new Promise<void>((resolve) => {
    window.setTimeout(resolve, Math.max(0, delayMs));
  });
}

function rawErrorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function isNetworkTransportError(error: unknown) {
  return error instanceof RuntimeRemoteError && error.fact.kind === 'transport';
}

function errorMessage(error: unknown) {
  const message = rawErrorMessage(error);
  const english =
    typeof document !== 'undefined' &&
    document.documentElement.lang.toLowerCase().startsWith('en');
  if (error instanceof RuntimeRemoteError && error.fact.kind === 'transport') {
    return english
      ? 'Unable to reach the model provider or an external integration.'
      : uiText()('useCardbushChat.could_not_connect_to_the_model_service');
  }
  return message;
}

function runtimeErrorCode(error: unknown): string {
  if (!error || typeof error !== 'object') return '';
  const value = error as { code?: unknown; fact?: { code?: unknown } };
  return String(value.fact?.code ?? value.code ?? '').trim();
}
