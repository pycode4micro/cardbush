import type { RegisteredAgent, SubagentInteractionCapabilities } from '@cardbush/bush-protocol';
import { briefText, catalogPage, type CatalogQuery } from './catalogPage.js';
import type { AgentRequest } from './hostAgentContext.js';
import type { PluginAgent, PluginExtensions, PluginHook } from './pluginExtensions.js';
import { presetOptions, registeredAgentPreset } from './registeredAgentPresets.js';
import type { RegisteredAgentStore } from './registeredAgents.js';
import { agentInvocation } from './subagentContract.js';

interface RemoteTarget {
  id: string;
  name: string;
  agentId?: string;
  interactionCapabilities?: SubagentInteractionCapabilities;
}

export interface RemoteAgentDirectory {
  list(signal?: AbortSignal): Promise<RemoteTarget[]>;
}

/** Providers stay live. Discovery never installs a role or caches a grant for dispatch. */
export interface AgentSources {
  agents?: RegisteredAgentStore;
  loadPluginAgents?: () => Promise<PluginAgent[] | PluginExtensions>;
  loadHooks?: () => Promise<PluginHook[]>;
  remoteAgents?: RemoteAgentDirectory;
}

// The desktop host already reads both collections in one snapshot. Standalone
// providers may still expose a separate, on-demand hook loader.
async function pluginCatalog(sources: AgentSources) {
  const loaded = await sources.loadPluginAgents?.() ?? [];
  return Array.isArray(loaded) ? { agents: loaded, hooks: undefined } : loaded;
}

export async function findPluginAgent(sources: AgentSources, id: string) {
  return (await pluginCatalog(sources)).agents.find(role => role.id === id);
}

export function unavailableHook(ids: string[], hooks: PluginHook[]) {
  return ids.find(id => !hooks.some(hook => hook.id === id && hook.trusted === true));
}

export async function remoteTargets(sources: Pick<AgentSources, 'remoteAgents'>, signal?: AbortSignal) {
  const targets = new Map<string, RemoteTarget>();
  for (const target of await sources.remoteAgents?.list(signal) ?? []) {
    // Match the first exact connection selected by dispatch, even for a duplicate provider row.
    if (!targets.has(target.id)) targets.set(target.id, target);
  }
  return targets;
}

export function matchesWorker(targets: ReadonlyMap<string, RemoteTarget>, worker: NonNullable<RegisteredAgent['remote']>) {
  const identity = targets.get(worker.connection_id)?.agentId;
  return !!identity && identity === worker.agent_id;
}

function remoteChoice({ id, name, agentId, interactionCapabilities }: RemoteTarget) {
  return { id, name,
    ...(agentId ? { agentId, invocation: agentInvocation('target_agent', id) } : {}),
    ...(interactionCapabilities ? { interactionCapabilities } : {}) };
}

// Keep the native page order identical to the order used when fitting the final response budget.
export const agentCollections = ['agent_roles', 'registered_agents', 'remote_agents'] as const;

