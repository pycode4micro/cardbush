import { definitionReferenceMarkdown, isPluginAgentId, pluginAgentId, pluginRoleId, pluginAgentDetailsSchema, type AgentDirectoryRecord, type RegisteredAgent, type SubagentInteractionCapabilities } from '@cardbush/bush-protocol';
import { briefText, catalogPage, catalogRevision, type CatalogQuery } from './catalogPage.js';
import type { AgentRequest } from './hostAgentContext.js';
import type { PluginAgent, PluginExtensions, PluginHook } from './pluginExtensions.js';
import { presetOptions, registeredAgentPreset, teamEventStatus } from './registeredAgentPresets.js';
import type { RegisteredAgentStore } from './registeredAgents.js';
import { agentInvocation, SUBAGENT_ARGUMENTS } from './subagentContract.js';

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

// Reject ambiguous roles even if the provider returns two entries with the same identity.
async function findPluginAgent(sources: AgentSources, id: string) {
  const roles = (await pluginCatalog(sources)).agents.filter(role => role.id === id);
  if (roles.length !== 1) throw new Error('The requested plugin Agent is not installed and enabled or has an ambiguous ID.');
  return roles[0]!;
}

export function pluginAgentSummary(role: PluginAgent) {
  const id = pluginAgentId(role.id);
  const enabled = role.trusted === true || !role.mcpServers?.some(server => typeof server !== 'string');
  return { source: 'plugin' as const, fingerprint: catalogRevision(role),
    definition: { id, name: role.name || role.id, description: role.description, enabled, plugin_id: role.pluginId ?? role.id.split(':')[0]! } };
}

export function pluginAgentEntries(roles: PluginAgent[]) {
  const unique = new Map<string, PluginAgent | undefined>();
  for (const role of roles) unique.set(role.id, unique.has(role.id) ? undefined : role);
  return Array.from(unique.values()).flatMap(role => role && isPluginAgentId(`plugin:${role.id}`) ? [pluginAgentSummary(role)] : []);
}

export async function agentDirectory(sources: AgentSources) {
  const [registered, plugins] = await Promise.all([sources.agents?.list() ?? [], pluginCatalog(sources).catch(() => ({ agents: [] }))]);
  return [...registered, ...pluginAgentEntries(plugins.agents)];
}

/** Resolve the authority again at dispatch. A listing or Markdown reference is never a grant. */
export async function resolveAgent(sources: AgentSources, id?: string, pinned?: AgentDirectoryRecord) {
  if (!id) return {};
  if (pinned && pinned.definition.id !== id) throw new Error('Agent identity changed.');
  if (!isPluginAgentId(id)) {
    if (pinned && 'source' in pinned) throw new Error('Invalid Agent source.');
    const employee = pinned ?? await sources.agents?.get(id);
    return { binding: employee, employee };
  }
  const profile = await findPluginAgent(sources, pluginRoleId(id));
  const binding = pluginAgentSummary(profile);
  if (pinned && (!('source' in pinned) || pinned.fingerprint !== binding.fingerprint))
    throw new Error('The plugin Agent changed. Start a new assignment.');
  if (!binding.definition.enabled) throw new Error('Review and trust this Agent’s local MCP definition in plugin settings first.');
  return { binding, profile };
}

export async function activePluginAgent(sources: AgentSources, id: string, fingerprint: unknown) {
  const { profile, binding } = await resolveAgent(sources, id);
  if (!profile || !binding || !('source' in binding) || binding.fingerprint !== fingerprint) {
    throw new Error('The plugin Agent changed. Start a new assignment.');
  }
  return profile;
}

