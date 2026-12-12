import { z } from 'zod';
import type { RuntimeSessionTurnRequest } from './session.js';

/** Tool-independent interaction vocabulary. Transport authentication stays outside the body. */
export const SUBAGENT_REMOTE_PROFILE = 'subagent-remote-proton' as const;
export const SUBAGENT_REMOTE_VERSION = '0.1' as const;
export const SUBAGENT_INTERACTION_OPERATIONS = ['observe', 'queue', 'insert', 'respond', 'cancel'] as const;
export const subagentInteractionCapabilitiesSchema = z.object({
  operations: z.array(z.enum(SUBAGENT_INTERACTION_OPERATIONS)).max(5),
}).strict();
export type SubagentInteractionCapabilities = z.infer<typeof subagentInteractionCapabilitiesSchema>;
/** Version numbers alone do not identify a compatible interaction profile. */
export function supportsRemoteInteraction(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const capability = value as Record<string, unknown>;
  return capability.profile === SUBAGENT_REMOTE_PROFILE && capability.version === SUBAGENT_REMOTE_VERSION &&
    (capability.operations === undefined || subagentInteractionCapabilitiesSchema.safeParse({ operations: capability.operations }).success);
}
const id = z.string().trim().min(1).max(160);
const text = z.string().trim().min(1).max(16_000);
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const identity = { contextId: id, taskId: id };
export const remoteInteractionSchema = z.discriminatedUnion('kind', [
  z.object({ ...identity, interactionId: id, kind: z.literal('question'), text,
    suggestions: z.array(z.string().min(1).max(500)).max(8).default([]), blocking: z.boolean(),
    createdAt: z.string().datetime(), expiresAt: z.string().datetime().optional() }).strict(),
  z.object({ ...identity, interactionId: id, kind: z.literal('permission'), text, actionDigest: digest,
    operations: z.array(id).min(1).max(64), resources: z.array(z.object({ kind: id, value: text }).strict()).min(1).max(64),
    authority: z.enum(['parent_delegate', 'human_required']),
    escalationReason: z.enum(['remote_policy_requires_human']).optional(),
    decisions: z.array(z.enum(['allow_once', 'deny'])).min(1).max(2),
    createdAt: z.string().datetime(), expiresAt: z.string().datetime().optional() }).strict(),
]);
export type RemoteInteraction = z.infer<typeof remoteInteractionSchema>;

export const remotePermissionResponseSchema = z.object({ kind: z.literal('permission'), interactionId: id, actionDigest: digest,
  decision: z.enum(['allow_once', 'deny']) }).strict();
export const remoteResponseSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('answer'), interactionId: id, text }).strict(),
  remotePermissionResponseSchema,
]);
export type RemoteResponse = z.infer<typeof remoteResponseSchema>;

const envelope = { profile: z.literal(SUBAGENT_REMOTE_PROFILE), version: z.literal(SUBAGENT_REMOTE_VERSION), ...identity };
/** Method concepts, not tool names. Unsupported capabilities must fail, never downgrade. */
export const remoteControlSchema = z.discriminatedUnion('operation', [
  z.object({ ...envelope, operation: z.literal('observe'), after: z.number().int().nonnegative().optional(),
    waitMs: z.number().int().min(0).max(30_000).default(0) }).strict(),
  z.object({ ...envelope, operation: z.literal('message'), messageId: id,
    delivery: z.enum(['queue', 'insert']), text }).strict(),
  z.object({ ...envelope, operation: z.literal('respond'), messageId: id, response: remoteResponseSchema }).strict(),
  z.object({ ...envelope, operation: z.literal('cancel'), messageId: id }).strict(),
]);
export type RemoteControl = z.infer<typeof remoteControlSchema>;
// Local and remote adapters share one contract; retain the wire-facing names.
export const subagentControlSchema = remoteControlSchema;
export type SubagentControl = RemoteControl;
export const remoteObservationSchema = z.object({
  ...identity, cursor: z.number().int().nonnegative(),
  state: z.enum(['queued', 'working', 'input_required', 'completed', 'failed', 'canceled', 'interrupted']),
  progress: z.object({ phase: z.string().min(1).max(80), text: z.string().max(1000),
    completedActions: z.number().int().nonnegative(), failedActions: z.number().int().nonnegative() }).strict(),
  interactions: z.array(remoteInteractionSchema).max(64),
}).strict();
export type RemoteObservation = z.infer<typeof remoteObservationSchema>;
export type SubagentObservation = RemoteObservation;
export type SubagentResponse = RemoteResponse;

