import { z } from 'zod';
import type { ToolDefinition } from './tool.js' with { 'resolution-mode': 'import' };

export const assistantOriginMessageIdsSchema = z.array(z.string().min(1).max(220)).min(1).max(256)
  .refine(ids => new Set(ids).size === ids.length, 'Origin message IDs must be distinct.')
  .describe('For Assistant delegation, select the user message IDs for this assignment from the host-supplied origin_message_id references. Required for a new assignment when the turn contains multiple eligible user messages. For a background continuation, keep the existing assignment.');

/** Direct delegation contract for realtime voice, extended for the Assistant fallback. */
export const conversationalSubagentInput = z.object({
  prompt: z.string().trim().min(1).max(8000),
  task_id: z.string().trim().min(1).optional(),
  delivery: z.enum(['insert', 'queue']).optional().describe('With task_id: default to immediate guidance for current-task corrections or extra facts (omit delivery or use insert). Already dispatched tools finish first. Use queue only for separate work that must wait until this turn ends; it does not update the active turn.'),
}).strict().refine(input => !input.delivery || input.task_id !== undefined, { message: 'delivery requires task_id' });
export const assistantSubagentInput = conversationalSubagentInput.safeExtend({
  origin_message_ids: assistantOriginMessageIdsSchema.optional(),
});
export const conversationalTaskInput = z.object({
  action: z.enum(['inspect', 'conversation']).default('inspect'),
  task_ids: z.array(z.string().trim().min(1)).min(1).max(8).optional(),
  cursor: z.string().regex(/^\d+:\d+$/).optional(),
}).strict().superRefine((value, context) => {
  if (value.action === 'conversation' && value.task_ids?.length !== 1) context.addIssue({ code: 'custom', message: 'conversation requires one task_ids entry' });
  if (value.action !== 'conversation' && value.cursor !== undefined) context.addIssue({ code: 'custom', message: 'cursor requires action=conversation' });
});
export const conversationalSubagentTools: ToolDefinition[] = [{
  name: 'subagent',
  description: 'Dispatch a child task with its goal, context and constraints, or continue an owned child using task_id. Default delivery guides an active child or resumes a finished child on its original host. insert targets the active turn; started tools finish at a safe boundary. queue leaves the active turn alone and schedules another turn. Dispatch returns immediately; running and message_queued describe acceptance, and results arrive automatically. The child uses its configured permissions.',
  inputSchema: z.toJSONSchema(conversationalSubagentInput),
}, {
  name: 'tasks',
  description: 'Inspect owned child tasks immediately or read one child conversation with action=conversation and task_ids. Follow nextCursor for more history. Private reasoning and tool logs are excluded. Running tasks notify automatically; continue talking without polling or waiting silently.',
  inputSchema: z.toJSONSchema(conversationalTaskInput, { io: 'input' }),
}];

export const assistantPageInputSchema = z.object({ content: z.string().trim().min(1).max(64000) }).strict();
export const assistantPageTool = {
  name: 'page_write', description: 'Save requested written material to this conversation during a voice call. For a file deliverable, include its returned link and the key finding. Never publish private reasoning or internal tool logs.',
  inputSchema: { type: 'object', additionalProperties: false, required: ['content'], properties: { content: { type: 'string', minLength: 1, maxLength: 64000 } } },
};
