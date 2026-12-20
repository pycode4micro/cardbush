import type { ToolRegistry } from './toolRegistry.js';
import { createHash } from 'node:crypto';
import { toolDefinitionSchema, type ModelRequest, type ToolCall, type ToolDefinition } from '@cardbush/bush-protocol';
import { toolSchemaReceipts, TOOL_SCHEMA_PROTOCOL } from './toolSchemaReceipts.js';
import { withToolFailureFacts } from './toolFailureFacts.js';
import { displayTitleCallHint } from './toolDisplay.js';

export const toolNotExposedFacts = { availability: 'not_exposed', scope: 'current_turn', retryWithSameScope: false } as const;

/** Wire encoding only. Registry identities and recorded arguments stay unchanged. */
export function portableToolName(name: string): string {
  if (/^[a-zA-Z0-9_-]{1,64}$/.test(name) && !name.startsWith('cb_mcp_')) return name;
  return `cb_mcp_${createHash('sha256').update(name).digest('hex').slice(0, 56)}`;
}

/** Derived from the exact model request, never from a second live or persisted catalog. */
export function visibleToolAliases(request: ModelRequest): Map<string, string> {
  const aliases = new Map<string, string>();
  const remember = (name: string) => {
    const alias = portableToolName(name), previous = aliases.get(alias);
    if (previous !== undefined && previous !== name) throw new Error('Conflicting provider tool aliases.');
    aliases.set(alias, name);
  };
  for (const tool of request.tools) remember(tool.name);
  for (const [tool, protocol] of [['get_tool_schema', TOOL_SCHEMA_PROTOCOL]] as const) {
    for (const { output } of toolSchemaReceipts(request.messages, request.sessionId, tool, protocol)) {
      for (const match of output.matches) {
        const definition = toolDefinitionSchema.safeParse(match);
        if (definition.success) remember(definition.data.name);
      }
    }
  }
  return aliases;
}

export interface ToolNameScope {
  sessionId: string;
  turnId: string;
  aliases: ReadonlyMap<string, string>;
  corrections?: ReadonlyMap<string, string>;
}

/** Only an extra leading underscore on a public, currently advertised name.
 * Never repair opaque provider aliases, discover deferred tools or shadow a real registration. */
export function toolNameCorrections(tools: readonly ToolDefinition[], registered?: (name: string) => boolean) {
  const names = new Set(tools.map(tool => tool.name));
  const corrections = new Map<string, string>();
  for (const name of names) {
    if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(name) || name.startsWith('cb_mcp_') ||
        name === 'checkpoint_context' || name === 'display_title') continue;
    const spelling = '_' + name;
    if (!names.has(spelling) && !registered?.(spelling)) corrections.set(spelling, name);
  }
  return corrections;
}

export function executionToolCall(call: ToolCall, corrections: ReadonlyMap<string, string> | undefined): ToolCall {
  const name = corrections?.get(call.name);
  return name ? { ...call, name } : call;
}

export function createToolNameScope(request: ModelRequest, registered?: (name: string) => boolean,
  registry?: Pick<ToolRegistry, 'hostToolName'>): ToolNameScope {
  const aliases = visibleToolAliases(request);
  const corrections = toolNameCorrections(request.tools, name => aliases.has(name) || !!registered?.(name));
  // Restrict translation to declarations and receipts visible in this exact request.
  if (registry) {
    for (const [alias, name] of aliases) aliases.set(alias, registry.hostToolName(name));
    for (const { name } of request.tools) {
      const host = registry.hostToolName(name);
      if (host === name) continue;
      corrections.set(name, host);
      if (corrections.has('_' + name)) corrections.set('_' + name, host);
    }
  }
  return { sessionId: request.sessionId, turnId: request.turnId, aliases, corrections };
}

/** Resolve an explicit tool reference at dispatch, never strings inside user data or code. */
export function resolveToolReferenceName(name: string, turn?: { request: ModelRequest; toolNameScope?: ToolNameScope }): string {
  const scope = turn?.toolNameScope;
  return turn && scope && scope.sessionId === turn.request.sessionId && scope.turnId === turn.request.turnId
    ? scope.aliases.get(name) ?? scope.corrections?.get(name) ?? name : name;
}

export function unknownToolReferenceError(name: string, request?: ModelRequest) {
  const reason = name === 'web_search' && request?.requestCapabilities?.webSearch === true
    ? 'web_search is provider-hosted when supported and has no local function schema.'
    : `Unknown or no-longer-loaded tool name/alias: ${name}.`;
  return withToolFailureFacts(Object.assign(new Error(displayTitleCallHint(name) ?? `${reason} No tool was executed.`), {
    code: 'tool_not_found', details: { toolName: name },
  }), { effects: 'none', result: 'known' });
}

export function wrongToolRouteError(name: string, domain: 'native' | 'mcp') {
  const load = { name: 'get_tool_schema', arguments: { name } };
  const invoke = 'call_tool';
  return withToolFailureFacts(Object.assign(new Error(`This is ${domain === 'mcp' ? 'an MCP' : 'a native'} tool. Use ${load.name} to load its schema, wait for the result, then use ${invoke} with the exact name and arguments. No tool was executed.`), {
    code: 'tool_route_mismatch', details: { toolName: name, load, invoke },
  }), { dispatch: 'not_started', effects: 'none', result: 'known' });
}
