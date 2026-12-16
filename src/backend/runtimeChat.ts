import { uiText } from '../i18n';
import { authoredPromptContent, readUserPrompt, promptContextMetadata } from '@cardbush/bush-protocol';
import { conversationRuntime, conversationInteractions, type ConversationRuntime } from './conversationRuntime';
import { publishFileEditEvent } from './fileEditEvents';
import { readAgentInstructions } from './globalInstructions';
import { resolveConversationStyle } from '../features/settings/conversationStyle';
import { readIndividuation } from '../features/settings/individuation';
import { resolvePromptReferenceContext } from './promptReferenceContext';
import { selectedTeamReference, teamReferenceInstructions } from '../shared/promptReferences';
import type {
  ConversationEntry,
  RuntimeEvent,
  RuntimeProviderBindingRef,
  RuntimeSessionTurnRequest,
  TaskPlan,
  ToolExecutionRecord,
} from '@cardbush/bush-protocol';
import {
  ASSISTANT_CONVERSATION_COMMAND,
  goalContinuation, PERSONAL_ASSISTANT_SESSION,
  agentToolActivity,
  savedUserMessagePrediction,
  toolExecutionError,
  planStateSchema,
  reasoningEffortSchema,
  resolveModelReasoningEffort,
  runtimeProviderBindingRefSchema,
  subagentAgentConfigurationSchema, subagentTaskStatusSchema,
} from '@cardbush/bush-protocol';
import {
  GOAL_CONTINUATION_PROMPT,
  DEFAULT_MAX_CONTEXT_TOKENS,
  DEFAULT_MAX_OUTPUT_TOKENS,
  createProductAgentTurnRequest,
} from '@cardbush/bush-product-agent';
import type { ProductSubagentConfig } from '@cardbush/product-host';

import type {
  ChatToolExecution,
  PendingInteraction,
  TaskPlanStreamUpdate,
} from '../types';
import {
  registerActiveRuntimeTurn,
  removeRuntimePermissionsForTurn,
} from '../runtime-client/RuntimeInteractionBridge';
import { createDesktopRuntimeSession } from '../runtime-client/ElectronRuntimeSession';
import { settleRuntimeTurn } from '../runtime-client/settleRuntimeTurn';
import type {
  ChatStreamEventHandlers,
  ChatStreamRequest,
  TurnEventStreamRequest,
} from './api';
import { configuredMcpServerId } from './mcpConfigurationFact';
import { prepareRuntimePluginTurn } from '../plugins/runtimeExtensions';
import { parseGoalCommand } from './goalCommand';
import { toolArtifactsFromPayload } from './toolArtifacts';
import { projectRuntimeSessionMessage, projectRuntimeTurnMessages } from './runtimeSessionMessageProjection';
import { contextWindowMetrics } from './contextWindowUsage';
import { runtimeThinkingEvent } from './runtimeThinking';
import { publishModelActivity } from '../runtime-client/modelActivity';
import { streamChunk, assistantStreamChunk, toolLifecycle, terminalSnapshot, guidanceAppliedUpdate, guidanceQueuedUpdate } from './runtimeTranscriptEvents';
import { contextCompactionPresentationExecution } from './contextCompactionPresentation';
import { selectRuntimeToolDefinitions } from './runtimeToolCatalog';
import { realtimeConversationRecord } from '@cardbush/bush-runtime/realtime-conversation';

