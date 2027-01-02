import { uiText } from '../../i18n';
import { childAgentAssignmentText, PERSONAL_ASSISTANT_SESSION, readUserPrompt, remoteObservationSchema, type UserPromptInput } from '@cardbush/bush-protocol';
import { createPortal } from 'react-dom';
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { CheckCircle2, CircleStop, LoaderCircle, RefreshCw, TriangleAlert } from 'lucide-react';
import { DEFAULT_MAX_CONTEXT_TOKENS } from '@cardbush/bush-product-agent';
import * as api from '../../backend/api';
import { conversationRuntime, type ConversationRuntime } from '../../backend/conversationRuntime';
import { localConversationBackend, type ConversationBackend } from '../../backend/conversationBackend';
import { useCardbushChat, type QueuedChatMessage } from '../../hooks/useCardbushChat';
import type { AppLanguage, ChatMessage, ManagedModelConfig, SubagentTaskSnapshot } from '../../types';
import { ChatPanel } from '../chat/ChatPanel';
import { isCompactionFailure } from '../chatMessages/modelFailurePresentation';
import { ConversationHostContext, ConversationMessageTargetContext, type ConversationHost } from '../conversationHost';
import { createAgentConversationBackend, type AgentCall } from '../agents/agentConversationBackend';
import { useAgentConversationHost } from '../agents/useAgentConversationHost';
import { ConversationInspectorContext } from '../inspector/ConversationInspector';
import { ConversationHostPreview } from '../inspector/ConversationHostPreview';
import { ConversationChangeDialog } from '../sidebar/ChatSidebar';
import { recentReviewTurns } from '../sidebar/reviewModel';
import { WorkspaceChangeStateContext } from '../tools/WorkspaceChangeStateContext';
import { changeReportsFromMessages, type ConversationChangeReport } from '../tools/toolChangeReports';
import { conversationWorkspaceRoot } from '../conversationWorkspace';
import { useConversationViewState, conversationViewKey } from '../../shared/conversationViewState';
import { subagentConversationBackend, type ChildPermissions } from './subagentConversationBackend';
import { isQueuedSubagentTask, subagentConfigurationLabel, subagentTaskPresentation, subagentTaskTitle } from './subagentTaskPresentation';
import { subagentModelConfig, type SubagentExecutionModel } from './subagentConversationModel';
import { TaskRecoveryActions, type RecoveryParent } from '../chat/TaskRecoveryActions';
import { useSubagentRecovery } from './useSubagentRecovery';
import './subagent-conversation.css';
import './subagent-activity.css';

export type SubagentConversationOptions = {
  recovery?: RecoveryParent;
  thinkingVisible?: boolean;
  guidanceDeliveryMode?: 'queue' | 'immediate';
  visualInputEnabled?: boolean;
  disabledSkillNames?: Set<string>;
  onToggleSkill?: (name: string, enabled: boolean) => void;
  onConfigureModels?: () => void;
};
type Props = SubagentConversationOptions & {
  task: SubagentTaskSnapshot; parentSessionId: string; language: AppLanguage; active: boolean;
  refresh: () => Promise<void>; refreshing: boolean; error: string;
};
const emptyStates = new Map<string, boolean>();
const noSkills = new Set<string>();
const nothing = () => {};
const nothingAsync = async () => {};

export function SubagentConversation(props: Props) {
  const parentHost = useContext(ConversationHostContext);
  const connectionId = props.task.remote?.connectionId || parentHost?.environmentId;
  const parentRuntime = parentHost?.runtime;
  const readTasks = useCallback(() => api.fetchSubagentTasks(props.parentSessionId, { limit: 1000 }, parentRuntime), [props.parentSessionId, parentRuntime]);
  if (!props.task.childSessionId) return <p className="subagent-conversation-pending" role="status">{uiText(props.language)('subagentConversation.creatingChildConversation')}</p>;
  return connectionId
    ? <RemoteChildConversation key={`${connectionId}:${props.task.childSessionId}`} {...props} connectionId={connectionId} readTasks={readTasks}/>
    : <LocalChildConversation key={props.task.childSessionId} {...props} readTasks={readTasks}/>;
}

function LocalChildConversation(props: Props & { readTasks: () => Promise<SubagentTaskSnapshot[]> }) {
  const runtime = useMemo(() => { const value = conversationRuntime(); return { ...value, client: value.client, answerPermission: value.answerPermission.bind(value), dispose: nothing }; }, []);
  return <SubagentConversationView {...props} runtime={runtime} base={localConversationBackend}/>;
}

