import { useCallback } from 'react';
import { TEAM_WORKFLOW_COMMAND, teamRunOverviewSchema, type TeamRunOverview } from '@cardbush/bush-protocol';
import type { ConversationRuntime } from '../../backend/conversationRuntime';
import { useTeamQuery } from './useTeamQuery';

const empty: TeamRunOverview[] = [];
const schema = teamRunOverviewSchema.array();

export function useTeamRunOverviews(sessionId: string, enabled: boolean, activity: string, since?: string) {
  const query = useCallback(async (runtime: ConversationRuntime, signal: AbortSignal) => {
    const data = await runtime.client.command({ kind: TEAM_WORKFLOW_COMMAND,
      payload: { action: 'run_overviews', session_id: sessionId, ...(since ? { since } : {}) } }, value => schema.parse(value), signal);
    if (data.some(run => run.parentSessionId !== sessionId || (since && run.createdAt < since)))
      throw Error('Team overview scope mismatch.');
    return { data, running: data.some(run => run.status === 'running') };
  }, [sessionId, since]);
  const result = useTeamQuery(enabled && !!sessionId, query, activity);
  return { runs: result.data ?? empty, failed: result.failed };
}
