import { createHash } from 'node:crypto';
import type { RuntimeEvent, SubagentObservation, RemoteInteraction } from '@cardbush/bush-protocol';

type PermissionEvent = Extract<RuntimeEvent, { kind: 'permission_requested' }>;
type Authority = 'parent_delegate' | 'human_required';
type ObservationIdentity = { contextId: string; taskId: string; status: 'queued' | 'running' | 'completed' | 'failed' | 'stopped' | 'interrupted' };

/** Public progress and pending input only; never expose arguments, reasoning or raw tool results. */
export function projectSubagentObservation(
  identity: ObservationIdentity,
  events: RuntimeEvent[], authority: Authority | ((event: PermissionEvent) => Authority),
  routedPermissions: RuntimeEvent[] = [],
): SubagentObservation {
  const projection = new SubagentObservationProjection(identity, authority);
  for (const event of events) projection.observe(event);
  for (const event of routedPermissions) projection.observe(event, true);
  return projection.snapshot(identity.status);
}

export class SubagentObservationProjection {
  private readonly pending = new Map<string, RemoteInteraction>();
  // Parent permission events are applied after the child stream for both replay and live reads.
  private readonly routed = new Map<string, RemoteInteraction>();
  private readonly closedRouted = new Set<string>();
  private readonly done = new Set<string>();
  private readonly failed = new Set<string>();
  private phase?: string;
  private childSequence = 0;
  private routedCount = 0;

  constructor(
    private readonly identity: Pick<ObservationIdentity, 'contextId' | 'taskId'>,
    private readonly authority: Authority | ((event: PermissionEvent) => Authority),
  ) {}

  observe(event: RuntimeEvent, routed = false) {
    if (routed) this.routedCount++;
    else this.childSequence = event.sequence;
    const interactions = routed ? this.routed : this.pending;
    const { contextId, taskId } = this.identity;
    switch (event.kind) {
      case 'provider_input_observed': this.phase = 'model'; break;
      case 'tool_queued': this.phase = 'tools'; break;
      case 'tool_returned':
        this.done.add(event.payload.toolCallId);
        if (event.payload.resultError) this.failed.add(event.payload.toolCallId);
        break;
      case 'tool_failed': case 'tool_cancelled':
        this.done.add(event.payload.toolCallId);
        this.failed.add(event.payload.toolCallId);
        break;
      case 'context_compaction_started': this.phase = 'compacting'; break;
      case 'context_compaction_completed': this.phase = 'model'; break;
      case 'solution_selection_requested': {
        const question = event.payload;
        if (question.questions) break;
        this.pending.set(question.selectionId, { kind: 'question', contextId, taskId,
          interactionId: question.selectionId, text: question.prompt!, suggestions: question.options ?? [],
          blocking: question.blocking === true, createdAt: question.createdAt });
        break;
      }
      case 'solution_selection_answered': case 'solution_selection_cancelled':
        this.pending.delete(event.payload.selectionId);
        break;
      case 'permission_requested': {
        const p = event.payload;
        if (routed) this.closedRouted.delete(p.permissionId);
        interactions.set(p.permissionId, { kind: 'permission', contextId, taskId, interactionId: p.permissionId,
          text: p.reason, actionDigest: permissionDigest(p), operations: p.actions, resources: p.targets.map(({ kind, value }) => ({ kind, value })),
          authority: p.permissionRouting === 'user' || p.permissionEscalationReason ? 'human_required'
            : typeof this.authority === 'function' ? this.authority(event) : this.authority,
          ...(p.permissionEscalationReason ? { escalationReason: p.permissionEscalationReason } : {}),
          decisions: ['allow_once', 'deny'], createdAt: event.createdAt });
        break;
      }
      case 'permission_answered': case 'permission_rejected': case 'permission_cancelled': case 'permission_expired':
        interactions.delete(event.payload.permissionId);
        if (routed) this.closedRouted.add(event.payload.permissionId);
        break;
    }
  }

  snapshot(status: ObservationIdentity['status']): SubagentObservation {
    const running = status === 'running' || status === 'queued';
    const pending = new Map<string, RemoteInteraction>();
    if (running) {
      for (const [id, interaction] of this.pending) if (!this.closedRouted.has(id)) pending.set(id, interaction);
      for (const [id, interaction] of this.routed) pending.set(id, interaction);
    }
    const interactions = [...pending.values()];
    const state = pending.size ? 'input_required' : status === 'running' ? 'working' : status === 'stopped' ? 'canceled' : status;
    const phase = pending.size ? 'waiting' : running ? this.phase ?? (status === 'queued' ? 'queued' : 'starting') : status;
    return { contextId: this.identity.contextId, taskId: this.identity.taskId, cursor: this.childSequence + this.routedCount, state,
      progress: { phase, text: interactions[0]?.text.slice(0, 1000) ?? '', completedActions: this.done.size, failedActions: this.failed.size },
      interactions: structuredClone(interactions) };
  }
}

export function permissionDigest(value: { reason: string; actions: string[]; targets: unknown[]; requestedCapabilityIds: string[]; scope?: unknown }): string {
  return 'sha256:' + createHash('sha256').update(JSON.stringify({ reason: value.reason, actions: value.actions,
    targets: value.targets, capabilities: value.requestedCapabilityIds, scope: value.scope })).digest('hex');
}
