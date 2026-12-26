import { boundModelTools } from './toolPresentation.js';
import { schemaActivity } from './toolActivity.js';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { toolDefinitionSchema, type ModelMessage, type ModelRequest, type ToolDefinition } from '@cardbush/bush-protocol';
import type { ToolRegistry } from './toolRegistry.js';
import { toolSchemaReceipts, TOOL_SCHEMA_PROTOCOL } from './toolSchemaReceipts.js';
import { TOOL_DISPLAY_TITLE, withToolDisplayTitle } from './toolDisplay.js';
import { resolveToolReferenceName, toolNotExposedFacts, unknownToolReferenceError } from './toolReferenceNames.js';
import { loadMcpToolSchema, mcpInvocationTarget, synchronizeMcpDiscovery, TOOL_SCHEMA_BATCH_LIMIT } from './mcpToolDiscovery.js';
import { presetAllows, presetToolRoute } from './registeredAgentPresets.js';

const protocol = TOOL_SCHEMA_PROTOCOL;
const revision = (definition: ToolDefinition) => createHash('sha256').update(JSON.stringify(definition)).digest('hex');
const schemaKey = (name: string, action?: string) => action === undefined ? name : JSON.stringify([name, action]);

function scopedDefinition(registry: ToolRegistry, definition: ToolDefinition, sessionId: string, request?: ModelRequest) {
  return registry.resolve(definition.name)?.disclosureActions?.forSession?.(definition, sessionId, request) ?? definition;
}

function receiptDefinition(registry: ToolRegistry, definition: ToolDefinition) {
  return registry.resolve(definition.name)?.disclosureActions?.projectReceipt?.(definition) ?? definition;
}

function disclosedDefinition(registry: ToolRegistry, definition: ToolDefinition, requestedAction?: string) {
  const actions = registry.resolve(definition.name)?.disclosureActions;
  const action = requestedAction ?? actions?.defaultAction;
  if (action === undefined) return { definition, revision: revision(definition),
    ...(actions && { availableActions: Object.keys(actions.project) }) };
  const project = actions && Object.hasOwn(actions.project, action) ? actions.project[action] : undefined;
  if (!project) throw Object.assign(new Error('The requested tool action has no separate schema.'), {
    code: 'tool_schema_action_unknown', details: { toolName: definition.name, action, availableActions: Object.keys(actions?.project ?? {}) },
  });
  const presented = project(definition);
  return { definition: presented, toolAction: action, availableActions: Object.keys(actions!.project),
    revision: createHash('sha256').update(JSON.stringify([definition, action, presented])).digest('hex') };
}

function available(registry: ToolRegistry, request: ModelRequest, name: string) {
  return registry.resolve(name)?.modelAvailable?.(request) !== false;
}

/** Bind presentation from each registration once; never refresh a frozen catalog. */
export function projectBuiltinDefinitions(registry: ToolRegistry, request: ModelRequest, definitions: ToolDefinition[], fixedDefinitions?: ReadonlySet<ToolDefinition>) {
  const hasTool = (name: string) => definitions.some(tool => tool.name === name);
  const scope = { hasTool, canRecall: hasTool('get_tool_schema') && hasTool('call_tool') };
  return definitions.flatMap(definition => {
    if (!available(registry, request, definition.name)) return [];
    const project = fixedDefinitions?.has(definition) ? undefined : registry.resolve(definition.name)?.projectModelDefinition;
    const presented = project ? project(structuredClone(definition), scope, request) : definition;
    return presented ? [{ ...presented, name: registry.modelToolName(presented.name) }] : [];
  });
}

