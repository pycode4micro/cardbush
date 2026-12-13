import {
  GET_RUNTIME_TOOL_EXECUTION_COMMAND,
  READ_RUNTIME_TOOL_RESULT_REFERENCE_COMMAND,
  HAS_RUNTIME_TOOL_IMAGE_ARTIFACT_COMMAND,
  RESOLVE_RUNTIME_FILE_RECEIPT_COMMAND,
  RESOLVE_FILE_MEMO_COMMAND,
  RESOLVE_SOURCE_MEMO_COMMAND,
  RESOLVE_SOURCE_REFERENCES_COMMAND,
  LIST_RUNTIME_TURN_TOOL_EXECUTIONS_COMMAND,
  LIST_RUNTIME_TURN_CONTEXT_COMPACTIONS_COMMAND,
  LIST_RUNTIME_TURN_EVENTS_COMMAND,
  GET_RUNTIME_SUBAGENT_TASK_COMMAND,
  LIST_RUNTIME_SUBAGENT_TASKS_COMMAND,
  sourceReferencesRequestSchema,
  toolResultReferenceRequestSchema,
  toolImageArtifactRequestSchema,
  runtimeFileReceiptRequestSchema,
  toolExecutionIdentitySchema,
  turnToolExecutionsRequestSchema,
  runtimeEventCursorSchema,
  subagentTaskReadSchema,
  subagentTaskListRequestSchema,
  runtimeTurnIdentitySchema, type RuntimeContextCompactionEvent, type RuntimeEvent,
} from '@cardbush/bush-protocol';
import { resolveSourceMemo, resolveSourceReferences } from './sourceMemo.js';
import { resolveFileMemo } from './fileMemo.js';
import type { ToolExecutionStore } from './toolExecutionStore.js';
import type { RemoteWorkspaceBridge } from './workspaceToolRouting.js';
import type { InMemoryRuntimeEventLog } from './runtimeEventLog.js';
import type { SubagentTaskStore } from './subagentTaskStore.js';

interface ExecutionSources {
  tools: ToolExecutionStore;
  remote?: RemoteWorkspaceBridge;
  events: Pick<InMemoryRuntimeEventLog, 'replay'>;
  tasks: Pick<SubagentTaskStore, 'get' | 'waitForTerminal' | 'list'>;
  reconcile?(parent: string, taskId?: string): void;
  hasSession(id: string): boolean;
  readArchive(locator: string, signal: AbortSignal | undefined, sessionId: string): Promise<string>;
  lifetime: AbortSignal;
}

type Query = (payload: unknown, signal?: AbortSignal) => unknown;

