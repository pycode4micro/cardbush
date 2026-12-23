import type { ForkContextPool } from './forkContext.js';
import {
  taskPlanWaitingSchema,
  BUSH_MODEL_REQUEST_PROTOCOL,
  modelRequestSchema,
  runtimeSessionTurnRequestSchema,
  type ContextSnapshot,
  type CacheChainState,
  type ModelMessage,
  type ModelRequest,
  type RuntimeEvent,
  type RuntimeSessionCommitCheckpoint,
  type RuntimeSessionTurnRequest,
  type SessionSnapshot,
  type SessionUsage,
  type SessionSupersession,
  type TurnContextCheckpoint,
  type RuntimeUserPromptsRequest,
  type SessionModelContract,
} from "@cardbush/bush-protocol";
import { isDeepStrictEqual } from "node:util";
import { RuntimeUiError } from './runtimeUiError.js';

import {
  assembleContext,
  assembleContextProjection,
  projectActiveTurnContext,
  type AssembleContextInput,
} from "./contextAssembler.js";
import { SessionStore, projectSessionSupersession, validateConversation } from "./sessionStore.js";
import { preferenceDelta } from "./conversationPreferences.js";
import { findPreparedToolHandoff } from './preparedToolHandoff.js';
import { findRecordedToolHandoff, isRecordedToolHandoff, recordedToolHandoffMessages } from './recordedToolHandoff.js';
import { estimateRuntimeTurnTokens } from './inputTokenBasis.js';

function inputMessageMetadata(metadata: Record<string, unknown>): Record<string, unknown> {
  // Input metadata cannot claim delivery on behalf of runtime-generated context.
  const { taskResultReferences: _hostOwned, toolExecution: _execution, ...input } = metadata;
  return input;
}

export interface GeneratedMessageFact {
  messageId: string;
  createdAt: string;
  message: ModelMessage;
  metadata?: Record<string, unknown>;
}

export type SessionUsageFact = SessionUsage;

export type TurnTerminalPayload = Extract<
  RuntimeEvent,
  { kind: "turn_terminal" }
>["payload"];

export type TurnFinalizedObserver = (
  payload: TurnTerminalPayload,
  generatedMessages: GeneratedMessageFact[],
  usage: SessionUsageFact,
  cacheChainState: CacheChainState,
  activeContextCheckpoint?: TurnContextCheckpoint,
) => void;

export interface PreparedSessionTurn {
  modelRequest: ModelRequest;
  sessionCommit: RuntimeSessionCommitCheckpoint;
  cacheChainState?: CacheChainState;
}

export class RuntimeSessionCoordinator {
  readonly #store: SessionStore;
  readonly #now: () => string;
  readonly #activeSessions = new Map<string, string>();
  readonly #activeSupersessions = new Map<string, SessionSupersession>();

  constructor(options: { store?: SessionStore; now?: () => string } = {}) {
    this.#store = options.store ?? new SessionStore();
    this.#now = options.now ?? (() => new Date().toISOString());
  }

  snapshot(sessionId: string): SessionSnapshot | undefined {
    return this.#store.snapshot(sessionId);
  }

  webHistoryPage(sessionId: string, input: { limit: number; before?: string; turnId?: string }) {
    return this.#store.webHistoryPage(sessionId, input);
  }

