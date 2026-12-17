import { z } from 'zod';
import { teamDeliverySchema, childExecutionFactsSchema } from './teamSubmission.js';

export const AGENT_REGISTRY_COMMAND = 'runtime.agent_registry' as const;
export const CARDBUSH_AGENT_ID = 'builtin.cardbush';
export const TEAM_WORKFLOW_COMMAND = 'runtime.team_workflow' as const;
export const TEAM_WORKFLOW_MAX_NODES = 64;
const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/);
// Only references may use the plugin namespace. Editable registrations and Team IDs stay local.
const pluginId = z.string().regex(/^plugin:[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,159}(?::[a-zA-Z0-9_-]{1,160})?$/);
export const agentReferenceIdSchema = z.union([id, pluginId]);
export const pluginAgentId = (roleId: string) => pluginId.parse(`plugin:${roleId}`);
export const isPluginAgentId = (value: string) => pluginId.safeParse(value).success;
export const pluginRoleId = (value: string) => pluginId.parse(value).slice('plugin:'.length);
const names = z.array(z.string().trim().min(1)).max(512).refine(items => new Set(items).size === items.length, 'Duplicate names.');

export const registeredAgentSchema = z.object({
  id, name: z.string().trim().min(1).max(160), description: z.string().max(4000).default(''),
  system_prompt: z.string().trim().min(1).max(40000),
  remote: z.object({ connection_id: z.string().trim().min(1), agent_id: z.string().trim().min(1) }).strict().optional(),
  allowed_tools: names.optional(), settings: z.record(z.string(), z.unknown()).optional(),
  hooks: names.default([]), guards: z.array(z.enum(['read_only'])).max(1).default([]),
  enabled: z.boolean().default(true),
}).strict().superRefine((agent, context) => {
  if (agent.remote && (agent.allowed_tools !== undefined || agent.settings !== undefined || agent.hooks.length || agent.guards.length)) {
    context.addIssue({ code: 'custom', message: 'Remote workers use the target host configuration. Local tools, settings, hooks and guards cannot be applied remotely.' });
  }
});
export type RegisteredAgent = z.infer<typeof registeredAgentSchema>;

// A Team pins a fingerprint and public identity only. The enabled plugin owns the executable role.
export const pluginAgentSummarySchema = z.object({
  source: z.literal('plugin'), fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  definition: z.object({ id: pluginId, name: z.string(), description: z.string(), enabled: z.boolean(), plugin_id: z.string() }),
});
export type AgentDirectoryRecord = DefinitionReceipt<RegisteredAgent> | z.infer<typeof pluginAgentSummarySchema>;
export const pluginAgentDetailsSchema = pluginAgentSummarySchema.extend({
  definition: pluginAgentSummarySchema.shape.definition.extend({
    system_prompt: z.string(), allowed_tools: z.array(z.string()).optional(), disallowed_tools: z.array(z.string()).optional(),
    settings: z.object({
      model: z.literal('inherit'), permission_mode: z.string().optional(), max_turns: z.number().optional(),
      background: z.boolean().optional(), isolation: z.string().optional(), trusted: z.boolean().optional(),
      skills: z.array(z.string()).optional(), mcp_servers: z.array(z.string()).optional(),
    }),
  }),
});

export const teamWorkflowSchema = z.object({
  id, name: z.string().trim().min(1).max(160), description: z.string().max(4000).default(''),
  // bush-it retains the surrounding document independently of execution fields.
  presentation: z.object({ markdown: z.string().max(2 * 1024 * 1024).describe('Optional Create Markdown document: rationale, headings, notes and visual layout. Presentation only; execution uses nodes and depends_on.') }).strict().optional(),
  max_parallel: z.number().int().min(1).max(8).default(3),
  nodes: z.array(z.object({
    id, agent_id: agentReferenceIdSchema, prompt: z.string().trim().min(1).max(40000),
    acceptance: z.string().max(16000).optional().describe('Agent-authored criteria for this node or a reviewer node. Reference data for the Agent; the host does not evaluate these criteria.'),
    depends_on: z.array(id).max(TEAM_WORKFLOW_MAX_NODES).default([]),
    name: z.string().trim().min(1).max(160).optional().describe('Optional node label for the graph.'),
    position: z.object({ x: z.number().min(-100000).max(100000), y: z.number().min(-100000).max(100000) }).strict().optional(),
  }).strict()).min(1).max(TEAM_WORKFLOW_MAX_NODES),
}).strict().superRefine((team, context) => {
  const nodes = new Map(team.nodes.map(node => [node.id, node]));
  if (nodes.size !== team.nodes.length) context.addIssue({ code: 'custom', message: 'Duplicate workflow node IDs.' });
  const visited = new Set<string>(), visiting = new Set<string>();
  const visit = (key: string): boolean => {
    if (visiting.has(key)) return false;
    if (visited.has(key)) return true;
    const node = nodes.get(key);
    if (!node || new Set(node.depends_on).size !== node.depends_on.length) return false;
    visiting.add(key);
    for (const dependency of node.depends_on) if (!visit(dependency)) return false;
    visiting.delete(key); visited.add(key); return true;
  };
  if (team.nodes.some(node => !visit(node.id))) context.addIssue({ code: 'custom', message: 'Workflow dependencies must exist, be unique and form an acyclic graph.' });
});
export type TeamWorkflow = z.infer<typeof teamWorkflowSchema>;