export async function prepareRuntimeAgentRequest(request: ChatStreamRequest, runtime: ReturnType<typeof createDesktopRuntimeSession>,
  options: { turnId?: string; signal?: AbortSignal; goalManagement?: boolean; journalEntries?: ConversationEntry[]; stageFinished?: (stage: string) => void } = {}) {
  if (!request.model.trim()) throw new Error(uiText()('runtimeChat.runtime_model_is_required'));
  const signal = options.signal;
  const turnId = options.turnId?.trim() || `turn_${crypto.randomUUID()}`;
  const requestId = `request_${crypto.randomUUID()}`;
  const userMessageId = `message_${crypto.randomUUID()}`;
  const goalCommand = parseGoalCommand(request.userInput);
  const effectiveUserInput = goalCommand?.objective ?? request.userInput;
  const selectedTeam = selectedTeamReference(effectiveUserInput);
  const rootModelId = request.modelConfig?.id.trim() || request.model;
  const [resolvedModel, subagentConfig, filesystemLocations] = await Promise.all([
    resolveProductModel(rootModelId),
    readProductSubagentConfig(),
    readFilesystemLocations(),
  ]);
  const childModel = subagentConfig.model.mode === 'fixed'
    ? subagentConfig.model.modelId === rootModelId
      ? resolvedModel
      : await resolveProductModel(subagentConfig.model.modelId)
    : undefined;
  const childAgentPolicy: Record<string, unknown> = {
    permissionRouting: request.subagentPermissionRouting ?? subagentConfig.permissionRouting,
    childPermissionMode: subagentConfig.childPermissionMode,
    model: childModel ? {
      mode: 'fixed',
      modelId: subagentConfig.model.mode === 'fixed'
        ? subagentConfig.model.modelId
        : rootModelId,
      model: childModel.model,
      providerBinding: childModel.binding,
      reasoningEffort: childModel.reasoningEffort,
      ...(childModel.maxContextTokens ? { maxContextTokens: childModel.maxContextTokens } : {}),
      ...(childModel.maxOutputTokens ? { maxOutputTokens: childModel.maxOutputTokens } : {}),
    } : { mode: 'inherit' },
    disabledTools: subagentConfig.disabledTools,
  };
  options.stageFinished?.('model-and-host-config');
  const [catalog, existingSession] = await Promise.all([
    runtime.client.getToolCatalogDetails(signal),
    runtime.client.getSession(request.sessionId, signal),
  ]);
  options.stageFinished?.('catalog-and-session');
  await prepareRuntimePluginTurn(request, catalog.map(entry => entry.definition));
  options.stageFinished?.('renderer-plugins');
  const permissionMode = request.permissionMode ?? 'ask_for_approval';
  const interactiveRequests = request.interactiveRequestsEnabled === true;
  const vision = request.standardImageInputEnabled === true;
  const goalAvailable = options.goalManagement === true && request.sessionId !== PERSONAL_ASSISTANT_SESSION &&
    existingSession?.metadata?.agentRole !== 'child' && !existingSession?.metadata?.delegationOwner;
  const tools = selectRuntimeToolDefinitions(catalog, {
    allowedTools: request.allowedTools, disabledTools: request.disabledTools,
    interactiveRequests, vision, goalAvailable,
    referencePlanMode: request.referencePlanMode, teamModeEnabled: Boolean(selectedTeam) || request.teamModeEnabled,
  });
  const maxContextTokens = positiveInteger(
    request.modelConfig?.maxContextTokens ?? resolvedModel.maxContextTokens,
  ) ?? DEFAULT_MAX_CONTEXT_TOKENS;
  const configuredMaxOutputTokens = positiveInteger(
    request.modelConfig?.maxCompletionTokens ?? resolvedModel.maxOutputTokens,
  ) ?? DEFAULT_MAX_OUTPUT_TOKENS;
  if (
    maxContextTokens &&
    configuredMaxOutputTokens &&
    configuredMaxOutputTokens >= maxContextTokens
  ) {
    throw new Error(
      `Invalid token limits for ${resolvedModel.model}: maxOutputTokens (${configuredMaxOutputTokens}) must be less than maxContextTokens (${maxContextTokens}).`,
    );
  }
  const managedWorkspace = existingSession?.metadata?.runtimeWorkspace as { workspaceDir?: string } | undefined;
  const workspaceDir = managedWorkspace?.workspaceDir || request.workspaceDir?.trim() || request.projectDir?.trim() ||
    await window.cardbushDesktop?.ensureTaskWorkspace?.(request.sessionId);
  const instructionDocuments = await readAgentInstructions(request.projectDir, workspaceDir);
  const sharedAgentInput = {
    sessionId: request.sessionId,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    model: resolvedModel.model,
    providerBinding: resolvedModel.binding,
    desktopConversation: Boolean(window.cardbushDesktop),
    goalManagement: goalAvailable && tools.some(tool => tool.name === 'update_goal'),
    tools,
    projectDir: request.projectDir,
    workspaceDir,
    instructionDocuments,
    teamInstructions: selectedTeam ? teamReferenceInstructions(selectedTeam.id) : request.teamInstructions,
    uiLanguage: request.uiLanguage,
    filesystemLocations,
    permissionMode,
    subagentPermissionRouting: request.subagentPermissionRouting ?? subagentConfig.permissionRouting,
    childAgentPolicy,
    interactiveRequestsEnabled: request.interactiveRequestsEnabled,
    visionEnabled: vision,
    teamId: selectedTeam?.id ?? request.teamId,
    allowedSkills: request.allowedSkills,
    disabledSkills: request.disabledSkills,
    planEnabled: request.referencePlanMode !== 'off',
    sourceEnabled: request.sourceEnabled,
    individuation: readIndividuation(),
    maxOutputTokens: configuredMaxOutputTokens,
    maxContextTokens,
    reasoningEffort: resolveModelReasoningEffort(resolvedModel, request.reasoningLevel),
    sessionTitle: optionalString(existingSession?.metadata?.title) || undefined,
  };
  const submittedAt = Date.parse(request.submittedAt ?? '');
  const initialCreatedAt = Number.isFinite(submittedAt)
    ? new Date(submittedAt).toISOString()
    : new Date().toISOString();
  const referencedInput = await resolvePromptReferenceContext(effectiveUserInput, request.sessionId, existingSession, request.uiLanguage,
    (turnId, messageId) => runtime.client.getUserMessage(request.sessionId, turnId, messageId, signal), maxContextTokens, undefined, runtime.resolveBrowserReferences, request.promptContext);
  const runtimeRequest = createProductAgentTurnRequest({
    ...sharedAgentInput,
    conversationStyle: resolveConversationStyle(request.sessionId),
    requestId,
    turnId,
    messageId: userMessageId,
    createdAt: initialCreatedAt,
    userText: referencedInput.content,
    userMessageMetadata: referencedInput.metadata,
    ...(goalCommand ? { userMessageName: 'goal_request' } : {}),
    files: request.files,
    images: request.images?.map((image) => image.path),
    attachments: request.attachments,
  });
  if (!existingSession) runtimeRequest.sessionMetadata = { ...runtimeRequest.sessionMetadata, titleGeneration: 'pending' };
  if (request.allowedTools) {
    runtimeRequest.metadata.mcpCatalogUpdates = 'restricted';
    runtimeRequest.metadata.mcpPluginDiscovery = false;
  }
  if (request.disabledTools?.length) runtimeRequest.metadata.excludedPluginTools = request.disabledTools;
  if (existingSession?.metadata?.team_workspace === true || existingSession?.metadata?.creation_workspace === true) {
    // Legacy editors could create an empty session on open. Mark real sends so
    // their first in-flight turn is visible before terminal history is committed.
    runtimeRequest.sessionMetadata = { ...runtimeRequest.sessionMetadata, conversation_started: true };
  }
  if (existingSession?.metadata?.team_workspace === true) {
    const { TEAM_WORKSPACE_INSTRUCTIONS } = await import('../features/team/teamConversationContext');
    runtimeRequest.inputMessages.unshift({ messageId: `team-context-${turnId}`, message: { role: 'user', name: 'team_workspace', visibility: 'internal', content: TEAM_WORKSPACE_INSTRUCTIONS } });
  }
  if (existingSession?.metadata?.creation_workspace === true) {
    const { creationWorkspaceInstructions } = await import('./creationWorkspaceContext');
    runtimeRequest.inputMessages.unshift({ messageId: `creation-context-${turnId}`, message: { role: 'user', name: 'creation_workspace', visibility: 'internal',
      content: creationWorkspaceInstructions(existingSession.metadata, workspaceDir || '') } });
  }
  // Voice/page entries are independent of Turn commits. Include their recent text
  // as historical data so a later typed request or child can refer to the call.
  let journalEntries = options.journalEntries;
  if (!journalEntries && (await runtime.client.getCapabilities()).supportedCommands.includes(ASSISTANT_CONVERSATION_COMMAND)) {
    const journal = await runtime.client.command({ kind: ASSISTANT_CONVERSATION_COMMAND, payload: { action: 'read', sessionId: request.sessionId } },
      value => value as import('./conversationJournal').ConversationJournalSnapshot);
    journalEntries = journal.entries;
  }
  if (journalEntries) {
    const content = realtimeConversationRecord(journalEntries, maxContextTokens);
    if (content) runtimeRequest.inputMessages.unshift({ messageId: `voice-context-${turnId}`, message: { role: 'user', name: 'conversation_record', visibility: 'internal', content } });
  }
  options.stageFinished?.('workspace-and-input');
  return { runtimeRequest, sharedAgentInput, maxContextTokens, goalCommand };
}

