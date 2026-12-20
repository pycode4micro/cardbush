import { z } from 'zod';

export const toolScriptInputSchema = z.object({
  background: z.boolean().optional().describe('Set true only to continue other work while this script runs. Omit for one final result.'),
  code: z.string().min(1).max(64000).describe('JavaScript async body that calls registered tools and returns useful JSON.'),
}).strict();
