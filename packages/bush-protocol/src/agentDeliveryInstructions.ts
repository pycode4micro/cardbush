import { renderPromptTemplate } from '@cardbush/platform/prompts';
/** Recognize the old delivery preface without rewriting bound sessions or their history. */
const legacyReportDelivery = renderPromptTemplate('report-delivery-instructions', {
  reportConversationPolicy: renderPromptTemplate('report-conversation-policy'),
});

export const REPORT_DELIVERY_INSTRUCTIONS = renderPromptTemplate('report-file-delivery');
export const AGENT_CORE_POLICY = renderPromptTemplate('agent-core-policy', { reportDelivery: REPORT_DELIVERY_INSTRUCTIONS });
const reportDeliveryPolicies = [REPORT_DELIVERY_INSTRUCTIONS, legacyReportDelivery];

export function containsReportDeliveryPolicy(text: string): boolean {
  return reportDeliveryPolicies.some(policy => text.includes(policy));
}

/** Remove the known CardBush transport preface, leaving the task text verbatim. */
export function withoutReportDeliveryPreface(text: string): string {
  for (const policy of reportDeliveryPolicies) {
    if (text === policy) return '';
    if (text.startsWith(policy + '\n\n')) return text.slice(policy.length + 2);
  }
  return text;
}

export const TASK_CONTINUATION_INSTRUCTIONS = renderPromptTemplate('task-continuation-instructions');

export const SOURCE_BINDING_INSTRUCTIONS = renderPromptTemplate('source-binding-instructions');

export const PRODUCT_DELIVERY_GUIDANCE = [TASK_CONTINUATION_INSTRUCTIONS, SOURCE_BINDING_INSTRUCTIONS].join('\n\n');
