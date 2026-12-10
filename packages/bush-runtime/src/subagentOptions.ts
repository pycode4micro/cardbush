import { approvalMode, DEFAULT_CHILD_AGENT_DISABLED_TOOLS, type SubagentInteractionCapabilities } from '@cardbush/bush-protocol';
import { resolveSubagentPermissions, type SubagentPermissionPolicy } from './childTurn.js';
import { childAgentToolDenial } from './childAgentPolicy.js';
import type { SubagentModelCatalog } from './cleanAgentSettings.js';
import type { RegisteredAgentStore } from './registeredAgents.js';
import { localServiceScope } from './hostAgentContext.js';
import { registeredAgentPreset, presetOptions, presetAllows } from './registeredAgentPresets.js';
import type { PluginAgent, PluginHook } from './pluginExtensions.js';
import type { RemoteSubagentBridge } from './subagentTool.js';
import type { ToolRegistry } from './toolRegistry.js';
import { briefText, catalogPage, catalogPageProperties, decodeCatalogQuery, projectCatalogPage, type CatalogQuery } from './catalogPage.js';

interface OptionsInput extends CatalogQuery {
  section: 'agents' | 'settings' | 'tools';
  agentId?: string;
  agentType?: string;
}

interface OptionsSources {
  localInteractions?: SubagentInteractionCapabilities;
  agents?: RegisteredAgentStore;
  models?: SubagentModelCatalog;
  permissionPolicy?: SubagentPermissionPolicy;
  loadPluginAgents?: () => Promise<PluginAgent[]>;
  loadHooks?: () => Promise<PluginHook[]>;
  remoteAgents?: Pick<RemoteSubagentBridge, 'list'>;
}

const fields = new Set(['section', 'agent_id', 'agent_type', 'query', 'offset', 'limit']);
function decodeOptions(value: unknown): OptionsInput {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Subagent options must be an object.');
  const input = value as Record<string, unknown>;
  if (Object.keys(input).some(key => !fields.has(key))) throw new Error('Use section, agent_id, agent_type, query, offset or limit.');
  const section = input.section ?? 'agents';
  if (section !== 'agents' && section !== 'settings' && section !== 'tools') throw new Error('section must be agents, settings or tools.');
  for (const key of ['agent_id', 'agent_type']) if (input[key] !== undefined && (section !== 'agents' || typeof input[key] !== 'string' || !input[key].trim())) throw new Error(`${key} requires the agents section and a nonempty exact ID.`);
  const detail = input.agent_id !== undefined || input.agent_type !== undefined;
  if (input.agent_id !== undefined && input.agent_type !== undefined) throw new Error('Inspect one agent_id or agent_type at a time.');
  if (['query', 'offset', 'limit'].some(key => input[key] !== undefined) && (section === 'settings' || detail)) throw new Error('query, offset and limit apply only to agent or tool lists.');
  return { ...decodeCatalogQuery(input), section, agentId: (input.agent_id as string | undefined)?.trim(), agentType: (input.agent_type as string | undefined)?.trim() };
}

