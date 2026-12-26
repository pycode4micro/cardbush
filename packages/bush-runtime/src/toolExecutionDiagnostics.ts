import { createHash } from 'node:crypto';
import { toolExecutionError, type ToolExecutionRecord } from '@cardbush/bush-protocol';

// Use the native receipt before any archive or model presentation limits.
// A path argument, action label or similarly shaped MCP response proves no read.
function readObservation(record: ToolExecutionRecord) {
  if (record.actionManifest?.owner !== 'runtime_workspace' || record.actionManifest.operation !== 'filesystem.read' ||
      record.toolCall.name !== 'read_file' || record.execution?.dispatch !== 'returned' ||
      record.outcome !== 'returned' || record.resultWithheld) return;
  const data = record.result as Record<string, unknown> | null;
  if (!data || typeof data.path !== 'string' || !data.path || typeof data.content !== 'string' ||
      typeof data.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(data.sha256) || data.unread || data.source_replaced) return;
  const pathId = createHash('sha256').update(data.path).digest('hex');
  const { start_line: start, end_line: end } = data;
  if (start === undefined && end === undefined) return { pathId, sha256: data.sha256, wholeFile: true as const };
  if (typeof start !== 'number' || !Number.isSafeInteger(start) || start < 1 ||
      !(end === null || typeof end === 'number' && Number.isSafeInteger(end) && end >= start)) return;
  return { pathId, sha256: data.sha256, wholeFile: false as const, startLine: start, endLine: end };
}

/** Local journal view only. Do not infer a model call from an ordinal, a tool name
 * or the shape of a call ID. Missing evidence stays unknown for older journals. */
export function executionDiagnostic(record: ToolExecutionRecord) {
  const { requestId, sessionId, turnId, round, ordinal, modelCall, toolCall, recordedAt, execution, outcome } = record;
  const error = toolExecutionError(record);
  const read = !error && readObservation(record);
  return {
    requestId, sessionId, turnId, round, ordinal, recordedAt,
    ...(modelCall && { modelCall: { ...modelCall }, nested: modelCall.id !== toolCall.id }),
    toolCallId: toolCall.id, tool: toolCall.name, handlerEntered: record.handlerEntered,
    dispatch: execution?.dispatch, effects: execution?.effects, result: execution?.result,
    outcome, ...(error && { errorKind: error.kind, errorCode: error.code }),
    ...(record.resultWithheld && { resultWithheld: true }),
    ...(read && { read }),
  };
}
