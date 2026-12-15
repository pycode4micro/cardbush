import { taskRecoveryModeSchema, type SubagentTask, type TeamRun, type TeamWorkflow } from '@cardbush/bush-protocol';
import type { SubagentInput } from './subagentTool.js';
import { withToolFailureFacts } from './toolFailureFacts.js';

export function rejectTeamLaunch(code: string, message: string): never {
  throw withToolFailureFacts(Object.assign(Error(message), { code }), {
    dispatch: 'not_started', effects: 'none', result: 'known',
    recovery: code === 'team_run_unsettled' || code === 'team_run_active' ? 'inspect_existing' : 'correct_input',
  });
}

export function submittedTeamNode(node: TeamRun['nodes'][number]) {
  return node.status === 'completed' && node.delivery?.status === 'submitted' && node.delivery.submission?.status === 'submitted';
}

export const recoveryModeField = {
  type: 'string', enum: [...taskRecoveryModeSchema.options], default: 'resume',
  description: 'resume continues in place. rebase starts fresh with a reference to the old execution. restart starts independently. Fresh modes take a new assignment and current role, model and workspace settings; no old conversation or grants are copied.',
} as const;

export function decodeRecoveryMode(value: unknown) {
  return value === undefined ? undefined : taskRecoveryModeSchema.parse(value);
}

/** Resolve configuration IDs only. A fresh dispatch must pass normal registration,
 * host, permission and model admission, even when no resume snapshot survives. */
export function freshChildInput(source: SubagentTask, input: SubagentInput): SubagentInput {
  if (source.origin !== 'subagent') throw Error('Team nodes belong to the workflow. Recover the Team run instead.');
  if (!['completed', 'failed', 'stopped'].includes(source.status)) throw Error('Recovery requires a settled child execution.');
  const registeredId = source.agentConfiguration?.id ?? source.remote?.worker?.id ??
    (source.agentProfileId?.startsWith('registered:') ? source.agentProfileId.slice('registered:'.length) : undefined);
  return { mode: 'clean', prompt: input.prompt, name: source.agentName, originMessageIds: input.originMessageIds,
    runInBackground: input.runInBackground,
    ...(registeredId ? { agentId: registeredId } : source.remote ? { targetAgent: source.remote.connectionId } :
      source.agentProfileId ? { agentType: source.agentProfileId } : {}) };
}

/** Retain only submissions selected by the parent Agent. The Runtime checks
 * provenance and dependency closure, never the meaning or files of a submission. */
export function initialTeamNodes(workflow: TeamWorkflow, source?: TeamRun, reuse: string[] = []): TeamRun['nodes'] {
  const selected = new Set(reuse);
  const prior = new Map(source?.nodes.map(node => [node.id, node]));
  if (reuse.some(id => !workflow.nodes.some(node => node.id === id)))
    throw Error('A selected node is absent from the current workflow.');
  return workflow.nodes.map(node => {
    const id = node.id;
    if (!selected.has(id)) return { id, status: 'pending', output: '', error: '', attempt: 0, delivery: { status: 'unsubmitted' } };
    const original = prior.get(id);
    if (!source || !original || !submittedTeamNode(original))
      rejectTeamLaunch('team_submission_required', 'Only completed nodes with submitted deliveries can be reused: ' + id);
    if (node.depends_on.some(parent => !selected.has(parent)))
      throw Error('Reused nodes require all their dependencies to be selected: ' + id);
    return { id, status: 'completed', attempt: 0, error: '', output: original.output, delivery: structuredClone(original.delivery),
      reusedFrom: { runId: source.id, nodeId: id, ...(original.attempt !== undefined && { attempt: original.attempt }) } };
  });
}