function RemoteChildConversation({ connectionId, ...props }: Props & { connectionId: string; readTasks: () => Promise<SubagentTaskSnapshot[]> }) {
  const call = useCallback<AgentCall>(async (operation, input) => {
    const desktop = window.cardbushDesktop?.agents;
    if (!desktop) throw new Error(uiText()('agentsView.agent_connections_are_unavailable'));
    return await desktop.call(connectionId, operation, input) as never;
  }, [connectionId]);
  const connection = useMemo(() => createAgentConversationBackend(call, connectionId,
    (request, listener) => window.cardbushDesktop!.agents!.watchEvents(connectionId, request, listener),
    { enhanced: true, sharedSettings: true, visualInputAvailable: true }), [call, connectionId]);
  const inspector = useContext(ConversationInspectorContext);
  const previewId = `subagent-file:${connectionId}:${props.task.childSessionId}`;
  const openPreview = useCallback((name: string) => inspector?.open(previewId, name), [previewId, inspector?.open]);
  const { host: baseHost, preview, closePreview, error } = useAgentConversationHost(call, connectionId, props.task.childSessionId!, true, true, openPreview);
  const host = useMemo(() => ({ ...baseHost, sessionId: props.task.childSessionId!, runtime: connection.runtime }), [baseHost, props.task.childSessionId, connection]);
  useEffect(() => () => { inspector?.close(previewId); closePreview(); }, [previewId, inspector?.close, closePreview]);
  return <ConversationHostContext.Provider value={host}>
    <SubagentConversationView {...props} error={props.error || error} runtime={connection.runtime} base={connection.backend} host={host} call={call}/>
    {preview && inspector?.outlets.get(previewId) && createPortal(<ConversationHostPreview path={preview.path} language={props.language}/>, inspector.outlets.get(previewId)!)}
  </ConversationHostContext.Provider>;
}

