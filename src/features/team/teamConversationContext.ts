import { readUserPrompt, type UserPromptInput } from '@cardbush/bush-protocol';
import { renderPromptTemplate } from '@cardbush/platform/prompts';

export const TEAM_WORKSPACE_INSTRUCTIONS = renderPromptTemplate('team-workspace-instructions');

/** Capture the target before queueing; browsing another workflow cannot retarget a turn. */
export function teamConversationRequest(input: UserPromptInput, target: { teamId: string; revision: number; nodeId?: string; runId?: string }): UserPromptInput {
  const prompt = readUserPrompt(input);
  return { ...prompt, context: [...prompt.context ?? [], {
    kind: 'editing-location', content: `Team workflow target (data): ${JSON.stringify(target)}`,
  }] };
}
