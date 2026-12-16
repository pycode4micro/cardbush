import { useLayoutEffect, useRef, type KeyboardEvent, type RefObject } from 'react';
import type { RemoveQueuedMessage } from './queueOrdering';

/** Undo only consecutive queue deletions. Once the draft changes, the editor owns undo again. */
export function useQueueDeletionUndo(
  conversationKey: string, draft: string, remove: RemoveQueuedMessage | undefined,
  editor: RefObject<{ focus(): void } | null>,
) {
  const history = useRef<Array<() => void>>([]);
  useLayoutEffect(() => { history.current = []; }, [conversationKey, draft]);

  return {
    remove: remove && ((id: string) => {
      const undo = remove(id, { undoable: true });
      if (!undo) return;
      history.current.push(undo);
      if (history.current.length > 20) history.current.shift();
      // The delete button disappears, including when the last row is removed.
      editor.current?.focus();
    }),
    handleKeyDown(event: KeyboardEvent) {
      if (!history.current.length || event.defaultPrevented || event.shiftKey || event.altKey ||
          !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'z') return false;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) history.current.pop()?.();
      return true;
    },
  };
}
