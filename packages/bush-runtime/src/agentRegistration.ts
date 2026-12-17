import { z } from 'zod';
import { definitionReferenceMarkdown, registeredAgentSchema, type ModelRequest } from '@cardbush/bush-protocol';
import type { AgentSources } from './agentCatalog.js';
import type { RegisteredAgentStore } from './registeredAgents.js';
import { teamEventStatus } from './registeredAgentPresets.js';
import { toolFailureFacts } from './toolFailureFacts.js';
import { registrationBatchLimit } from './subagentContract.js';

type Save = { action: 'save'; agent: unknown; revision: number };
export type Registration = Save | { action: 'save'; agents: unknown[] } | { action: 'delete'; id: string; revision: number };
const rowSchema = registeredAgentSchema.safeExtend({ expected_revision: z.int().nonnegative() });
const parseRow = (value: unknown): Save => {
  const { expected_revision, ...agent } = rowSchema.parse(value);
  return { action: 'save', revision: expected_revision, agent };
};

export function decodeSave(input: Record<string, unknown>): Registration {
  const { action: _action, ...args } = input;
  if (Object.hasOwn(args, 'agents')) {
    if (Object.keys(args).length !== 1 || !Array.isArray(args.agents) || !args.agents.length || args.agents.length > registrationBatchLimit)
      throw new Error('Batch save requires only action and agents (1–16 flat entries with expected_revision).');
    return { action: 'save', agents: args.agents };
  }
  if (Object.hasOwn(args, 'agent')) {
    const unexpected = Object.keys(args).filter(key => key !== 'agent' && key !== 'expected_revision');
    if (unexpected.length) throw new Error('Registration save rejects top-level ' + unexpected.join(', ') +
      ' alongside agent. Definition fields: ' + unexpected.map(key => 'agent.' + key).join(', ') + '. No prompt. No child was started.');
    if (!Number.isSafeInteger(args.expected_revision) || Number(args.expected_revision) < 0)
      throw new Error('Registration expected_revision must be a nonnegative integer.');
    registeredAgentSchema.parse(args.agent);
    return { action: 'save', agent: args.agent, revision: Number(args.expected_revision) };
  }
  return parseRow(args);
}

export async function saveRegistrations(store: RegisteredAgentStore, input: Exclude<Registration, { action: 'delete' }>,
  sources: AgentSources, request: ModelRequest, signal?: AbortSignal) {
  async function save(row: Save) {
    const saved = await store.save(row.agent, row.revision, sources, signal);
    return { agent_id: saved.definition.id, name: saved.definition.name, revision: saved.revision, updatedAt: saved.updatedAt,
      enabled: saved.definition.enabled, ...teamEventStatus(request, saved.definition),
      reference: definitionReferenceMarkdown('agent', saved.definition) };
  }
  if (!('agents' in input)) return save(input);
  // Reject every occurrence of a duplicate before the first write. Other IDs
  // keep the same optimistic revision checks as an individual save.
  const ids = input.agents.map(entry => entry && typeof entry === 'object' && 'id' in entry && typeof entry.id === 'string'
    ? entry.id.trim() : undefined);
  const items = [];
  for (const [index, entry] of input.agents.entries()) {
    signal?.throwIfAborted();
    const id = ids[index];
    const item = { index, ...(id && { agent_id: id }) };
    if (id && ids.indexOf(id) !== ids.lastIndexOf(id)) {
      items.push({ ...item, status: 'rejected', code: 'duplicate_agent_id', path: 'agents[' + index + '].id', effects: 'none' });
      continue;
    }
    let parsed = false;
    try {
      const row = parseRow(entry);
      parsed = true;
      items.push({ index, status: 'saved', ...await save(row) });
    } catch (error) {
      signal?.throwIfAborted();
      const facts = toolFailureFacts(error);
      const rejected = !parsed || facts?.effects === 'none';
      const issue = error instanceof z.ZodError ? error.issues[0] : undefined;
      const field = issue?.code === 'unrecognized_keys' ? [...issue.path, ...issue.keys.slice(0, 1)] :
        issue?.path ?? (error instanceof Error && 'currentRevision' in error ? ['expected_revision'] : []);
      items.push({ ...item, status: rejected ? 'rejected' : 'unknown', effects: rejected ? 'none' : 'possible',
        code: error instanceof Error && 'code' in error ? error.code : issue ? 'tool_arguments_schema_invalid' : 'agent_save_failed',
        ...(error instanceof Error && 'currentRevision' in error && { current_revision: error.currentRevision }),
        path: ['agents[' + index + ']', ...field].join('.'),
        error: issue?.message ?? (error instanceof Error ? error.message : String(error)) });
    }
  }
  return { items, saved: items.filter(item => item.status === 'saved').length, total: items.length };
}
