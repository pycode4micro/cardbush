import {
  BUSH_RUNTIME_CHECKPOINT_PROTOCOL,
  BUSH_RUNTIME_RECOVERY_INSPECTION_PROTOCOL,
  runtimeCheckpointSchema,
  type ModelMessage,
  type ModelRequest,
  type CacheChainState,
  type RuntimeCheckpoint,
  type RuntimeRecoveryInspection,
  type RuntimeSessionCommitCheckpoint,
  type SessionSnapshot,
} from "@cardbush/bush-protocol";
import { isRetiredContinuation, isRetiredSessionMode } from './sessionModelPolicy.js';
import { assembleContext, projectActiveTurnContext } from './contextAssembler.js';

import type { RuntimeCheckpointStore } from "./runtimeCheckpointStore.js";
import type {
  InMemoryRuntimeEventLog,
  RuntimeEventIdentity,
} from "./runtimeEventLog.js";

const UNSAFE_POST_CHECKPOINT_EVENTS = new Set([
  "tool_running",
  "tool_returned",
  "tool_failed",
  "tool_cancelled",
  "permission_requested",
  "solution_selection_requested",
  "solution_selection_answered",
  "solution_selection_cancelled",
  "permission_answered",
  "permission_rejected",
  "permission_expired",
  "permission_cancelled",
]);

export interface RuntimeRecoveryCoordinatorOptions {
  eventLog: InMemoryRuntimeEventLog;
  checkpoints: RuntimeCheckpointStore;
  now?: () => string;
}

