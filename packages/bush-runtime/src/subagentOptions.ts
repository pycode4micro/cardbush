import { approvalMode, DEFAULT_CHILD_AGENT_DISABLED_TOOLS, type SubagentInteractionCapabilities } from '@cardbush/bush-protocol';
import { resolveSubagentPermissions, type SubagentPermissionPolicy } from './childTurn.js';
import { childAgentToolDenial } from './childAgentPolicy.js';
import type { SubagentModelCatalog } from './cleanAgentSettings.js';
import { agentCollections, discoverAgents, type AgentSources } from './agentCatalog.js';
import { localServiceScope } from './hostAgentContext.js';
import { presetAllows } from './registeredAgentPresets.js';
import type { ToolRegistry } from './toolRegistry.js';
import { briefText, catalogPage, catalogPageProperties, decodeCatalogQuery, projectCatalogPage, type CatalogQuery } from './catalogPage.js';

interface OptionsInput extends CatalogQuery {
  section: 'agents' | 'settings' | 'tools';
  agentId?: string;
  agentType?: string;
}

interface OptionsSources extends AgentSources {
  localInteractions?: SubagentInteractionCapabilities;
  models?: SubagentModelCatalog;
  permissionPolicy?: SubagentPermissionPolicy;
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
    projectModelPage: (value, budget) => projectCatalogPage(value, budget, [...agentCollections, 'tools']),
    decodeInput: decodeOptions,
    execute: async context => {
      if (!context.turn) throw new Error('Subagent options require the current Turn context.');
      const request = context.turn.request;
      if (context.input.section === 'agents' || request.metadata.toolExecutionPolicy === 'web_restricted') {
        return discoverAgents(options, request, context.input, context.signal);
      }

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