/** Rebuild invocation prerequisites from delivered results, never change provider declarations. */
export function visibleBuiltinSchemas(registry: ToolRegistry, request: ModelRequest, messages: ModelMessage[],
  onReceipt?: (name: string, action?: string) => void) {
  const loaded: Record<string, string> = {};
  for (const { output } of toolSchemaReceipts(messages, request.sessionId, 'get_tool_schema', protocol)) {
    for (const candidate of output.matches) {
      const receipt = candidate as { name?: string; revision?: string; source?: string; toolAction?: string };
      if (receipt.source !== 'native') continue;
      const parsed = toolDefinitionSchema.safeParse(receipt);
      const native = registry.resolve(registry.hostToolName(receipt.name ?? ''))?.definition;
      if (!native || !request.tools.some(tool => tool.name === native.name) || !parsed.success) continue;
      try {
        const definition = scopedDefinition(registry, native, request.sessionId, request);
        // Receipts written before action-specific disclosure used the canonical definition.
        const expected = receipt.toolAction === undefined ? { definition, revision: revision(definition) }
          : disclosedDefinition(registry, definition, receipt.toolAction);
        if (receipt.revision !== expected.revision) continue;
        const received = JSON.stringify({ ...parsed.data, name: native.name });
        const previous = registry.resolve(native.name)?.disclosureActions?.previousReceipt;
        // All representations must be generated from the live scoped definition.
        // Never resolve a reference supplied by the model or a plugin.
        if (received === JSON.stringify(expected.definition) ||
            received === JSON.stringify(receiptDefinition(registry, expected.definition)) ||
            (previous && received === JSON.stringify(previous(expected.definition)))) {
          loaded[schemaKey(definition.name, receipt.toolAction)] = receipt.revision;
          onReceipt?.(definition.name, receipt.toolAction);
        }
      } catch { /* A removed action no longer satisfies the prerequisite. */ }
    }
  }
  return loaded;
}

export function synchronizeBuiltinSchemas(registry: ToolRegistry, request: ModelRequest, messages: ModelMessage[]) {
  request.metadata.builtinToolSchemas = visibleBuiltinSchemas(registry, request, messages);
}

export function builtinSchemaRequiredError(name: string, action?: string) {
  const load = { name, ...(action ? { action } : {}) };
  return Object.assign(new Error(`Load the current definition with get_tool_schema(${JSON.stringify(load)}), then call it through call_tool using the returned arguments. No tool was executed.`), {
    code: 'builtin_schema_required',
    details: { toolName: name, availability: 'schema_required', load: { name: 'get_tool_schema', arguments: load } },
  });
}

// Older frozen catalogs put the host's text title last. Compare all native
// fields exactly, including any extension-owned _display_title, without rebinding.
function matchesNativeDeclaration(declared: ToolDefinition, native: ToolDefinition): boolean {
  const current = withToolDisplayTitle(native);
  if (revision(declared) === revision(current)) return true;
  if (current === native) return false;
  const schema = native.inputSchema;
  const field = (current.inputSchema.properties as Record<string, { description: string }>)[TOOL_DISPLAY_TITLE]!;
  const legacy = { ...field, description: field.description.replace('display_title', '_display_title') };
  if (revision(declared) === revision({ ...native, inputSchema: { ...schema,
    properties: { _display_title: legacy, ...(schema.properties as object) },
    required: ['_display_title', ...(Array.isArray(schema.required) ? schema.required : [])] } })) return true;
  const title = { type: 'string',
    description: 'Brief UI action purpose in the user’s current language. No status, reasoning, counters, secrets or success claims. Reuse for repeated checks; batches: outer call only, never third-party arguments.' };
  return revision(declared) === revision({ ...native, inputSchema: { ...schema,
    properties: { ...(schema.properties as object), _display_title: title },
    required: [...(Array.isArray(schema.required) ? schema.required : []), '_display_title'] } });
}

/** A live extension can change while its provider declaration remains frozen. */
export function nativeToolSchemaIsCurrent(registry: ToolRegistry, request: ModelRequest, name: string): boolean {
  const registration = registry.resolve(name);
  if (!registration?.registrationOwner?.startsWith('extension:') || registration.mcpHook) return true;
  if (registration.deferredSchema) return (request.metadata.builtinToolSchemas as Record<string, string> | undefined)?.[name] === revision(registration.definition);
  const snapshot = request.metadata.mcpModelToolSnapshot as { tools?: ToolDefinition[] } | undefined;
  if (!snapshot?.tools) return true;
  const declared = snapshot.tools.find(tool => tool.name === name);
  return !!declared && matchesNativeDeclaration(declared, registration.definition) ||
    (request.metadata.builtinToolSchemas as Record<string, string> | undefined)?.[name] === revision(registration.definition);
}

