import type { AutomationRun, EventReceipt, FriendsWorkEvent } from '@cardbush/bush-protocol';
import { uiText } from '../../../i18n';

type Status = AutomationRun['status'] | 'expired' | 'delivered' | 'triggered';
type Outcome = { status: Status; at?: string; text?: string; receipt?: EventReceipt; result?: FriendsWorkEvent['result'] };

// The schedule can be paused after a failed run, or watching again after a delivery.
// Never infer the last execution from the schedule alone.
export function latestEventOutcome(event: FriendsWorkEvent): Outcome | undefined {
  if (event.conversationExecution) {
    const run = event.conversationExecution.runs.at(-1);
    return run && { status: run.status, at: run.at, text: run.summary };
  }
  const receipt = event.receipts?.at(-1);
  if (event.status === 'failed' || event.error) {
    return { status: event.interruptedTurnId && event.status === 'paused' ? 'interrupted' : 'failed', text: event.error,
      receipt: receipt?.turnId === event.interruptedTurnId ? receipt : undefined };
  }
  if (event.status === 'running' || event.status === 'queued') return { status: event.status };
  const result = event.result;
  if (receipt && (!result || receipt.turnId === result.turnId || Date.parse(receipt.triggeredAt) >= Date.parse(result.createdAt))) {
    if (receipt.expiredAt) return { status: 'expired', at: receipt.expiredAt, receipt };
    if (receipt.deliveredAt) {
      const delivered = receipt.turnId === result?.turnId ? result : undefined;
      return { status: 'delivered', at: receipt.deliveredAt, receipt, result: delivered, text: delivered?.text };
    }
    if (receipt.turnId !== result?.turnId) return { status: 'triggered', at: receipt.triggeredAt, receipt };
  }
  if (result) return { status: 'completed', at: result.createdAt, result, text: result.text,
    receipt: receipt?.turnId === result.turnId ? receipt : undefined };
}

export function outcomeLabel(status: Status, language: string) {
  const t = uiText(language);
  switch (status) {
    case 'expired': return t('yourFriends.status.expired');
    case 'delivered': return t('assistant.events.deliveredStatus');
    case 'triggered': return t('assistant.events.triggeredStatus');
    case 'awaiting_user_action': return t('automationPanel.needsAttention');
    default: return t(`automationPanel.${status}`);
  }
}

export function eventFailureText(error: string, language: string) {
  return error === 'context_compaction_failed' ? uiText(language)('toolExecutionBlock.contextCompactionFailed') : error;
}
