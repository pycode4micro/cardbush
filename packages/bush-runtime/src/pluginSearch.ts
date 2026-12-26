import { catalogActivity } from './toolActivity.js';
import { createHash } from 'node:crypto';
import { searchLimitParameter, searchResultLimitSchema, type McpDiscoveryIssue, type ModelMessage, type ModelRequest } from '@cardbush/bush-protocol';
import { z } from 'zod';
import { catalogPage, catalogPageProperties, catalogRevision, decodeCatalogQuery, discoveryDescription } from './catalogPage.js';
import { pairedToolReceipts, TOOL_SCHEMA_PROTOCOL } from './toolSchemaReceipts.js';
import { MCP_SEARCH_CURSOR_LIMIT, MCP_SEARCH_QUERY_LIMIT } from './mcpToolSearch.js';
import { rankPluginText } from './pluginTextSearch.js';
import { resolveSearchResultLimit, type SearchResultLimitProvider } from './searchResultLimit.js';
import type { ToolAdmissionContext, ToolRegistry } from './toolRegistry.js';
import { fitToolResultPage } from './toolResultBudget.js';
import { presetOptions } from './registeredAgentPresets.js';
import type { AgentThreadService } from './agentThreadService.js';
import { pluginCommandDeniesTool } from './pluginCommandTools.js';

const modeSchema = z.enum(['mcp', 'skill', 'plugins', 'all']);
const querySchema = z.string().trim().min(1).max(MCP_SEARCH_QUERY_LIMIT);
const serverSchema = z.string().trim().min(1).max(512);
const args = z.object({ query: querySchema.optional(), mode: modeSchema.optional(),
  include_schema: z.boolean().optional().describe('Include complete schemas for callable MCP matches where space permits. Use limit to narrow results.'),
  server: serverSchema.optional(), limit: searchResultLimitSchema.optional(),
  cursor: z.string().min(1).max(MCP_SEARCH_CURSOR_LIMIT).optional() }).strict();
