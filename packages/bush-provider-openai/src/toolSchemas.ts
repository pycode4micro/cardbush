import { modelApiBaseURL, type ToolDefinition } from '@cardbush/bush-protocol';
import { withToolDisplayTitle } from '@cardbush/bush-runtime';
import { legacyBuiltinWireSchema } from './legacyToolSchemas.js';

const openAIOrigin = new URL(modelApiBaseURL('openai_responses')).origin;
export function isOpenAIEndpoint(baseURL?: string) {
  return URL.parse(baseURL ?? openAIOrigin)?.origin === openAIOrigin;
}

// Enable strict generation only when the wire contract already fits the
// closed, all-required subset. Never rewrite optional fields into required
// ones or specialize an open call_tool payload from conversation history.
export function strictToolSchema(root: ToolDefinition['inputSchema']): boolean {
  let fields = 0;
  function supported(value: unknown, depth: number): boolean {
    if (depth > 8 || !value || typeof value !== 'object' || Array.isArray(value)) return false;
    const schema = value as Record<string, unknown>;
    const only = (...names: string[]) => Object.keys(schema).every(k => k === 'type' || k === 'description' || names.includes(k));
    if (schema.description !== undefined && typeof schema.description !== 'string') return false;
    if (schema.type === 'array') return only('items') && supported(schema.items, depth + 1);
    if (schema.type !== 'object') return only() && ['string', 'integer', 'boolean', 'number'].some(t => t === schema.type);
    const { properties, required } = schema;
    if (!only('additionalProperties', 'properties', 'required') || schema.additionalProperties !== false ||
        !properties || typeof properties !== 'object' || Array.isArray(properties) || !Array.isArray(required)) return false;
    const entries = Object.entries(properties);
    fields += entries.length;
    return fields <= 100 && entries.length === required.length &&
      entries.every(([key, child]) => required.includes(key) && supported(child, depth + 1));
  }
  return root.type === 'object' && supported(root, 1);
}

/** Final wire projection only; never replace the registry or frozen catalog. */
export function providerToolInputSchema(tool: ToolDefinition): ToolDefinition['inputSchema'] {
  return legacyBuiltinWireSchema(tool) ?? withToolDisplayTitle(tool).inputSchema;
}

export function responsesToolInputSchema(tool: ToolDefinition): ToolDefinition['inputSchema'] {
  const schema = providerToolInputSchema(tool);
  if (tool.name !== 'inject_image_input' && tool.name !== 'update_task_plan') return schema;

  // Saved versions of these built-ins omitted type on some string enums.
  // Adding the same type on the wire keeps their accepted values and stored contract intact.
  const typed = structuredClone(schema);
  declareStringEnumTypes(typed);
  return typed;
}

function declareStringEnumTypes(value: unknown): void {
  if (!value || typeof value !== 'object') return;
  if (!Array.isArray(value)) {
    const schema = value as Record<string, unknown>;
    const values = schema.enum;
    if (schema.type === undefined && Array.isArray(values) && values.some(item => typeof item === 'string') &&
      values.every(item => typeof item === 'string' || item === null)) {
      schema.type = values.includes(null) ? ['string', 'null'] : 'string';
    }
  }
  for (const child of Object.values(value)) declareStringEnumTypes(child);
}