function boundName(registry: ToolRegistry, request: ModelRequest | undefined, name: string) {
  const alias = registry.modelToolName(name);
  return alias !== name && request && boundModelTools(request).some(tool => tool.name === alias) ? alias : name;
}

/** Discovery may describe direct entry points; invocation must not wrap them. */
export function nativeToolInvocation(registry: ToolRegistry, name: string, request?: ModelRequest) {
  const publicName = boundName(registry, request, name);
  return registry.resolve(name)?.forwardToolCall || registry.resolve(name)?.directInvocation || request && !request.tools.some(tool => tool.name === 'call_tool')
    ? { tool: publicName, arguments: 'Use the loaded inputSchema fields directly. Do not wrap this call in call_tool.' }
    : { tool: 'call_tool', arguments: { name: publicName, arguments: 'Use the loaded inputSchema fields here.' } };
}

function callableDefinition(registry: ToolRegistry, request: ModelRequest | undefined, name: string, discovery = false) {
  const registration = registry.resolve(name);
  if (!registration) throw unknownToolReferenceError(name, request);
  if (!request || !request.tools.some(tool => tool.name === name) || registration.mcpHook?.modelVisible === false ||
    !available(registry, request, name) || registration.sessionScope && registration.sessionScope !== request.sessionId) {
    throw Object.assign(new Error('This tool is not available to this turn. Loading a schema grants no access.'), { code: 'tool_not_exposed' });
  }
  if (!presetAllows(request, registration)) {
    const agent = presetToolRoute(request, registration);
    throw Object.assign(new Error(agent ? 'This capability is delegated to the indicated built-in Agent.' : 'This tool is not available to this turn.'),
      { code: 'tool_not_exposed', ...(agent ? { details: { agent } } : {}) });
  }
  if (!discovery && (registration.forwardToolCall || registry.resolve(name)?.directInvocation)) {
    throw Object.assign(new Error(`Call ${boundName(registry, request, name)} directly using its declared schema. Do not put it inside call_tool.`), {
      code: 'tool_requires_direct_call', details: { invocation: nativeToolInvocation(registry, name, request), definition: { ...registration.definition, name: boundName(registry, request, name) } },
    });
  }
  return registration.definition;
}