const cursorSchema = z.object({ query: querySchema, mode: modeSchema, include_schema: z.boolean().optional(), server: serverSchema.optional(),
  offset: z.number().int().nonnegative(), fingerprint: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
type Page = z.infer<typeof cursorSchema>;
const prefix = 'plugin-search:1:';
function continuation(page: Page) { return prefix + Buffer.from(JSON.stringify(page)).toString('base64url'); }
function decode(input: unknown) {
  const { query, mode, server, limit, cursor, include_schema } = args.parse(input);
  if (cursor) {
    if (!cursor.startsWith(prefix)) throw new Error('Invalid plugin search cursor.');
    const page = cursorSchema.parse(JSON.parse(Buffer.from(cursor.slice(prefix.length), 'base64url').toString('utf8')));
    if (!page.offset || (page.server && page.mode !== 'mcp')) throw new Error('Invalid plugin search cursor.');
    if ((query !== undefined && query !== page.query) || (mode !== undefined && mode !== page.mode) ||
        (include_schema !== undefined && include_schema !== !!page.include_schema) || (server !== undefined && server !== page.server)) throw new Error('Continue with cursor only; optionally change limit.');
    return { query: page.query, mode: page.mode, server: page.server, include_schema: page.include_schema, limit, page };
  }
  if (!query) throw new Error('Start a search with query. Use * to browse.');
  if (server && mode && mode !== 'mcp') throw new Error('A server filter requires mode=mcp.');
  return { query, mode: mode ?? (server ? 'mcp' : 'all'), server, include_schema, limit, page: undefined };
}

type BaseCard = { name: string; description: string; descriptionTruncated?: boolean };
type SkillCard = BaseCard & { kind: 'skill'; mainResource: string; environment: 'local'; invocation?: string };
type McpCard = BaseCard & { kind: 'mcp'; server: string; tool: string; loaded: boolean; assistant_access?: 'catalog_only' };
type EventCard = BaseCard & { kind: 'mcp_event'; server: string; service_id: string; status: string;
  connected: true; subscription_status: string; requires_tool_access: false;
  subscription: { tool: 'assistant_event'; action: 'subscribe' }; inputSchema?: Record<string, unknown>; inputSchemaTruncated?: true };
export type PluginPackage = BaseCard & { displayName: string; source: 'bundled' | 'user'; keywords?: string;
  version: string; installed: boolean; enabled: boolean };
type PackageCard = Omit<PluginPackage, 'keywords'> & { kind: 'plugin' };
type Card = SkillCard | McpCard | EventCard | PackageCard;
type Ranked<T> = { score: number; card: T };
export type PluginPackageSource = () => Promise<{ packages: PluginPackage[] }>;
type Server = { server: string; description: string };
export interface PluginSearchSources {
  events?: AgentThreadService['discoverEvents'];
  skills?: (context: Pick<ToolAdmissionContext, 'turn'>, query: string) => Promise<Ranked<SkillCard>[]>;
  mcp?: (request: ModelRequest, query: string, server?: string, signal?: AbortSignal) => Promise<{ matches: Ranked<McpCard>[]; standby: Server[]; unavailable?: McpDiscoveryIssue[]; catalogScope?: 'current_turn' }>;
  packages?: PluginPackageSource;
  loadSearchResultLimit?: SearchResultLimitProvider;
}

const sourcesByRegistry = new WeakMap<ToolRegistry, PluginSearchSources>();

function registerInstalledPluginInventory(registry: ToolRegistry, packages: PluginPackageSource) {
  if (registry.resolve('list_installed_plugins')) return;
  registry.register({
    definition: { name: 'list_installed_plugins', description: 'Local package inventory only: plugin IDs, versions and enabled state, including disabled plugins. No private dependency or live MCP checks. Filter with query or omit it to browse. Use next_offset to continue.',
      inputSchema: { type: 'object', properties: catalogPageProperties, additionalProperties: false } },
    manifest: { effect_kind: 'observation', operation: 'plugins.inventory', risk: 'low', owner: 'runtime', dispatch_scope: 'session', mutating: false },
    parallelSafe: true,
    decodeInput: value => decodeCatalogQuery(z.record(z.string(), z.unknown()).parse(value)),
    execute: async ({ input, signal }) => {
      const inventory = await packages();
      signal?.throwIfAborted();
      const rank = rankPluginText(input.query ?? '*');
      const items = inventory.packages.filter(plugin => plugin.installed).map(plugin => ({ plugin,
        score: rank(plugin.name, [plugin.displayName, plugin.description, plugin.keywords].filter(Boolean).join(' ')),
      })).filter(item => item.score > 0).sort((a, b) => b.score - a.score || a.plugin.name.localeCompare(b.plugin.name))
        .map(({ plugin }) => ({ plugin_id: plugin.name, version: plugin.version, enabled: plugin.enabled, source: plugin.source, display_name: plugin.displayName }));
      return catalogPage(items, input);
    },
  });
}
export function mcpSearchStatus(scope: 'current_turn' | undefined, server: string | undefined, hasMatches: boolean, unavailable?: McpDiscoveryIssue[]) {
  if (server && unavailable?.some(issue => issue.server === server)) return { mcp_status: 'server_unavailable' as const };
  if (scope) return { mcp_scope: scope, ...(!hasMatches && { mcp_status: 'no_match_in_scope' as const, can_expand_scope: false }) };
  return {};
}

export type PluginSearchSchemas = { sessionId: string; entries: Map<string, { definition: object; hostCapabilities?: object }> };
type Result = { query: string; mode: Page['mode']; total: number; matches: Card[]; available_servers?: Server[];
  builtin_agents?: ReturnType<typeof presetOptions>;
  unavailable_modes?: string[]; unavailable_servers?: McpDiscoveryIssue[]; mcp_scope?: 'current_turn'; _page: Page };
function present({ _page, ...result }: Result, count: number) {
  const next = _page.offset + count, more = next < result.total;
  return { ...result, ...(_page.server ? { server: _page.server } : {}), matches: result.matches.slice(0, count), more,
    ...(more ? { next_cursor: continuation({ ..._page, offset: next }) } : {}) };
}
function scopeAllows(request: ModelRequest, mode: 'skill' | 'mcp' | 'plugins') {
  const meta = request.metadata;
  if (meta.toolExecutionPolicy === 'none' || (meta.toolExecutionPolicy === 'web_restricted' && mode !== 'skill')) return false;
  if (Array.isArray(meta.pluginSearchModes) && !meta.pluginSearchModes.includes(mode)) return false;
  const old = mode === 'skill' ? 'search_skills' : mode === 'mcp' ? 'mcp_search' : undefined;
  return !(old && [meta.disabledTools, meta.pluginCommandDisallowedTools].some(list => Array.isArray(list) &&
    (list.includes(old) || (mode === 'skill' && list.includes('Skill')))));
}

const directoryFields = ['available_servers', 'builtin_agents'] as const;
type DirectoryField = typeof directoryFields[number];
type DirectoryMap<T> = Partial<Record<DirectoryField, T>>;
type DirectoryReceipt = Pick<Result, DirectoryField | 'mode' | 'matches' | 'mcp_scope' | 'unavailable_modes'> & {
  server?: string; directory_revisions?: DirectoryMap<string>; unchanged_from?: DirectoryMap<string>;
};
const searchTools = new Set(['search_plugins']);

function visibleDirectory(history: ModelMessage[]) {
  const delivered = new Map<string, DirectoryReceipt>();
  const previous: DirectoryMap<string> = {};
  for (const { message } of pairedToolReceipts(history, searchTools)) {
    let page: DirectoryReceipt;
    try { page = JSON.parse(message.content); } catch { continue; }
    if (!Array.isArray(page?.matches) || page.server || !['all', 'mcp'].includes(page.mode) ||
        (Array.isArray(page.unavailable_modes) && page.unavailable_modes.includes('mcp'))) continue;
    delivered.set(message.toolCallId, page);
    // Parallel siblings compare against the same input and may observe different
    // revisions. A reference always names the full result, never a sibling delta.
    for (const field of directoryFields) {
      previous[field] = page.unchanged_from?.[field] ?? message.toolCallId;
    }
  }
  return { delivered, previous };
}

/** Diff only query-independent lists, against complete pages still in the model
 * prefix. Native results, matches, live tool access and cursor versions stay independent. */
export function modelPluginSearchResult(value: unknown, request: ModelRequest, history: ModelMessage[], assistantCanInvoke?: (name: string) => boolean) {
  let result = value as Result;
  if (assistantCanInvoke && result?._page) result = { ...result, matches: result.matches.map(card =>
    card.kind === 'mcp' && !assistantCanInvoke(card.name) ? { ...card, assistant_access: 'catalog_only' } : card) };
  if (!result?._page || result._page.server || !['mcp', 'all'].includes(result.mode) ||
      !scopeAllows(request, 'mcp') || result.unavailable_modes?.includes('mcp')) return result;
  const scope = result.mcp_scope === 'current_turn' ? request.turnId : null;
  const revision = (field: DirectoryField, entries: unknown[]) => catalogRevision([request.sessionId, scope, field, entries]);
  const { delivered, previous } = visibleDirectory(history);
  const projected = { ...result }, revisions: DirectoryMap<string> = {}, references: DirectoryMap<string> = {};
  for (const field of directoryFields) {
    const entries = result[field], id = previous[field], prior = id ? delivered.get(id) : undefined, retained = prior?.[field];
    if (!entries?.length) {
      if (Array.isArray(retained) && retained.length) projected[field] = [];
      continue;
    }
    const version = revision(field, entries);
    if (id && prior?.mcp_scope === result.mcp_scope && prior?.directory_revisions?.[field] === version &&
        Array.isArray(retained) && revision(field, retained) === version &&
        JSON.stringify({ unchanged_from: id }).length < JSON.stringify(entries).length) {
      delete projected[field];
      references[field] = id;
    } else revisions[field] = version;
  }
  return { ...projected, ...(Object.keys(revisions).length ? { directory_revisions: revisions } : {}),
    ...(Object.keys(references).length ? { unchanged_from: references } : {}) };
}

/** Each host supplies only its own catalogs; never route a search to another host. */
export function configurePluginSearch(registry: ToolRegistry, options: PluginSearchSources) {
  const existing = sourcesByRegistry.get(registry);
  const sources = existing ?? {};
  for (const [key, value] of Object.entries(options)) if (value !== undefined) Object.assign(sources, { [key]: value });
  if (sources.packages) registerInstalledPluginInventory(registry, () => sources.packages!());
  if (existing) return;
  sourcesByRegistry.set(registry, sources);
  registry.register({
    directInvocation: true, parallelSafe: true,
    definition: { name: 'search_plugins',
      description: "Discover capabilities on this Runtime host. mode=mcp includes tools and local Assistant event sources. Local desktop conversations can also subscribe to MCP Events within their own scope. mcp_event identifies a subscription source with a service_id and filter schema. include_schema=true can load MCP definitions with the search. Use call_tool after reading inputSchema. For unloaded tools use get_tool_schema. catalog_only entries are not callable. Event read permissions are listed separately in assistant_event service results. Pass an available_servers ID as server to load that MCP catalog. mode=skill finds guidance; read mainResource and relevant references on this Runtime host (environment=local in an SSH workspace), or use the returned invocation ID with run_skill. mode=plugins lists bundled and user-installed packages, including disabled ones; it is not a marketplace search. A clear installed match provides its version and enabled state. Answer from that entry without repeating the search unless a relevant fact is missing. mode=all searches across available types. Use * to browse and pass next_cursor as cursor alone. A match does not grant execution permission.",
      inputSchema: { ...z.toJSONSchema(args), properties: { ...z.toJSONSchema(args).properties, limit: { ...searchLimitParameter } } } },
    manifest: { effect_kind: 'observation', operation: 'plugins.search', risk: 'low', owner: 'runtime', dispatch_scope: 'parent_session', mutating: false },
    decodeInput: decode,
    activity: catalogActivity,
    projectModelPage: (value, budget) => {
      const { directory_revisions, _schemas, ...result } = value as Result & DirectoryReceipt & { _schemas?: PluginSearchSchemas };
      const matches = result.matches.map(card => {
        if (card.kind !== 'mcp') return card;
        const { server, tool, ...summary } = card;
        return summary;
      });
      return fitToolResultPage(matches.length, budget, count => {
        const page = { ...present(result, count), matches: matches.slice(0, count) };
        // Keep the regular page and cursor. Add only complete definitions which
        // fit the actual delivery budget. A summary never marks a tool loaded.
        if (_schemas) {
          for (const [i, match] of page.matches.entries()) {
            if (match.kind !== 'mcp') continue;
            const schema = _schemas.entries.get(match.name);
            if (!schema) continue;
            const expanded = { ...page, protocol: TOOL_SCHEMA_PROTOCOL, sessionId: _schemas.sessionId, action: 'load',
              ...(schema.hostCapabilities && { hostCapabilities: schema.hostCapabilities }) };
            page.matches[i] = { ...match, descriptionTruncated: undefined, ...schema.definition, loaded: true };
            if (JSON.stringify(expanded).length <= budget) Object.assign(page, expanded);
            else page.matches[i] = match;
          }
        }
        // Optional version stamps never displace a match or require another page.
        if (directory_revisions) {
          const stamped = JSON.stringify({ ...page, directory_revisions });
          if (stamped.length <= budget) return stamped;
        }
        return JSON.stringify(page);
      });
    },
    execute: async context => {
      if (!context.turn) throw new Error('Plugin discovery requires a task.');
      const { request } = context.turn, { query, mode, page, server, include_schema } = context.input;
      const limit = await resolveSearchResultLimit(context.input.limit, sources.loadSearchResultLimit);
      const selected = (kind: 'mcp' | 'skill' | 'plugins') => (mode === 'all' || mode === kind) && scopeAllows(request, kind);
      const ranked: Ranked<Card>[] = [], unavailable: string[] = [];
      let standby: Server[] = [];
      let unavailableServers: McpDiscoveryIssue[] | undefined;
      let mcpScope: Result['mcp_scope'];
      const jobs: { mode: string; run: () => Promise<void> }[] = [];
      if (selected('skill') && sources.skills) jobs.push({ mode: 'skill', run: async () => {
        ranked.push(...await sources.skills!(context, query));
      } });
      if (selected('plugins') && sources.packages) jobs.push({ mode: 'plugins', run: async () => {
        const inventory = await sources.packages!();
        const rank = rankPluginText(query);
        for (const { keywords, ...plugin } of inventory.packages) {
          const score = rank(plugin.name, [plugin.displayName, plugin.description, keywords].filter(Boolean).join(' '));
          if (score > 0) ranked.push({ score, card: { ...plugin, kind: 'plugin', description: discoveryDescription(plugin.description) } });
        }
      } });
      if (selected('mcp') && sources.mcp) jobs.push({ mode: 'mcp', run: async () => {
        const result = await sources.mcp!(request, query, server, context.signal);
        standby = result.standby;
        unavailableServers = result.unavailable;
        mcpScope = result.catalogScope;
        ranked.push(...result.matches);
        // Standby servers may have just connected. Read the same live sources as assistant_event.
        if (sources.events && request.tools.some(t => t.name === 'assistant_event') &&
            registry.resolve('assistant_event')?.modelAvailable?.(request) !== false &&
            !pluginCommandDeniesTool(request, 'assistant_event') &&
            !(Array.isArray(request.metadata.disabledTools) && request.metadata.disabledTools.includes('assistant_event'))) {
          const rank = rankPluginText(query);
          for (const source of sources.events(request)) {
            if ((server && server !== source.server) || unavailableServers?.some(item => item.server === source.server)) continue;
            const filters = JSON.stringify(source.inputSchema);
            const score = rank(source.name, [source.server, source.id, source.description, 'MCP events subscription', filters].join(' '));
            if (!score) continue;
            ranked.push({ score, card: { kind: 'mcp_event', name: source.name, server: source.server, service_id: source.id,
              status: source.status, connected: true, subscription_status: source.subscription_status,
              requires_tool_access: false, description: discoveryDescription(source.description),
              subscription: { tool: 'assistant_event', action: 'subscribe' },
              ...(filters.length <= 1200 ? { inputSchema: source.inputSchema } : { inputSchemaTruncated: true }) } });
          }
        }
      } });
      const outcomes = await Promise.allSettled(jobs.map(job => job.run()));
      context.signal?.throwIfAborted();
      outcomes.forEach((outcome, i) => {
        if (outcome.status === 'rejected') {
          if (mode !== 'all') throw outcome.reason;
          unavailable.push(jobs[i]!.mode);
        }
      });
      ranked.sort((a, b) => b.score - a.score || a.card.name.localeCompare(b.card.name) ||
        a.card.kind.localeCompare(b.card.kind) || (a.card.kind === 'plugin' && b.card.kind === 'plugin' ? a.card.source.localeCompare(b.card.source) : 0));
      // Loading a schema between pages does not change catalog membership or ranking.
      const fingerprint = createHash('sha256').update(JSON.stringify([request.sessionId, mode, query, server,
        unavailable, ranked.map(({ card }) => card.kind === 'mcp' ? { ...card, loaded: undefined } : card)])).digest('hex');
      if (page && (page.fingerprint !== fingerprint || page.offset >= ranked.length)) throw Object.assign(
        new Error('Plugin search results changed or belong to another conversation. Restart with query.'), { code: 'plugin_search_cursor_stale' });
      const offset = page?.offset ?? 0;
      const builtins = selected('mcp') ? presetOptions(request).filter(agent => agent.server && (!server || agent.server === server)) : [];
      const result: Result = { query, mode, matches: ranked.slice(offset, offset + limit).map(({ card }) => card), total: ranked.length,
        ...(builtins.length ? { builtin_agents: builtins } : {}),
        ...(standby.length && !server ? { available_servers: standby } : {}), ...(unavailable.length ? { unavailable_modes: unavailable } : {}),
        ...(unavailableServers?.length ? { unavailable_servers: unavailableServers } : {}),
        ...mcpSearchStatus(mcpScope, server, ranked.some(({ card }) => card.kind === 'mcp' || card.kind === 'mcp_event'), unavailableServers),
        _page: { query, mode, ...(include_schema && { include_schema }), ...(server ? { server } : {}), offset, fingerprint } };
      return { ...present(result, result.matches.length), _page: result._page };
    },
  });
}
