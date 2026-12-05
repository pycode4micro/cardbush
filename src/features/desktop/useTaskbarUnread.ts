import { useEffect, useState } from 'react';
import { PERSONAL_ASSISTANT_SESSION } from '@cardbush/bush-protocol';
import { conversationJournalCommand } from '../../backend/conversationJournal';
import { observeAssistantReceipt, readAssistantReceipt, saveAssistantReceipt } from '../assistant/assistantReadReceipt';

type ReplyStatus = { unread: number; generation: number; latest?: { id: string; at: string } };

/** Publish the combined taskbar badge and expose the same Assistant count to the sidebar. */
export function useTaskbarUnread(workspaceUnread: number, ready: boolean, workspaceReady: boolean) {
  const [assistantUnread, setAssistantUnread] = useState(0);
  useEffect(() => {
    const desktop = window.cardbushDesktop;
    if (!ready || !desktop?.onAssistantReplyAdded) return;
    let disposed = false, reading = false, dirty = false;
    const refresh = async () => {
      dirty = true;
      if (reading) return;
      reading = true;
      try {
        while (dirty && !disposed) {
          dirty = false;
          try {
            const receipt = readAssistantReceipt();
            const state = await conversationJournalCommand<ReplyStatus>({
              action: 'reply-status', sessionId: PERSONAL_ASSISTANT_SESSION,
              ...(receipt ? { after: { id: receipt.id, at: receipt.at } } : {}),
            });
            if (disposed) continue;
            if (!receipt && !readAssistantReceipt()) {
              saveAssistantReceipt({ generation: state.generation, id: state.latest?.id ?? '', at: state.latest?.at ?? '' });
            }
            if (!dirty) setAssistantUnread(state.unread);
          } catch { /* Keep the last known count during runtime recovery. */ }
        }
      } finally { reading = false; }
    };
    const offReply = desktop.onAssistantReplyAdded(refresh);
    const offRead = observeAssistantReceipt(refresh);
    void refresh();
    return () => { disposed = true; offReply(); offRead(); };
  }, [ready]);
  useEffect(() => {
    if (!ready) return;
    const count = (workspaceReady ? workspaceUnread : 0) + assistantUnread;
    void window.cardbushDesktop?.setSessionAttentionCount?.(count).catch(() => undefined);
  }, [ready, workspaceReady, workspaceUnread, assistantUnread]);
  return assistantUnread;
}
