import { PluginInstallTrace } from './pluginInstallTrace.js';
import { isAbsolute } from 'node:path';
import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { PluginMarketplaceService } from './pluginMarketplaces.js';
import type { ElectronProductHostController } from './productHostController.mjs';
import type { LocalPluginCandidate } from './localPluginInstall.js';

export type ProductPluginToolHost = Pick<ElectronProductHostController,
  'pluginInstallation' | 'pluginInstallOptions' | 'withLocalPlugin' | 'uninstallPluginForTool' | 'verifyPluginInstallation'>;

const pluginId = z.string().max(160).regex(/^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/);
const sourceId = z.string().trim().min(1).max(160);
const installSource = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('marketplace'), source_id: sourceId }),
  z.strictObject({
    kind: z.literal('local'),
    path: z.string().max(4096).refine(isAbsolute, 'Use an absolute folder or ZIP path on this CardBush host.')
      .describe('Absolute plugin directory or ZIP path on this host.'),
  }),
]);
const packageInput = z.strictObject({
  source: installSource,
  plugin_id: pluginId.optional().describe('Required for marketplaces. Optional identity check for local packages.'),
});
type PackageInput = z.infer<typeof packageInput>;
type Candidate = { id: string } & ({ kind: 'local'; package: LocalPluginCandidate } | { kind: 'marketplace'; sourceId: string });

async function withCandidate<T>(host: ProductPluginToolHost, input: PackageInput, signal: AbortSignal,
  use: (candidate: Candidate, host: ProductPluginToolHost) => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  if (input.source.kind === 'marketplace') {
    if (!input.plugin_id) throw new Error('Marketplace sources require plugin_id.');
    return use({ kind: 'marketplace', id: input.plugin_id, sourceId: input.source.source_id }, host);
  }
  return host.withLocalPlugin(input.source.path, async candidate => {
    signal.throwIfAborted();
    const id = pluginId.parse(candidate.id);
    if (input.plugin_id !== undefined && input.plugin_id !== id) throw new Error('The candidate plugin manifest does not match plugin_id.');
    return use({ kind: 'local', id, package: candidate }, host);
  });
}

