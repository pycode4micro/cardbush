import { z } from 'zod';

// Character ranges refer to the unmodified assistant text, never to rendered HTML.
export const webCitationSchema = z.object({
  start: z.number().int().nonnegative(),
  end: z.number().int().nonnegative(),
  url: z.string().max(8192),
});
export type WebCitation = z.infer<typeof webCitationSchema>;

/** Project only at the display boundary. Never edit provider replay or model input. */
export function withWebCitations(text: string, citations?: readonly WebCitation[], offset = 0): string {
  if (!citations?.length) return text;
  const parts: string[] = [];
  let cursor = 0;
  const seen = new Set<string>();
  for (const citation of [...citations].sort((a, b) => a.end - b.end)) {
    const start = citation.start - offset, end = citation.end - offset;
    if (start < 0 || start > end || end > text.length) continue;
    const url = URL.parse(citation.url);
    if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password) continue;
    const key = end + ':' + url.href;
    if (seen.has(key)) continue;
    seen.add(key);
    // The API may have already included a Markdown link for this annotation.
    const range = text.slice(start, end);
    if (range.includes('](') && (range.includes(citation.url) || range.includes(url.href))) continue;
    const host = url.hostname.replace(/^www\./, '').replace(/[[\]\\]/g, '\\$&');
    const href = url.href.replace(/[<>()|\\]/g, char => '%' + char.charCodeAt(0).toString(16));
    parts.push(text.slice(cursor, end), ' [', host, '](<', href, '>)');
    cursor = end;
  }
  return parts.length ? parts.join('') + text.slice(cursor) : text;
}
