import type { ModelRequest } from '@cardbush/bush-protocol';
import type { ModelStreamOptions } from '@cardbush/bush-runtime';
import { cacheEndpoint } from './promptCache.js';

// Only client functions can remain in the wire projection. The Runtime
// always has an empty execution catalog and rejects calls on this round.
export function readOnlyDeclarations(request: ModelRequest, options: ModelStreamOptions, baseURL?: string) {
  if (request.tools.length || !options.readOnlyTools?.length || options.attempts?.hasRecovery('omit_read_only_tools')) return;
  if (cacheEndpoint(baseURL)) return options.readOnlyTools;
}

export function rejectedToolChoice(failure: { status?: number; message: string; code: string }, parameter?: string | null) {
  if (failure.status !== 400 && failure.status !== 422) return false;
  if (parameter) return parameter === 'tool_choice';
  return /\btool_choice\b/i.test(failure.message) &&
    /unsupported|not[ _]supported|invalid|unknown|unrecognized/i.test(failure.code + ' ' + failure.message);
}
