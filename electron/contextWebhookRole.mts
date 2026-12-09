import type { RuntimeSessionTurnRequest, SubagentTask, ToolDefinition } from '@cardbush/bush-protocol';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { WebhookError, webhookHash, type WebhookMessage } from './contextWebhookProtocol.mjs';
import type { WebhookRole, WebhookRoleBinding } from './contextWebhookTypes.js';
import type { WebhookRuntime, WebhookResult } from './contextWebhookRuntime.mjs';

export const webhookRoleSchema = z.object({ name: z.string().trim().min(1).max(80), instructions: z.string().trim().min(1).max(16000) }).strict();

export function roleScope(connectionId: string, message: WebhookMessage) {
  if (!message.senderId || !message.conversationId) throw new WebhookError('role_recipient_required', 400);
  return 'webhook-role-' + webhookHash([connectionId, message.conversationId, message.senderId]);
}

// Build from a local operator's selection. No Assistant history, grants, workspace, bot tools or preferences cross this boundary.
export function bindWebhookRole(source: RuntimeSessionTurnRequest, role: WebhookRole): WebhookRoleBinding {
  const tools = source.tools.filter(tool => tool.name === 'subagent');
  if (!tools.length || Array.isArray(source.metadata.disabledTools) && source.metadata.disabledTools.includes('subagent') ||
      source.metadata.toolExecutionPolicy === 'web_restricted') throw new WebhookError('role_dispatch_unavailable', 403);
  const parent: RuntimeSessionTurnRequest = {
    protocol: source.protocol, sessionId: 'personal-assistant', sessionMetadata: { hidden: true }, requestId: 'binding', turnId: 'binding',
    model: source.model, providerBinding: source.providerBinding, reasoningEffort: source.reasoningEffort,
    tools, prefixMessages: [], inputMessages: [{ messageId: 'binding', message: { role: 'user', content: role.name } }], permissionMode: 'ask_for_approval',
    requestCapabilities: { vision: false, interactiveRequests: false },
    metadata: { individuation: { habits: false, predictions: false }, allowedSkills: [], subagentPermissionRouting: 'user' },
  };
  return { kind: 'role', sessionId: 'personal-assistant', role, title: role.name, parent };
}

export async function runWebhookRole(runtime: WebhookRuntime, binding: WebhookRoleBinding, message: WebhookMessage,
  id: string, recovering: boolean, signal: AbortSignal, origin: { connectionId: string; previousId?: string }): Promise<WebhookResult> {
  const owner = roleScope(origin.connectionId, message), turnId = 'webhook-' + id;
  const lookup = async (turn: string) => {
    const tasks: SubagentTask[] = await runtime.command('runtime.list_subagent_tasks', { parentSessionId: owner, parentTurnId: turn });
    if (tasks.length > 1) throw new WebhookError('role_task_ambiguous');
    return tasks[0];
  };
  let task = await lookup(turnId);
  if (!task) {
    if (recovering) return { status: 'interrupted', reply: '', errorCode: 'submission_unknown' };
    const previous = origin.previousId ? await lookup('webhook-' + origin.previousId) : undefined;
    if (origin.previousId && (!previous || previous.status !== 'completed'))
      return { status: 'interrupted', reply: '', errorCode: 'role_continuation_unavailable' };
    if (!await runtime.command('runtime.get_session', { sessionId: owner }))
      await runtime.command('runtime.create_session', { sessionId: owner, metadata: { hidden: true } });
    const base = { ...binding.parent, sessionId: owner, turnId, requestId: turnId };
    const parent = await runtime.prepareParent?.(base, signal) ?? base;
    signal.throwIfAborted();
    await runtime.command('runtime.realtime_agent_tool', { sessionId: owner, callId: turnId, action: 'subagent', parent,
      nativeArguments: previous ? { task_id: previous.taskId, prompt: message.text } : {
        mode: 'clean', name: binding.role.name, system_prompt: binding.role.instructions,
        allowed_tools: [], settings: { allowed_skills: [] }, prompt: message.text } });
    task = await lookup(turnId);
    if (!task) throw new WebhookError('role_task_unavailable');
  }
  while (task.status === 'running') {
    // Revocation may race admission. Stop this exact child turn even if the receipt was revoked while dispatch was returning.
    if (signal.aborted && signal.reason instanceof WebhookError && signal.reason.code === 'role_revoked') {
      // The task owner can cancel even before its child has entered the model turn.
      const catalog: ToolDefinition[] = await runtime.command('runtime.get_tool_catalog', {});
      await runtime.command('runtime.realtime_agent_tool', {
        sessionId: owner, callId: turnId + '-stop', action: 'tasks',
        parent: { ...binding.parent, sessionId: owner, turnId, requestId: turnId, tools: catalog.filter(tool => tool.name === 'tasks') },
        nativeArguments: { action: 'stop', task_ids: [task.taskId] },
      });
    }
    signal.throwIfAborted();
    try { await delay(250, undefined, { signal }); } catch { continue; }
    const current: SubagentTask | null = await runtime.command('runtime.get_subagent_task', { parentSessionId: owner, taskId: task.taskId });
    if (!current) throw new WebhookError('role_task_unavailable');
    task = current;
  }
  return task.status === 'completed' ? { status: 'completed', reply: task.finalResponse }
    : { status: task.status === 'stopped' ? 'stopped' : 'failed', reply: '', errorCode: 'role_task_' + task.status };
}
