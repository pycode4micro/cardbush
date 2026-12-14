import { modelApiBaseURL, SIWC } from '@cardbush/bush-protocol';
import type { ModelProviderConfig } from '@cardbush/bush-provider-openai';
import type { ModelProvider } from '@cardbush/bush-runtime';
import type { ModelNetwork } from './modelNetwork.mjs';
import { modelTarget } from './modelRoute.mjs';
import { usageRecordingProvider } from './usageRecordingProvider.mjs';
import type { UsageRecord } from './usageTypes.js';

/** Compose the SDK, optional usage observer and shared network admission for one immutable binding. */
export function bindDesktopModelProvider(network: ModelNetwork, config: ModelProviderConfig,
  create: (config: ModelProviderConfig) => ModelProvider, record?: (row: UsageRecord) => void): ModelProvider {
  const adapter = config.adapter ?? 'openai_responses';
  const base = config.chatGpt ? SIWC.resource : modelApiBaseURL(adapter, config.baseURL);
  const target = modelTarget(base, adapter, config.chatGpt?.accountId ?? config.apiKey);
  const source = config.chatGpt ? 'chatgpt' : adapter === 'openai_responses' && base === modelApiBaseURL(adapter)
    ? 'openai_api' : 'custom';
  return network.bind(target, (fetch, dispatchCount) => {
    const provider = create({ ...config, fetch });
    return record ? usageRecordingProvider(provider, record, source, dispatchCount) : provider;
  });
}
