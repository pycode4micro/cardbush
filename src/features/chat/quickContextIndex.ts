import type { ChatMessage } from '../../types';
import { cssEscape } from '../../shared/cssEscape';
import { isTurnGuidanceMessage } from '../chatMessages/transcript/messageFacts';

export function indexContextTurns(messages: ChatMessage[]) {
  const turns: ChatMessage[] = [];
  const positions = new Map<string, number>();
  for (const message of messages) {
    if (message.role !== 'user' || isTurnGuidanceMessage(message)) continue;
    positions.set(message.id, turns.length);
    turns.push(message);
  }
  return { turns, positions };
}

// Both the turn rail and search navigate to the rendered row in their own pane.
export function scrollToTurnMessage(scroller: HTMLElement, messageId: string, beforeJump?: (reason: string) => void) {
  const target = scroller.querySelector<HTMLElement>(`[data-message-id="${cssEscape(messageId)}"]`);
  if (!target) return false;
  beforeJump?.('turn-navigation');
  const position = scroller.scrollTop + target.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
  scroller.scrollTo({ top: Math.max(0, position - 16), behavior: 'instant' });
  return true;
}

/** Only contiguous rows near the native scroll viewport are mounted. */
export function contextTickWindow(count: number, capacity: number, offset: number, step: number) {
  const first = Math.min(Math.max(0, count - capacity), Math.max(0, Math.floor(offset / Math.max(1, step))));
  return { first, start: Math.max(0, first - 1), end: Math.min(count, first + capacity + 2) };
}
