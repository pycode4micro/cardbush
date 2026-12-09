import { containsReportDeliveryPolicy, withoutReportDeliveryPreface, type ModelMessage } from '@cardbush/bush-protocol';

export function isDeliveryGuidance(message: ModelMessage): message is Extract<ModelMessage, { role: 'user' }> {
  return message.role === 'user' && message.name === 'delivery_guidance' && message.visibility === 'internal';
}

export function hasReportDeliveryPolicy(messages: readonly ModelMessage[]): boolean {
  return messages.some(message => (message.role === 'system' || message.role === 'developer' || isDeliveryGuidance(message))
    && containsReportDeliveryPolicy(message.content));
}

export function withoutReportDeliveryPolicy(message: ModelMessage): ModelMessage {
  if (!isDeliveryGuidance(message)) return message;
  const content = withoutReportDeliveryPreface(message.content);
  return content === message.content ? message : { ...message, content };
}

export function projectReportDeliveryPrefix(messages: ModelMessage[]): ModelMessage[] {
  let seen = hasReportDeliveryPolicy(messages.filter(message => !isDeliveryGuidance(message)));
  return messages.flatMap<ModelMessage>(message => {
    if (!isDeliveryGuidance(message)) return [message];
    const remaining = withoutReportDeliveryPreface(message.content);
    if (remaining === message.content) return [message];
    if (!seen) { seen = true; return [message]; }
    return remaining ? [{ ...message, content: remaining }] : [];
  });
}
