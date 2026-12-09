import { useContext, useEffect, useState } from 'react';
import { TEAM_WORKFLOW_COMMAND, teamRunOverviewSchema, type TeamRunOverview } from '@cardbush/bush-protocol';
import { conversationRuntime } from '../../backend/conversationRuntime';
import { ConversationHostContext } from '../conversationHost';

const empty: TeamRunOverview[] = [];
const schema = teamRunOverviewSchema.array();

export function useTeamRunOverviews(sessionId: string, since: string | undefined, enabled: boolean, activity: string) {
  const host = useContext(ConversationHostContext);
  const scope = JSON.stringify([host?.id, sessionId, since]);
  const [state, setState] = useState<{ scope: string; runs: TeamRunOverview[]; failed: boolean }>();
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!enabled || !sessionId || (host && !host.runtime)) return;
    let disposed = false, timer: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();
    async function read() {
      if (disposed) return;
      try {
        const runtime = conversationRuntime(host?.runtime);
        try {
          const runs = await runtime.client.command({ kind: TEAM_WORKFLOW_COMMAND,
            payload: { action: 'run_overviews', session_id: sessionId, since } }, value => schema.parse(value), controller.signal);
          if (disposed) return;
          setState({ scope, runs, failed: false });
          if (runs.some(run => run.status === 'running')) timer = setTimeout(read, 2500);
        } finally { if (!host?.runtime) runtime.dispose(); }
      } catch {
        if (!disposed) setState(old => ({ scope, runs: old?.scope === scope ? old.runs : empty, failed: true }));
      }
    }
    void read();
    return () => { disposed = true; clearTimeout(timer); controller.abort(); };
  }, [sessionId, since, enabled, scope, host?.runtime, host?.id, activity, retry]);
  return { runs: enabled && state?.scope === scope ? state.runs : empty,
    failed: enabled && state?.scope === scope && state.failed, retry: () => setRetry(value => value + 1) };
}