export async function discoverAgents(sources: AgentSources & { localInteractions?: SubagentInteractionCapabilities }, request: AgentRequest,
  input: CatalogQuery & { agentId?: string; agentType?: string }, signal?: AbortSignal) {
  if (request.metadata.toolExecutionPolicy === 'web_restricted') {
    const targets = await remoteTargets(sources, signal);
    return { remote_agents: Array.from(targets.values(), remoteChoice), default_mode: 'remote',
      instructions: 'Use prompt and target_agent for a new remote task, or prompt and task_id for an owned remote follow-up. Local agents, plugin roles and automatic assembly are disabled.' };
  }
  if (input.agentId) {
    const spec = registeredAgentPreset(input.agentId);
    if (spec && !presetOptions(request, false).some(agent => agent.id === input.agentId)) throw new Error('Registered Agent is unavailable.');
    const agent = await sources.agents?.get(input.agentId);
    if (!agent) throw new Error('Registered Agent is unavailable.');
    const builtin = spec && presetOptions(request).find(option => option.id === input.agentId);
    return builtin ? { ...agent, invocation: builtin.invocation } : agent;
  }
  if (input.agentType) {
    const role = await findPluginAgent(sources, input.agentType);
    if (!role) throw new Error('Plugin Agent role is unavailable.');
    // Expose names only. Skill paths, inline server configurations and credentials stay with the plugin.
    return { id: role.id, description: role.description, prompt: role.prompt, model: 'inherit',
      ...(role.tools && { tools: [...role.tools] }),
      ...(role.disallowedTools && { disallowedTools: [...role.disallowedTools] }),
      ...(role.permissionMode && { permissionMode: role.permissionMode }),
      ...(role.maxTurns !== undefined && { maxTurns: role.maxTurns }),
      ...(role.background !== undefined && { background: role.background }),
      ...(role.isolation && { isolation: role.isolation }),
      ...(role.trusted !== undefined && { trusted: role.trusted }),
      ...(role.skills && { skills: role.skills.map(skill => skill.name) }),
      ...(role.mcpServers && { mcpServers: role.mcpServers.flatMap(server => typeof server === 'string' ? [server] : Object.keys(server)) }),
    };
  }

  // Only combined discovery can degrade to partial results. Exact lookups,
  // registration and dispatch must still fail if their provider is unavailable.
  const unavailable: string[] = [];
  async function optionalSource<T>(name: string, read: () => Promise<T>, fallback: T): Promise<T> {
    try { return await read(); }
    catch (error) {
      signal?.throwIfAborted();
      if (error instanceof Error && error.name === 'AbortError') throw error;
      unavailable.push(name);
      return fallback;
    }
  }
  const [registered, plugins, targets] = await Promise.all([
    sources.agents?.list() ?? [],
    optionalSource('agent_roles', () => pluginCatalog(sources), { agents: [], hooks: [] }),
    optionalSource('remote_agents', () => remoteTargets(sources, signal), new Map<string, RemoteTarget>()),
  ]);
  const builtins = sources.agents ? presetOptions(request) : [];
  const needle = input.query?.toLowerCase();
  const roles = plugins.agents;
  const hooks = plugins.hooks ?? (registered.some(({ definition: agent }) => agent.enabled && agent.hooks?.length)
    ? await optionalSource('hooks', async () => await sources.loadHooks?.() ?? [], []) : []);
  signal?.throwIfAborted();
  const entries = [
    ...registered.map(({ definition: { id, name, description, enabled, remote, hooks: required = [] } }) => {
      const available = enabled && (!remote || matchesWorker(targets, remote)) && unavailableHook(required, hooks) === undefined;
      return { kind: 'registered_agents' as const, id, name, description: briefText(description), enabled,
        ...(available ? { invocation: agentInvocation('agent_id', id) } : {}),
        ...(remote ? { execution: 'remote', worker: remote } : {}), search: `${id} ${name} ${description}` };
    }),
    ...roles.map(({ id, description }) => ({ kind: 'agent_roles' as const, id, description: briefText(description),
      invocation: agentInvocation('agent_type', id), search: `${id} ${description}` })),
    ...Array.from(targets.values(), target => ({ kind: 'remote_agents' as const, ...remoteChoice(target),
      name: briefText(target.name, 160), search: `${target.id} ${target.name}` })),
  ].filter(item => !needle || item.search.toLowerCase().includes(needle))
    .sort((a, b) => agentCollections.indexOf(a.kind) - agentCollections.indexOf(b.kind) || a.id.localeCompare(b.id))
    .map(({ search: _search, ...item }) => item);
  const { items, ...page } = catalogPage(entries, { ...input, query: undefined });
  return {
    ...(builtins.length ? { builtin_agents: builtins } : {}),
    ...(unavailable.length ? { unavailable_sources: unavailable.sort() } : {}),
    registered_agents: items.filter(item => item.kind === 'registered_agents').map(({ kind: _kind, ...item }) => item),
    agent_roles: items.filter(item => item.kind === 'agent_roles').map(({ kind: _kind, ...item }) => item),
    remote_agents: items.filter(item => item.kind === 'remote_agents').map(({ kind: _kind, ...item }) => item),
    ...page,
    default_mode: 'fork',
    ...(sources.localInteractions ? { interaction_capabilities: sources.localInteractions } : {}),
    clean_usage: 'Select an available invocation and supply prompt to subagent, or use mode=clean with system_prompt for an ad-hoc independent thread. Team nodes reference saved configurations by agent_id. Use task_id to continue an existing thread.',
  };
}
