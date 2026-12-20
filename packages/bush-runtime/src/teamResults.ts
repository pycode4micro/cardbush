import { createHash } from 'node:crypto';
import type { ModelMessage, TeamRun, TeamSubmission } from '@cardbush/bush-protocol';
import { briefText } from './catalogPage.js';
import { teamEventReceipt } from './teamEvent.js';
import type { TaskResultReference } from './taskResultDelivery.js';

export function teamDeliveryStatus(run: TeamRun) {
  if (run.nodes.some(node => node.delivery?.status === 'blocked')) return 'blocked';
  if (run.nodes.every(node => node.delivery?.status === 'submitted')) return 'submitted';
  if (run.nodes.every(node => !node.delivery)) return 'legacy_unconfirmed';
  return 'unsubmitted';
}

function resultVersion(run: TeamRun) {
  // A resumed run keeps its ID but has new node attempts/results. Do not suppress it
  // just because the parent already read an earlier failure from the same run.
  const nodes = run.nodes.map(node => [node.id, node.status, node.taskId ?? null, node.sessionId ?? null, node.output, node.error, node.attemptId, node.delivery]);
  return createHash('sha256').update(JSON.stringify([run.status, run.error, nodes])).digest('hex').slice(0, 24);
}

export function teamResultNodeIds(run: TeamRun): string[] {
  const dependencies = new Set(run.workflow.nodes.flatMap(node => node.depends_on));
  return run.nodes.filter(node => !dependencies.has(node.id) ||
    (node.status !== 'pending' && node.status !== 'running' && (node.status !== 'completed' || node.delivery?.status !== 'submitted'))).map(node => node.id);
}

/** Model receipts are progressive; the stored run and native UI retain every output. */
export function teamRunResult(run: TeamRun, outputNodeIds?: string[], detail: 'full' | 'summary' = 'full') {
  const selected = new Set(outputNodeIds);
  return { run_id: run.id, ...(run.recoveredFromRunId && { recovered_from_run_id: run.recoveredFromRunId }), team_id: run.teamId, status: run.status, execution_status: run.status,
    delivery_status: teamDeliveryStatus(run), delivery_authority: 'node_agent', content_verified_by_host: false,
    ...(run.event && { event: teamEventReceipt(run) }),
    result_version: resultVersion(run),
    ...(run.canvas ? { canvas: run.canvas } : {}),
    createdAt: run.createdAt, updatedAt: run.updatedAt, result_node_ids: teamResultNodeIds(run),
    error: outputNodeIds ? run.error : briefText(run.error),
    ...(outputNodeIds ? { output_node_ids: outputNodeIds } : {}),
    ...(detail === 'summary' && { detail }),
    nodes: run.nodes.map(({ output, error, attempts, delivery, ...node }) => {
      const included = selected.has(node.id);
      const state = { previous_attempt_count: attempts?.length ?? 0, has_output: Boolean(output),
        error: outputNodeIds ? error : briefText(error) };
      // Only a completed, explicitly submitted node has a canonical handoff.
      // Failures, blocks and older runs may have no other usable explanation.
      if (detail === 'summary' && node.status === 'completed' && delivery?.status === 'submitted' && delivery.submission) {
        const { diagnostics, sessionId, attemptId, ...identity } = node;
        const { checks, ...submission } = delivery.submission;
        return { ...identity, ...state, delivery: { status: delivery.status,
          ...(included && { submission, check_counts: checkCounts(checks) }) } };
      }
      return { ...node,
        delivery: !delivery ? { status: 'legacy_unconfirmed' } : included ? delivery : { status: delivery.status },
        ...state, ...(included ? { output } : {}) };
    }),
  };
}

function checkCounts(checks: TeamSubmission['checks']) {
  const counts = { passed: 0, failed: 0, not_checked: 0 };
  for (const check of checks) counts[check.result]++;
  return counts;
}

/** Async completion carries the final deliverable without a second model/tool round. */
export function teamCompletionNotice(run: TeamRun) {
  return { type: 'team_result', ...teamRunResult(run, teamResultNodeIds(run)) };
}

export function teamResultReference(sessionId: string, result: ReturnType<typeof teamRunResult>): TaskResultReference | undefined {
  if (result.status === 'running' || !result.output_node_ids ||
      !result.result_node_ids.every(id => result.output_node_ids!.includes(id))) return;
  return { sessionId, taskId: result.run_id, attempt: result.result_version };
}

function jsonObject(text: string): Record<string, unknown> | undefined {
  try { const value = JSON.parse(text); return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined; }
  catch { return undefined; }
}

/** Compare receipts actually present in context, never claims inside employee text. */
export function teamCompletionAlreadyRead(content: string, messages: ModelMessage[]): boolean {
  const notice = jsonObject(content);
  if (notice?.type !== 'team_result' || typeof notice.run_id !== 'string' || typeof notice.result_version !== 'string') return false;
  const waits = new Set<string>();
  for (const message of messages) {
    if (message.role === 'assistant') for (const call of message.toolCalls) {
      const input = jsonObject(call.argumentsText);
      const waiting = call.name === 'await' || call.name === 'wait';
      const args = waiting && input ? { ...input, action: 'await' } : call.name === 'tasks' ? input : call.name === 'call_tool' && input?.name === 'tasks' &&
        input.arguments && typeof input.arguments === 'object' && !Array.isArray(input.arguments)
        ? input.arguments as Record<string, unknown> : undefined;
      if (args && (waiting || args.action === 'inspect') &&
        (!args.task_ids || Array.isArray(args.task_ids) && args.task_ids.includes(notice.run_id))) waits.add(call.id);
    }
    if (message.role !== 'tool' || !waits.has(message.toolCallId)) continue;
    const output = jsonObject(message.content);
    if (!Array.isArray(output?.tasks)) continue;
    const result = output.tasks.find(task => task?.task_id === notice.run_id && task.kind === 'team')?.result;
    if (result?.run_id === notice.run_id && result.result_version === notice.result_version &&
        result.status === notice.status && Array.isArray(result.output_node_ids) && Array.isArray(notice.result_node_ids) &&
        notice.result_node_ids.every(id => (result.output_node_ids as unknown[]).includes(id))) return true;
  }
  return false;
}
