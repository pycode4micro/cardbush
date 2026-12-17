import { modelFailureCategory, type ModelFailureCategory, type ModelRequest } from '@cardbush/bush-protocol';
import type { MessageKey } from '@cardbush/platform/i18n';
import { RuntimeUiError } from './runtimeUiError.js';
import { isResourceAdmissionError } from './processResourceGuard.js';

/** Only for errors from local input preparation, never provider-supplied codes. */
export function assistantInputResourceError(error: unknown) {
  if (!isResourceAdmissionError(error)) return;
  const { code } = error as { code: string };
  return new RuntimeUiError(code === 'resource_memory_pressure'
    ? 'assistantRuntime.inputMemoryPressure' : 'assistantRuntime.inputResourceBusy', { code });
}

const messages = {
  quota_exhausted: { reply: 'assistantRuntime.quotaExhausted', report: 'assistantRuntime.reportQuotaExhausted' },
  tool_markup_as_text: { reply: 'assistantRuntime.toolMarkupAsText', report: 'assistantRuntime.reportToolMarkupAsText' },
} as const satisfies Record<ModelFailureCategory, { reply: MessageKey; report: MessageKey }>;

export function assistantReportFailureMessage(category?: ModelFailureCategory): MessageKey | undefined {
  return category && messages[category].report;
}

export class AssistantModelError extends RuntimeUiError {
  constructor(readonly category: ModelFailureCategory) { super(messages[category].reply); }
}

type BoundModel = Pick<ModelRequest, 'providerBinding' | 'model'>;
const bindingKey = ({ providerBinding, model }: BoundModel) => providerBinding &&
  JSON.stringify([providerBinding.bindingId, providerBinding.revision, model]);

/** An exhausted binding can keep receiving results. Hold their automatic
 * reports while an explicit reply or retry can test the binding again. */
export class AssistantModelFailures {
  private readonly exhausted = new Set<string>();

  error(model: BoundModel, code: string) {
    const category = modelFailureCategory(code);
    const key = bindingKey(model);
    if (key && category === 'quota_exhausted') this.exhausted.add(key);
    return category && new AssistantModelError(category);
  }

  backgroundReportError(model: BoundModel) {
    const key = bindingKey(model);
    return key && this.exhausted.has(key) ? new AssistantModelError('quota_exhausted') : undefined;
  }

  accept(model: BoundModel) {
    const key = bindingKey(model);
    if (key) this.exhausted.delete(key);
  }

  reset() { this.exhausted.clear(); }
}
