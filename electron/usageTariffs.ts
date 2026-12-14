import type { UsageContext } from './usageTypes';

/** All amounts are integer nano-USD. Earlier versions stay available for corrections.
 * Omit startsAt only for the original baseline. New prices get a new id and UTC date. */
export interface UsageTariff {
  readonly id: string;
  readonly source: NonNullable<UsageContext['source']>;
  readonly model: string;
  readonly tiers: readonly string[];
  readonly startsAt?: string;
  readonly webSearch: number;
  readonly rates: readonly {
    readonly minInput: number;
    readonly ordinary: number;
    readonly cached: number;
    readonly written: number;
    readonly generated: number;
  }[];
}

// https://developers.openai.com/api/docs/models/gpt-6.3-astra
// https://developers.openai.com/api/docs/pricing
export const usageTariffs: readonly UsageTariff[] = [
  {
    id: 'openai-standard-30m-2026-12-14',
    source: 'openai_api',
    model: 'gpt-6.3-astra',
    tiers: ['default', 'standard'],
    webSearch: 10_000_000,
    // The Responses adapter uses default 30m retention, without explicit breakpoints.
    rates: [
      { minInput: 0, ordinary: 8000, cached: 400, written: 10000, generated: 40000 },
      { minInput: 272_001, ordinary: 16000, cached: 800, written: 20000, generated: 60000 },
    ],
  },
];