export function SubagentConversationView({ task, parentSessionId, language, active, recovery, refresh, refreshing, error: taskError, runtime, base, host, call, readTasks,
  thinkingVisible = true, guidanceDeliveryMode = 'queue', visualInputEnabled = false,
  disabledSkillNames = noSkills, onToggleSkill = nothing, onConfigureModels = nothing }: Props & {
  runtime: ConversationRuntime; base: ConversationBackend; host?: ConversationHost; call?: AgentCall; readTasks: () => Promise<SubagentTaskSnapshot[]>;
}) {
  const sessionId = task.childSessionId!;
  const [models, setModels] = useState<ManagedModelConfig[]>([]);
  const [modelsReady, setModelsReady] = useState(false);
  const [executionModel, setExecutionModel] = useState<SubagentExecutionModel>();
  const [childPermissions, setChildPermissions] = useState<ChildPermissions>();
  const observeModel = useCallback((next: SubagentExecutionModel) => setExecutionModel(current => {
    // Usage receipts have no configuration ID; retain the precise binding from
    // the session projection when they refer to the same executing Turn.
    const value = current?.model === next.model && current.turnId === next.turnId
      ? { ...current, ...next, modelConfigId: next.modelConfigId || current.modelConfigId } : next;
    return JSON.stringify(current) === JSON.stringify(value) ? current : value;
  }), []);
  const [configurationError, setConfigurationError] = useState('');
  useEffect(() => {
    let alive = true;
    const load = () => void (call ? call<{ models: ManagedModelConfig[]; defaultModelId: string }>('product.command', { kind: 'models.get' }) : api.fetchModelConfigs())
      .then(value => { if (alive) { setModels([...value.models].sort((a, b) => Number(b.id === value.defaultModelId) - Number(a.id === value.defaultModelId))); setModelsReady(true); setConfigurationError(''); } })
      .catch(error => { if (alive) setConfigurationError(String(error.message ?? error)); });
    const reasoningChanged = (event: Event) => { if ((event as CustomEvent<{ connectionId: string }>).detail.connectionId === (host?.environmentId ?? '')) load(); };
    load(); window.addEventListener('cardbush:shared-configuration-updated', load);
    window.addEventListener('cardbush:model-reasoning-updated', reasoningChanged);
    return () => { alive = false; window.removeEventListener('cardbush:shared-configuration-updated', load); window.removeEventListener('cardbush:model-reasoning-updated', reasoningChanged); };
  }, [call, host?.environmentId]);
  const accepted = useRef<(() => void) | undefined>(undefined);
  const knownTask = useRef(task);
  knownTask.current = task;
  const [observedTasks, setObservedTasks] = useState<SubagentTaskSnapshot[]>([]);
  const backend = useMemo(() => subagentConversationBackend({ base, runtime, sessionId, readTasks, knownTask: () => knownTask.current,
    onSubmitted: () => accepted.current?.(), onTasksChanged: setObservedTasks, onExecutionModel: observeModel,
    onExecutionPermissions: setChildPermissions }), [base, runtime, sessionId, readTasks, observeModel]);
  const executionConfig = subagentModelConfig(models, executionModel);
  const chat = useCardbushChat(models, models, { runtimeReady: true, activeConversationId: sessionId, viewActive: active,
    defaultModelId: executionConfig?.id, modelsReady: modelsReady && !!executionConfig, childPermissions,
    onModelReasoningChange: (id, effort) => api.saveModelReasoning(id, effort, host?.environmentId),
    language, reasoningTraceVisible: thinkingVisible, standardImageInputEnabled: visualInputEnabled, disabledSkillNames,
    interactiveRequestsAvailable: true, contextWindowUsageAvailable: true, workspaceChangesAvailable: true }, backend);
  const synchronizedModel = useRef('');
  useEffect(() => {
    if (!executionConfig || !executionModel) return;
    const identity = JSON.stringify([executionModel.turnId, executionModel.model, executionConfig.id]);
    if (identity === synchronizedModel.current) return;
    synchronizedModel.current = identity;
    // Repair old UI defaults once per executed Turn. A subsequent manual model
    // selection still applies to the user's next message and is not reset by polling.
    if (chat.selectedModel !== executionConfig.id) chat.setSelectedModel(executionConfig.id);
  }, [executionConfig, executionModel, chat.selectedModel, chat.setSelectedModel]);
  const [draft, setDraft] = useConversationViewState(conversationViewKey(host?.environmentId, sessionId, 'subagent-draft'), () => '', Boolean);
  const [submissionPending, setSubmissionPending] = useState(false);
  const send = (text: UserPromptInput): Promise<boolean> => {
    if (accepted.current) return Promise.resolve(false);
    if (chat.sending) return chat.sendMessage(text).then(() => true);
    setSubmissionPending(true);
    return new Promise(resolve => {
      let settled = false;
      const finish = (ok: boolean) => { if (!settled) { settled = true; accepted.current = undefined; setSubmissionPending(false); resolve(ok); } };
      accepted.current = () => finish(true);
      void chat.sendMessage(text).then(() => finish(false), () => finish(false));
    });
  };
  const messages = useMemo(() => childConversationMessages(chat.activeMessages, task, observedTasks), [chat.activeMessages, task, observedTasks]);
  // Parent-owned submissions are observed here, never enqueued again by the UI.
  const parentQueue = useMemo(() => childConversationQueue(chat.activeMessages, task, observedTasks), [chat.activeMessages, task, observedTasks]);
  // Keep the editable queue's explicit order; sorting by time would undo drag/reorder.
  const queuedMessages = useMemo(() => [...parentQueue, ...chat.queuedMessages], [chat.queuedMessages, parentQueue]);
  const reports = useMemo(() => changeReportsFromMessages(messages), [messages]);
  const executingTask = observedTasks.find(candidate => candidate.childTurnId === chat.activeTurnId) ??
    (task.childTurnId === chat.activeTurnId ? task : undefined);
  const pendingApprovals = executingTask && !executingTask.terminal
    ? remoteObservationSchema.safeParse(executingTask.raw.observation).data?.interactions.filter(item => item.kind === 'permission')
    : undefined;
  const approvalAuthority = pendingApprovals?.find(item => item.authority === 'human_required')?.authority ?? pendingApprovals?.[0]?.authority;
  const pendingInteraction = chat.pendingInteraction;
  const approvalInAssistant = !host && pendingInteraction?.type === 'path_permission_request' &&
    pendingInteraction.raw.parentSessionId === PERSONAL_ASSISTANT_SESSION;
  const [error, setError] = useState('');
  const [reverting, setReverting] = useState('');
  const busy = chat.sending || chat.stopping;
  const revert = async (report: ConversationChangeReport) => {
    if (!report.turnId || busy || reverting) return;
    setReverting(report.id); setError('');
    try {
      const input = { sessionId, turnIds: [report.turnId] };
      if (report.reverted) await runtime.client.restoreWorkspaceChanges(input); else await runtime.client.revertWorkspaceChanges(input);
      await chat.refreshActiveSession({ silent: true });
    } catch (error) { setError(String(error)); throw error; }
    finally { setReverting(''); }
  };
  const inspector = useContext(ConversationInspectorContext);
  const reviewId = `subagent-review:${host?.id ?? sessionId}`;
  const [review, setReview] = useState<{ path: string; turnId?: string }>();
  const openReview = (path = '', turnId?: string) => { setReview({ path, turnId }); inspector?.open(reviewId, uiText(language)('app.review')); };
  useEffect(() => () => inspector?.close(reviewId), [reviewId, inspector?.close]);
  const latestReply = [...chat.activeMessages].reverse().find(message => message.role === 'assistant');
  const { actions, failedTurnRecovery } = useSubagentRecovery({ task, parentSessionId, observedTasks, messages, latestReply,
    parent: active ? recovery : undefined, busy: busy || submissionPending, language, readTasks, setError });
  const displayedStatus = busy ? 'running' : latestReply?.turnId !== task.childTurnId && latestReply?.status && ['completed', 'failed', 'stopped'].includes(latestReply.status)
    ? latestReply.status as SubagentTaskSnapshot['status'] : task.status;
  const status = subagentTaskPresentation({ status: displayedStatus }, language);
  const selectedModel = models.find(model => model.id === chat.selectedModel);
  const refreshAll = async () => { await refresh(); await chat.refreshActiveSession({ silent: true }); };
  const workspaceRoot = chat.activeConversation ? conversationWorkspaceRoot(chat.activeConversation) : undefined;
  const t = uiText(language);
  const title = subagentTaskTitle(task, language);
  const failure = displayedStatus === 'failed' ? task.errorMessage ?? '' : '';
  const inTranscript = Boolean(task.childTurnId && latestReply?.turnId === task.childTurnId &&
    (latestReply.status ?? latestReply.metadata?.status) === 'failed' &&
    (latestReply.metadata?.stop_reason ?? latestReply.metadata?.stopReason) === failure);
  const panelError = error || taskError || configurationError || chat.error || failure;
  const visibleError = panelError && panelError === failure && inTranscript ? ''
    : isCompactionFailure(panelError) ? t('toolExecutionBlock.contextCompactionFailed') : panelError;
  const configuration = subagentConfigurationLabel(task, language, chat.activeConversation?.metadata?.registeredAgent);
  const location = t(task.remote || host?.environmentId ? 'subagentConversation.remoteHost' : 'remoteWorkers.local');
  return <ConversationHostContext.Provider value={host}>
    <ConversationMessageTargetContext.Provider value={`${backend.scope}:${sessionId}`}>
    <WorkspaceChangeStateContext.Provider value={{ states: emptyStates, busy: busy || !!reverting }}>
    <ImageGalleryProvider sessionId={host?.id ?? sessionId} messages={messages} workspaceRoot={workspaceRoot} language={language}>
    <section className="subagent-conversation" aria-label={t('subagentConversation.childThread')}>
      <header className="subagent-conversation-heading">
        <span className={`subagent-inspector-state ${status.tone}`}>
          {displayedStatus === 'running' ? <LoaderCircle className="subagent-activity-spinner"/> : displayedStatus === 'failed' ? <TriangleAlert/> : displayedStatus === 'stopped' ? <CircleStop/> : <CheckCircle2/>}
        </span>
        <div className="subagent-heading-copy">
          <div className="subagent-heading-label"><strong title={title}>{title}</strong><small>{t('subagentConversation.threadStatus', { status: status.label })}</small></div>
          <dl className="subagent-thread-facts">
            {configuration && <div><dt>{t('teamWorkspace.agents')}</dt><dd title={configuration}>{configuration}</dd></div>}
            {task.recoveredFromTaskId && <div><dt>{t('taskRecovery.source', { id: task.recoveredFromTaskId })}</dt></div>}
            {executionModel && <div><dt>{t('subagentConversation.executionModel')}</dt><dd title={executionModel.model}>{executionModel.model}</dd></div>}
            <div><dt>{t('remoteWorkers.execution')}</dt><dd title={location}>{location}</dd></div>
          </dl>
        </div>
        {actions && <TaskRecoveryActions kind="thread" {...actions} language={language}/>}
        <button type="button" disabled={refreshing} title={uiText(language)('subagentConversation.refreshConversation')} onClick={() => void refreshAll().catch(error => setError(String(error)))}><RefreshCw className={refreshing ? 'subagent-activity-spinner' : undefined}/></button>
      </header>
      <ChatPanel embedded welcomeEnabled={false} workSummaryAvailable={false}
        language={language} title={title} composerRecipient={title} sidebarCollapsed windowMaximized={false} inspectorOpen={false} onToggleInspector={() => openReview()}
        activeConversationId={host?.id ?? sessionId} activeProjectDir={workspaceRoot}
        projectPathAliases={[]} selectedProjectDir="" availableProjects={[]} onWelcomeProjectChange={nothingAsync}
        messages={messages} changeReports={reports} activeTurnId={chat.activeTurnId}
        approvalAuthority={approvalAuthority}
        loading={chat.loading || chat.messagesLoading} historyLoading={chat.messagesLoading} sending={chat.sending} stopping={chat.stopping}
        subagentObservabilityAvailable={false} thinkingVisible={thinkingVisible} guidanceDeliveryMode={guidanceDeliveryMode}
        queueLocked={chat.queueLocked} queueLockPending={chat.queueLockPending}
        onToggleQueueLock={chat.queuedMessages.length || chat.queueLocked ? chat.toggleQueueLock : undefined}
        queuedMessageCount={queuedMessages.length} queuedMessagePreview={queuedMessages[0]?.text ?? ''} queuedMessages={queuedMessages}
        pendingInteraction={pendingInteraction && !approvalInAssistant ? { ...pendingInteraction, sessionId: host?.id ?? sessionId } : null}
        connectionRecovery={chat.activeConnectionRecovery} error={visibleError} notice={chat.notice}
        onClearError={() => { setError(''); chat.clearError(); }} onClearNotice={chat.clearNotice}
        draft={draft} onDraftChange={setDraft} selectedModel={chat.selectedModel} selectedModelConfig={selectedModel} executingModel={executionModel?.model} availableModels={models} onModelChange={chat.setSelectedModel} onConfigureModels={onConfigureModels}
        contextWindowMaxTokens={selectedModel?.maxContextTokens ?? DEFAULT_MAX_CONTEXT_TOKENS} contextWindowUsage={chat.activeContextWindowUsage}
        permissionMode={chat.permissionMode} permissionCeiling={childPermissions?.permissionMode} onPermissionModeChange={chat.setPermissionMode}
        subagentPermissionRouting={chat.subagentPermissionRouting} onSubagentPermissionRoutingChange={chat.setSubagentPermissionRouting}
        referencePlanAvailable referencePlanMode={chat.referencePlanMode} onReferencePlanModeChange={chat.setReferencePlanMode}
        reasoningLevelAvailable reasoningLevel={chat.reasoningLevel} reasoningLevels={['none', 'low', 'medium', 'high', 'xhigh', 'max']} onReasoningLevelChange={chat.setReasoningLevel}
        skills={chat.skills} disabledSkillNames={disabledSkillNames} onToggleSkill={onToggleSkill}
        onSend={send} onVoiceSend={chat.sendVoiceMessage} submissionPending={submissionPending} onCancel={chat.cancelSending}
        onRefreshActiveSession={chat.refreshActiveSession} onCreateConversation={nothing}
        onRetryMessage={chat.retryFailedUserMessage} onRegenerate={chat.regenerateAssistantMessage} failedTurnRecovery={failedTurnRecovery}
        onEditUserMessage={chat.editUserMessageAndRegenerate}
        onGuideMessage={async (message, text, mode) => { const accepted = await chat.sendTurnGuidance({ ...message, conversationId: sessionId }, text, mode); if (accepted) setDraft(current => current.trim() === readUserPrompt(text).text.trim() ? '' : current); return accepted; }}
        onRetryGuidance={message => chat.retryTurnGuidance(message, () => setDraft(current => current.trim() === message.content.trim() ? '' : current))}
        onGuideQueuedMessage={chat.sendQueuedMessageAsGuidance} onRemoveQueuedMessage={chat.removeQueuedMessage} onReorderQueuedMessage={chat.reorderQueuedMessage}
        onRevertChangeReport={revert} onOpenChangeReview={openReview} onReplyInteraction={chat.replyToInteraction} onCancelInteraction={chat.cancelPendingInteraction}/>
      {review && inspector?.outlets.get(reviewId) && createPortal(<ConversationChangeDialog embedded language={language}
        conversation={chat.activeConversation ?? { id: sessionId, title: '', preview: '', updatedAt: '' }} reports={reports} turns={recentReviewTurns(messages)}
        initialFilePath={review.path} initialTurnId={review.turnId} notice={error} revertingChangeId={reverting}
        revertedChangeIds={new Set(reports.filter(item => item.reverted).map(item => item.id))} revertAvailable={!busy}
        onClose={() => inspector.close(reviewId)} onRevert={revert}/>, inspector.outlets.get(reviewId)!)}
    </section>
    </ImageGalleryProvider>
    </WorkspaceChangeStateContext.Provider>
    </ConversationMessageTargetContext.Provider>
  </ConversationHostContext.Provider>;
}

