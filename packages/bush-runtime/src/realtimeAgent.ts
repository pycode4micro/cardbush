import { BUSH_MODEL_REQUEST_PROTOCOL, BUSH_TOOL_CALL_PROTOCOL, PERSONAL_ASSISTANT_SESSION, modelRequestSchema,
  realtimeAgentToolRequestSchema, type RealtimeAgentToolRequest, type ModelRequest } from '@cardbush/bush-protocol';
import type { RuntimeSessionCoordinator } from './runtimeSessionCoordinator.js';
import type { SubagentTaskStore } from './subagentTaskStore.js';
import type { ToolRegistry } from './toolRegistry.js';
import { ToolExecutionCoordinator, type ToolExecutionHooks, type ToolExecutionOutcome } from './toolExecutionCoordinator.js';
import { childConversationPage, type ChildConversationSource } from './subagentConversation.js';
import { createHash } from 'node:crypto';
import { resultDelivery, transferResultDelivery } from './taskResultDelivery.js';

/** Runtime-owned delegation for a realtime parent, independent of the parent's text turn lock. */
export class RealtimeAgentDispatcher {
  private receipts = new Map<string, { fingerprint: string; result: Promise<unknown>; settled: boolean }>();
  constructor(private deps: {
    sessions: RuntimeSessionCoordinator; tasks: SubagentTaskStore; registry: ToolRegistry;
    read(sessionId: string): ChildConversationSource | undefined;
    remote?: import('./subagentTool.js').RemoteSubagentBridge;
    hooks?: (request: ModelRequest) => ToolExecutionHooks;
  }) {}
  execute(value: unknown, signal?: AbortSignal, onOutcome?: (outcome: ToolExecutionOutcome) => void): Promise<unknown> {
    signal?.throwIfAborted();
    const input = realtimeAgentToolRequestSchema.parse(value);
    const key = JSON.stringify([input.sessionId, input.callId]);
    const fingerprint = createHash('sha256').update(JSON.stringify(input)).digest('hex');
    const existing = this.receipts.get(key);
    if (existing) {
      if (existing.fingerprint !== fingerprint) throw Error('Realtime tool call ID was reused with different arguments.');
      return existing.result;
    }
    const entry = { fingerprint, result: Promise.resolve<unknown>(undefined), settled: false };
    // Connection management belongs to this caller. Delegated work keeps its
    // independent lifetime: hanging up must not cancel an admitted child task.
    entry.result = this.run(input, input.action === 'worker_connection' ? signal : undefined, onOutcome).finally(() => { entry.settled = true; });
    this.receipts.set(key, entry);
    if (this.receipts.size > 512) for (const [id, old] of this.receipts) {
      if (old.settled && id !== key) this.receipts.delete(id);
      if (this.receipts.size <= 512) break;
    }
    return entry.result;
  }
  private async run(input: RealtimeAgentToolRequest, signal?: AbortSignal, onOutcome?: (outcome: ToolExecutionOutcome) => void): Promise<unknown> {
    const { sessions, tasks, registry } = this.deps;
    if (sessions.snapshot(input.sessionId)?.metadata?.agentRole === 'child') throw delegationError('realtime_parent_required', 'Only a parent conversation can delegate.');
    const task = input.taskId ? tasks.get(input.sessionId, input.taskId) : undefined;
    if ((input.taskId !== undefined || input.action === 'read_subagent_conversation') && (!task || task.origin !== 'subagent')) throw Error('This child does not belong to this parent conversation.');
    if (input.action === 'read_subagent_conversation') {
      const source = task!.remote ? await this.deps.remote?.read?.({ ...task!.remote, parentSessionId: input.sessionId, sessionId: task!.childSessionId }) : this.deps.read(task!.childSessionId);
      if (!source) return { status: 'starting', taskId: task!.taskId };
      return { taskId: task!.taskId, status: task!.status, ...childConversationPage(source, input.cursor) };
    }
    const parent = input.parent;
    if (!parent || parent.sessionId !== input.sessionId || !input.prompt && !input.nativeArguments) throw Error('A configured parent and tool arguments are required.');
    if (parent.metadata.agentRole === 'child') throw delegationError('realtime_parent_required', 'Only a parent conversation can delegate.');
    if (!parent.tools.some(tool => tool.name === input.action)) throw delegationError('realtime_subagent_disabled', 'The requested delegation tool is disabled for this parent. Enable it in the conversation tool settings; a spoken confirmation does not change this setting.');
    if (input.nativeArguments && (input.targetAgent || input.taskId || input.prompt)) throw Error('Native delegation arguments cannot be combined with the voice interface.');
    const current = parent.inputMessages.map(item => item.message);
    const messages = parent.sessionId === PERSONAL_ASSISTANT_SESSION && parent.metadata.assistantReportId
      ? [...parent.prefixMessages, ...current]
      : sessions.assemble({ sessionId: input.sessionId, prefix: parent.prefixMessages, current }).messages;
    const request = modelRequestSchema.parse({ ...parent, protocol: BUSH_MODEL_REQUEST_PROTOCOL, messages });
    const coordinator = new ToolExecutionCoordinator({ registry, hooks: this.deps.hooks?.(request), permissions: { request: async () => {
      throw Error('Delegation cannot request extra permission; the child retains the configured execution policy.');
    } } });
    const native = input.nativeArguments && { ...input.nativeArguments };
    if (native && input.action === 'subagent' && (!native.action || native.action === 'run') && !native.target_agent) native.run_in_background = true;
    const outcome = await coordinator.execute({ protocol: BUSH_TOOL_CALL_PROTOCOL, id: input.callId, name: input.action,
      argumentsText: JSON.stringify(native ?? (task ? { prompt: input.prompt, task_id: task.taskId, delivery: input.delivery, run_in_background: true }
        : input.targetAgent ? { prompt: input.prompt, target_agent: input.targetAgent }
        : { prompt: input.prompt, run_in_background: true })) },
      { requestId: request.requestId, sessionId: request.sessionId, turnId: request.turnId, round: 1, ordinal: 0 },
      signal, { request, contextMessages: messages });
    signal?.throwIfAborted();
    onOutcome?.(outcome);
    if (outcome.kind === 'returned' && (outcome.hookStopTurn || outcome.hookFeedback !== undefined || outcome.rejectToolResult)) resultDelivery(outcome.result)?.release();
    if (outcome.hookStopTurn) throw delegationError('plugin_hook_stopped', outcome.hookStopTurn);
    if (outcome.rejectToolResult) throw delegationError('plugin_hook_result_blocked', `The tool ran, but its result was withheld by policy. Do not repeat the action. ${outcome.hookFeedback ?? ''}`);
    if (outcome.kind !== 'returned') throw delegationError(outcome.error.code, outcome.error.message);
    if (outcome.hookFeedback !== undefined) return outcome.hookFeedback;
    if (native) return outcome.result;
    if (outcome.result && typeof outcome.result === 'object' && 'status' in outcome.result &&
      ['completed', 'failed', 'stopped', 'unavailable', 'queued'].includes(String(outcome.result.status))) return outcome.result;
    const result = { ...(outcome.result as Record<string, unknown>), instructions: 'Request accepted; execution continues in the background. Continue the call. tasks action=inspect registers a non-blocking result notification.' };
    transferResultDelivery(outcome.result, result);
    return result;
  }
}

function delegationError(code: string, message: string) {
  return Object.assign(new Error(message), { code });
}
