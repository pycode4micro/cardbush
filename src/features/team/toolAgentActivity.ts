import { agentToolActivity, agentToolActivitySchema, type AgentToolActivity } from '@cardbush/bush-protocol';
import type { ChatToolExecution } from '../../types';
import { parseToolOutputJson } from '../tools/toolPayload';

export function toolAgentActivity(execution: ChatToolExecution): AgentToolActivity | undefined {
  if (!['subagent', 'team', 'team_delegate'].includes(execution.name)) return;
  const fact = agentToolActivitySchema.safeParse(execution.metadata.agentActivity);
  if (fact.success) return fact.data;
  if (!execution.metadata.nativeResult && !execution.output) return;
  return agentToolActivity({ toolCall: { name: execution.name },
    result: execution.metadata.nativeResult ?? parseToolOutputJson(execution.output) });
}

type DefinitionActivity = AgentToolActivity & { kind: 'employee' | 'team'; action: 'save'; id: string };
export function isDefinitionActivity(activity?: AgentToolActivity): activity is DefinitionActivity {
  return !!activity?.id && activity.action === 'save' && activity.kind !== 'subagent';
}