/** Keep parent assignments distinguishable from direct human interventions. */
function childAssignments(task: SubagentTaskSnapshot, observedTasks: SubagentTaskSnapshot[]) {
  // An inspector can stay on the original task while the parent starts later
  // turns in the same child. Use the session watcher, not just the selected card.
  return [...new Map([task, ...observedTasks.filter(candidate =>
    candidate.childSessionId === task.childSessionId && candidate.parentSessionId === task.parentSessionId &&
    candidate.remote?.connectionId === task.remote?.connectionId,
  )].map(candidate => [candidate.childTurnId, candidate])).values()]
    .sort((a, b) => (a.createdAt ?? '').localeCompare(b.createdAt ?? ''));
}

function pendingParentGuidance(message: ChatMessage) {
  const author = message.metadata?.subagent_author ?? message.metadata?.subagentAuthor;
  return message.role === 'user' && author === 'parent' && message.metadata?.turn_guidance &&
    ['pending', 'queued'].includes(String(message.metadata?.guidance_delivery ?? message.status));
}

/** Project host-owned waiting work into the existing composer rail without driving execution. */
export function childConversationQueue(messages: ChatMessage[], task: SubagentTaskSnapshot, observedTasks: SubagentTaskSnapshot[] = []): QueuedChatMessage[] {
  const assignments: QueuedChatMessage[] = childAssignments(task, observedTasks)
    .filter(assignment => isQueuedSubagentTask(assignment) && assignment.requestPrompt &&
      !messages.some(message => message.turnId === assignment.childTurnId && !pendingParentGuidance(message)))
    .map(assignment => ({ id: `subagent-assignment:${assignment.taskId}`, text: assignment.requestPrompt!,
      createdAt: assignment.createdAt ?? '', readOnly: true, waitFor: 'turn' }));
  const guidance: QueuedChatMessage[] = messages.filter(pendingParentGuidance).map(message => ({
    id: message.id, text: message.content, createdAt: message.createdAt ?? '', readOnly: true, waitFor: 'step',
  }));
  return [...assignments, ...guidance].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export function childConversationMessages(messages: ChatMessage[], task: SubagentTaskSnapshot, observedTasks: SubagentTaskSnapshot[] = []): ChatMessage[] {
  const assignments = childAssignments(task, observedTasks);
  const result = messages.filter(message => !pendingParentGuidance(message)).map(message => {
    if (message.role !== 'user') return message;
    const assignment = childAgentAssignmentText(message.content);
    const author = message.metadata?.subagent_author ?? message.metadata?.subagentAuthor;
    const parent = assignment !== undefined || author === 'parent' ||
      (!author && assignments.some(assignment => message.turnId === assignment.childTurnId && message.content === assignment.requestPrompt));
    return { ...message, content: assignment ?? message.content,
      metadata: { ...message.metadata, subagent_author: parent ? 'parent' : 'user' } };
  });
  // Active turns are not committed yet. Show both initial and resumed assignments
  // before that turn's live output, then replace them with the durable input.
  for (const assignment of assignments) {
    if (assignment.terminal || isQueuedSubagentTask(assignment) || !assignment.childTurnId || !assignment.requestPrompt || result.some(message =>
      message.role === 'user' && message.turnId === assignment.childTurnId && !message.metadata?.turn_guidance)) continue;
    const sameTurn = result.findIndex(message => message.turnId === assignment.childTurnId);
    const createdAt = typeof assignment.raw.executionStartedAt === 'string' ? assignment.raw.executionStartedAt : assignment.createdAt;
    const later = createdAt ? result.findIndex(message => (message.createdAt ?? '') > createdAt) : -1;
    const index = sameTurn >= 0 ? sameTurn : later >= 0 ? later : result.length;
    result.splice(index, 0, { id: `subagent-assignment:${assignment.taskId}`, role: 'user', content: assignment.requestPrompt,
      conversationId: assignment.childSessionId, turnId: assignment.childTurnId, createdAt,
      metadata: { subagent_author: 'parent' } });
  }
  return result;
}
import { ImageGalleryProvider } from '../chatMessages/ImageGalleryContext';
