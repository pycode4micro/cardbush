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
  // Navigation only needs the prompts. Build the reply index on the first
  // idle preview, so scrolling and clicking never need to group the history.
  let byTurn: Map<string, ChatMessage[]> | undefined;
  function replyFor(prompt: ChatMessage) {
    if (!byTurn) {
      byTurn = new Map();
      let legacyPrompt: string | undefined;
      for (const message of messages) {
        if (message.role === 'user' && positions.has(message.id)) {
          legacyPrompt = message.turnId ? undefined : message.id;
        } else if (message.role === 'assistant') {
          const key = message.turnId ? 'turn:' + message.turnId : legacyPrompt && 'row:' + legacyPrompt;
          if (!key) continue;
          const group = byTurn.get(key);
          if (group) group.push(message); else byTurn.set(key, [message]);
        }
      }
    }
    const group = byTurn.get(prompt.turnId ? 'turn:' + prompt.turnId : 'row:' + prompt.id);
    if (!group) return '';
    let fallback = '';
    for (let i = group.length - 1; i >= 0; i--) {
      const reply = group[i];
      const final = reply.metadata?.transcript_kind === 'assistant_final';
      if (fallback && !final) continue;
      const text = reply.content.slice(0, 4000).trim();
      if (!text) continue;
      if (final) return text;
      fallback = text;
    }
    return fallback;
  }
  return { turns, positions, replyFor };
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
