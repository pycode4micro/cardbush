import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { eventLifetimeSchema, registeredEventTargetSchema, scheduledChildSchema, teamEventTargetSchema } from '@cardbush/bush-protocol';
import { AutomationClock } from './automationClock.js';
import { fault, routeMatch, type Binding, type Service } from './agentThreadStore.js';
import type { SubagentTaskStore } from './subagentTaskStore.js';

const route = {
  thread_id: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/).optional().describe('Required for non-event inboxes.'),
  arguments: z.record(z.string(), z.unknown()).optional().describe('Source-side filters matching the event inputSchema.'),
  match: routeMatch.optional().describe('Optional exact top-level event data fields. All must match. Do not infer field mappings from subscription arguments.'),
  lifetime: eventLifetimeSchema.optional(),
};
export const eventServiceSchema = z.object({
  id: z.string().uuid().optional(),
  routes: z.array(z.union([
    scheduledChildSchema.omit({ target: true }).extend(route),
    z.object({ ...route, target: z.literal('assistant') }).strict(),
    z.object({ ...route, target: z.literal('conversation') }).strict(),
    registeredEventTargetSchema.extend(route),
    teamEventTargetSchema.options[0].extend(route),
    teamEventTargetSchema.options[1].extend(route),
  ])).min(1).max(24).optional().describe('Only the requested scope. New routes are additive. Optional allowed_tools is a subset of event_read_tools from the service list. Omit for no work tools. Registered agents (target=agent, agent_id), Team employees and supervisors require team_event_eligible=true (enabled local registrations without hooks, excluding built-ins). A report_to handoff does not subscribe the supervisor to unrelated events.'),
  route_id: z.string().min(1).max(80).optional(),
  expected_revision: z.string().uuid().optional(),
}).strict().describe('Local owner only. Add only requested routes. Target the originating assistant or conversation, a local clean child, registered agent, Team or Team member. Unmatched events have no implicit fallback.');
export type Selection = z.infer<typeof eventServiceSchema>;
export type RouteAction = 'pause' | 'resume' | 'delete';
export function assertScope(tasks: SubagentTaskStore, owner: string, lifetime?: Binding['lifetime'], now = Date.now()) {
  if (!lifetime) return;
  if ('until' in lifetime) {
    if (Date.parse(lifetime.until) <= now) throw fault('event_route_expired');
  } else {
    const task = tasks.get(owner, lifetime.task_id);
    if (!task || task.status !== 'running' || task.remote) throw fault('event_route_task_unavailable');
  }
}

export function validateBindings(threads: Binding[], allowFilteredAssistant: boolean) {
  if (threads.length > 24) throw fault('thread_service_capacity');
  const identities = threads.map(t => 'agent' in t ? ['agent', t.agent.destination.agent_id, t.arguments, t.match] : 'team' in t ? [t.team.destination.team_id,
    t.team.destination.target === 'team_member' ? t.team.destination.node_id : null, t.arguments, t.match]
    : 'contextId' in t ? t.contextId : allowFilteredAssistant ? [t.arguments, t.match] : null);
  if (new Set(threads.map(t => t.threadId)).size !== threads.length ||
      identities.some((value, i) => threads[i]!.state !== 'expired' &&
        identities.slice(0, i).some((other, j) => threads[j]!.state !== 'expired' && isDeepStrictEqual(value, other))))
    throw fault('duplicate_thread_binding');
}

export function routeView(t: Binding, issues?: string[], stopped?: string) {
  const status = t.state ?? (issues?.includes('event_target_changed') ? 'blocked' :
    stopped === 'mcp_events_terminated' ? 'terminated' : stopped ? 'failed' : 'active');
  if (stopped) issues = [...(issues ?? []), stopped];
  return { threadId: t.threadId,
    ...(t.revision && { route_id: t.threadId, expected_revision: t.revision, status }),
    ...('agent' in t && { ...t.agent.destination, revision: t.agent.revision }),
    ...('team' in t && { ...t.team.destination, revision: t.team.revision }),
    ...('taskId' in t && { task_id: t.taskId, ...(t.reads && { allowed_tools: t.reads }) }),
    ...('target' in t && { target: t.target }),
    ...(t.arguments && { arguments: t.arguments }), ...(t.match && { match: t.match }),
    ...(t.lifetime && { lifetime: t.lifetime }), ...(issues && { issues }) };
}

export function changeRoute(service: Service, thread: Binding, action: RouteAction | 'expire'): Service {
  const threads = service.threads.flatMap(t => {
    if (t.threadId !== thread.threadId) return [t];
    if (action === 'delete') return [];
    const state: Binding['state'] = action === 'pause' ? 'paused' : action === 'expire' ? 'expired' : undefined;
    return [{ ...t, state, revision: randomUUID() }];
  });
  return { ...service, threads, configId: randomUUID() };
}

export function observeLifetime(lifetime: NonNullable<Binding['lifetime']>, tasks: SubagentTaskStore, owner: string,
  scheduler: AutomationClock, now: () => number, signal: AbortSignal, end: () => void) {
  if ('until' in lifetime) {
    const delay = Date.parse(lifetime.until) - now();
    if (delay <= 0) return end();
    scheduler.schedule(end, delay);
    signal.addEventListener('abort', () => scheduler.cancel(end), { once: true });
  } else {
    void tasks.waitForCompletion(owner, lifetime.task_id, signal).then(() => { if (!signal.aborted) end(); }, () => {});
  }
}

// The grant survives a transport reconnect. Its controller owns running work, not the socket.
export class RouteLifetimes {
  private readonly active = new Map<string, AbortController>();
  private readonly scheduler = new AutomationClock();
  constructor(private readonly tasks: SubagentTaskStore, private readonly expire: (id: string, route: Binding) => void) {}
  private key(id: string, t: Binding) { return JSON.stringify([id, t.threadId, t.generation]); }

  watch(service: Service, thread: Binding): AbortSignal {
    const key = this.key(service.id, thread);
    let grant = this.active.get(key);
    if (grant) return grant.signal;
    grant = new AbortController();
    const { signal } = grant;
    this.active.set(key, grant);
    const lifetime = thread.lifetime;
    const end = () => {
      if (signal.aborted) return;
      this.stop(service.id, thread);
      this.expire(service.id, thread);
    };
    if (lifetime) observeLifetime(lifetime, this.tasks, service.parent!.sessionId, this.scheduler, Date.now, signal, end);
    return signal;
  }
  stop(id: string, thread: Binding) {
    const key = this.key(id, thread);
    this.active.get(key)?.abort();
    this.active.delete(key);
  }
  close() {
    for (const controller of this.active.values()) controller.abort();
    this.active.clear();
  }
}