export async function streamRuntimeChat(
  request: ChatStreamRequest,
  options: { turnId?: string; supersession?: RuntimeSessionTurnRequest['supersession'] } = {},
): Promise<void> {
  if (!window.cardbushDesktop?.runtime) {
    throw new Error(uiText()('runtimeChat.electron_runtime_bridge_is_unavailable'));
  }
  if (!request.model.trim()) throw new Error(uiText()('runtimeChat.runtime_model_is_required'));
  const runtime = createDesktopRuntimeSession();
  const controller = new AbortController();
  const detachAbort = forwardAbort(request.signal, controller);
  const turnId = options.turnId?.trim() || `turn_${crypto.randomUUID()}`;
  const goalCommand = parseGoalCommand(request.userInput);
  const pendingToolLoads = new Set<Promise<void>>();
  let terminal: Extract<RuntimeEvent, { kind: 'turn_terminal' }> | undefined;
  let lastAssistantMessageId = '';
  try {
    const { runtimeRequest, sharedAgentInput, maxContextTokens } = await prepareRuntimeAgentRequest(request, runtime, { turnId, signal: controller.signal, goalManagement: true });
    if (options.supersession) runtimeRequest.supersession = options.supersession;
    if (goalCommand) {
      if (!sharedAgentInput.goalManagement) throw new Error(uiText()('goalRuntime.unavailable'));
      await runtime.client.createGoal({
        goalId: `goal_${crypto.randomUUID()}`,
        sessionId: request.sessionId,
        objective: goalCommand.objective,
      }, controller.signal);
    }
    let currentRequest = runtimeRequest;
    while (true) {
      terminal = undefined;
      lastAssistantMessageId = '';
      const unregisterTurn = registerActiveRuntimeTurn(
        currentRequest.turnId,
        () => runtime.client.stopTurn({
          sessionId: request.sessionId,
          turnId: currentRequest.turnId,
        }),
      );
      const streamController = new AbortController();
      const detachStreamAbort = forwardAbort(controller.signal, streamController);
      try {
        const stream = consumeRuntimeEvents(
          runtime,
          currentRequest,
          request,
          pendingToolLoads,
          (event) => {
            terminal = event;
            lastAssistantMessageId = event.payload.finalMessageId ?? lastAssistantMessageId;
          },
          (messageId) => { lastAssistantMessageId = messageId; },
          streamController.signal,
        );
        const command = runtime.client.runSessionTurn(currentRequest, controller.signal);
        try {
          const [, commandTerminal] = await settleRuntimeTurn(
            stream, command, () => streamController.abort(),
          );
          terminal ??= commandTerminal;
        } catch (error) {
          if (!terminal) throw error;
        }
        await Promise.allSettled([...pendingToolLoads]);
        if (!terminal) throw new Error(uiText()('runtimeChat.runtime_turn_ended_without_a_terminal_fact'));
      } finally {
        detachStreamAbort();
        streamController.abort();
        removeRuntimePermissionsForTurn(currentRequest.turnId);
        unregisterTurn();
      }

      if (!sharedAgentInput.goalManagement) break;
      const continuation = goalContinuation(await runtime.client.getGoal(request.sessionId, controller.signal), terminal);
      if (!continuation) break;
      const continuationCreatedAt = new Date().toISOString();
      currentRequest = createProductAgentTurnRequest({
        ...sharedAgentInput,
        conversationStyle: resolveConversationStyle(request.sessionId),
        requestId: `request_${crypto.randomUUID()}`,
        turnId: `turn_${crypto.randomUUID()}`,
        messageId: `message_${crypto.randomUUID()}`,
        createdAt: continuationCreatedAt,
        userText: GOAL_CONTINUATION_PROMPT,
        userMessageName: 'goal_continuation',
        // A pre-created empty session can still rely on the first request for
        // its task workspace binding. Keep that prefix on every continuation.
        sessionMetadata: runtimeRequest.sessionMetadata,
      });
      currentRequest.metadata.goalContinuation = continuation;
      for (const key of ['excludedPluginTools', 'mcpCatalogUpdates', 'mcpPluginDiscovery']) {
        if (key in runtimeRequest.metadata) currentRequest.metadata[key] = runtimeRequest.metadata[key];
      }
    }

    const snapshot = await runtime.client.getSession(request.sessionId, controller.signal);
    const committed = snapshot?.turns.find((turn) => turn.turnId === terminal?.turnId);
    const finalMessage = committed?.messages.find(
      (message) => message.messageId === terminal?.payload.finalMessageId,
    );
    const finalText = finalMessage?.message.role === 'assistant'
      ? finalMessage.message.content
      : '';
    if (finalText && finalMessage) {
      request.onFinalAssistantText?.(
        finalText,
        streamChunk(terminal, finalMessage.messageId),
      );
    }
    const contextMetrics = contextWindowMetrics(
      committed?.usage,
      maxContextTokens,
      runtimeRequest.maxOutputTokens,
    );
    request.onContextWindowUsage?.({
      sessionId: request.sessionId,
      turnId,
      model: runtimeRequest.model,
      ...contextMetrics,
      measuredAt: committed?.completedAt ?? new Date().toISOString(),
      source: 'electron_runtime_latest_request',
      raw: {
        usage: committed?.usage ?? {},
        measurement: committed?.usage?.conversationInputTokens !== undefined ? 'conversation_input_tokens' : 'last_request_input_tokens',
      },
    });
    request.onDone?.(terminalSnapshot(terminal));
  } finally {
    detachAbort();
    runtime.dispose();
  }
}

