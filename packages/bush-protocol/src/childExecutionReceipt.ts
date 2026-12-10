import { z } from 'zod';

export const childExecutionReceiptSchema = z.object({
  failure: z.object({
    stage: z.enum(['model_input', 'model_request', 'runtime']),
    code: z.string().min(1).max(200),
    round: z.int().positive().optional(),
    httpStatus: z.int().min(400).max(599).optional(),
    providerRequestId: z.string().min(1).max(200).optional(),
  }).strict().optional(),
  toolReceipts: z.array(z.object({
    tool: z.string().min(1),
    reference: z.string().max(4096),
    result_text: z.string().max(2048).optional(),
  }).strict()).max(16),
  terminals: z.array(z.object({
    terminalSessionId: z.string().min(1),
    persistent: z.boolean(),
    stopRequested: z.boolean(),
  }).strict()),
}).strict();

export type ChildExecutionReceipt = z.infer<typeof childExecutionReceiptSchema>;
