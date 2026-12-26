import { agentToolActivity, savedUserMessagePrediction, toolExecutionError, type ToolExecutionRecord as RuntimeToolExecutionRecord, type ToolExecutionSummary as RuntimeToolExecutionSummary } from '@cardbush/bush-protocol';
import type { ChatToolExecution } from '../types';
import { configuredMcpServerId } from './mcpConfigurationFact';
import { toolArtifactsFromPayload } from './toolArtifacts';
import { toolResultOutput } from './toolResultOutput';

export function runtimeHistoryToolExecution(
  record: RuntimeToolExecutionRecord | RuntimeToolExecutionSummary,
): ChatToolExecution {
  const hasNativeResult = 'result' in record && record.result !== undefined;
  const error = toolExecutionError(record);
  const userMessagePrediction = 'result' in record && 'argumentsText' in record.toolCall
    ? savedUserMessagePrediction(record.toolCall, record.result, record.recordedAt)
    : 'userMessagePrediction' in record ? record.userMessagePrediction : undefined;
  const activity = 'agentActivity' in record ? record.agentActivity : agentToolActivity(record);
  const mcpServerId = configuredMcpServerId(record.toolCall);
  const artifacts = record.outcome === 'returned' && hasNativeResult
    ? toolArtifactsFromPayload({ result: record.result }, record.toolCall.name === 'inject_image_input' &&
      record.actionManifest?.owner === 'runtime' && record.actionManifest.operation === 'image.inject')
    : [];
  const output = hasNativeResult ? toolResultOutput(record.toolCall.name, record.result, record.actionManifest) : '';
  return {
    id: record.toolCall.id,
    name: record.toolCall.name,
    state: record.outcome === 'returned' ? error ? 'failed' : 'completed' : record.outcome,
    summary: record.display?.title ?? error?.message ?? record.toolCall.name,
    output,
    success: record.outcome === 'returned' && !error,
    durationMs: 0,
    createdAt: record.recordedAt,
    contentOffset: 0,
    sequence: record.ordinal,
    loopIndex: record.round,
    turnId: record.turnId,
    ...(artifacts.length > 0 ? { artifacts } : {}),
    metadata: {
      actionManifest: record.actionManifest,
      ...(record.execution?.action && { toolAction: record.execution.action }),
      ...(userMessagePrediction ? { userMessagePrediction } : {}),
      ...(activity ? { agentActivity: activity } : {}),
      ...('terminalOutcome' in record ? { terminalOutcome: record.terminalOutcome } : {}),
      ...(record.display?.title ? { displayTitle: record.display.title } : {}),
      ...(record.display?.titles ? { displayTitles: record.display.titles } : {}),
      ...(mcpServerId ? { mcpServerId } : {}),
      ...(hasNativeResult
        ? { nativeResult: record.result }
        : 'resultAvailable' in record
          ? {
              nativeResultDeferred: record.resultAvailable === true,
              workspaceChangeDetailsDeferred: record.workspaceChanges.some(
                (change) => change.detailAvailable,
              ),
            }
          : {}),
      workspaceChanges: record.workspaceChanges,
      error,
    },
  };
}