export function registerBuiltinToolDisclosure(registry: ToolRegistry) {
  const reference = z.object({
    name: z.string().min(1), action: z.string().min(1).max(100).optional(),
  }).strict();
  const schema = z.object({
    name: reference.shape.name.optional(), action: reference.shape.action,
    names: z.array(reference.shape.name).min(1).max(TOOL_SCHEMA_BATCH_LIMIT).optional(),
    requests: z.array(reference).min(1).max(TOOL_SCHEMA_BATCH_LIMIT).optional()
      .describe('Batch of exact tool names with an optional action per item. Multiple actions of the same tool are independent.'),
  }).strict().refine(value => [value.name, value.names, value.requests].filter(item => item !== undefined).length === 1,
    'Provide exactly one of name, names, or requests.')
    .refine(value => !value.action || value.name !== undefined, 'An action requires one tool name.');
  registry.register({
    directInvocation: true,
    definition: { name: 'get_tool_schema', description: 'Load current native/MCP definitions by name and optional action. Batch up to 16 with requests:[{name,action?}] or names:[name]. Each operation has its own schema and errors. Read the returned schema before calling call_tool({name, arguments}); direct controls use their returned invocation. Oversized schemas require a complete archive read. Loading executes no target and grants no permissions.', inputSchema: z.toJSONSchema(schema, { io: 'input' }) },
    manifest: { effect_kind: 'observation', operation: 'tools.schema', risk: 'low', owner: 'runtime', dispatch_scope: 'session', mutating: false },
    parallelSafe: true, decodeInput: value => schema.parse(value),
    activity: schemaActivity,
    execute: context => {
      const matches = [], errors = [];
      let hostCapabilities;
      const { name: single, names, requests, action: singleAction } = context.input;
      const targets = requests ?? names?.map(name => ({ name, action: undefined })) ?? [{ name: single!, action: singleAction }];
      const seen = new Set<string>();
      for (const { name: reference, action } of targets) {
        const key = JSON.stringify([reference, action]);
        if (seen.has(key)) continue;
        seen.add(key);
        let name: string | undefined;
        try {
          name = resolveToolReferenceName(reference, context.turn);
          const definition = scopedDefinition(registry, callableDefinition(registry, context.turn?.request, name, true), context.sessionId, context.turn?.request);
          if (registry.resolve(definition.name)?.mcpHook && action === undefined) {
            const loaded = loadMcpToolSchema(registry, context.turn!.request, definition.name);
            if (loaded.hostCapabilities) hostCapabilities = loaded.hostCapabilities;
            matches.push({ ...loaded.matches[0]!, invocation: loaded.invocation });
          } else {
            const { definition: presented, ...facts } = disclosedDefinition(registry, definition, action);
            matches.push({ ...receiptDefinition(registry, presented), name: boundName(registry, context.turn?.request, presented.name), ...facts, source: 'native', invocation: nativeToolInvocation(registry, definition.name, context.turn?.request) });
          }
        } catch (error) {
          if (single !== undefined) throw error;
          const registration = name && registry.resolve(name);
          const agent = registration && context.turn && presetToolRoute(context.turn.request, registration);
          const code = (error as { code?: unknown })?.code;
          errors.push({ name: reference, ...(action && { action }), error: error instanceof Error ? error.message : String(error),
            ...(typeof code === 'string' && { code }), ...(code === 'tool_not_exposed' && toolNotExposedFacts), ...(agent ? { agent } : {}) });
        }
      }
      return { protocol, sessionId: context.sessionId, action: 'load', matches,
        ...(matches.length === 1 ? { invocation: matches[0]!.invocation } : {}), ...(errors.length ? { errors } : {}), ...(hostCapabilities ? { hostCapabilities } : {}) };
    },
  });
  const callSchema = z.object({ name: z.string().min(1).max(200), arguments: z.record(z.string(), z.unknown()) }).strict();
  registry.register({
    definition: { name: 'call_tool', description: 'Invoke a native or MCP business tool. Use the exact target name and put its fields inside arguments. Read its full current schema from get_tool_schema or an MCP search with include_schema. Reuse it while it remains in context. The target keeps its permissions, hooks, resource locks, cancellation and result handling. Never wrap call_tool, discovery or context-maintenance entry points.', inputSchema: z.toJSONSchema(callSchema) },
    manifest: { effect_kind: 'observation', operation: 'tools.invoke', risk: 'low', owner: 'runtime', dispatch_scope: 'session', mutating: false },
    delegatesToolExecution: true, nestedCallable: false,
    decodeInput: value => callSchema.parse(value),
    forwardToolCall: context => {
      const name = resolveToolReferenceName(context.input.name, context.turn);
      let definition: ToolDefinition;
      try { definition = callableDefinition(registry, context.turn?.request, name); }
      catch (error) {
        if (error && typeof error === 'object' && 'code' in error &&
          error.code === 'tool_requires_direct_call') {
          const failure = error as Error & { code: string; details: Record<string, unknown> };
          failure.details = { ...failure.details, corrected_call: { name: boundName(registry, context.turn?.request, name), arguments: context.input.arguments },
            note: 'This is a suggested call only. No target was executed; schema loading, scope, permissions and Hooks still apply.' };
        }
        throw error;
      }
      synchronizeMcpDiscovery(registry, context.turn!.request, context.turn!.contextMessages);
      if (registry.resolve(name)?.mcpHook) mcpInvocationTarget(registry, context.turn, name);
      else {
        definition = scopedDefinition(registry, definition, context.sessionId, context.turn?.request);
        const loaded = context.turn!.request.metadata.builtinToolSchemas as Record<string, string>;
        const action = registry.resolve(name)?.disclosureActions && typeof context.input.arguments.action === 'string'
          ? context.input.arguments.action : undefined;
        const expected = disclosedDefinition(registry, definition, action);
        if (loaded[schemaKey(name, expected.toolAction)] !== expected.revision && loaded[name] !== revision(definition))
          throw builtinSchemaRequiredError(boundName(registry, context.turn?.request, name), expected.toolAction);
      }
      return { name: definition.name, input: context.input.arguments };
    },
    execute: () => { throw new Error('call_tool must use the shared Tool execution coordinator.'); },
  });
}