export class RuntimeRecoveryCoordinator {
  cacheRoots() { return this.#checkpoints.list(); }
  async cacheEntries() { return await this.#checkpoints.cacheEntries?.() ?? []; }
  discardSession(sessionId: string) { for (const checkpoint of this.#checkpoints.list()) if (checkpoint.request.sessionId === sessionId) this.#checkpoints.remove(sessionId, checkpoint.request.turnId); }
  readonly #eventLog: InMemoryRuntimeEventLog;
  readonly #checkpoints: RuntimeCheckpointStore;
  readonly #now: () => string;

  constructor(options: RuntimeRecoveryCoordinatorOptions) {
    this.#eventLog = options.eventLog;
    this.#checkpoints = options.checkpoints;
    this.#now = options.now ?? (() => new Date().toISOString());
  }

  save(input: {
    request: ModelRequest;
    messages: ModelMessage[];
    nextRound: number;
    cacheChainState: CacheChainState;
    sessionCommit?: RuntimeSessionCommitCheckpoint;
  }): RuntimeCheckpoint {
    const events = this.#eventLog.replay(
      input.request.sessionId,
      input.request.turnId,
    );
    const cursor = events.at(-1);
    if (!cursor) throw new Error("Cannot checkpoint a Turn without Runtime events.");
    if (cursor.kind === "turn_terminal") {
      throw new Error("Cannot checkpoint a terminal Turn.");
    }
    const { providerState: _ephemeralProviderState, ...recoverableRequest } = input.request;
    const checkpoint = runtimeCheckpointSchema.parse({
      protocol: BUSH_RUNTIME_CHECKPOINT_PROTOCOL,
      request: { ...recoverableRequest, messages: input.messages },
      nextRound: input.nextRound,
      lastEventSequence: cursor.sequence,
      lastEventId: cursor.eventId,
      cacheChainState: input.cacheChainState,
      sessionCommit: input.sessionCommit,
      createdAt: this.#now(),
    });
    this.#checkpoints.save(checkpoint);
    return checkpoint;
  }

  remove(sessionId: string, turnId: string): void {
    this.#checkpoints.remove(sessionId, turnId);
  }

  orphanedCheckpoints(): RuntimeCheckpoint[] {
    return this.#checkpoints.list().filter((checkpoint) =>
      this.#eventLog.replay(
        checkpoint.request.sessionId,
        checkpoint.request.turnId,
      ).at(-1)?.kind !== "turn_terminal",
    );
  }

  inspect(sessionId: string, turnId: string): RuntimeRecoveryInspection {
    return this.#inspectState(sessionId, turnId).inspection;
  }

  /** Read the durable input fact of an unfinished Turn, without exposing its model request. */
  readUserMessage(sessionId: string, turnId: string, messageId: string) {
    return this.readUserInputs(sessionId, turnId)?.find(item => item.messageId === messageId) ?? null;
  }

  readUserInputs(sessionId: string, turnId: string) {
    const commit = this.#checkpoints.load(sessionId, turnId)?.sessionCommit;
    return commit && [...commit.inputMessages, ...commit.generatedMessages].filter(item =>
      item.message.role === 'user' && item.message.visibility !== 'internal');
  }

  /** Freeze completed exchanges only; never copy an outstanding tool call. */
  readSessionContext(session: SessionSnapshot, activeTurnId?: string, throughTurnId?: string): Pick<SessionSnapshot, 'activeTurn' | 'modelContext'> {
    const commit = activeTurnId ? this.#checkpoints.load(session.sessionId, activeTurnId)?.sessionCommit : undefined;
    const selected = throughTurnId ? session.turns.find(turn => turn.turnId === throughTurnId) : undefined;
    if (throughTurnId && !selected && (!commit || activeTurnId !== throughTurnId)) return {};
    const committed = selected ?? session.turns.at(-1);
    const active = commit && activeTurnId && (!throughTurnId || throughTurnId === activeTurnId)
      ? this.#freezeActiveTurn(commit, activeTurnId) : undefined;
    const checkpoint = active ? commit?.activeContextCheckpoint : undefined;
    const current = active && commit ? projectActiveTurnContext({ turnId: active.turnId,
      inputMessages: active.messages.slice(0, commit.inputMessages.length),
      generatedMessages: active.messages.slice(commit.inputMessages.length), checkpoint }) : [];
    const modelContext = assembleContext({ session: { ...session,
      supersededMessageIds: [...session.supersededMessageIds, ...active?.supersededMessageIds ?? []] },
      throughTurnSequence: committed?.turnSequence ?? 0, current,
      coveredTurnIds: checkpoint?.projectionVersion === 'exchange_v1' ? checkpoint.coveredTurnIds : undefined,
      coveredMessageIds: checkpoint?.projectionVersion === 'exchange_v1' ? checkpoint.coveredMessageIds : undefined,
    }).messages;
    return { ...(active ? { activeTurn: active } : {}), modelContext };
  }

  #freezeActiveTurn(commit: RuntimeSessionCommitCheckpoint, turnId: string) {
    const entries = [...commit.inputMessages, ...commit.generatedMessages];
    let boundary = entries.length;
    for (let index = 0; index < entries.length; index++) {
      const message = entries[index]!.message;
      if (message.role !== 'assistant' || !message.toolCalls.length) continue;
      const remaining = new Set(message.toolCalls.map(call => call.id));
      let next = index + 1;
      while (next < entries.length && entries[next]!.message.role === 'tool') {
        const receipt = entries[next++]!.message;
        if (receipt.role === 'tool') remaining.delete(receipt.toolCallId);
      }
      if (remaining.size) { boundary = index; break; }
      index = next - 1;
    }
    return {
      turnId, turnSequence: commit.turnSequence, createdAt: commit.createdAt,
      supersededMessageIds: commit.supersession?.messageIds ?? [],
      messages: entries.slice(0, boundary).map((entry, messageIndex) => ({
        ...entry, turnId, turnSequence: commit.turnSequence, messageIndex,
      })),
    };
  }