export async function readAgentDefinition(sources: AgentSources, id: string) {
  if (!isPluginAgentId(id)) {
    const record = await sources.agents?.get(id);
    if (!record) throw new Error('Registered Agent definition is unavailable.');
    return record;
  }
  const role = await findPluginAgent(sources, pluginRoleId(id));
  const summary = pluginAgentSummary(role);
  // Never expose installation paths, preloaded Skill bodies or inline MCP configurations.
  return pluginAgentDetailsSchema.parse({ ...summary, definition: {
    ...summary.definition, system_prompt: role.prompt,
    ...(role.tools && { allowed_tools: role.tools }),
    ...(role.disallowedTools && { disallowed_tools: role.disallowedTools }),
    settings: { model: 'inherit',
      ...(role.permissionMode && { permission_mode: role.permissionMode }),
      ...(role.maxTurns !== undefined && { max_turns: role.maxTurns }),
      ...(role.background !== undefined && { background: role.background }),
      ...(role.isolation && { isolation: role.isolation }),
      ...(role.trusted !== undefined && { trusted: role.trusted }),
      ...(role.skills && { skills: role.skills.map(skill => skill.name) }),
      ...(role.mcpServers && { mcp_servers: role.mcpServers.flatMap(server => typeof server === 'string' ? [server] : Object.keys(server)) }),
    },
  } });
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
export const agentCollections = ['registered_agents', 'remote_agents'] as const;

export async function discoverAgents(sources: AgentSources & { localInteractions?: SubagentInteractionCapabilities }, request: AgentRequest,
  input: CatalogQuery & { agentId?: string }, signal?: AbortSignal) {
  if (request.metadata.toolExecutionPolicy === 'web_restricted') {
    const targets = await remoteTargets(sources, signal);
    return { remote_agents: Array.from(targets.values(), remoteChoice), default_mode: 'remote',
      instructions: 'Use prompt and target_agent for a new remote task, or prompt and task_id for an owned remote follow-up. Local agents, plugin roles and automatic assembly are disabled.' };
  }
  if (input.agentId) {
    const spec = registeredAgentPreset(input.agentId);
    if (spec && !presetOptions(request, false).some(agent => agent.id === input.agentId)) throw new Error('Registered Agent is unavailable.');
    const agent = await readAgentDefinition(sources, input.agentId);
    const builtin = spec && presetOptions(request).find(option => option.id === input.agentId);
    return { reference: definitionReferenceMarkdown('agent', agent.definition), ...agent, ...teamEventStatus(request, agent.definition), ...(builtin && { invocation: builtin.invocation }) };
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
    optionalSource('plugins', () => pluginCatalog(sources), { agents: [], hooks: [] }),
    optionalSource('remote_agents', () => remoteTargets(sources, signal), new Map<string, RemoteTarget>()),
  ]);
  const builtins = sources.agents ? presetOptions(request) : [];
  const needle = input.query?.toLowerCase();
  const agents = [...registered, ...pluginAgentEntries(plugins.agents)];
  const hooks = plugins.hooks ?? (registered.some(({ definition: agent }) => agent.enabled && agent.hooks?.length)
    ? await optionalSource('hooks', async () => await sources.loadHooks?.() ?? [], []) : []);
  signal?.throwIfAborted();
  const entries = [
    ...agents.map(record => {
      const { id, name, description, enabled } = record.definition;
      const plugin = 'source' in record;
      const { remote, hooks: required } = plugin ? { remote: undefined, hooks: [] } : record.definition;
      const available = enabled && (!remote || matchesWorker(targets, remote)) && unavailableHook(required ?? [], hooks) === undefined;
      return { kind: 'registered_agents' as const, id, name, description: briefText(description), enabled,
        source: plugin ? 'plugin' : 'local', ...teamEventStatus(request, record.definition),
        reference: definitionReferenceMarkdown('agent', { id, name }),
        ...(available ? { invocation: agentInvocation('agent_id', id) } : {}),
        ...(remote ? { execution: 'remote', worker: remote } : {}), search: `${id} ${name} ${description}` };
    }),
    ...Array.from(targets.values(), target => ({ kind: 'remote_agents' as const, ...remoteChoice(target),
      name: briefText(target.name, 160), search: `${target.id} ${target.name}` })),
  ].filter(item => !needle || item.search.toLowerCase().includes(needle))
    .sort((a, b) => agentCollections.indexOf(a.kind) - agentCollections.indexOf(b.kind) || a.id.localeCompare(b.id))
    .map(({ search: _search, ...item }) => item);
  const { items, ...page } = catalogPage(entries, { ...input, query: undefined });
  return {
    ...(sources.agents && request.metadata.agentRole !== 'child' && request.tools.some(t => t.name === 'subagent') &&
      { registration: { tool: 'subagent', action: 'save', required: SUBAGENT_ARGUMENTS.save.slice(1), create_revision: 0,
        flat_required: ['id', 'name', 'expected_revision', 'system_prompt'], batch_field: 'agents' } }),
    ...(builtins.length ? { builtin_agents: builtins } : {}),
    ...(unavailable.length ? { unavailable_sources: unavailable.sort() } : {}),
    registered_agents: items.filter(item => item.kind === 'registered_agents').map(({ kind: _kind, ...item }) => item),
    remote_agents: items.filter(item => item.kind === 'remote_agents').map(({ kind: _kind, ...item }) => item),
    ...page,
    default_mode: 'fork',
    ...(sources.localInteractions ? { interaction_capabilities: sources.localInteractions } : {}),
    clean_usage: 'Select an available invocation and supply prompt to subagent, or use mode=clean with system_prompt for an ad-hoc independent thread. Use the exact agent_id for both local and plugin Agents, including Team nodes. Use task_id to continue an existing thread.',
  };
}
