import type { IndividuationSettings, ModelMessage, ToolCall } from '@cardbush/bush-protocol';

type MemorySwitches = Pick<IndividuationSettings, 'habits' | 'predictions'>;
const hidden = JSON.stringify({ status: 'disabled' });

function object(text: string): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(text);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch { /* Older tool results may contain text instead of JSON. */ }
}

function enabled(kind: unknown, settings: MemorySwitches) {
  if (kind === 'habit' || kind === 'feedback') return settings.habits;
  if (kind === 'prediction') return settings.predictions;
  return settings.habits && settings.predictions;
}

export function projectMemoryLookup(content: string, settings: MemorySwitches): string {
  if (settings.habits && settings.predictions) return content;
  const value = object(content);
  if (!Array.isArray(value?.memories)) return hidden;
  const disabled = [!settings.habits && 'habit', !settings.predictions && 'prediction'].filter(Boolean);
  const recordedDisabled = Array.isArray(value.disabled_categories) ? value.disabled_categories : [];
  if (disabled.every(kind => recordedDisabled.includes(kind))) return content;
  const memories = value.memories.filter(row => row && enabled(row.kind, settings));
  if (!value.memories.length && !value.matched_count && !value.omitted) return content;
  if (!memories.length) return hidden;
  if (memories.length === value.memories.length && !value.omitted &&
      value.matched_count === memories.length && !value.next_cursor) return content;
  return JSON.stringify({ status: 'ok', ...(typeof value.reference === 'string' ? { reference: value.reference } : {}),
    memories, matched_count: memories.length, count_capped: false, disabled_categories: disabled });
}

function invocation(call: Pick<ToolCall, 'name' | 'argumentsText'>) {
  if (call.name !== 'call_tool' && call.name !== 'revise_memory' && call.name !== 'summary_for_user') {
    return { name: call.name, args: undefined, envelope: undefined };
  }
  const args = object(call.argumentsText);
  if (call.name === 'call_tool') {
    return { name: args?.name, args: args?.arguments as Record<string, unknown> | undefined, envelope: args };
  }
  return { name: call.name, args, envelope: undefined };
}

export function isMemoryHistoryCall(call: Pick<ToolCall, 'name' | 'argumentsText'>) {
  const { name, args } = invocation(call);
  return name === 'check_habit' || name === 'revise_memory' ||
    name === 'summary_for_user' && Boolean(args?.habit || args?.prediction);
}

function hideRevision(args: Record<string, unknown> | undefined, settings: MemorySwitches) {
  const kind = typeof args?.id === 'string' ? args.id.split('_', 1)[0] : undefined;
  const replacement = args?.replacement as { kind?: string } | undefined;
  return !enabled(kind, settings) || Boolean(replacement && !enabled(replacement.kind, settings));
}

/** Preserve call/receipt pairs and positions. Canonical history and cached
 * receipts stay available for a later Turn with different preferences. */
export function projectMemoryHistory(messages: ModelMessage[], settings: MemorySwitches,
  hideSummary: (id: string) => boolean = () => false): ModelMessage[] {
  if (settings.habits && settings.predictions) return messages;
  const calls = new Map<string, string>();
  for (const message of messages) if (message.role === 'assistant') {
    for (const call of message.toolCalls) {
      const { name, args } = invocation(call);
      if (name === 'check_habit' || name === 'revise_memory' && hideRevision(args, settings) ||
          name === 'checkpoint_context') calls.set(call.id, name);
    }
  }
  const receipts = new Map<string, string>();
  for (const message of messages) if (message.role === 'tool') {
    const name = calls.get(message.toolCallId);
    const content = name === 'check_habit' ? projectMemoryLookup(message.content, settings) :
      name === 'revise_memory' || name === 'checkpoint_context' && hideSummary(message.toolCallId) ? hidden : message.content;
    if (content !== message.content) receipts.set(message.toolCallId, content);
  }
  let changed = false;
  const result = messages.map(message => {
    if (message.role === 'user' && message.visibility === 'internal') {
      if (message.name === 'habit_reference') {
        const content = projectMemoryLookup(message.content, settings);
        if (content !== message.content) {
          changed = true;
          return { ...message, name: content === hidden ? 'memory_visibility' : message.name, content };
        }
      }
      if ((message.name === 'turn_context_summary' || message.name === 'active_turn_checkpoint') && hideSummary(message.content)) {
        changed = true;
        return { ...message, content: hidden };
      }
    }
    if (message.role === 'assistant' && message.content.startsWith('<recorded_tool_exchange>\n')) {
      const exchange = object(message.content.slice('<recorded_tool_exchange>\n'.length, -'\n</recorded_tool_exchange>'.length));
      if (Array.isArray(exchange?.entries)) {
        const entries = exchange.entries.filter(entry => !isMemoryHistoryCall({
          name: entry.tool, argumentsText: JSON.stringify(entry.arguments ?? {}),
        }));
        if (entries.length !== exchange.entries.length) {
          changed = true;
          return { ...message, content: '<recorded_tool_exchange>\n' + JSON.stringify({ ...exchange, entries }) + '\n</recorded_tool_exchange>' };
        }
      }
    }
    if (message.role === 'tool' && receipts.has(message.toolCallId)) {
      changed = true;
      return { ...message, content: receipts.get(message.toolCallId)! };
    }
    if (message.role === 'assistant') {
      let hideReasoning = false;
      const toolCalls = message.toolCalls.map(call => {
        const { name, args, envelope } = invocation(call);
        if (name === 'checkpoint_context' && hideSummary(call.id) || name === 'revise_memory' && hideRevision(args, settings) ||
            name === 'check_habit' && receipts.get(call.id) === hidden) {
          hideReasoning = true;
          return { ...call, argumentsText: JSON.stringify(envelope ? { ...envelope, arguments: {} } : {}) };
        }
        if (name !== 'summary_for_user' || !args ||
            !(!settings.habits && args.habit || !settings.predictions && args.prediction)) return call;
        const input = { ...args };
        if (!settings.habits) delete input.habit;
        if (!settings.predictions) delete input.prediction;
        hideReasoning = true;
        return { ...call, argumentsText: JSON.stringify(envelope ? { ...envelope, arguments: input } : input) };
      });
      if (hideReasoning || message.toolCalls.some(call => receipts.has(call.id))) {
        changed = true;
        const { reasoningContent: _reasoning, providerReplay: _replay, ...visible } = message;
        return { ...visible, toolCalls,
          ...(toolCalls.some(call => call.name === 'checkpoint_context' && hideSummary(call.id)) ? { content: '' } : {}) };
      }
    }
    return message;
  });
  return changed ? result : messages;
}

export function memoryScope(settings: MemorySwitches) {
  return (settings.habits ? 1 : 0) | (settings.predictions ? 2 : 0);
}

/** Scope of structured memory that may be carried into a semantic summary. */
export function historyMemoryScope(messages: ModelMessage[]) {
  const habits = projectMemoryHistory(messages, { habits: false, predictions: true }) !== messages;
  const predictions = projectMemoryHistory(messages, { habits: true, predictions: false }) !== messages;
  return memoryScope({ habits, predictions });
}

export function projectMemoryEvidence(text: string, settings: MemorySwitches): string | undefined {
  if (settings.habits && settings.predictions) return text;
  const event = object(text);
  if (event?.tool !== 'check_habit') return text;
  const receipt = projectMemoryLookup(JSON.stringify(event.receipt ?? event.fields ?? {}), settings);
  return receipt === hidden ? undefined : JSON.stringify({ tool: event.tool, call_id: event.call_id, receipt: JSON.parse(receipt) });
}