/** The same entries advertise and handle execution queries. Admission stays with the host. */
export function executionQueries({ tools, remote, events, tasks, reconcile, hasSession, readArchive, lifetime }: ExecutionSources): ReadonlyMap<string, Query> {
  return new Map<string, Query>([
    [GET_RUNTIME_TOOL_EXECUTION_COMMAND, (payload) => {
      const identity = toolExecutionIdentitySchema.parse(payload);
      return tools.get(
        identity.sessionId,
        identity.turnId,
        identity.toolCallId,
      ) ?? null;
    }],
    [READ_RUNTIME_TOOL_RESULT_REFERENCE_COMMAND, async (payload, signal) => {
      const input = toolResultReferenceRequestSchema.parse(payload);
      const text = await readArchive(input.locator, signal, input.sessionId);
      const end = Math.min(input.offset + 12000, text.length);
      return { text: text.slice(input.offset, end), nextOffset: end < text.length ? end : null };
    }],
    [HAS_RUNTIME_TOOL_IMAGE_ARTIFACT_COMMAND, (payload) => {
      const input = toolImageArtifactRequestSchema.parse(payload);
      if (!hasSession(input.sessionId)) throw new Error('Conversation is unavailable.');
      return { found: tools.hasImageArtifact(input.sessionId, input.path) };
    }],
    [RESOLVE_RUNTIME_FILE_RECEIPT_COMMAND, (payload) => {
      const input = runtimeFileReceiptRequestSchema.parse(payload);
      if (!hasSession(input.sessionId)) throw new Error('Conversation is unavailable.');
      return tools.fileReceipt(input.sessionId, input.path, input.snapshotId) ?? null;
    }],
    [RESOLVE_FILE_MEMO_COMMAND, (raw) => {
      const payload = raw as { reference?: unknown; sessionId?: unknown; turnId?: unknown; fileName?: unknown };
      const reference = payload?.reference;
      if (typeof reference !== "string") throw new Error("File memo reference is required.");
      return resolveFileMemo(tools, reference, {
        sessionId: typeof payload.sessionId === 'string' ? payload.sessionId : undefined,
        turnId: typeof payload.turnId === 'string' ? payload.turnId : undefined,
        fileName: typeof payload.fileName === 'string' ? payload.fileName : undefined,
      }, remote);
    }],
    [RESOLVE_SOURCE_MEMO_COMMAND, (payload) => {
      const reference = (payload as { reference?: unknown })?.reference;
      if (typeof reference !== "string") throw new Error("Source reference is required.");
      return resolveSourceMemo(tools, reference, remote);
    }],
    [RESOLVE_SOURCE_REFERENCES_COMMAND, (payload) => {
      return resolveSourceReferences(tools, sourceReferencesRequestSchema.parse(payload));
    }],
    [LIST_RUNTIME_TURN_TOOL_EXECUTIONS_COMMAND, (payload) => {
      const input = turnToolExecutionsRequestSchema.parse(payload);
      const records = input.detail === "summary"
        ? tools.listTurnSummaries(input.sessionId, input.turnId)
        : tools.listTurn(input.sessionId, input.turnId);
      // Exit observations have their own archive receipt, but are not new
      // model-issued tool calls. Keep live and restored tool timelines identical.
      return records.filter(record => record.actionManifest?.operation !== 'terminal.completion');
    }],
    [LIST_RUNTIME_TURN_CONTEXT_COMPACTIONS_COMMAND, (payload) => {
      const input = runtimeTurnIdentitySchema.parse(payload);
      return effectiveContextCompactionEvents(
        events.replay(input.sessionId, input.turnId),
      );
    }],
    [LIST_RUNTIME_TURN_EVENTS_COMMAND, (payload) => {
      const identity = runtimeTurnIdentitySchema.parse(payload);
      const cursor = runtimeEventCursorSchema.parse(payload);
      return events.replay(identity.sessionId, identity.turnId, cursor);
    }],
    [GET_RUNTIME_SUBAGENT_TASK_COMMAND, async (payload, signal) => {
      const { parentSessionId, taskId, waitMs } = subagentTaskReadSchema.parse(payload);
      reconcile?.(parentSessionId, taskId);
      if (waitMs) {
        const waitSignal = signal ? AbortSignal.any([signal, lifetime]) : lifetime;
        await tasks.waitForTerminal(parentSessionId, taskId, waitMs, waitSignal);
      }
      return tasks.get(parentSessionId, taskId) ?? null;
    }],
    [LIST_RUNTIME_SUBAGENT_TASKS_COMMAND, (payload) => {
      const input = subagentTaskListRequestSchema.parse(payload);
      reconcile?.(input.parentSessionId);
      return tasks.list(input.parentSessionId, input.parentTurnId);
    }],
  ]);
}

function isContextCompactionEvent(
  event: RuntimeEvent,
): event is RuntimeContextCompactionEvent {
  return event.kind === "context_compaction_started" ||
    event.kind === "context_compaction_retrying" ||
    event.kind === "context_compaction_completed" ||
    event.kind === "context_compaction_failed" ||
    event.kind === "context_compaction_cancelled";
}

export function effectiveContextCompactionEvents(
  events: RuntimeEvent[],
): RuntimeContextCompactionEvent[] {
  const supersededEventIds = new Set(
    events.flatMap((event) =>
      event.kind === "replay_reset" ? event.payload.supersededEventIds : []
    ),
  );
  return events.filter((event): event is RuntimeContextCompactionEvent =>
    isContextCompactionEvent(event) && !supersededEventIds.has(event.eventId)
  );
}