async function readFilesystemLocations(): Promise<Array<{
  id: string;
  name: string;
  path: string;
}>> {
  const read = window.cardbushDesktop?.filesystemLocations;
  if (!read) return [];
  try {
    return await read();
  } catch {
    return [];
  }
}

interface ResolvedProductModel {
  model: string;
  binding: RuntimeProviderBindingRef;
  maxContextTokens?: number;
  maxOutputTokens?: number;
  reasoningEffort?: import('@cardbush/bush-protocol').ReasoningEffort;
}

export async function resolveProductModel(modelId: string): Promise<ResolvedProductModel> {
  const execute = window.cardbushDesktop?.productHostCommand;
  if (!execute) throw new Error(uiText()('productMcp.cardbush_product_host_is_unavailable'));
  const response = await execute({
    protocol: 'cardbush.product_host_ipc.v1',
    kind: 'model.resolve',
    modelId,
  });
  if (!response || typeof response !== 'object' || Array.isArray(response)) {
    throw new Error(uiText()('runtimeChat.cardbush_product_host_returned_an_invalid_model'));
  }
  const envelope = response as Record<string, unknown>;
  if (envelope.ok !== true) {
    const error = envelope.error && typeof envelope.error === 'object'
      ? envelope.error as Record<string, unknown>
      : {};
    throw new Error(String(error.message ?? 'Product model resolution failed.'));
  }
  const value = envelope.value && typeof envelope.value === 'object' && !Array.isArray(envelope.value)
    ? envelope.value as Record<string, unknown>
    : {};
  const model = String(value.model ?? '').trim();
  if (!model) throw new Error(uiText()('runtimeChat.product_model_resolution_omitted_the_model_name'));
  return {
    model,
    binding: runtimeProviderBindingRefSchema.parse(value.binding),
    reasoningEffort: reasoningEffortSchema.optional().parse(value.reasoningEffort),
    ...(positiveInteger(value.maxContextTokens) ? {
      maxContextTokens: positiveInteger(value.maxContextTokens),
    } : {}),
    ...(positiveInteger(value.maxOutputTokens) ? {
      maxOutputTokens: positiveInteger(value.maxOutputTokens),
    } : {}),
  };
}

async function readProductSubagentConfig(): Promise<ProductSubagentConfig> {
  const execute = window.cardbushDesktop?.productHostCommand;
  if (!execute) throw new Error(uiText()('productMcp.cardbush_product_host_is_unavailable'));
  const response = await execute({
    protocol: 'cardbush.product_host_ipc.v1',
    kind: 'subagents.get',
  });
  if (!response || typeof response !== 'object' || Array.isArray(response)) {
    throw new Error(uiText()('runtimeChat.cardbush_product_host_returned_an_invalid_subagent'));
  }
  const envelope = response as Record<string, unknown>;
  if (envelope.ok !== true) {
    const error = envelope.error && typeof envelope.error === 'object'
      ? envelope.error as Record<string, unknown>
      : {};
    throw new Error(String(error.message ?? 'Product Subagent configuration failed.'));
  }
  const value = envelope.value;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(uiText()('runtimeChat.product_subagent_configuration_payload_must_be_an'));
  }
  return value as unknown as ProductSubagentConfig;
}