export function registerProductPluginTools(server: McpServer, getHost: () => ProductPluginToolHost, getMarket: () => PluginMarketplaceService) {
  const result = async (work: () => Promise<unknown>) => {
    try { return { content: [{ type: 'text' as const, text: JSON.stringify(await work()) }] }; }
    catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      return { isError: true, content: [{ type: 'text' as const, text }] };
    }
  };
  const installResult = async (signal: AbortSignal, work: (trace: PluginInstallTrace) => Promise<{
    status: string; verification?: string; mcp?: { status: string; error_code?: string }[];
  }>) => {
    const trace = new PluginInstallTrace();
    try {
      const receipt = await work(trace);
      const timeout = receipt.mcp?.some(item => item.error_code === 'verification_timeout');
      const unverified = receipt.verification === 'unverified' || receipt.mcp?.some(
        item => !['ready', 'disabled', 'configuration_required'].includes(item.status));
      const outcome = receipt.status === 'already_installed' ? 'retained' : receipt.status === 'installation_changed'
        ? 'failed' : unverified ? 'unverified' : 'completed';
      return { content: [{ type: 'text' as const, text: JSON.stringify(receipt) }],
        _meta: trace.finish(signal.aborted ? 'cancelled' : outcome,
          signal.aborted ? 'caller' : timeout ? 'verification_deadline' : undefined) };
    } catch (error) {
      const detail = (error as { detail?: { stage?: string; phase?: string; code?: string } })?.detail;
      const dependency = detail?.stage === 'dependencies' && detail.code ? detail : undefined;
      const text = dependency ? JSON.stringify(dependency) : error instanceof Error ? error.message : String(error);
      const deadline = dependency?.code === 'dependency_prepare_timeout' || dependency?.code === 'dependency_install_timeout';
      return { isError: true, content: [{ type: 'text' as const, text }],
        ...(dependency && { structuredContent: { error: { code: dependency.code, stage: dependency.stage, phase: dependency.phase } } }),
        _meta: trace.finish(signal.aborted ? 'cancelled' : 'failed', signal.aborted ? 'caller' : deadline ? 'process_deadline' : undefined) };
    }
  };
  const inspect = async (candidate: Candidate) => {
    if (candidate.kind === 'local') return { candidate_version: candidate.package.version };
    const market = getMarket();
    const preview = await market.preview(candidate.sourceId, candidate.id, 'exclusive');
    try { return { candidate_version: preview.version, issues: preview.issues }; }
    finally { await market.discardPreview(preview.token); }
  };

  server.registerTool('list_plugin_marketplaces', {
    description: 'Find plugins available for installation from configured CardBush marketplaces. Omit source_id to list sources, then supply one source_id and optionally a query or offset for its entries. Use the returned exact plugin_id and source_id with install_plugin. list_installed_plugins reports the local installed catalog.',
    inputSchema: z.strictObject({
      source_id: sourceId.optional(),
      query: z.string().trim().max(200).optional(),
      offset: z.number().int().min(0).max(5000).optional(),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, async (input, context) => result(async () => {
    const market = getMarket();
    if (!input.source_id) {
      return { sources: (await market.sources()).map(source => ({
        source_id: source.id, kind: source.kind, location: source.location, bundled: source.builtin === true,
      })) };
    }
    const catalog = await market.catalog(input.source_id);
    context.mcpReq.signal.throwIfAborted();
    const query = input.query?.toLowerCase() ?? '';
    const offset = input.offset ?? 0;
    const entries = catalog.entries.filter(entry => `${entry.name} ${entry.description}`.toLowerCase().includes(query));
    const page = entries.slice(offset, offset + 25).map(entry => ({
      plugin_id: entry.name, description: entry.description.slice(0, 400), available: entry.available, reason: entry.unavailableReason,
    }));
    return { source_id: catalog.source.id, name: catalog.displayName, cached: catalog.cached ?? false,
      entries: page, total: entries.length, ...(offset + page.length < entries.length ? { next_offset: offset + page.length } : {}) };
  }));

  server.registerTool('inspect_plugin', {
    description: 'Compare one CardBush plugin with a specific candidate before a requested update. Supply a configured marketplace or absolute candidate package folder or ZIP. list_installed_plugins reports the currently installed version and state.',
    inputSchema: packageInput,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, async (input, context) => result(() => withCandidate(getHost(), input, context.mcpReq.signal, async (candidate, host) => {
    const installed = await host.pluginInstallation(candidate.id);
    return { plugin_id: candidate.id, installed_version: installed?.version ?? null, ...await inspect(candidate) };
  })));

  server.registerTool('install_plugin', {
    description: 'Install a requested plugin from a local folder or ZIP (path alone identifies it) or a marketplace. Copies source with isolated dependencies. Returns install state, runtime, dependencies and MCP tool discovery. Imports, external resources and business operations remain unverified. Existing versions are retained unless update is specified.',
    inputSchema: packageInput.extend({
      mirrors: z.strictObject({ python: z.string().max(2048).optional(), node: z.string().max(2048).optional() })
        .describe('Trusted PyPI simple index or npm registry for this install only. Use HTTPS or loopback HTTP, without credentials. Omit for host defaults.').optional(),
      update: z.strictObject({ installed_version: z.string().min(1).max(160), candidate_version: z.string().min(1).max(160) })
        .describe('For an explicit update, both versions from inspect_plugin.').optional() }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  }, async (input, context) => installResult(context.mcpReq.signal, trace =>
    withCandidate(getHost(), input, context.mcpReq.signal, async (candidate, host) => {
      const signal = context.mcpReq.signal;
      const existing = await host.pluginInstallation(candidate.id);
      const update = input.update && { installedVersion: input.update.installed_version, candidateVersion: input.update.candidate_version };
      const retained = async (installation: NonNullable<typeof existing>) => ({ status: 'already_installed', ...installation,
        installed_version: installation.version, ...await inspect(candidate) });
      if (update && existing?.version !== update.installedVersion) throw new Error('The installed package changed. Inspect it again.');
      if (existing && (!update || update.installedVersion === update.candidateVersion)) return retained(existing);
      const options = { ...host.pluginInstallOptions(candidate.id, signal, update), mirrors: input.mirrors, trace };
      trace.enter('acquisition');
      let warnings, publication;
      try {
        if (candidate.kind === 'local') {
          publication = await candidate.package.install(options);
        } else {
          const market = getMarket();
          signal.throwIfAborted();
          const preview = await market.preview(candidate.sourceId, candidate.id, 'exclusive');
          try {
            if (preview.issues.length) throw new Error(`Plugin is not compatible with CardBush: ${preview.issues.map(issue => issue.detail || issue.code).join('; ')}`);
            if (update && preview.version !== update.candidateVersion) throw new Error('The candidate package changed. Inspect it again.');
            publication = await market.install(preview.token, options);
            warnings = publication.warnings;
          } finally { await market.discardPreview(preview.token); }
        }
      } catch (error) {
        if ((error as { code?: unknown }).code !== 'plugin_already_installed') throw error;
        const installed = await host.pluginInstallation(candidate.id);
        if (!installed) throw error;
        return retained(installed);
      }
      trace.enter('verification');
      const saved = await host.verifyPluginInstallation(candidate.id, signal, publication);
      return { status: !saved.installed ? 'installation_changed' : update ? 'updated' : 'installed', ...saved, warnings };
    })));

  server.registerTool('uninstall_plugin', {
    description: 'Uninstall exactly one user-installed CardBush plugin on this host using its exact installed plugin_id. Stops its services and removes the package, plugin-specific data and credentials through the product lifecycle. Bundled plugins are protected. If removal_pending is returned, the package still exists; retry after the blocking work has settled. Shared accounts and unrelated MCP services are preserved.',
    inputSchema: z.strictObject({ plugin_id: pluginId }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  }, async ({ plugin_id }, context) => result(() => getHost().uninstallPluginForTool(plugin_id, context.mcpReq.signal)));
}
