import { useContext, useEffect, useMemo, useRef, useState } from 'react';
import { conversationRuntime, type ConversationRuntime } from '../../backend/conversationRuntime';
import { ConversationHostContext } from '../conversationHost';

type TeamQuery<T> = (runtime: ConversationRuntime, signal: AbortSignal, checkRemote: boolean) =>
  Promise<{ data: T; running: boolean }>;

/** A mounted view owns one read at a time. Poll even after a terminal result:
 * another surface can resume the same run without changing its identity. */
export function useTeamQuery<T>(enabled: boolean, query: TeamQuery<T>, activity = '') {
  const host = useContext(ConversationHostContext);
  const available = enabled && (!host || !!host.runtime);
  const scope = useMemo(() => ({ available, id: host?.id, runtime: host?.runtime, query }), [available, host?.id, host?.runtime, query]);
  const [state, setState] = useState<{ scope: typeof scope; data?: T; failed: boolean }>();
  const [checking, setChecking] = useState<typeof scope>();
  const refresh = useRef<((checkRemote?: boolean) => void) | null>(null);
  useEffect(() => {
    if (!available) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pending = false, invalidated = false, requested = false;
    async function read(checkRemote = false) {
      if (signal.aborted) return;
      clearTimeout(timer);
      if (checkRemote) { requested = true; setChecking(scope); }
      if (pending) { invalidated = true; return; }
      pending = true;
      const confirm = requested;
      requested = false;
      let delay = 5000;
      try {
        const runtime = conversationRuntime(scope.runtime);
        try {
          const { data, running } = await scope.query(runtime, signal, confirm);
          if (signal.aborted) return;
          setState({ scope, data, failed: false });
          if (running) delay = 2500;
        } finally { if (!scope.runtime) runtime.dispose(); }
      } catch {
        if (!signal.aborted) setState(old => ({ scope, data: old?.scope === scope ? old.data : undefined, failed: true }));
      } finally {
        pending = false;
        if (confirm && !signal.aborted) setChecking(undefined);
        if (!signal.aborted && !document.hidden) timer = setTimeout(read, invalidated ? 0 : delay);
        invalidated = false;
      }
    }
    const visibility = () => { if (document.hidden) clearTimeout(timer); else void read(); };
    refresh.current = read;
    document.addEventListener('visibilitychange', visibility);
    return () => {
      refresh.current = null;
      document.removeEventListener('visibilitychange', visibility);
      clearTimeout(timer);
      controller.abort();
    };
  }, [available, scope]);
  useEffect(() => { refresh.current?.(); }, [available, scope, activity]);
  const current = available && state?.scope === scope ? state : undefined;
  return { data: current?.data, failed: current?.failed ?? false, checking: checking === scope,
    retry: () => refresh.current?.(), checkRemote: () => refresh.current?.(true) };
}