export async function streamRuntimeTurnEvents(
  request: TurnEventStreamRequest,
  runtimeOverride?: ConversationRuntime,
): Promise<void> {
  const runtime = conversationRuntime(runtimeOverride);
  const pendingToolLoads = new Set<Promise<void>>();
  let terminal: Extract<RuntimeEvent, { kind: 'turn_terminal' }> | undefined;
  try {
    await consumeRuntimeEvents(
      runtime,
      { sessionId: request.sessionId, turnId: request.turnId },
      request,
      pendingToolLoads,
      (event) => { terminal = event; },
      () => undefined,
      request.signal ?? new AbortController().signal,
      {
        afterSequence: request.afterSequence,
        lastEventId: request.lastEventId,
      },
    );
    await Promise.allSettled([...pendingToolLoads]);
    if (terminal) request.onDone?.(terminalSnapshot(terminal));
    const snapshot = await runtime.client.getSession(request.sessionId, request.signal);
    if (snapshot) {
      request.onMessages?.(
        snapshot.turns.flatMap((turn) =>
          projectRuntimeTurnMessages(turn, snapshot.sessionId),
        ),
        true,
      );
    }
  } finally {
    runtime.dispose();
  }
}

async function consumeRuntimeEvents(
  runtime: ConversationRuntime,
  runtimeRequest: Pick<RuntimeSessionTurnRequest, 'sessionId' | 'turnId'> & Partial<Pick<RuntimeSessionTurnRequest, 'inputMessages'>>,
  request: ChatStreamEventHandlers,
  pendingToolLoads: Set<Promise<void>>,
  onTerminal: (event: Extract<RuntimeEvent, { kind: 'turn_terminal' }>) => void,
  onAssistantMessage: (messageId: string) => void,
  signal: AbortSignal,
  cursor?: { afterSequence?: number; lastEventId?: string },
) {
  const { registerRuntimeSolution, removeRuntimeSolution, removeRuntimePermission } = conversationInteractions(runtime);
  const liveToolExecutions = new Map<string, ChatToolExecution>();
  const liveContextCompactions = new Map<string, ChatToolExecution>();
  let publishedPlanRevision = 0;
  // The first provider activity also clears a notice retained before cursor reattachment.
  // Cache observations and replay resets alone do not prove that a request recovered.
  let awaitingProviderRecovery = true;
  try {
  for await (const event of runtime.client.events({
    sessionId: runtimeRequest.sessionId,
    turnId: runtimeRequest.turnId,
    cursor,
    signal,
    onTransportState: (update) => {
      if (update.state !== 'recovered') publishFileEditEvent({ kind: 'file_edit_preview_reset', sessionId: runtimeRequest.sessionId, turnId: runtimeRequest.turnId, createdAt: new Date().toISOString() });
      request.onConnectionState?.({ ...update, source: 'network', sessionId: runtimeRequest.sessionId,
        turnId: runtimeRequest.turnId, createdAt: new Date().toISOString() });
    },
  })) {
    publishFileEditEvent(event);
    publishModelActivity(event);
    // Acceptance includes input hydration. Do not acknowledge it before the
    // bubble is delivered, or a detach during the read would skip it on replay.
    if (event.kind !== 'turn_accepted') request.onEventCursor?.({
      eventName: event.kind,
      eventId: event.eventId,
      sequence: event.sequence,
    });
    if (awaitingProviderRecovery && [
      'reasoning_segment_started', 'reasoning_segment_delta',
      'assistant_segment_started', 'assistant_segment_delta', 'tool_queued', 'file_edit_preview',
    ].includes(event.kind)) {
      awaitingProviderRecovery = false;
      request.onConnectionState?.({
        state: 'recovered',
        source: 'provider',
        sessionId: event.sessionId,
        turnId: event.turnId,
        createdAt: event.createdAt,
      });
    }
    switch (event.kind) {
      case 'conversation_title':
        request.onConversationTitle?.(event.payload.title, event.payload.titleGeneration);
        break;
      case 'turn_accepted': {
        const input = event.payload.input;
        const references = input?.messages ?? runtimeRequest.inputMessages?.flatMap((item, messageIndex) =>
          item.message.role === 'user' && item.message.visibility !== 'internal' ? [{ messageId: item.messageId, messageIndex }] : []) ?? [];
        const storedInputs = await Promise.all(references.map(async reference => ({
          ...reference,
          stored: await runtime.client.getUserMessage(event.sessionId, event.turnId, reference.messageId, signal).catch(() => null),
        })));
        const userMessageId = references[0]?.messageId;
        const storedUser = storedInputs[0]?.stored;
        const userMessages = input ? storedInputs.flatMap(({ stored, messageIndex }) =>
          stored?.message.role === 'user' && stored.message.visibility !== 'internal'
            ? [projectRuntimeSessionMessage({ ...stored, createdAt: stored.createdAt ?? event.createdAt,
                turnId: event.turnId, turnSequence: input.turnSequence, messageIndex }, event.sessionId)] : []) : [];
        signal.throwIfAborted();
        request.onStart?.({
          sessionId: event.sessionId,
          turnId: event.turnId,
          userMessageId,
          ...(userMessages.length ? { userMessages } : {}),
          ...(storedUser ? { userMessageMetadata: { ...promptContextMetadata(readUserPrompt(storedUser.message.content, storedUser.metadata)),
            ...(storedUser.metadata?.automationReminder ? { automationReminder: storedUser.metadata.automationReminder } : {}) } } : {}),
          createdAt: event.payload.startedAt ?? event.createdAt,
        });
        request.onEventCursor?.({ eventName: event.kind, eventId: event.eventId, sequence: event.sequence });
        break;
      }
      case 'reasoning_segment_started':
      case 'reasoning_segment_delta':
      case 'reasoning_segment_completed':
        request.onThinking?.(runtimeThinkingEvent(event));
        break;
      case 'assistant_segment_delta':
        onAssistantMessage(event.payload.messageId);
        request.onDelta?.(event.payload.delta, assistantStreamChunk(event));
        break;
      case 'assistant_segment_completed':
        onAssistantMessage(event.payload.messageId);
        request.onAssistantSegmentCompleted?.(
          event.payload.content,
          assistantStreamChunk(event),
        );
        break;
      case 'guidance_queued':
        request.onExecution?.(guidanceQueuedUpdate(event));
        break;
      case 'guidance_applied': {
        const storedUser = await runtime.client.getUserMessage(event.sessionId, event.turnId, event.payload.messageId, signal).catch(() => null);
        request.onExecution?.({
          ...guidanceAppliedUpdate(event),
          ...(storedUser ? { guidanceMessage: { id: storedUser.messageId, messageId: storedUser.messageId,
            clientMessageId: storedUser.messageId, role: 'user' as const, content: authoredPromptContent(storedUser.message.content, storedUser.metadata),
            conversationId: event.sessionId, turnId: event.turnId, createdAt: storedUser.createdAt, sequence: event.sequence,
            metadata: { ...storedUser.metadata, turn_guidance: true, guidance_delivery: 'sent' } } } : {}),
          ...(storedUser?.metadata?.automationReminder ? { userMessageMetadata: { automationReminder: storedUser.metadata.automationReminder } } : {}),
        });
        break;
      }
      case 'model_request_usage': {
        const contextMetrics = contextWindowMetrics({
          conversationInputTokens: event.payload.conversationInputTokens,
          lastRequestInputTokens: event.payload.inputTokens,
          contextWindowTokens: event.payload.contextWindowTokens,
          maxOutputTokens: event.payload.maxOutputTokens,
        });
        request.onContextWindowUsage?.({
          sessionId: event.sessionId,
          turnId: event.turnId,
          model: event.payload.model,
          ...contextMetrics,
          measuredAt: event.createdAt,
          source: 'electron_runtime_model_request',
          raw: {
            round: event.payload.round,
            attempt: event.payload.attempt,
            inputTokens: event.payload.inputTokens,
            conversationInputTokens: event.payload.conversationInputTokens,
            outputTokens: event.payload.outputTokens,
            cachedInputTokens: event.payload.cachedInputTokens,
            providerResponseId: event.payload.providerResponseId,
            preflightInputTokens: event.payload.preflightInputTokens,
            preflightMeasurement: event.payload.preflightMeasurement,
            usableInputTokens: event.payload.usableInputTokens,
            measurement: 'model_request_usage_event',
          },
        });
        break;
      }
      case 'context_compaction_started':
      case 'context_compaction_retrying':
      case 'context_compaction_completed':
      case 'context_compaction_failed':
      case 'context_compaction_cancelled': {
        const current = liveContextCompactions.get(event.payload.compactionId);
        const execution = contextCompactionPresentationExecution(event, current);
        liveContextCompactions.set(event.payload.compactionId, execution);
        request.onToolExecution?.(execution);
        break;
      }
      case 'tool_queued':
      case 'tool_running': {
        const execution = toolLifecycle(event);
        liveToolExecutions.set(event.payload.toolCallId, execution);
        request.onToolExecution?.(execution);
        break;
      }
      case 'tool_returned':
      case 'tool_failed': {
        const terminalExecution = toolLifecycle(event);
        liveToolExecutions.set(event.payload.toolCallId, terminalExecution);
        request.onToolExecution?.(terminalExecution);
        if (event.payload.hosted) break; // Provider-owned activity has no local execution record.
        const loading = loadToolExecutionWithTimeout(
          runtime,
          {
            sessionId: event.sessionId,
            turnId: event.turnId,
            toolCallId: event.payload.toolCallId,
          },
          signal,
        )
          .then(async (record) => {
            const execution = record ? toolRecord(record, event) : toolLifecycle(event);
            liveToolExecutions.set(event.payload.toolCallId, execution);
            request.onToolExecution?.(execution);
            if (event.kind === 'tool_returned' && record?.outcome === 'returned' && record.toolCall.name === 'update_task_plan') {
              // Use this successful Tool receipt, never the session's latest
              // plan: a failed call must not attach an older plan to this Turn.
              const result = planStateSchema.safeParse(record.result);
              if (result.success && result.data.sessionId === event.sessionId && result.data.plan.session_id === event.sessionId &&
                  result.data.revision > publishedPlanRevision) {
                publishedPlanRevision = result.data.revision;
                request.onTaskPlanUpdate?.(planUpdate(result.data.plan, event));
              }
            }
            if (record && (record.toolCall.name === 'subagent' || record.toolCall.name === 'team_delegate')) {
              subagentDispatches(record, event).forEach((dispatch) =>
                request.onSubagentDispatch?.(dispatch),
              );
            }
          })
          .catch((error) => {
            console.warn('[cardbush-runtime]', JSON.stringify({
              type: 'tool_execution_enrichment_failed',
              sessionId: event.sessionId,
              turnId: event.turnId,
              toolCallId: event.payload.toolCallId,
              message: error instanceof Error ? error.message : String(error),
            }));
          })
          .finally(() => pendingToolLoads.delete(loading));
        pendingToolLoads.add(loading);
        break;
      }
      case 'tool_cancelled': {
        const execution = toolLifecycle(event);
        liveToolExecutions.set(event.payload.toolCallId, execution);
        request.onToolExecution?.(execution);
        break;
      }
      case 'permission_requested': {
        // Reconnects replay the request before its resolution. Check the journal
        // before restoring a wait or notifying the user about historical work.
        const subsequentEvents = await runtime.client.listTurnEvents({
          sessionId: event.sessionId,
          turnId: event.turnId,
          afterSequence: event.sequence,
        }, signal);
        const resolved = subsequentEvents.some(fact =>
          fact.kind === 'turn_terminal' || (
            (fact.kind === 'permission_answered' || fact.kind === 'permission_rejected' ||
              fact.kind === 'permission_cancelled' || fact.kind === 'permission_expired') &&
            fact.payload.permissionId === event.payload.permissionId
          ));
        if (resolved || signal.aborted) break;
        const interaction = permissionInteraction(runtime, event);
        const toolCallId = event.payload.toolCallId;
        const queuedExecution = toolCallId
          ? liveToolExecutions.get(toolCallId)
          : undefined;
        if (queuedExecution && toolCallId) {
          const awaitingPermission: ChatToolExecution = {
            ...queuedExecution,
            state: 'awaiting_permission',
            createdAt: event.createdAt,
            sequence: event.sequence,
            metadata: {
              ...queuedExecution.metadata,
              permissionId: event.payload.permissionId,
              permissionReason: event.payload.reason,
              permissionTargets: event.payload.targets.map((target) => ({ ...target })),
            },
          };
          liveToolExecutions.set(toolCallId, awaitingPermission);
          request.onToolExecution?.(awaitingPermission);
        }
        if (interaction) request.onInteractiveRequest?.(interaction);
        break;
      }
      case 'solution_selection_requested': {
        // Replayed events may already have a reply. Only restore live Runtime waits.
        const pending = await runtime.client.listSolutionSelections(event.sessionId);
        const current = pending.find(item => item.selectionId === event.payload.selectionId);
        if (current) {
          const execution = liveToolExecutions.get(current.toolCallId);
          if (execution && current.blocking !== false) {
            const waiting: ChatToolExecution = { ...execution, state: 'awaiting_solution',
              createdAt: event.createdAt, sequence: event.sequence };
            liveToolExecutions.set(current.toolCallId, waiting);
            request.onToolExecution?.(waiting);
          }
          request.onInteractiveRequest?.(registerRuntimeSolution(current));
        }
        break;
      }
      case 'solution_selection_answered':
      case 'solution_selection_cancelled':
        removeRuntimeSolution(event.payload.selectionId);
        break;
      case 'permission_answered':
      case 'permission_rejected':
      case 'permission_cancelled':
      case 'permission_expired':
        removeRuntimePermission(event.payload.permissionId);
        break;
      case 'provider_retry':
        awaitingProviderRecovery = true;
        request.onConnectionState?.({
          state: 'retrying',
          source: 'provider',
          sessionId: event.sessionId,
          turnId: event.turnId,
          attempt: event.payload.attempt,
          maxAttempts: event.payload.maxAttempts,
          nextRetryMs: event.payload.nextRetryMs,
          reason: event.payload.code,
          message: event.payload.message,
          createdAt: event.createdAt,
        });
        break;
      case 'connection_interrupted':
        request.onConnectionState?.({
          state: event.payload.resumable ? 'retrying' : 'failed',
          source: event.payload.source === 'provider' ? 'provider' : 'network',
          sessionId: event.sessionId,
          turnId: event.turnId,
          reason: event.payload.code,
          message: event.payload.message,
          createdAt: event.createdAt,
        });
        break;
      case 'stream_resumed':
        request.onConnectionState?.({
          state: 'recovered',
          source: 'network',
          sessionId: event.sessionId,
          turnId: event.turnId,
          createdAt: event.createdAt,
        });
        break;
      case 'turn_terminal':
        onTerminal(event);
        break;
    }
  }
  } finally {
    publishFileEditEvent({ kind: 'file_edit_preview_reset', sessionId: runtimeRequest.sessionId, turnId: runtimeRequest.turnId, createdAt: new Date().toISOString() });
  }
}

