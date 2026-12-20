import { createContext } from 'react';
import type { ChatMessage } from '../../types';

// Only action controls need the conversation-wide lock. History rows receive
// the narrower sending flag for presentation of the active assistant turn.
export const TranscriptSending = createContext(false);

export function isSendingRow(message: ChatMessage, sending: boolean, turnId: string, assistantId?: string) {
  return sending && message.role === 'assistant' && (message.id === assistantId ||
    (!!turnId.trim() && message.turnId?.trim() === turnId.trim()));
}
