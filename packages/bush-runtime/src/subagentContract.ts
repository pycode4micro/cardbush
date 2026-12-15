import type { ToolDefinition } from '@cardbush/bush-protocol';
import { presentTool } from './toolPresentation.js';

/** A saved remote role still uses agent_id, never the raw connection selector. */
export function agentInvocation(field: 'agent_id' | 'agent_type' | 'target_agent', id: string) {
  return { tool: 'subagent', arguments: { [field]: id }, required: ['prompt'] };
}

/** Action-specific fields shared by discovery and execution checks.
 * Keep a portable object schema: providers do not consistently accept root
 * unions/conditionals. Cross-field rules are explicit in the field descriptions
 * and enforced by the decoder, before any child is started or guided. */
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
      fields: Object.keys(definition.inputSchema.properties as object).filter(field => field !== 'agent' && field !== 'expected_revision'),
      actions: ['run'],
      properties: { action: { type: 'string', enum: ['run'], default: 'run', description: 'Dispatch or continue a child thread.' } },
    }),
    save: (definition: ToolDefinition) => registrationDefinition(definition, 'save',
      'Create or update a saved Agent configuration. Use expected_revision 0 to create, or the observed revision to update. No child is started.'),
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
  return { ...projected, inputSchema: { ...projected.inputSchema, required: [...fields] } };
}

export function subagentInputSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const properties = { ...(schema.properties as Record<string, Record<string, unknown>>) };
  if (properties.action) properties.action = { ...properties.action,
    description: `run dispatches work. save registers a clean Agent and accepts only ${SUBAGENT_ARGUMENTS.save.join(', ')}; delete accepts only ${SUBAGENT_ARGUMENTS.delete.join(', ')}. Neither registration action accepts prompt or starts a child.` };
  for (const key of ['prompt', 'name', 'system_prompt', 'agent_id', 'task_id', 'target_agent', 'agent_type']) {
    if (properties[key]) properties[key] = { ...properties[key], pattern: key === 'name' ? '^[^\\r\\n]*\\S[^\\r\\n]*$' : '\\S' };
  }
  if (properties.task_id) properties.task_id = { ...properties.task_id,
    description: `${properties.task_id.description} Follow-up accepts only: ${SUBAGENT_ARGUMENTS.followup.filter(key => key in properties).join(', ')}. Omit name, mode, agent_type and all configuration; these belong to new children.`,
  };
  return { ...schema, properties };
}