function permissionInteraction(
  runtime: ConversationRuntime,
  event: Extract<RuntimeEvent, { kind: 'permission_requested' }>,
): PendingInteraction | undefined {
  return conversationInteractions(runtime).registerRuntimePermission({
    permissionId: event.payload.permissionId,
    sessionId: event.sessionId,
    turnId: event.turnId,
    toolCallId: event.payload.toolCallId,
    request: {
      reason: event.payload.reason,
      actions: [...event.payload.actions],
      targets: event.payload.targets.map((target) => ({ ...target })),
      requestedCapabilityIds: [...event.payload.requestedCapabilityIds],
      ...(event.payload.scope ? {
        scope: {
          mode: event.payload.scope.mode,
          roots: [...event.payload.scope.roots],
        },
      } : {}),
    },
    sourceSessionId: event.payload.sourceSessionId,
    sourceTurnId: event.payload.sourceTurnId,
    parentSessionId: event.payload.parentSessionId,
    parentTurnId: event.payload.parentTurnId,
    subagentTaskId: event.payload.subagentTaskId,
    permissionRouting: event.payload.permissionRouting,
    permissionEscalationReason: event.payload.permissionEscalationReason,
    answer: (answer) => runtime.answerPermission(answer),
  });
}

function toolRecord(
  record: ToolExecutionRecord,
  event: Extract<RuntimeEvent, { kind: 'tool_returned' | 'tool_failed' }>,
): ChatToolExecution {
  const returned = record.outcome === 'returned';
  const error = toolExecutionError(record);
  const userMessagePrediction = returned ? savedUserMessagePrediction(record.toolCall, record.result, record.recordedAt) : undefined;
  const mcpServerId = configuredMcpServerId(record.toolCall);
  const activity = agentToolActivity(record);
  const artifacts = returned
    ? toolArtifactsFromPayload({ result: record.result }, record.toolCall.name === 'inject_image_input' &&
      record.actionManifest?.owner === 'runtime' && record.actionManifest.operation === 'image.inject')
    : [];
  return {
    ...toolLifecycle(event),
    state: record.outcome === 'returned' ? error ? 'failed' : 'completed' : record.outcome,
    output: returned ? stringifyNativeResult(record.result) : '',
    success: returned && !error,
    ...(artifacts.length > 0 ? { artifacts } : {}),
    metadata: {
      actionManifest: record.actionManifest,
      nativeResult: record.result,
      ...(userMessagePrediction ? { userMessagePrediction } : {}),
      ...(activity ? { agentActivity: activity } : {}),
      lifecycleSequence: event.sequence,
      ...((record.display ?? event.payload.display)?.title ? { displayTitle: (record.display ?? event.payload.display)!.title } : {}),
      ...((record.display ?? event.payload.display)?.titles ? { displayTitles: (record.display ?? event.payload.display)!.titles } : {}),
      ...(mcpServerId ? { mcpServerId } : {}),
      workspaceChanges: record.workspaceChanges,
      error,
    },
  };
}