  modelContract(sessionId: string) { return this.#store.modelContract(sessionId); }
  bindModelContract(sessionId: string, contract: SessionModelContract) { return this.#store.bindModelContract(sessionId, contract); }

  hasSession(sessionId: string): boolean {
    return this.#store.hasSession(sessionId);
  }

  list(): SessionSnapshot[] {
    return this.#store.list();
  }

  listMetadata(signal?: AbortSignal) { return this.#store.listMetadata(signal); }
  listSummaries(signal?: AbortSignal) { return this.#store.listSummaries(signal); }
  historyPage(input: import('@cardbush/bush-protocol').SessionHistoryRequest, signal?: AbortSignal) { return this.#store.historyPage(input, signal); }

  listUserPrompts(input: RuntimeUserPromptsRequest) {
    return this.#store.listUserPrompts(input);
  }

  create(sessionId: string, metadata: Record<string, unknown> = {}): SessionSnapshot {
    return this.#store.ensureSession(sessionId, metadata);
  }

  fork(sourceSessionId: string, sessionId: string): SessionSnapshot {
    if (this.#activeSessions.has(sessionId)) throw new Error('Cannot fork into an active session.');
    return this.#store.fork(sourceSessionId, sessionId);
  }

  updateMetadata(input: {
    sessionId: string;
    expectedRevision: number;
    metadata: Record<string, unknown>;
  }): SessionSnapshot {
    if (this.#activeSessions.has(input.sessionId)) {
      throw new Error("Session metadata cannot change while its Turn is active.");
    }
    return this.#store.updateMetadata(input);
  }

  supersedeMessages(input: {
    sessionId: string;
    messageIds: string[];
    reason: string;
    replacementTurnId?: string;
  }): SessionSnapshot {
    if (this.#activeSessions.has(input.sessionId)) {
      throw new Error("Session messages cannot change while its Turn is active.");
    }
    return this.#store.supersedeMessages(input);
  }

  contextCompactionState(sessionId: string): {
    revision: number;
    unsummarizedTurnIds: string[];
    totalTurns: number;
  } {
    const session = this.#contextSession(sessionId);
    const visible = new Set(assembleContextProjection({ session }).turns.map(turn => turn.turnId));
    return {
      revision: session.revision,
      unsummarizedTurnIds: session.turns
        .filter((turn) =>
          visible.has(turn.turnId),
        )
        .map((turn) => turn.turnId),
      totalTurns: session.turns.length,
    };
  }

  contextSourceTurns(sessionId: string, coveredTurnIds?: string[], coveredMessageIds?: string[]) {
    return assembleContextProjection({ session: this.#contextSession(sessionId), coveredTurnIds, coveredMessageIds }).turns;
  }

  prepareToolHandoffContext(input: { sessionId: string; prefix: ModelMessage[]; current: ModelMessage[];
    coveredTurnIds?: string[]; coveredMessageIds?: string[]; method?: 'recorded_tool_handoff' | 'prepared_tool_handoff' },
    modelHistory: (messages: ModelMessage[]) => ModelMessage[] = messages => messages) {
    const session = this.#contextSession(input.sessionId);
    const visible = new Map(assembleContextProjection({ ...input, session }).turns.map(turn => [turn.turnId, turn.messages]));
    const omitted = new Set([...session.supersededMessageIds, ...(input.coveredMessageIds ?? [])]);
    const summaries = session.turns.flatMap(turn => {
      const original = visible.get(turn.turnId);
      if (!original || turn.contextSummary || turn.contextToolHandoff || turn.contextCheckpoint?.projectionVersion === 'local_tools_v1' ||
        turn.messages.some(item => omitted.has(item.messageId))) return [];
      const toolHandoff = input.method === 'prepared_tool_handoff' ? findPreparedToolHandoff(turn) : findRecordedToolHandoff(turn);
      if (!toolHandoff) return [];
      if (isRecordedToolHandoff(toolHandoff)) {
        // Filter at pressure only. Compare the same coverage, visibility and
        // checkpoint boundaries including all envelopes, receipts and finals.
        const compact = recordedToolHandoffMessages(turn, toolHandoff, original);
        if (estimateRuntimeTurnTokens(modelHistory(compact)) >= estimateRuntimeTurnTokens(modelHistory(original))) return [];
      }
      return [{ turnId: turn.turnId, toolHandoff }];
    });
    if (!summaries.length) return;
    const chosen = new Map(summaries.map(item => [item.turnId, item.toolHandoff]));
    const candidate = { ...session, turns: session.turns.map(turn => {
      const contextToolHandoff = chosen.get(turn.turnId);
      return contextToolHandoff ? { ...turn, contextToolHandoff } : turn;
    }) };
    const withCurrent = (current: ModelMessage[]) => assembleContext({ ...input, session: candidate, current });
    return { expectedRevision: session.revision, summaries, context: withCurrent(input.current), withCurrent };
  }

  applyPreparedToolHandoffs(input: { sessionId: string; activeTurnId: string; expectedRevision: number;
    summaries: Array<{ turnId: string; toolHandoff: import('@cardbush/bush-protocol').TurnToolHandoff }> }) {
    if (this.#activeSessions.get(input.sessionId) !== input.activeTurnId) throw new Error('Only the active Turn may apply prepared handoffs.');
    return this.#store.summarizeTurns(input);
  }

  summarizeContext(input: {
    sessionId: string;
    activeTurnId: string;
    expectedRevision: number;
    summaries: Array<{ turnId: string; summary: string }>;
  }): SessionSnapshot {
    if (this.#activeSessions.get(input.sessionId) !== input.activeTurnId) {
      throw new Error("Context summaries may only be committed by the active Turn.");
    }
    const state = this.contextCompactionState(input.sessionId);
    const expectedIds = state.unsummarizedTurnIds;
    const receivedIds = input.summaries.map((item) => item.turnId);
    if (
      input.expectedRevision !== state.revision ||
      JSON.stringify(receivedIds) !== JSON.stringify(expectedIds)
    ) {
      throw new Error(
        "Context checkpoint is stale or does not summarize every unsummarized preceding Turn in order.",
      );
    }
    if (input.summaries.length === 0) return this.#store.ensureSession(input.sessionId);
    return this.#store.summarizeTurns(input);
  }

  rebuildActiveContext(input: {
    sessionId: string;
    prefix: ModelMessage[];
    current: ModelMessage[];
    coveredTurnIds?: string[];
    coveredMessageIds?: string[];
    supersession?: SessionSupersession;
  }): ContextSnapshot {
    return assembleContext({
      session: this.#contextSession(input.sessionId, input.supersession),
      prefix: input.prefix,
      current: input.current,
      coveredTurnIds: input.coveredTurnIds,
      coveredMessageIds: input.coveredMessageIds,
    });
  }

  delete(sessionId: string): boolean {
    if (this.#activeSessions.has(sessionId)) {
      throw new Error("An active Session cannot be deleted.");
    }
    return this.#store.deleteSession(sessionId);
  }

  assemble(
    input: Omit<AssembleContextInput, "session"> & { sessionId: string },
  ): ContextSnapshot {
    return assembleContext({
      session: this.#store.ensureSession(input.sessionId),
      prefix: input.prefix,
      current: input.current,
      throughTurnSequence: input.throughTurnSequence,
      maxChars: input.maxChars,
      maxSummaryTurns: input.maxSummaryTurns,
    });
  }

  prepare(candidate: RuntimeSessionTurnRequest, forks?: ForkContextPool): PreparedSessionTurn {
    const request = runtimeSessionTurnRequestSchema.parse(candidate);
    if (forks) request.prefixMessages = forks.share(request.prefixMessages);
    const activeTurnId = this.#activeSessions.get(request.sessionId);
    if (activeTurnId) {
      throw Object.assign(new Error(`Session ${request.sessionId} already has active Turn ${activeTurnId}.`), { code: 'runtime_session_busy' });
    }
    const session = this.#store.ensureSession(request.sessionId, request.sessionMetadata);
    if (session.turns.some((turn) => turn.turnId === request.turnId)) {
      throw new Error(`Turn ${request.turnId} already exists in Session history.`);
    }
    if (request.retryFailedTurnId) {
      const tail = session.turns.at(-1);
      if (request.supersession || tail?.turnId !== request.retryFailedTurnId || tail.status !== 'failed' ||
          tail.messages.some(entry => session.supersededMessageIds.includes(entry.messageId))) {
        throw new RuntimeUiError('conversation.retryUnavailable');
      }
    }
    if (request.supersession && request.supersession.expectedRevision !== session.revision) {
      throw new Error("Session changed before the replacement Turn was admitted. Refresh and retry the edit.");
    }
    const supersession = request.supersession ? {
      messageIds: request.supersession.messageIds,
      reason: request.supersession.reason,
    } : undefined;
    const context = assembleContext({
      session: projectSessionSupersession(session, supersession),
      prefix: request.prefixMessages,
      current: request.inputMessages.map((item) => item.message),
    });
    const history = context.messages.slice(0, context.messages.length - request.inputMessages.length);
    const changed = preferenceDelta(history, 'session');
    const delta = request.inputMessages.filter(({ message, metadata }) =>
      changed(message) || metadata?.attachments || metadata?.promptContext);
    // Even a settings-only Turn must have a valid, non-empty recovery boundary.
    const inputMessages = delta.length ? delta : request.inputMessages;
    const modelRequest = modelRequestSchema.parse({
      ...request,
      protocol: BUSH_MODEL_REQUEST_PROTOCOL,
      messages: [...history, ...inputMessages.map(item => item.message)],
    });
    if (forks) modelRequest.messages = forks.share(modelRequest.messages);
    const createdAt = this.#now();
    const prepared = {
      modelRequest,
      cacheChainState: session.turns.at(-1)?.cacheChainState,
      sessionCommit: {
        turnSequence: (session.turns.at(-1)?.turnSequence ?? 0) + 1,
        createdAt,
        initialMessageCount: modelRequest.messages.length,
        prefixMessages: request.prefixMessages,
        inputMessages: inputMessages.map((item) => ({
          messageId: item.messageId,
          createdAt: item.createdAt ?? createdAt,
          message: item.message,
          ...(item.metadata ? { metadata: inputMessageMetadata(item.metadata) } : {}),
        })),
        generatedMessages: [],
        usage: {},
        ...(supersession ? { supersession } : {}),
      },
    };
    this.#activeSessions.set(request.sessionId, request.turnId);
    this.#store.protect(request.sessionId, true);
    if (supersession) this.#activeSupersessions.set(request.sessionId, supersession);
    return prepared;
  }

  abandon(sessionId: string, turnId: string): void {
    if (this.#activeSessions.get(sessionId) === turnId) {
      this.#activeSessions.delete(sessionId);
      this.#activeSupersessions.delete(sessionId);
      this.#store.protect(sessionId, false);
    }
  }

  finalizer(
    request: ModelRequest,
    checkpoint: RuntimeSessionCommitCheckpoint,
  ): TurnFinalizedObserver {
    validateSessionCheckpoint(request, checkpoint);
    const activeTurnId = this.#activeSessions.get(request.sessionId);
    if (activeTurnId && activeTurnId !== request.turnId) {
      throw new Error(`Session ${request.sessionId} already has active Turn ${activeTurnId}.`);
    }
    this.#activeSessions.set(request.sessionId, request.turnId);
    this.#store.protect(request.sessionId, true);
    if (checkpoint.supersession) {
      this.#activeSupersessions.set(request.sessionId, checkpoint.supersession);
    }
    return (
      payload,
      generatedMessages,
      usage,
      cacheChainState,
      activeContextCheckpoint,
    ) => {
      try {
        const inputMessages = checkpoint.inputMessages.map((item, index) => ({
          messageId: item.messageId,
          turnId: request.turnId,
          turnSequence: checkpoint.turnSequence,
          messageIndex: index,
          createdAt: item.createdAt,
          message: item.message,
          ...(item.metadata ? { metadata: inputMessageMetadata(item.metadata) } : {}),
        }));
        const generated = generatedMessages.map((item, index) => ({
          messageId: item.messageId,
          turnId: request.turnId,
          turnSequence: checkpoint.turnSequence,
          messageIndex: inputMessages.length + index,
          createdAt: item.createdAt,
          message: item.message,
          ...(item.metadata ? { metadata: item.metadata } : {}),
        }));
        const planWaiting = taskPlanWaitingSchema.safeParse(payload.details.planWaiting);
        this.#store.commitTurn(request.sessionId, {
          turnId: request.turnId,
          turnSequence: checkpoint.turnSequence,
          createdAt: checkpoint.createdAt,
          completedAt: payload.completedAt ?? this.#now(),
          status: payload.status,
          reason: payload.reason,
          ...(payload.childReceipt ? { childReceipt: payload.childReceipt } : {}),
          ...(payload.reason === 'task_plan_waiting' && planWaiting.success ? { planWaiting: planWaiting.data } : {}),
          messages: [...inputMessages, ...generated],
          usage,
          cacheChainState,
          ...(checkpoint.supersession ? { supersession: checkpoint.supersession } : {}),
          ...(activeContextCheckpoint
            ? { contextCheckpoint: activeContextCheckpoint }
            : {}),
        });
      } finally {
        this.abandon(request.sessionId, request.turnId);
      }
    };
  }

  #contextSession(
    sessionId: string,
    supersession = this.#activeSupersessions.get(sessionId),
  ): SessionSnapshot {
    return projectSessionSupersession(this.#store.ensureSession(sessionId), supersession);
  }
}

function validateSessionCheckpoint(
  request: ModelRequest,
  checkpoint: RuntimeSessionCommitCheckpoint,
): void {
  if (checkpoint.initialMessageCount < checkpoint.prefixMessages.length + checkpoint.inputMessages.length) {
    throw new Error("Session checkpoint initial message boundary is smaller than its fixed inputs.");
  }
  if (!isDeepStrictEqual(
    request.messages.slice(0, checkpoint.prefixMessages.length),
    checkpoint.prefixMessages,
  )) {
    throw new Error("Session checkpoint fixed prefix does not match the model request.");
  }
  const messageIds = new Set<string>();
  for (const item of [...checkpoint.inputMessages, ...checkpoint.generatedMessages]) {
    if (messageIds.has(item.messageId)) {
      throw new Error(`Session checkpoint contains duplicate message ${item.messageId}.`);
    }
    messageIds.add(item.messageId);
  }
  validateConversation([
    ...checkpoint.inputMessages.map((item) => item.message),
    ...checkpoint.generatedMessages.map((item) => item.message),
  ]);
  const projectedCurrent = projectActiveTurnContext({
    turnId: request.turnId,
    inputMessages: checkpoint.inputMessages,
    generatedMessages: checkpoint.generatedMessages,
    checkpoint: checkpoint.activeContextCheckpoint,
    includeResumeInstruction: true,
  });
  if (!containsMessageSubsequence(request.messages, projectedCurrent)) {
    throw new Error(
      `Session checkpoint current-Turn projection does not match the model request (${projectedCurrent.map(messageProjectionLabel).join(",")} not in ${request.messages.map(messageProjectionLabel).join(",")}).`,
    );
  }
}

function messageProjectionLabel(message: ModelMessage): string {
  return `${message.role}:${"name" in message ? message.name ?? "" : ""}:${message.content.length}`;
}

function containsMessageSubsequence(
  messages: ModelMessage[],
  expected: ModelMessage[],
): boolean {
  if (expected.length === 0) return true;
  for (let start = 0; start <= messages.length - expected.length; start += 1) {
    let matches = true;
    for (let offset = 0; offset < expected.length; offset += 1) {
      if (!isDeepStrictEqual(messages[start + offset], expected[offset])) {
        matches = false;
        break;
      }
    }
    if (matches) return true;
  }
  return false;
}
