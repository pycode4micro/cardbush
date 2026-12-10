import { z } from 'zod';

export const modelFailureCategorySchema = z.enum(['quota_exhausted', 'tool_markup_as_text']);
export type ModelFailureCategory = z.infer<typeof modelFailureCategorySchema>;

const categories: ReadonlyMap<string, ModelFailureCategory> = new Map([
  ['insufficient_quota', 'quota_exhausted'],
  ['credit_balance_exhausted', 'quota_exhausted'],
  ['billing_hard_limit_reached', 'quota_exhausted'],
  ['billing_not_active', 'quota_exhausted'],
  ['GoUsageLimitError', 'quota_exhausted'],
  ['provider_tool_markup_as_text', 'tool_markup_as_text'],
]);

/** Provider codes are structured facts. A rate-limit status alone does not imply exhausted quota. */
export function modelFailureCategory(code: string): ModelFailureCategory | undefined {
  return categories.get(code);
}
