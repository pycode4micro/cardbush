import type { RuntimeSessionTurnRequest } from '@cardbush/bush-protocol';
import { RoleTurnError, runIsolatedRoleTurn } from '@cardbush/bush-runtime/agent-thread-client';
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
  try {
    const result = await runIsolatedRoleTurn(runtime, {
      owner: roleScope(origin.connectionId, message), turnId: 'webhook-' + id,
      previousTurnId: origin.previousId ? 'webhook-' + origin.previousId : undefined,
      parent: binding.parent, role: binding.role, text: message.text, recovering,
      revoked: () => signal.reason instanceof WebhookError && signal.reason.code === 'role_revoked',
    }, signal);
    if (result.status === 'interrupted') return { status: 'interrupted', reply: '', errorCode: result.code };
    if (result.status === 'completed') return { status: 'completed', reply: result.output ?? '' };
    return { status: result.status === 'stopped' ? 'stopped' : 'failed', reply: '', errorCode: 'role_task_' + result.status };
  } catch (error) {
    if (error instanceof RoleTurnError) throw new WebhookError(error.code);
    throw error;
  }
}
