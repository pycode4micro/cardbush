import {
  PRODUCT_DELIVERY_GUIDANCE, SOURCE_BINDING_INSTRUCTIONS, withoutReportDeliveryPreface, type ModelMessage,
} from '@cardbush/bush-protocol';
import { internalObservations } from './environmentEncoding.js';

// Only these internal text channels describe persistent settings. Keep time,
// assignments, user messages, attachments and other turn-scoped facts verbatim.
const channelsByScope = {
  session: ['conversation_preferences', 'source_preference', 'individuation_preference', 'delivery_guidance'],
  assistant: ['assistant_profile', 'confirmed_preferences', 'registered_user_profile', 'individuation_preference'],
};
type Scope = keyof typeof channelsByScope;
type Preference = Extract<ModelMessage, { role: 'user' }> & { name: string };

export function isPreference(message: ModelMessage, scope: Scope): message is Preference {
  return message.role === 'user' && message.visibility === 'internal' && !message.images?.length &&
    !!message.name && channelsByScope[scope].includes(message.name) &&
    // The standalone report policy is a separate, frozen child prefix.
    (message.name !== 'delivery_guidance' || !!withoutReportDeliveryPreface(message.content));
}

function latest(history: readonly ModelMessage[], scope: Scope) {
  const facts = new Map<string, Preference>();
  for (const message of internalObservations(history)) {
    if (isPreference(message, scope) && !facts.has(message.name)) facts.set(message.name, message);
    if (facts.size === channelsByScope[scope].length) break;
  }
  return facts;
}

export function latestPreferences(history: readonly ModelMessage[], scope: Scope) {
  return [...latest(history, scope).values()].reverse();
}

/** Filter only the new suffix, in order. A → B → A must emit both changes. */
export function preferenceDelta(history: readonly ModelMessage[], scope: Scope) {
  const visible = latest(history, scope);
  return (message: ModelMessage) => {
    if (!isPreference(message, scope)) return true;
    const previous = visible.get(message.name);
    if (previous?.content === message.content) return false;
    // Forks can inherit both blocks together. Only this exact product template
    // covers the child block, never the reverse or a quotation in task text.
    if (message.name === 'delivery_guidance' && message.content === SOURCE_BINDING_INSTRUCTIONS &&
        previous && withoutReportDeliveryPreface(previous.content) === PRODUCT_DELIVERY_GUIDANCE) return false;
    visible.set(message.name, message);
    return true;
  };
}

/** Rehydrate missing facts in their original relative order before admission.
 * A mention in a summary or a tool result cannot stand in for a live setting. */
export function missingPreferences(before: readonly ModelMessage[], retained: readonly ModelMessage[], scope: Scope) {
  return latestPreferences(before, scope).filter(preferenceDelta(retained, scope));
}
