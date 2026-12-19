import type { ModelMessage, ToolCall, ToolDefinition, ToolDisplay } from '@cardbush/bush-protocol';
import { normalizeToolDisplay, TOOL_DISPLAY_TITLE, LEGACY_TOOL_DISPLAY_TITLE } from '@cardbush/bush-protocol';
import type { ToolRegistration } from './toolRegistry.js';
export { normalizeToolDisplayTitle, TOOL_DISPLAY_TITLE } from '@cardbush/bush-protocol';

/** Only for a rejected tool name. Never reinterpret a registered tool or its arguments. */
export function displayTitleCallHint(name: string): string | undefined {
  if (name !== TOOL_DISPLAY_TITLE && name !== LEGACY_TOOL_DISPLAY_TITLE) return;
  return 'display_title is an argument, not a tool. No tool ran. If more work is needed, call an available tool and put display_title first in its outer arguments only when declared. Do not repeat completed actions to add a title.';
}

export type DisplayTitleAlias = '_display_title' | 'title';
export const TOOL_DISPLAY_GUIDANCE = 'tool_display_guidance';
const hostLabeledTools = new Set(['checkpoint_context', 'summary_for_user', 'await']);

function acceptsDisplayTitle(definition: ToolDefinition): boolean {
  // Maintenance and passive waiting use host UI labels, not per-call model prose.
  if (hostLabeledTools.has(definition.name)) return false;
  const schema = definition.inputSchema;
  if (schema.type !== 'object' || ['$ref', 'allOf', 'anyOf', 'oneOf', 'if', 'patternProperties'].some(key => key in schema)) return false;
  const properties = schema.properties;
  if ((schema.additionalProperties !== undefined && schema.additionalProperties !== false) ||
      [TOOL_DISPLAY_TITLE, LEGACY_TOOL_DISPLAY_TITLE].some(key => Object.hasOwn(properties ?? {}, key) ||
        (Array.isArray(schema.required) && schema.required.includes(key)))) return false;
  return !properties || (typeof properties === 'object' && !Array.isArray(properties));
}

/** An extension owns its arguments unless the frozen model schema explicitly
 * reserves a host field. Never consume the other spelling as an alias there. */
export function extensionTitleField(tool?: ToolRegistration, bound?: ToolDefinition, progressive = false) {
  if (!tool || !(tool.registrationOwner || tool.mcpHook || tool.mcpApp)) return undefined;
  // Native additional_tools are projected by the provider after discovery.
  // They never enter the frozen base catalog. Gateway payloads bypass this path.
  if (!bound && progressive && tool.mcpHook) return TOOL_DISPLAY_TITLE;
  const required = bound?.inputSchema.required;
  return [TOOL_DISPLAY_TITLE, LEGACY_TOOL_DISPLAY_TITLE].find(key =>
    Array.isArray(required) && required.includes(key) && Object.hasOwn(bound?.inputSchema.properties ?? {}, key)) ?? null;
}

export function withToolDisplayTitle(definition: ToolDefinition): ToolDefinition {
  if (!acceptsDisplayTitle(definition)) return definition;
  return { ...definition, inputSchema: { ...definition.inputSchema, properties: {
    [TOOL_DISPLAY_TITLE]: {
      type: 'string',
      description: 'Write display_title first. State the purpose of this action briefly in the user’s current language. No status, reasoning, counters, secrets or success claims. Reuse for repeated checks; batches: outer call only, never third-party arguments.',
    },
    ...(definition.inputSchema.properties as Record<string, unknown> | undefined),
  }, required: [TOOL_DISPLAY_TITLE, ...(Array.isArray(definition.inputSchema.required) ? definition.inputSchema.required : [])] } };
}

/** Only explicitly opted-in, closed native schemas can reserve a misspelling. */
export function safeDisplayTitleAliases(definition: ToolDefinition, aliases?: readonly DisplayTitleAlias[]) {
  const schema = definition.inputSchema;
  if (!aliases || !acceptsDisplayTitle(definition) || schema.additionalProperties !== false) return undefined;
  return aliases.filter(key => (key === LEGACY_TOOL_DISPLAY_TITLE || key === 'title') && !Object.hasOwn(schema.properties ?? {}, key) &&
    !(Array.isArray(schema.required) && schema.required.includes(key)));
}

/** Only direct model calls reach this boundary. Preserve the raw assistant
 * call and never reinterpret arguments of a forwarded or nested invocation. */
export function toolCallPresentation(call: ToolCall, definition?: ToolDefinition, aliases?: readonly DisplayTitleAlias[],
  field?: string | null):
  { display?: ToolDisplay; missing?: boolean; executionCall?: ToolCall } {
  if (field === null || !definition || !acceptsDisplayTitle(definition)) return {};
  try {
    const value = JSON.parse(call.argumentsText);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    if (field) return { display: normalizeToolDisplay(value[field]) };
    let display = normalizeToolDisplay(value[TOOL_DISPLAY_TITLE]);
    const missing = !display;
    let changed = false;
    for (const key of aliases ?? []) {
      if (!Object.hasOwn(value, key)) continue;
      display ??= normalizeToolDisplay(value[key]);
      delete value[key];
      changed = true;
    }
    display ??= normalizeToolDisplay(value[LEGACY_TOOL_DISPLAY_TITLE]);
    return { display, missing, ...(changed ? { executionCall: { ...call, argumentsText: JSON.stringify(value) } } : {}) };
  } catch { return {}; }
}

export function toolCallDisplay(call: ToolCall, definition?: ToolDefinition): ToolDisplay | undefined {
  return toolCallPresentation(call, definition).display;
}

export function stripToolDisplayTitle(input: unknown, definition: ToolDefinition, field?: string | null): unknown {
  if (field === null) return input;
  // The host can ignore a stale display title on a tool with its own UI label.
  if (!acceptsDisplayTitle(definition) && (!hostLabeledTools.has(definition.name) ||
      [TOOL_DISPLAY_TITLE, LEGACY_TOOL_DISPLAY_TITLE].some(key => Object.hasOwn(definition.inputSchema.properties ?? {}, key)))) return input;
  if (!field) return withoutToolDisplayTitle(input);
  if (!input || typeof input !== 'object' || Array.isArray(input) || !Object.hasOwn(input, field)) return input;
  const { [field]: _title, ...rest } = input as Record<string, unknown>;
  return rest;
}

/** A sidecar after all receipts preserves native JSON, call pairing and provider replay. */
export function displayTitleGuidance(tool: string): ModelMessage {
  return { role: 'developer', name: TOOL_DISPLAY_GUIDANCE, fallbackRole: 'user',
    content: `Missing or invalid display_title on ${tool}. Every new ${tool} call this turn must begin with "display_title" before the other arguments. Give a brief purpose in the user's language. Do not repeat a call to add it.` };
}

/** Normalize only the decoded input; preserve raw calls and provider replay in
 * the journal. Maintenance paths bypass the normal Tool coordinator. */
export function withoutToolDisplayTitle(input: unknown): unknown {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      (!Object.hasOwn(input, TOOL_DISPLAY_TITLE) && !Object.hasOwn(input, LEGACY_TOOL_DISPLAY_TITLE))) return input;
  const { [TOOL_DISPLAY_TITLE]: _title, [LEGACY_TOOL_DISPLAY_TITLE]: _legacy, ...argumentsOnly } = input as Record<string, unknown>;
  return argumentsOnly;
}
