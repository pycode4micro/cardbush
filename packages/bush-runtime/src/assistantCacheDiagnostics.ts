import { z } from 'zod';
import { cacheChainStateSchema, type ProviderInputProjection } from '@cardbush/bush-protocol';
import { CacheChainTracker } from './cacheChainTracker.js';

const maxRecords = 32;
const count = z.int().nonnegative();
const recordSchema = z.object({
  ordinal: count, attempt: count, closeout: z.boolean(),
  transport: z.enum(['full', 'continuation']),
  prefix: z.enum(['initial', 'format_changed', 'changed', 'preserved']),
  previous: count, shared: count, appended: count,
  parametersChanged: z.boolean(), toolsChanged: z.boolean().optional(), choiceChanged: z.boolean().optional(),
  routingChanged: z.boolean().optional(), toolsDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  inputTokens: count.optional(), cachedInputTokens: count.optional(), outputTokens: count.optional(),
});
type Record = z.infer<typeof recordSchema>;

// Keep one full baseline plus a bounded, content-free summary of actual wire
// attempts in the same journal file. Old snapshots have no recent entries.
export const assistantCacheState = cacheChainStateSchema.extend({
  recent: z.array(recordSchema).max(maxRecords).catch([]),
});
type State = z.infer<typeof assistantCacheState>;

export class AssistantCacheDiagnostics extends CacheChainTracker {
  private readonly recent: Record[];
  private previousRouting?: ProviderInputProjection['cacheRouting'];
  private pending?: Record;

  constructor(state?: State) {
    super(state);
    this.recent = state?.recent.slice() ?? [];
    this.previousRouting = state?.providerInput?.cacheRouting;
  }

  beginAttempt() { this.pending = undefined; }

  project(projection: ProviderInputProjection, attempt: number, closeout: boolean) {
    const observation = this.observeProviderInput(projection);
    const { changedParameters, prefixComparisonAvailable, projectionFormatChanged, frozenPrefixBreak } = observation;
    const routing = projection.cacheRouting, previous = this.previousRouting;
    this.previousRouting = routing;
    const tools = projection.parameterDigests.tools;
    this.pending = {
      ordinal: observation.requestOrdinal, attempt, closeout, transport: observation.transport,
      prefix: projectionFormatChanged ? 'format_changed' : !prefixComparisonAvailable ? 'initial' :
        frozenPrefixBreak ? 'changed' : 'preserved',
      previous: observation.previousMessageCount, shared: observation.sharedPrefixMessages, appended: observation.appendedMessages,
      parametersChanged: Boolean(observation.parametersChanged),
      ...(prefixComparisonAvailable && { toolsChanged: changedParameters.includes('tools'), choiceChanged: changedParameters.includes('tool_choice') }),
      ...(routing && previous && { routingChanged: routing.mode !== previous.mode ||
        (routing.mode === 'session' && previous.mode === 'session' && routing.keyDigest !== previous.keyDigest) }),
      ...(tools && /^[a-f0-9]{64}$/.test(tools) && { toolsDigest: tools }),
    };
    this.recent.push(this.pending);
    if (this.recent.length > maxRecords) this.recent.shift();
    return observation;
  }

  usage(usage: Pick<Record, 'inputTokens' | 'cachedInputTokens' | 'outputTokens'>) {
    if (!this.pending) return;
    const { inputTokens, cachedInputTokens, outputTokens } = usage;
    Object.assign(this.pending, { inputTokens, cachedInputTokens, outputTokens });
    this.pending = undefined;
  }

  override snapshot(): State {
    return { ...super.snapshot(), recent: structuredClone(this.recent) };
  }
}
