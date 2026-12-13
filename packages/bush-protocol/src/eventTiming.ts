import { z } from 'zod';

// Instants are normalized to UTC at registration. A recurrence reuses the
// distances to the first registered occurrence, never its calendar deadline.
const instant = z.string().datetime();
export const eventWindowSchema = z.object({
  scheduledAt: instant, targetAt: instant.optional(), expiresAt: instant.optional(),
}).strict();
export type EventWindow = z.infer<typeof eventWindowSchema>;
export const eventTriggerTimeSchema = eventWindowSchema.extend({ triggeredAt: instant });
export type EventTriggerTime = z.infer<typeof eventTriggerTimeSchema>;
export const eventReceiptSchema = eventTriggerTimeSchema.extend({
  turnId: z.string().min(1), deliveredAt: instant.optional(), expiredAt: instant.optional(),
}).refine(value => !(value.deliveredAt && value.expiredAt));
export type EventReceipt = z.infer<typeof eventReceiptSchema>;
