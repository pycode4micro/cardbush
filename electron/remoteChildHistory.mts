import { parseToolResultReference, toolResultReferencePageSchema, type SessionSnapshot } from '@cardbush/bush-protocol';
import { uiText } from '@cardbush/platform/i18n';

export class RemoteChildHistoryError extends Error {
  readonly status: 403 | 404;

  constructor(readonly code: 'remote_child_history_unavailable' | 'remote_child_history_forbidden', language?: string) {
    const unavailable = code === 'remote_child_history_unavailable';
    super(uiText(language)(unavailable ? 'remoteSubagent.historyUnavailable' : 'remoteSubagent.historyForbidden'));
    this.status = unavailable ? 404 : 403;
  }
}

export function ownedRemoteChildHistory(session: SessionSnapshot | null | undefined, sessionId: string, parentSessionId: string, language?: string): SessionSnapshot {
  if (!session) throw new RemoteChildHistoryError('remote_child_history_unavailable', language);
  if (session.sessionId !== sessionId || session.metadata?.delegationOwner !== parentSessionId) {
    throw new RemoteChildHistoryError('remote_child_history_forbidden', language);
  }
  return session;
}

export async function readRemoteChildReceipt(session: SessionSnapshot, locator: string,
  read: (offset: number) => Promise<unknown>, signal?: AbortSignal): Promise<{ text: string }> {
  const reference = parseToolResultReference(locator);
  if (reference?.kind !== 'execution' || reference.sessionId !== session.sessionId ||
      !session.turns.some(turn => turn.turnId === reference.turnId && turn.childReceipt?.toolReceipts.some(receipt => receipt.reference === locator))) {
    throw new RemoteChildHistoryError('remote_child_history_forbidden');
  }
  const chunks: string[] = [];
  let offset = 0;
  for (;;) {
    signal?.throwIfAborted();
    const page = toolResultReferencePageSchema.parse(await read(offset));
    signal?.throwIfAborted();
    chunks.push(page.text);
    if (page.nextOffset === null) return { text: chunks.join('') };
    if (page.nextOffset !== offset + page.text.length || page.nextOffset <= offset) throw new Error('Invalid remote tool result cursor.');
    offset = page.nextOffset;
  }
}
