import { McpServer } from '@modelcontextprotocol/server';
import { startDesktopMcpServer } from './desktopMcpServer.mjs';
import { mcpServerSnapshotSchema, mcpOAuthFromConfig, pluginProxySchema } from '@cardbush/bush-protocol';
import { z } from 'zod';
import { appearancePatch, type AppearanceRequest } from './appearanceTools.js';
import { configurePluginConnectionSchema, pluginConnectionIdentitySchema, type ConfigurePluginConnectionInput, type PluginConnectionIdentity } from './pluginConnectionManagement.mjs';
import { mcpManagementView } from './productMcpManagementView.mjs';
import { registerHomeComponentTools, type HomeToolHost, type HomePreview } from './homeComponentTools.mjs';
import { registerProductPluginTools, type ProductPluginToolHost } from './productPluginTools.mjs';
import type { PluginMarketplaceService } from './pluginMarketplaces.js';
import { createHash } from 'node:crypto';
import type { PluginRuntime } from '@cardbush/platform';
import { runtimeSelectorPattern } from './pluginRuntimeCatalog.mjs';

export const PRODUCT_MCP_MANAGEMENT_ID = 'cardbush_management';
const reservedIds = new Set([PRODUCT_MCP_MANAGEMENT_ID, 'cardbush_apps', 'browser_use', 'chrome_devtools']);
const serverId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/);
const observationSchema = {
  serverId: z.string().min(1).max(512).optional().describe('Filter one exact service id from a previous listing, including disabled or unavailable services.'),
  detail: z.boolean().optional().describe('Default false: compact status and tool counts. Use true, preferably with serverId, for full tool names and connection details.'),
};
const stringChanges = z.record(z.string(), z.string().nullable());
export const mcpServerPatchSchema = z.object({
  id: serverId,
  name: z.string().optional(),
  description: z.string().optional(),
  enabled: z.boolean().optional(),
  proxy: pluginProxySchema.nullable().optional(),
  transport: z.enum(['stdio', 'http', 'streamable_http', 'sse']).optional(),
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
  cwd: z.string().optional(),
  env: stringChanges.optional(),
  url: z.string().optional(),
  headers: stringChanges.optional(),
  oauth: z.record(z.string(), z.unknown()).optional(),
  scopes: z.array(z.string()).optional(),
  oauth_resource: z.string().url().optional(),
  auth: z.enum(['oauth', 'none']).optional(),
}).strict();
export type McpServerPatch = z.infer<typeof mcpServerPatchSchema>;

export interface ProductMcpManagementHost {
  listMcpServers(): Promise<unknown>;
  reconnectMcpServer(id: string, signal?: AbortSignal): Promise<unknown>;
  configureMcpServer(input: McpServerPatch, signal?: AbortSignal): Promise<unknown>;
  removeMcpServer(id: string, signal?: AbortSignal): Promise<unknown>;
  listPluginConnections(pluginId?: string): Promise<unknown>;
  configurePluginConnection(input: ConfigurePluginConnectionInput, signal?: AbortSignal): Promise<unknown>;
  requestPluginCredentials(input: PluginConnectionIdentity, signal: AbortSignal): Promise<unknown>;
}

export function assertReconnectableMcpServerId(id: string): void {
  serverId.parse(id);
  if (reservedIds.has(id)) throw new Error('Built-in CardBush services cannot be reconnected through this management Tool.');
}

export function assertUserMcpServerId(id: string): void {
  serverId.parse(id);
  if (reservedIds.has(id) || id.startsWith('plugin_')) {
    throw new Error(`${id} belongs to a CardBush integration or plugin; manage it through its owner.`);
  }
}

export function mergeMcpServer(current: Record<string, unknown> | undefined, input: unknown) {
  const patch = mcpServerPatchSchema.parse(input);
  assertUserMcpServerId(patch.id);
  const server: Record<string, unknown> = {
    name: patch.id, description: '', enabled: true, ...current, ...patch,
  };
  if (patch.proxy === null) delete server.proxy;
  for (const key of ['env', 'headers'] as const) {
    if (!patch[key]) continue;
    const values = { ...asRecord(current?.[key]) };
    for (const [name, value] of Object.entries(patch[key])) {
      if (value === null) delete values[name];
      else values[name] = value;
    }
    server[key] = values;
  }
  mcpServerSnapshotSchema.parse({
    id: server.id,
    transport: server.transport === 'stdio' ? {
      kind: 'stdio', command: server.command, args: server.args ?? [],
      ...(server.cwd ? { cwd: server.cwd } : {}), env: server.env ?? {},
    } : {
      kind: server.transport === 'http' ? 'streamable_http' : server.transport,
      url: server.url, headers: server.headers ?? {},
      oauth: mcpOAuthFromConfig({ scopes: server.scopes, oauth_resource: server.oauth_resource }, server.oauth), auth: server.auth,
    },
  });
  return server;
}