/** Invalidation follows dependency edges, including transitive dependents. */
export function teamRerunScope(workflow: TeamWorkflow, selected: readonly string[]): Set<string> {
  const affected = new Set(selected);
  if (selected.some(id => !workflow.nodes.some(node => node.id === id))) throw Error('Unknown Team node ID.');
  for (const id of affected) {
    for (const node of workflow.nodes) if (node.depends_on.includes(id)) affected.add(node.id);
  }
  return affected;
}
export interface DefinitionReceipt<T> { revision: number; updatedAt: string; definition: T }

const nodeAttemptSchema = z.object({
  reusedFrom: z.object({ runId: z.string().min(1), nodeId: id, attempt: z.number().int().nonnegative().optional() }).optional(),
  status: z.enum(['pending', 'running', 'completed', 'failed', 'stopped', 'unavailable']),
  taskId: z.string().optional(), sessionId: z.string().optional(),
  output: z.string().default(''), error: z.string().default(''),
  attempt: z.number().int().nonnegative().optional(), attemptId: z.string().optional(),
  delivery: teamDeliverySchema.optional(), diagnostics: childExecutionFactsSchema.optional(),
});
export const workflowNodeStateSchema = nodeAttemptSchema.extend({
  id, attempts: z.array(nodeAttemptSchema).optional(),
});
export const teamRunSchema = z.object({
  event: z.object({ source: z.string(), eventId: z.string(), route: z.string(),
    nodeId: id.optional(), reportTo: id.optional(), allowedTools: names }).strict().optional(),
  launchFingerprint: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  recoveredFromRunId: z.string().min(1).optional(),
  // Display-only replacement. A restart never reads the predecessor's inputs or outputs.
  restartedFromRunId: z.string().min(1).optional(),
  id: z.string().min(1), teamId: id, teamRevision: z.number().int().positive(),
  parentSessionId: z.string().min(1), parentTurnId: z.string().min(1),
  originMessageIds: z.array(z.string().min(1).max(220)).max(256).optional(),
  status: z.enum(['running', 'completed', 'failed', 'stopped', 'interrupted', 'paused']),
  input: z.string(), createdAt: z.string(), updatedAt: z.string(),
  canvas: z.object({ path: z.string().min(1).max(8192), assignments: z.record(z.string(), z.array(z.string()).max(100)) }).strict().optional(),
  workflow: teamWorkflowSchema,
  agents: z.array(z.union([z.object({ revision: z.number().int().positive(), updatedAt: z.string(), definition: registeredAgentSchema }), pluginAgentSummarySchema])),
  nodes: z.array(workflowNodeStateSchema), error: z.string().default(''),
});
export type TeamRun = z.infer<typeof teamRunSchema>;

export function hasUnsettledTeamNodes(run: TeamRun, scope?: ReadonlySet<string>) {
  return run.nodes.some(node => (!scope || scope.has(node.id)) && (node.status === 'unavailable' || node.status === 'running'));
}

/** Read-only conversation projection. Excludes prompts, agent settings and node outputs. */
export const teamRunOverviewSchema = teamRunSchema.pick({ id: true, teamId: true, teamRevision: true, recoveredFromRunId: true, restartedFromRunId: true,
  parentSessionId: true, status: true, createdAt: true, updatedAt: true }).extend({
  // Optional display hint. An absent hint (including older hosts) never implies deletion.
  definitionDeleted: z.boolean().optional(),
  name: z.string(), nodes: z.array(workflowNodeStateSchema.pick({ id: true, status: true, taskId: true, sessionId: true }).extend({
    name: z.string(), dependsOn: z.array(id), delivery: teamDeliverySchema.shape.status.optional(),
  })),
});
export type TeamRunOverview = z.infer<typeof teamRunOverviewSchema>;
