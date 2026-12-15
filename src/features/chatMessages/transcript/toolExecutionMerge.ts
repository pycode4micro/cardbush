// Merge execution facts and enrich their original message; never execute tools here.
import type {
  ChatToolExecution,
  ChatMessage,
} from '../../../types';
import { compareToolExecutionOrder, mergeToolExecutionUpdate } from '../../../backend/toolExecutionProjection';
import {
  optionalFiniteNumber,
  chatMessageTurnId,
  numericOrderValue,
} from './messageFacts';
import {
  attachHistoryToolExecutions,
} from '../../../backend/historyToolAssociation';

export { mergeToolExecutionUpdate };

export function toolExecutionBelongsToMessage(
  message: ChatMessage,
  execution: ChatToolExecution,
) {
  const assistantMessageId = execution.assistantMessageId?.trim() ?? '';
  if (assistantMessageId) {
    return (
      message.id === assistantMessageId ||
      (message.messageId?.trim() ?? '') === assistantMessageId ||
      (message.assistantMessageId?.trim() ?? '') === assistantMessageId
    );
  }
  const executionSegmentIndex =
    execution.assistantSegmentIndex ??
    optionalFiniteNumber(execution.metadata.assistant_segment_index);
  const executionTurnId =
    execution.turnId?.trim() || String(execution.metadata.turn_id ?? '').trim();
  if (executionSegmentIndex != null && executionTurnId) {
    return (
      chatMessageTurnId(message) === executionTurnId &&
      Number(message.metadata?.assistant_segment_index) === executionSegmentIndex
    );
  }
  const executionLoopIndex = numericOrderValue(execution.loopIndex);
  const messageLoopIndex = numericOrderValue(message.loopIndex);
  return (
    executionLoopIndex != null &&
    messageLoopIndex != null &&
    executionLoopIndex === messageLoopIndex
  );
}

export function mergeToolExecutionLists(
  primary: ChatToolExecution[],
  fallback: ChatToolExecution[],
) {
  const byId = new Map<string, ChatToolExecution>();
  for (const execution of fallback) {
    byId.set(execution.id, execution);
  }
  for (const execution of primary) {
    const current = byId.get(execution.id);
    byId.set(
      execution.id,
      current ? mergeToolExecutionUpdate(current, execution) : execution,
    );
  }
  return Array.from(byId.values()).sort(compareToolExecutionOrder);
}

export function mergeWorkspaceChangeExecutions(
  messages: ChatMessage[],
  workspaceChanges: ChatToolExecution[],
) {
  if (workspaceChanges.length === 0) return messages;
  // The transcript initially carries compact Tool execution summaries. Upgrade
  // each summary in the assistant segment that issued the Tool call so loop
  // collapsing cannot leave the summary ahead of a detached full-detail copy.
  return attachHistoryToolExecutions(messages, workspaceChanges);
}