/** Agent discovery must not serialize the entire inherited tool catalog. */
export function registerSubagentOptions(registry: ToolRegistry, options: OptionsSources) {
  if (registry.resolve('list_subagent_options')) return;
  registry.register<OptionsInput>({
    definition: {
      name: 'list_subagent_options',
      description: 'Discover dispatch choices for the subagent tool: built-in and saved Agent configurations, plugin roles and remote hosts. Use each available choice’s invocation and supply the task prompt. Query and next_offset page the configured catalog. Use agent_id or agent_type to inspect one definition; section=settings lists models and hooks; section=tools lists tool availability.',
      inputSchema: { type: 'object', additionalProperties: false, properties: {
        section: { type: 'string', enum: ['agents', 'settings', 'tools'], default: 'agents' },
        agent_id: { type: 'string', minLength: 1, description: 'agents section only: exact Agent configuration ID for its full definition and revision.' },
        agent_type: { type: 'string', minLength: 1, description: 'agents section only: exact plugin role ID for its instructions and configuration.' },
        ...catalogPageProperties,
      } },
    },
    manifest: { effect_kind: 'observation', operation: 'agent.options', risk: 'low', owner: 'runtime_subagent', dispatch_scope: 'parent_session', mutating: false },
    parallelSafe: true,
    // Native pagination sorts these kinds alphabetically, independently of the
    // object's display order. Preserve that order when shortening the page.
    projectModelPage: (value, budget) => projectCatalogPage(value, budget, ['agent_roles', 'registered_agents', 'remote_agents', 'tools']),
    decodeInput: decodeOptions,
    execute: async context => {
      if (!context.turn) throw new Error('Subagent options require the current Turn context.');
      if (context.turn.request.metadata.toolExecutionPolicy === 'web_restricted') {
        const remote = await options.remoteAgents?.list(context.signal) ?? [];
        return { remote_agents: remote.map(({ agentId, ...item }) => ({ ...item,
          ...(agentId ? { agentId, invocation: dispatchChoice({ target_agent: item.id }) } : {}) })), default_mode: 'remote',
          instructions: 'Use prompt and target_agent for a new remote task, or prompt and task_id for an owned remote follow-up. Local agents, plugin roles and automatic assembly are disabled.' };
      }
      if (context.input.agentId) {
        const spec = registeredAgentPreset(context.input.agentId);
        if (spec && !presetOptions(context.turn.request, false).some(agent => agent.id === context.input.agentId)) throw new Error('Registered Agent is unavailable.');
        const agent = await options.agents?.get(context.input.agentId);
        if (!agent) throw new Error('Registered Agent is unavailable.');
        const builtin = spec && presetOptions(context.turn.request).find(option => option.id === spec.registration.id);
        return builtin ? { ...agent, invocation: builtin.invocation } : agent;
      }
      if (context.input.agentType) {
        const role = (await options.loadPluginAgents?.())?.find(agent => agent.id === context.input.agentType);
        if (!role) throw new Error('Plugin Agent role is unavailable.');
        return JSON.parse(JSON.stringify({ id: role.id, description: role.description, prompt: role.prompt, model: 'inherit',
          tools: role.tools, disallowedTools: role.disallowedTools, permissionMode: role.permissionMode,
          maxTurns: role.maxTurns, background: role.background, isolation: role.isolation, trusted: role.trusted,
          skills: role.skills?.map(skill => skill.name), mcpServers: role.mcpServers?.flatMap(server => typeof server === 'string' ? [server] : Object.keys(server)),
        }));
      }
      if (context.input.section === 'agents') {
        const [registered, roles, remote] = await Promise.all([
          options.agents?.list() ?? [], options.loadPluginAgents?.() ?? [], options.remoteAgents?.list(context.signal) ?? [],
        ]);
        const builtins = options.agents ? presetOptions(context.turn.request) : [];
        const needle = context.input.query?.toLowerCase();
        const remoteIdentities = new Map(remote.map(target => [target.id, target.agentId]));
        const entries = [
          ...registered.map(({ definition: { id, name, description, enabled, remote } }) => {
            const available = enabled && (!remote || remoteIdentities.get(remote.connection_id) === remote.agent_id);
            return { kind: 'registered_agents' as const, id, name, description: briefText(description), enabled,
              ...(available ? { invocation: dispatchChoice({ agent_id: id }) } : {}),
              ...(remote ? { execution: 'remote', worker: remote } : {}), search: `${id} ${name} ${description}` };
          }),
          ...roles.map(({ id, description }) => ({ kind: 'agent_roles' as const, id, description: briefText(description), invocation: dispatchChoice({ agent_type: id }), search: `${id} ${description}` })),
          ...remote.map(({ id, name, agentId, interactionCapabilities }) => ({ kind: 'remote_agents' as const, id, name: briefText(name, 160),
            ...(agentId ? { agentId, invocation: dispatchChoice({ target_agent: id }) } : {}), ...(interactionCapabilities ? { interactionCapabilities } : {}), search: `${id} ${name}` })),
        ].filter(item => !needle || item.search.toLowerCase().includes(needle))
          .sort((a, b) => a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id))
          .map(({ search: _search, ...item }) => item);
        const { items, ...page } = catalogPage(entries, { ...context.input, query: undefined });
        return {
          ...(builtins.length ? { builtin_agents: builtins } : {}),
          registered_agents: items.filter(item => item.kind === 'registered_agents').map(({ kind: _kind, ...item }) => item),
          agent_roles: items.filter(item => item.kind === 'agent_roles').map(({ kind: _kind, ...item }) => item),
          remote_agents: items.filter(item => item.kind === 'remote_agents').map(({ kind: _kind, ...item }) => item),
          ...page,
          default_mode: 'fork',
          ...(options.localInteractions ? { interaction_capabilities: options.localInteractions } : {}),
          clean_usage: 'Select an available invocation and supply prompt to subagent, or use mode=clean with system_prompt for an ad-hoc independent thread. Team nodes reference saved configurations by agent_id. Use task_id to continue an existing thread.',
        };
      }

      const request = context.turn.request;
      const policy = request.metadata.childAgentPolicy as Record<string, unknown> | undefined;
      const configured = options.permissionPolicy;
      const disabledTools = policy?.disabledTools ?? configured?.disabledTools ?? [...DEFAULT_CHILD_AGENT_DISABLED_TOOLS];
      if (context.input.section === 'tools') {
        const { query } = context.input;
        const needle = query?.toLowerCase();
        const matches = request.tools.filter(tool => !needle || tool.name.toLowerCase().includes(needle))
          .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
        const childRequest = { ...request, metadata: { ...request.metadata, agentRole: 'child', parentSessionId: request.sessionId,
          localServiceScope: localServiceScope(request), disabledTools } };
        const summaries = matches.map(tool => {
          const registration = registry.resolve(tool.name);
          const denial = !registration ? { message: 'Tool is no longer registered.' } :
            !presetAllows(childRequest, registration) ? { message: 'Unavailable to an ordinary child in this conversation.' } :
            childAgentToolDenial(childRequest, registration);
          return { name: tool.name, child_available: !denial, ...(denial ? { restriction: briefText(denial.message) } : {}) };
        });
        const { items, ...page } = catalogPage(summaries, { ...context.input, query: undefined });
        return { tools: items, ...page };
      }

      const [models, hooks] = await Promise.all([options.models?.list(context.signal) ?? [], options.loadHooks?.() ?? []]);
      const { permissionRouting, permissionCeiling } = resolveSubagentPermissions(request, configured);
      const modelPolicy = policy?.model && typeof policy.model === 'object' ? policy.model as Record<string, unknown> : {};
      // The settings schema already belongs to subagent's input definition.
      // Return only configured choices and omit unavailable optional defaults.
      return JSON.parse(JSON.stringify({
        models: models.map(({ id, model, maxContextTokens, maxOutputTokens, reasoningEffort }) => ({ id, model, maxContextTokens, maxOutputTokens, reasoningEffort })),
        defaults: {
          model: modelPolicy.mode === 'fixed' ? { mode: 'fixed', id: modelPolicy.modelId, model: modelPolicy.model } : { mode: 'inherit' }, parent_model: request.model,
          reasoning_effort: modelPolicy.mode === 'fixed' ? modelPolicy.reasoningEffort : request.reasoningEffort, max_output_tokens: modelPolicy.maxOutputTokens ?? request.maxOutputTokens,
          max_context_tokens: modelPolicy.maxContextTokens ?? request.metadata.contextWindowTokens, temperature: request.temperature, top_p: request.topP,
          permission_routing: permissionRouting,
          permission_ceiling: approvalMode(permissionCeiling),
          disabled_tools: disabledTools, allowed_skills: request.metadata.allowedSkills, disabled_skills: request.metadata.disabledSkills ?? [],
        },
        hooks: hooks.filter(hook => hook.trusted === true).map(({ id, event, matcher }) => ({ id, event, matcher })),
        skill_discovery: 'Use search_plugins for installed Skills, within defaults.allowed_skills when present.',
      }));
    },
  });
}

function dispatchChoice(arguments_: Record<string, string>) {
  return { tool: 'subagent', arguments: arguments_, required: ['prompt'] };
}
