import { usageTariffs, type UsageTariff } from './usageTariffs';
import type { UsageRecord } from './usageTypes';

type ChargeInput = Pick<UsageRecord, 'source' | 'model' | 'serviceTier' | 'inputTokens' | 'outputTokens' |
  'cachedInputTokens' | 'cacheWriteTokens' | 'webSearches'> & { recordedAt?: string };

function resolveTariff(row: ChargeInput, catalog: readonly UsageTariff[], pinned?: string) {
  const at = row.recordedAt ? Date.parse(row.recordedAt) : -Infinity;
  let selected: UsageTariff | undefined;
  for (const entry of catalog) {
    if (entry.source !== row.source || entry.model !== row.model || !entry.tiers.includes(row.serviceTier ?? 'default')) continue;
    if (pinned) {
      if (entry.id === pinned) return entry;
      continue;
    }
    if (entry.startsAt && Date.parse(entry.startsAt) > at) continue;
    if (!selected?.startsAt || (entry.startsAt && Date.parse(entry.startsAt) > Date.parse(selected.startsAt))) selected = entry;
  }
  return selected;
}

/** Price one cumulative receipt. Unknown usage or an unsupported tariff stays unpriced. */
export function priceUsage(row: ChargeInput, catalog: readonly UsageTariff[] = usageTariffs, pinned?: string) {
  const { inputTokens: input, cachedInputTokens: hit, cacheWriteTokens: write, outputTokens: output } = row;
  if (input === undefined || output === undefined || hit === undefined || hit + (write ?? 0) > input) return;
  const tariff = resolveTariff(row, catalog, pinned);
  if (!tariff) return;
  let rates: UsageTariff['rates'][number] | undefined;
  for (const rate of tariff.rates) {
    if (rate.minInput <= input && (!rates || rate.minInput > rates.minInput)) rates = rate;
  }
  if (!rates) return;
  const common = hit * rates.cached + output * rates.generated;
  const miss = input - hit;
  const cost = (writes: number) => common + (miss - writes) * rates.ordinary + writes * rates.written;
  const first = cost(write ?? 0), last = cost(write ?? miss);
  const low = Math.min(first, last), high = Math.max(first, last);
  const tools = (row.webSearches ?? 0) * tariff.webSearch;
  if (!Number.isSafeInteger(high + tools)) return;
  return { low, high, tools, tariff: tariff.id };
}
