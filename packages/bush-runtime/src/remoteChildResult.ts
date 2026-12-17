import { remoteObservationSchema, type RemoteSubagentResult, type SubagentTask, type TeamRun } from '@cardbush/bush-protocol';
import { observationControl } from './subagentInteractions.js';
import { matchesWorker, remoteTargets } from './agentCatalog.js';
import { childExecutionFacts, childSubmission } from './teamSubmission.js';
import type { RemoteSubagentBridge } from './subagentTool.js';
import type { SubagentTaskStore } from './subagentTaskStore.js';

/** Observation never dispatches work. A result for a different turn of this
 * same child is not evidence that this attempt has finished. */
export async function observeRemoteResult(tasks: SubagentTaskStore, bridge: RemoteSubagentBridge,
  task: SubagentTask, signal?: AbortSignal): Promise<RemoteSubagentResult | undefined> {
  if (!task.remote || !bridge.control || !bridge.read) return;
  const { parentSessionId, taskId, childSessionId } = task;
  const observation = remoteObservationSchema.parse(await bridge.control({ ...task.remote, parentSessionId,
    control: observationControl(task) }, signal));
  signal?.throwIfAborted();
  if (observation.contextId !== childSessionId || observation.taskId !== taskId ||
      observation.cursor < (task.observation?.cursor ?? 0)) throw Error('Child observation identity or cursor mismatch.');
  tasks.observe(parentSessionId, taskId, observation);
  if (['queued', 'working', 'input_required'].includes(observation.state)) return;
  const session = await bridge.read({ ...task.remote, parentSessionId, sessionId: childSessionId }, signal);
  signal?.throwIfAborted();
  if (session && session.sessionId !== childSessionId) throw Error('Child result identity mismatch.');
  const turn = session?.turns.find(turn => turn.turnId === task.childTurnId);
  const status = observation.state === 'completed' ? 'completed'
    : ['canceled', 'interrupted'].includes(observation.state) ? 'stopped' : 'failed';
  if (!turn && status === 'completed') return;
  if (task.origin === 'team' && turn && turn.status !== status) return;
  const final = [...turn?.messages ?? []].reverse().find(item => item.message.role === 'assistant' && !item.message.toolCalls.length
    && item.metadata?.runtimeMaintenance !== 'context_compaction')?.message;
  return { status, finalResponse: final?.content ?? '', errorMessage: status === 'completed' ? '' : turn?.reason ?? observation.state,
    usage: turn?.usage ?? {}, submission: childSubmission(turn, childSessionId), diagnostics: childExecutionFacts(turn) };
}

export function remoteTeamBinding(run: TeamRun, node: TeamRun['nodes'][number]) {
  const role = run.workflow.nodes.find(item => item.id === node.id)?.agent_id;
  const agent = run.agents.find(item => item.definition.id === role);
  return agent && !('source' in agent) ? agent.definition.remote : undefined;
}

function journaledNode(tasks: SubagentTaskStore, run: TeamRun, node: TeamRun['nodes'][number]) {
  const binding = remoteTeamBinding(run, node);
  const task = node.taskId && tasks.get(run.parentSessionId, node.taskId);
  if (!binding || !task || task.origin !== 'team' || task.teamId !== run.teamId || task.teamMemberId !== node.id ||
      task.childSessionId !== node.sessionId || task.remote?.connectionId !== binding.connection_id ||
      task.remote.agentId !== binding.agent_id) return;
  return { binding, task };
}

/** Only the original, journaled task can settle a lost Team receipt. */
export function teamResultResolver(tasks: SubagentTaskStore, bridge?: RemoteSubagentBridge) {
  // One live directory read per check, shared by all affected nodes.
  const directories = new WeakMap<AbortSignal, ReturnType<typeof remoteTargets>>();
  async function resolve(run: TeamRun, node: TeamRun['nodes'][number], signal: AbortSignal): Promise<RemoteSubagentResult | undefined> {
    const match = journaledNode(tasks, run, node);
    if (!match || tasks.startedHere(run.parentSessionId, match.task.taskId)) return;
    const { binding, task } = match;
    if (task.status !== 'running' && task.status !== 'unavailable') {
      const { status, finalResponse, errorMessage, usage, submission, diagnostics } = task;
      return { status, finalResponse, errorMessage, usage, submission, diagnostics };
    }
    if (!bridge) return;
    const directory = directories.get(signal) ?? remoteTargets({ remoteAgents: bridge }, signal);
    directories.set(signal, directory);
    if (!matchesWorker(await directory, binding)) return;
    signal.throwIfAborted();
    const result = await observeRemoteResult(tasks, bridge, task, signal);
    if (!result) return;
    // A lost transport receipt is immutable. The Team records the later
    // settlement. Only a journal left running needs its live index released.
    if (task.status === 'running') tasks.finish({ parentSessionId: task.parentSessionId, taskId: task.taskId, ...result });
    return result;
  }
  return { resolve, stillRunning: (run: TeamRun, node: TeamRun['nodes'][number]) =>
    journaledNode(tasks, run, node)?.task.status === 'running' };
}
