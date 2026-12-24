import { z } from 'zod';
import { BrowserConnectorError } from './bridgeClient.js';
import { evaluate, type PageCommand } from './pageCapture.js';

const resourceType = z.enum(['fetch', 'xmlhttprequest', 'script', 'img', 'link', 'css', 'iframe', 'other']);
export const resourceFilter = {
  resourceType: resourceType.optional(),
  status: z.number().int().min(100).max(599).optional(),
  after: z.number().nonnegative().optional().describe('Only resources started at or after this document-relative time in ms. Use the previous observedAt with its timeOrigin.'),
  timeOrigin: z.number().nonnegative().optional().describe('Document timeOrigin returned by list_network_requests. Reject a stale observation after navigation.'),
};
export const resourceSchema = z.object({ ...resourceFilter, limit: z.number().int().min(1).max(50).default(20) }).strict();
const receipt = z.object({
  timeOrigin: z.number().nonnegative(), observedAt: z.number().nonnegative(),
  items: z.array(z.object({
    resourceType, sameOrigin: z.boolean(), start: z.number().nonnegative(),
    duration: z.number().nonnegative(), status: z.number().int().min(100).max(599).nullable(),
  })).max(50),
});

// Use the selected document's existing timing buffer. Never subscribe to
// browser-wide network traffic or transport URLs, bodies or credentials.
export async function pageResources(command: PageCommand, filter: z.infer<typeof resourceSchema>) {
  if (filter.after !== undefined && filter.timeOrigin === undefined)
    throw new BrowserConnectorError('network_marker_incomplete', 'Pass timeOrigin from the same observation as after.');
  const result = await evaluate(command, `(() => {
    const filter = ${JSON.stringify(filter)};
    const observedAt = performance.now(), items = [];
    const entries = performance.getEntriesByType('resource');
    for (let i = entries.length - 1; i >= 0 && items.length < filter.limit; i--) {
      const entry = entries[i];
      if (entry.startTime < (filter.after ?? 0)) continue;
      const resourceType = ${JSON.stringify(resourceType.options)}.includes(entry.initiatorType) ? entry.initiatorType : 'other';
      if (filter.resourceType && resourceType !== filter.resourceType) continue;
      let url;
      try { url = new URL(entry.name); } catch { continue; }
      if (!['http:', 'https:'].includes(url.protocol)) continue;
      const sameOrigin = url.origin === location.origin;
      const status = sameOrigin && entry.responseStatus || null;
      if (filter.status && status !== filter.status) continue;
      items.push({resourceType,sameOrigin,status,start:entry.startTime,duration:Math.round(entry.duration)});
    }
    return {timeOrigin:performance.timeOrigin, observedAt, items};
  })()`).catch(error => {
    if (error instanceof BrowserConnectorError && error.code === 'javascript_exception')
      throw new BrowserConnectorError('network_observation_invalid', 'The resource timing buffer is unavailable.');
    throw error;
  });
  const parsed = receipt.safeParse(result);
  if (!parsed.success) throw new BrowserConnectorError('network_observation_invalid', 'The page did not provide valid resource timing data.');
  if (filter.timeOrigin !== undefined && parsed.data.timeOrigin !== filter.timeOrigin)
    throw new BrowserConnectorError('wait_document_changed', 'The page changed. Take a new network observation before waiting.');
  // The page can override performance APIs. Reapply the privacy boundary
  // and filters to the projected fields before treating them as observations.
  const items = parsed.data.items
    .map(item => item.sameOrigin ? item : { ...item, status: null })
    .filter(item => item.start >= (filter.after ?? 0) && (!filter.resourceType || item.resourceType === filter.resourceType)
      && (!filter.status || item.status === filter.status))
    .slice(0, filter.limit);
  return { ...parsed.data, items };
}
