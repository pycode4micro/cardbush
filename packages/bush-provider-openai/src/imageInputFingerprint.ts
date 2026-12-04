import { createHash } from 'node:crypto';
import type { ProviderInputProjection } from '@cardbush/bush-protocol';

/** Inspect only actual input blocks, never JSON inside text or tool schemas. */
export function* imageInputBlocks(input: unknown): IterableIterator<Record<string, unknown>> {
  if (Array.isArray(input)) {
    for (const item of input) yield* imageInputBlocks(item);
    return;
  }
  if (!input || typeof input !== 'object') return;
  const block = input as Record<string, unknown>;
  if (block.type === 'input_image' || block.type === 'image_url' || block.type === 'image') {
    yield block;
    return;
  }
  yield* imageInputBlocks(block.content);
  yield* imageInputBlocks(block.output);
}

export function imageInputFingerprint(input: unknown): NonNullable<ProviderInputProjection['images']> {
  const digests: string[] = [];
  let remoteCount = 0;
  for (const block of imageInputBlocks(input)) {
    // Include detail/source options as well as bytes. Only hashes are retained.
    digests.push(createHash('sha256').update(JSON.stringify(block)).digest('hex'));
    const source = block.source as { url?: string } | undefined;
    const image = block.image_url;
    const url = typeof image === 'string' ? image
      : image && typeof image === 'object' ? (image as { url?: string }).url : source?.url;
    // An unchanged remote URL does not prove the provider fetched identical pixels.
    if (typeof url === 'string' && /^https?:\/\//i.test(url)) remoteCount++;
  }
  return { digests, remoteCount };
}