function planUpdate(
  plan: TaskPlan,
  event: Extract<RuntimeEvent, { kind: 'tool_returned' | 'tool_failed' }>,
): TaskPlanStreamUpdate {
  return {
    turnId: event.turnId,
    messageId: event.payload.assistantMessageId,
    plan: {
      protocol: 'bush.task_plan.v1',
      planId: plan.plan_id,
      sessionId: plan.session_id,
      nodes: plan.nodes,
      explanation: plan.explanation,
      active: plan.active,
    },
  };
}

export function subagentDispatches(
  record: ToolExecutionRecord,
  event: Extract<RuntimeEvent, { kind: 'tool_returned' | 'tool_failed' }>,
) {
  const activity = agentToolActivity(record);
  if (activity?.action !== 'run') return [];
  const output = object(record.result);
  const members = Array.isArray(output.members)
    ? output.members.map((item) => object(item))
    : [];
  const items = record.toolCall.name === 'team_delegate' && members.length > 0
    ? members
    : [output];
  return items.flatMap((item) => {
    // Validation/transport failures before dispatch do not create child tasks.
    const taskId = optionalString(item.taskId);
    if (!taskId) return [];
    const statusValue = item.status ?? output.status;
    const parsed = subagentTaskStatusSchema.safeParse(statusValue === 'message_queued' || statusValue === 'queued' ? 'running' : statusValue);
    if (!parsed.success) return [];
    const status = parsed.data;
    const terminal = status !== 'running';
    return [{
    protocol: 'bush.subagent_task.v1' as const,
    phase: record.outcome === 'returned' ? 'dispatched' as const : 'failed' as const,
    status,
    terminal,
    accepted: record.outcome === 'returned',
    taskId,
    toolCallId: record.toolCall.id,
    parentSessionId: event.sessionId,
    parentTurnId: event.turnId,
    childSessionId: optionalString(item.childSessionId),
    childTurnId: optionalString(item.childTurnId),
    origin: record.toolCall.name === 'team_delegate' ? 'team' as const : 'subagent' as const,
    teamId: optionalString(output.teamId),
    teamMemberId: optionalString(item.memberId),
    agentProfileId: optionalString(item.agentProfileId),
    agentConfiguration: subagentAgentConfigurationSchema.safeParse(item.agentConfiguration).data,
    agentName: optionalString(item.agentName) ?? (items.length === 1 ? activity.name : undefined),
    errorCode: record.error?.code,
    raw: item,
    }];
  });
}