// A first-party service receives a scoped view of an existing Agent thread.
// Both transports carry these same requests; worker control keeps its 0.1 shape.
export const AGENT_THREAD_SERVICE_COMMAND = 'runtime.agent_thread_service';
export const AGENT_THREAD_SERVICE_PATH = '/api/agent-threads/v1';
const threadEnvelope = { profile: envelope.profile, version: envelope.version, serviceId: z.string().uuid() };
const threadId = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);
// Opt-in MCP service. The marked tool receives terminal replies from the host only.
export const MCP_THREAD_SERVICE = 'io.cardbush/agent-thread';
export const mcpThreadDescriptorSchema = z.object({
  serviceId: threadEnvelope.serviceId,
  inbox: z.string().max(2048).url(),
  actions: z.array(id).max(32),
}).strict();
const eventId = z.string().min(1).max(160).refine(value => value === value.trim());
export const mcpThreadEventSchema = z.object({ threadId, eventId,
  text: z.string().max(16_000).refine(value => value.trim().length > 0) }).strict();
export const mcpThreadAckSchema = z.object({ threadId, eventId, accepted: z.literal(true) }).strict();
export const agentThreadOperationSchema = z.discriminatedUnion('operation', [
  z.object({ ...threadEnvelope, operation: z.literal('prepare'), name: text.max(80) }).strict(),
  z.object({ ...threadEnvelope, operation: z.literal('list') }).strict(),
  z.object({ ...threadEnvelope, operation: z.literal('message'), threadId, messageId: id, delivery: z.literal('queue'), text }).strict(),
  z.object({ ...threadEnvelope, operation: z.literal('observe'), threadId, messageId: id,
    after: z.number().int().nonnegative().optional(), waitMs: z.number().int().min(0).max(30_000).default(0) }).strict(),
]);
export const agentThreadHandoffSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('list') }).strict(),
  z.object({ action: z.literal('bind'), service_id: z.string().uuid(),
    threads: z.array(z.union([
      z.object({ thread_id: threadId, task_id: id }).strict(),
      z.object({ thread_id: threadId, target: z.literal('assistant') }).strict(),
    ])).min(1).max(24) }).strict(),
  z.object({ action: z.literal('revoke'), service_id: z.string().uuid() }).strict(),
]);
export type AgentThreadHandoff = z.infer<typeof agentThreadHandoffSchema>;

/** Apply after restoring a child configuration, on the host executing the turn. */
export function applyAgentThreadTurnPolicy(request: RuntimeSessionTurnRequest, actions: RuntimeSessionTurnRequest['tools'] = []): void {
  request.tools = actions;
  request.requestCapabilities = { vision: false, interactiveRequests: false };
  request.metadata = { ...request.metadata, toolExecutionPolicy: actions.length ? 'thread_mcp' : 'none', agentThreadServiceTurn: true,
    childToolCatalog: 'fixed', childToolAllowlist: actions.map(tool => tool.name), allowedSkills: [],
    mcpCatalogUpdates: false, mcpToolDiscovery: false, inheritedPluginDiscovery: false, individuation: { habits: false, predictions: false } };
}

/** Never treat prose as approval. Authority is authenticated host context, not caller input. */
export function validateRemoteResponse(interaction: RemoteInteraction, response: RemoteResponse,
  authority: 'parent_delegate' | 'human', now = Date.now()): void {
  remoteInteractionSchema.parse(interaction); remoteResponseSchema.parse(response);
  if (interaction.interactionId !== response.interactionId) throw new Error('interaction_mismatch');
  if (interaction.expiresAt && Date.parse(interaction.expiresAt) <= now) throw new Error('interaction_expired');
  if (interaction.kind === 'question') {
    if (response.kind !== 'answer') throw new Error('response_kind_mismatch');
    return;
  }
  if (response.kind !== 'permission') throw new Error('structured_permission_required');
  if (interaction.actionDigest !== response.actionDigest) throw new Error('action_changed');
  if (!interaction.decisions.includes(response.decision)) throw new Error('decision_unavailable');
  if (response.decision === 'allow_once' && interaction.authority === 'human_required' && authority !== 'human') throw new Error('human_authority_required');
}
