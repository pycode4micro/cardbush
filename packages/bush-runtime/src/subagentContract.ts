import type { ToolDefinition } from '@cardbush/bush-protocol';
import { presentTool } from './toolPresentation.js';

/** A saved remote role still uses agent_id, never the raw connection selector. */
export function agentInvocation(field: 'agent_id' | 'target_agent', id: string) {
  return { tool: 'subagent', arguments: { [field]: id }, required: ['prompt'] };
}

/** Action-specific fields shared by discovery and execution checks.
 * Keep a portable object schema: providers do not consistently accept root
 * unions/conditionals. Cross-field rules are explicit in the field descriptions
 * and enforced by the decoder, before any child is started or guided. */
export const registrationBatchLimit = 16;
const registrationOnly = new Set(['agent', 'expected_revision', 'agents', 'id', 'description', 'remote', 'hooks', 'guards', 'enabled']);
export const SUBAGENT_ARGUMENTS = {
  followup: ['action', 'prompt', 'task_id', 'run_in_background', 'delivery', 'response', 'report_approval', 'origin_message_ids', 'recovery_mode'],
  employee: ['action', 'prompt', 'agent_id', 'mode', 'name', 'run_in_background', 'origin_message_ids'],
  remote: ['action', 'prompt', 'target_agent', 'name', 'run_in_background', 'files', 'origin_message_ids'],
  save: ['action', 'agent', 'expected_revision'],
  delete: ['action', 'agent_id', 'expected_revision'],
} as const;
export function onlySubagentArguments(input: Record<string, unknown>, kind: keyof typeof SUBAGENT_ARGUMENTS) {
  return Object.keys(input).every(key => (SUBAGENT_ARGUMENTS[kind] as readonly string[]).includes(key));
}

export const subagentDisclosureActions = {
  defaultAction: 'run',
  project: {
    run: (definition: ToolDefinition) => presentTool(definition, {
      fields: Object.keys(definition.inputSchema.properties as object).filter(field => !registrationOnly.has(field)),
      actions: ['run'],
      properties: { action: { type: 'string', enum: ['run'], default: 'run', description: 'Dispatch or continue a child thread.' } },
    }),
    save: (definition: ToolDefinition) => registrationDefinition(definition, 'save',
      'Save reusable Agents without starting them. One: action=save and flat role fields. Batch: action=save and agents=[flat roles]. Each role requires id, name, expected_revision (0 creates), system_prompt. Independent results by index. The legacy agent object is also accepted.'),
    delete: (definition: ToolDefinition) => registrationDefinition(definition, 'delete',
      'Delete a saved Agent configuration using its ID and observed revision. Recorded threads are retained.'),
  },
};

function registrationDefinition(definition: ToolDefinition, action: 'save' | 'delete', description: string): ToolDefinition {
  const fields = SUBAGENT_ARGUMENTS[action];
  const projected = presentTool(definition, {
    description, fields, actions: [action],
    properties: {
      action: { type: 'string', enum: [action] },
      ...(action === 'delete' ? { agent_id: { type: 'string', minLength: 1, description: 'ID of the saved Agent configuration to delete.' } } : {}),
    },
  });
  if (action === 'save') {
    // Action receipts are data read by the model, never a provider's root
    // function declaration. Reference the field definitions only once.
    const { action: kind, expected_revision, agent } = projected.inputSchema.properties as {
      action: unknown; expected_revision: unknown; agent: { properties: Record<string, unknown>; required: string[] };
    };
    const { system_prompt, ...rest } = agent.properties;
    const role = { ...agent, properties: { ...rest, system_prompt } };
    const entry = { type: 'object', additionalProperties: false, required: ['expected_revision', ...role.required],
      properties: { expected_revision, ...Object.fromEntries(Object.keys(role.properties).map(key =>
        [key, { $ref: '#/$defs/role/properties/' + key }])) } };
    return { ...projected, inputSchema: { type: 'object', $defs: { role }, oneOf: [
      { ...entry, required: ['action', ...entry.required], properties: { action: kind, ...entry.properties } },
      { type: 'object', additionalProperties: false, required: ['action', 'agents'], properties: {
        action: kind, agents: { type: 'array', minItems: 1, maxItems: registrationBatchLimit, items: entry } } },
      { ...projected.inputSchema, properties: { action: kind, expected_revision, agent: { $ref: '#/$defs/role' } }, required: [...fields] },
    ] } };
  }
  return { ...projected, inputSchema: { ...projected.inputSchema, required: [...fields] } };
}

export function subagentInputSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const properties = { ...(schema.properties as Record<string, Record<string, unknown>>) };
  if (properties.agent) {
    const role = properties.agent;
    const fields = role.properties as Record<string, Record<string, unknown>>;
    for (const key of registrationOnly) if (fields[key]) properties[key] = fields[key]!;
    properties.agents = { type: 'array', minItems: 1, maxItems: registrationBatchLimit, items: {
      ...role, required: ['expected_revision', ...role.required as string[]], properties: { expected_revision: properties.expected_revision, ...fields },
    } };
  }
  if (properties.action) properties.action = { ...properties.action,
    description: `run dispatches work. save accepts flat registration fields or agents (1–16 flat roles, each with expected_revision). Legacy save accepts only ${SUBAGENT_ARGUMENTS.save.join(', ')}; delete accepts only ${SUBAGENT_ARGUMENTS.delete.join(', ')}. Neither registration action accepts prompt or starts a child.` };
  for (const key of ['prompt', 'name', 'system_prompt', 'agent_id', 'task_id', 'target_agent']) {
    if (properties[key]) properties[key] = { ...properties[key], pattern: key === 'name' ? '^[^\\r\\n]*\\S[^\\r\\n]*$' : '\\S' };
  }
  if (properties.task_id) properties.task_id = { ...properties.task_id,
    description: `${properties.task_id.description} Follow-up accepts only: ${SUBAGENT_ARGUMENTS.followup.filter(key => key in properties).join(', ')}. Omit name, mode and all configuration; these belong to new children.`,
  };
  return { ...schema, properties };
}