/** Management observations expose configuration identity, never stored credentials. */
export function publicMcpServer(server: Record<string, unknown>) {
  return {
    id: server.id,
    name: server.name ?? server.id,
    description: server.description ?? '',
    enabled: server.enabled,
    transport: server.transport,
    environmentKeys: Object.keys(asRecord(server.env)),
    headerNames: Object.keys(asRecord(server.headers)),
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}

type PluginTools = { host: () => ProductPluginToolHost; marketplace: () => PluginMarketplaceService };
type HtmlPreview = (input: { html: string; width: number; height: number }, signal: AbortSignal) => Promise<{ data: string; width: number; height: number }>;
type RuntimeTools = {
  list(): Promise<unknown>;
  ensure(kind: PluginRuntime, version: string | undefined, signal: AbortSignal): Promise<unknown>;
};

export function createProductMcpManagementServer(getHost: () => ProductMcpManagementHost, home?:()=>HomeToolHost, preview?:HomePreview,
  plugins?: PluginTools, htmlPreview?: HtmlPreview, runtimes?: RuntimeTools, appearance?: AppearanceRequest) {
  const server = new McpServer({ name: PRODUCT_MCP_MANAGEMENT_ID, version: '1.0.0' });
  if (home) registerHomeComponentTools(server,home,preview);
  if (plugins) registerProductPluginTools(server, plugins.host, plugins.marketplace);
  if (htmlPreview) server.registerTool('preview_html', {
    description: 'Render a self-contained local HTML draft to a PNG using CardBush’s isolated Chromium preview. Bundle CSS, JavaScript and assets into the HTML first. Supports scripts and Canvas; filesystem paths, external requests, installed profiles and device access are unavailable. Use for a visual checkpoint, including a single deterministic animation frame. The receipt covers capture only.',
    inputSchema: { html: z.string().min(1).max(250_000), width: z.number().int().min(320).max(1920).default(1280),
      height: z.number().int().min(180).max(1080).default(720) },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, async (input, context) => {
    try {
      if (Buffer.byteLength(input.html) > 600_000) throw Error('HTML preview source is too large. Pass a smaller self-contained draft.');
      const { data, width, height } = await htmlPreview(input, context.mcpReq.signal);
      return { content: [{ type: 'text' as const, text: JSON.stringify({ status: 'captured', mode: 'isolated-preview',
        sourceSha256: createHash('sha256').update(input.html).digest('hex'), width, height }) },
        { type: 'image' as const, mimeType: 'image/png', data }] };
    } catch (error) {
      return { isError: true, content: [{ type: 'text' as const, text: error instanceof Error ? error.message : String(error) }] };
    }
  });
  const result = async (operation: () => Promise<unknown>) => {
    try {
      return { content: [{ type: 'text' as const, text: JSON.stringify(await operation()) }] };
    } catch (error) {
      return {
        isError: true,
        content: [{ type: 'text' as const, text: error instanceof Error ? error.message : String(error) }],
      };
    }
  };
  if (appearance) {
    server.registerTool('read_appearance', {
      description: 'Read CardBush desktop appearance, active color profile, installed resource availability and effective window material.',
      inputSchema: z.strictObject({}),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, async (_, context) => result(() => appearance(null, context.mcpReq.signal)));
    server.registerTool('update_appearance', {
      description: 'Apply only user-requested desktop appearance settings and return the resulting preferences and effective material. Omit untouched fields. Does not import files or modify source code.',
      inputSchema: appearancePatch,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, async (patch, context) => result(() => {
      if (!Object.keys(patch).some(key => key !== 'profile') && !Object.keys(patch.profile ?? {}).length) throw new Error('appearance_empty_patch');
      return appearance(patch, context.mcpReq.signal);
    }));
  }
  if (runtimes) {
    server.registerTool('list_managed_runtimes', {
      description: 'List installed CardBush-managed Node.js and Python versions, active versions and local plugin pins. Preserve active and pinned versions. Unknown receipts require inspection. This offline check does not scan system installations or remote workers.',
      inputSchema: z.strictObject({}),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, async () => result(() => runtimes.list()));
    server.registerTool('ensure_managed_runtime', {
      description: 'Provide a verified Node.js or Python interpreter on this desktop when a local task needs one. Reuses a matching installed version or installs from the CardBush runtime catalog with checksum verification. Omit version unless the task specifies a version or series. Existing active versions are preserved and a first runtime becomes active. The receipt includes the absolute executable and readRoot for subsequent commands, plus npm arguments when available. Install project packages separately inside the task workspace using this interpreter.',
      inputSchema: z.strictObject({
        kind: z.enum(['node', 'python']),
        version: z.string().regex(runtimeSelectorPattern).optional().describe('Numeric version or series, for example 24, 3.12, or 3.12.11.'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    }, async ({ kind, version }, context) => result(() => runtimes.ensure(kind, version, context.mcpReq.signal)));
  }
  server.registerTool('list_mcp_servers', {
    description: 'Read configured MCP services and actual connection state, including disabled and unavailable services. Defaults to compact identities, health, errors and tool counts. Filter by serverId; detail=true includes discovered tool names. Missing search results alone do not establish that a service is unconfigured. Configuration and Runtime revisions remain distinct; pending is not ready. Stored credentials are omitted.',
    inputSchema: observationSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async (input) => result(async () => mcpManagementView(await getHost().listMcpServers(), input)));
  server.registerTool('reconnect_mcp_server', {
    description: 'Reconnect one enabled plugin or user MCP service after an external dependency update or a stale tool catalog, without restarting CardBush or changing saved settings. Use the exact id from list_mcp_servers or list_plugin_connections. Plugin package updates normally refresh automatically during the current conversation. Only already dispatched calls on the affected service delay its local process replacement. Pending is not connected; use the returned phase and later status to verify readiness, without repeated reconnects or rapid polling. Verify service health and discovered tools before use. Built-in CardBush services are excluded.',
    inputSchema: { id: serverId },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async ({ id }, context) => result(() => getHost().reconnectMcpServer(id, context.mcpReq.signal)));
  server.registerTool('list_plugin_connections', {
    description: 'Read installed plugin connections with compact identities, selected source, configuration revision, health, errors and tool counts. Filter by pluginId or exact serverId. Use detail=true for connection settings, available sources, authorization URLs and tool names before editing configuration. Available sources indicate host support, not authorization; OpenAI sign-in and service access grants are separate. Credential values are never returned.',
    inputSchema: { pluginId: z.string().optional(), ...observationSchema },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ pluginId, ...input }) => result(async () => mcpManagementView(await getHost().listPluginConnections(pluginId), input)));
  server.registerTool('configure_plugin_connection', {
    description: 'Update one installed plugin MCP connection through its owner, using expectedRevision from list_plugin_connections. Only supplied settings change; OAuth/connection/tool maps merge, and null removes an override. This does not edit the plugin package. OAuth credentials can be entered privately with request_plugin_credentials. Changes hot reload during active conversations; affected in-flight calls finish on their original connection. A saved configuration is not proof of connection or successful authorization. Check the returned phase, service health and discovered tools.',
    inputSchema: configurePluginConnectionSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  }, async (input, context) => result(() => getHost().configurePluginConnection(input, context.mcpReq.signal)));
  server.registerTool('request_plugin_credentials', {
    description: 'Open a private desktop form for a direct plugin connection’s OAuth client ID and client secret. OpenAI-hosted connections instead use the OpenAI account panel in plugin settings. Use expectedRevision from list_plugin_connections. The host saves the secret encrypted and returns only configuration state; do not request or supply secret bytes in chat or Tool arguments. This saves client credentials; browser sign-in and a successful service call remain separate verification steps.',
    inputSchema: pluginConnectionIdentitySchema,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  }, async (input, context) => result(() => getHost().requestPluginCredentials(input, context.mcpReq.signal)));
  server.registerTool('configure_mcp_server', {
    description: 'Add or update a third-party MCP connection in CardBush. New servers require a transport and command or URL. Only supplied fields change; env/headers merge by key and null removes a key. Install dependencies and any target-application add-on using that software’s installer. Registering this connection does not install an add-on into Blender or another application. Connections hot reload during the current conversation; only affected in-flight calls delay a local process replacement. Saved/pending is not connected: inspect applicationPhase, health and discovered tools. Continue independent work during connecting or waiting_for_calls; avoid rapid polling. The next model round receives catalog changes, and new or changed tools require discovery with search_plugins and schema loading with get_tool_schema. Runtime connection does not verify target-application behavior.',
    inputSchema: mcpServerPatchSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  }, async (input, context) => result(() => getHost().configureMcpServer(input, context.mcpReq.signal)));
  server.registerTool('remove_mcp_server', {
    description: 'Remove one user-configured MCP connection from CardBush. Package files and target-application add-ons are retained. CardBush and plugin-owned connections must be managed through their owner. The tool catalog updates during the current conversation; already dispatched calls retain their connection until they finish.',
    inputSchema: { id: serverId },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  }, async ({ id }, context) => result(() => getHost().removeMcpServer(id, context.mcpReq.signal)));
  return server;
}

/** Standard MCP over an authenticated loopback endpoint; Product Host remains the owner. */
export function startProductMcpManagement(getHost: () => ProductMcpManagementHost, home?:()=>HomeToolHost, preview?:HomePreview,
  plugins?: PluginTools, htmlPreview?: HtmlPreview, runtimes?: RuntimeTools, appearance?: AppearanceRequest) {
  return startDesktopMcpServer(() => createProductMcpManagementServer(getHost, home, preview, plugins, htmlPreview, runtimes, appearance));
}