async function loadToolExecutionWithTimeout(
  runtime: ConversationRuntime,
  input: { sessionId: string; turnId: string; toolCallId: string },
  parentSignal: AbortSignal,
  timeoutMs = 5_000,
) {
  const controller = new AbortController();
  const forwardAbort = () => controller.abort(parentSignal.reason);
  if (parentSignal.aborted) forwardAbort();
  else parentSignal.addEventListener('abort', forwardAbort, { once: true });
  const timer = window.setTimeout(() => {
    controller.abort(new DOMException(
      `Tool execution enrichment exceeded ${timeoutMs}ms.`,
      'TimeoutError',
    ));
  }, timeoutMs);
  try {
    return await runtime.client.getToolExecution(input, controller.signal);
  } finally {
    window.clearTimeout(timer);
    parentSignal.removeEventListener('abort', forwardAbort);
  }
}

function positiveInteger(value: unknown): number | undefined {
  return Number.isInteger(value) && Number(value) > 0 ? Number(value) : undefined;
}

function forwardAbort(signal: AbortSignal | undefined, controller: AbortController) {
  if (!signal) return () => undefined;
  const abort = () => controller.abort();
  if (signal.aborted) controller.abort();
  else signal.addEventListener('abort', abort, { once: true });
  return () => signal.removeEventListener('abort', abort);
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function stringifyNativeResult(value: unknown): string {
  if (typeof value === 'string') return value;
  return JSON.stringify(value, null, 2) ?? 'null';
}

function optionalString(value: unknown): string | undefined {
  const text = String(value ?? '').trim();
  return text || undefined;
}
