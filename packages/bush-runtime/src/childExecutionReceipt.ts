import { parseToolResultReference, type ChildExecutionReceipt, type SubagentTask, type ToolExecutionSummary } from '@cardbush/bush-protocol';
import type { TurnTerminalPayload } from './runtimeSessionCoordinator.js';

export function childExecutionReceipt(payload: TurnTerminalPayload, terminals: ChildExecutionReceipt['terminals'],
  records: ToolExecutionSummary[], readResult?: (record: ToolExecutionSummary) => string | undefined): ChildExecutionReceipt {
  const { round, status, providerRequestId } = payload.details;
  const failure: ChildExecutionReceipt['failure'] = payload.status === 'failed' ? {
    stage: payload.details.stage === 'model_input_preparation' || payload.reason === 'provider_input_token_count_failed' ? 'model_input'
      : payload.details.stage === 'model_request' ? 'model_request' : 'runtime',
    code: payload.reason.slice(0, 200),
    ...(typeof round === 'number' && Number.isSafeInteger(round) && round > 0 ? { round } : {}),
    ...(typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599 ? { httpStatus: status } : {}),
    ...(typeof providerRequestId === 'string' && /^[a-zA-Z0-9._:/-]{1,200}$/.test(providerRequestId) ? { providerRequestId } : {}),
  } : undefined;
  const toolReceipts: ChildExecutionReceipt['toolReceipts'] = [];
  let resultBudget = 4096;
  for (const record of [...records].reverse()) {
    if (record.outcome !== 'returned' || record.resultError || record.resultWithheld || !record.resultAvailable || !record.actionManifest?.mutating ||
        record.actionManifest.operation.startsWith('memory.')) continue;
    const reference = `tool-result://${[record.sessionId, record.turnId, record.toolCall.id].map(encodeURIComponent).join('/')}`;
    if (!parseToolResultReference(reference)) continue;
    const text = readResult?.(record);
    const result = text && text.length <= 2048 && text.length <= resultBudget ? text : undefined;
    if (result) resultBudget -= result.length;
    toolReceipts.push({ tool: record.toolCall.name, reference, ...(result ? { result_text: result } : {}) });
    if (toolReceipts.length === 16) break;
  }
  return { ...(failure ? { failure } : {}), toolReceipts: toolReceipts.reverse(), terminals };
}

export function childTaskReceipt(task: SubagentTask, terminals = task.diagnostics?.receipt?.terminals) {
  const receipt = task.diagnostics?.receipt;
  return {
    ...(task.roomRelayIssue ? { roomRelayIssue: task.roomRelayIssue } : {}),
    ...(receipt || terminals?.length ? {
      receipt: { toolReceipts: [], ...receipt, terminals: terminals ?? [] },
      ...(task.remote ? { receiptHost: { connectionId: task.remote.connectionId, agentId: task.remote.agentId } } : {}),
    } : {}),
  };
}