  #inspectState(
    sessionId: string,
    turnId: string,
  ): { inspection: RuntimeRecoveryInspection; checkpoint?: RuntimeCheckpoint } {
    const events = this.#eventLog.replay(sessionId, turnId);
    const terminal = events.at(-1)?.kind === "turn_terminal";
    const checkpoint = this.#checkpoints.load(sessionId, turnId);
    if (terminal) {
      return {
        inspection: inspection(sessionId, turnId, "terminal", "turn_already_terminal"),
      };
    }
    if (!checkpoint) {
      return {
        inspection: inspection(sessionId, turnId, "none", "checkpoint_not_found"),
      };
    }
    if (isRetiredSessionMode(checkpoint.request)) {
      return { inspection: inspection(sessionId, turnId, "blocked", "unsupported_session_mode", checkpoint), checkpoint };
    }
    if (checkpoint.sessionCommit && isRetiredContinuation(checkpoint.sessionCommit.inputMessages)) {
      return { inspection: inspection(sessionId, turnId, "blocked", "goal_retired", checkpoint), checkpoint };
    }
    const cursor = events.find(
      (event) => event.sequence === checkpoint.lastEventSequence,
    );
    if (!cursor || cursor.eventId !== checkpoint.lastEventId) {
      return {
        inspection: inspection(
          sessionId,
          turnId,
          "blocked",
          "checkpoint_event_cursor_mismatch",
          checkpoint,
        ),
        checkpoint,
      };
    }
    const eventsAfterCheckpoint = events.filter(
      (event) => event.sequence > checkpoint.lastEventSequence,
    );
    const unsafe = eventsAfterCheckpoint.find((event) =>
      UNSAFE_POST_CHECKPOINT_EVENTS.has(event.kind),
    );
    if (unsafe) {
      return {
        inspection: inspection(
          sessionId,
          turnId,
          "blocked",
          `post_checkpoint_${unsafe.kind}`,
          checkpoint,
          eventsAfterCheckpoint.map((event) => event.eventId),
        ),
        checkpoint,
      };
    }
    return {
      inspection: inspection(
        sessionId,
        turnId,
        "resumable",
        "stable_checkpoint_available",
        checkpoint,
        eventsAfterCheckpoint.map((event) => event.eventId),
      ),
      checkpoint,
    };
  }

  prepareResume(
    sessionId: string,
    turnId: string,
  ): {
    identity: RuntimeEventIdentity;
    checkpoint: RuntimeCheckpoint;
    nextRound: number;
  } {
    const state = this.#inspectState(sessionId, turnId);
    if (state.inspection.status !== "resumable" || !state.checkpoint) {
      throw new Error(
        `Turn ${turnId} is not resumable: ${state.inspection.reason}.`,
      );
    }
    const identity: RuntimeEventIdentity = {
      requestId: state.checkpoint.request.requestId,
      sessionId,
      turnId,
    };
    if (state.inspection.eventsAfterCheckpoint.length > 0) {
      this.#eventLog.append(identity, {
        kind: "replay_reset",
        payload: {
          reason: "runtime_recovery_resume",
          supersededEventIds: state.inspection.eventsAfterCheckpoint,
        },
      });
    }
    this.#eventLog.append(identity, {
      kind: "stream_resumed",
      payload: {
        afterSequence: state.checkpoint.lastEventSequence,
        lastEventId: state.checkpoint.lastEventId,
      },
    });
    return {
      identity,
      checkpoint: state.checkpoint,
      nextRound: state.checkpoint.nextRound,
    };
  }
}

function inspection(
  sessionId: string,
  turnId: string,
  status: RuntimeRecoveryInspection["status"],
  reason: string,
  checkpoint?: RuntimeCheckpoint,
  eventsAfterCheckpoint: string[] = [],
): RuntimeRecoveryInspection {
  return {
    protocol: BUSH_RUNTIME_RECOVERY_INSPECTION_PROTOCOL,
    sessionId,
    turnId,
    status,
    reason,
    ...(checkpoint
      ? {
          checkpointSequence: checkpoint.lastEventSequence,
          nextRound: checkpoint.nextRound,
        }
      : {}),
    eventsAfterCheckpoint,
  };
}
