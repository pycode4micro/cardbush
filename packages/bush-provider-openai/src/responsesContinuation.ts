import { createHash } from 'node:crypto';
import type { ModelEvent, ModelImageInput, ModelRequest } from "@cardbush/bush-protocol";
import type { ResponseCreateParamsStreaming } from "openai/resources/responses/responses";
import { imageInputBlocks, imageInputFingerprint } from './imageInputFingerprint.js';

/** A missing stored response invalidates this anchor, not the endpoint's capabilities. */
export function responsesContinuationMissing(
  failure: Extract<ModelEvent, { kind: "response_failed" }>,
  params: ResponseCreateParamsStreaming,
  parameter?: string | null,
): boolean {
  if (!params.previous_response_id || failure.retryable ||
      (failure.status !== undefined && ![400, 404].includes(failure.status))) return false;
  if (parameter && parameter !== "previous_response_id") return false;
  const code = failure.code.split(".").at(-1)!.replace(/[_-]/g, "").toLowerCase();
  if (["previousresponsenotfound", "previousresponseidnotfound", "previousresponseexpired", "previousresponseidexpired"].includes(code)) return true;
  const refersToPrevious = parameter === "previous_response_id" || /\bprevious[ _]response(?:[ _]id)?\b/i.test(failure.message);
  return refersToPrevious && /\b(?:not found|no response found|could not be found|does not exist|expired|no longer available)\b/i.test(failure.message);
}

export function responseImageBlock(image: ModelImageInput) {
  return { type: 'input_image' as const, image_url: image.url, detail: image.detail ?? 'auto' };
}

/** The proven case uses immutable inline images in the stored prefix. A URL
 * still subject to provider-side fetch is not equivalent replay evidence. */
export function storedInlineImageDigests(request: ModelRequest): string[] {
  const blocks = request.messages.slice(0, request.providerState?.inputMessageOffset ?? 0).flatMap(message =>
    'images' in message ? (message.images ?? []).filter(image => /^data:image\//i.test(image.url)).map(responseImageBlock) : []);
  return [...new Set(imageInputFingerprint(blocks).digests)];
}

export function imageContinuationScope(request: ModelRequest, providerScope: string): string {
  return createHash('sha256').update(JSON.stringify([providerScope, request.sessionId])).digest('hex');
}

/** InvalidParameter by itself has no continuation semantics. Permit one
 * diagnostic replay only for a rejected continuation without any new images. */
export function responsesStoredImageRejected(
  failure: Extract<ModelEvent, { kind: 'response_failed' }>,
  params: ResponseCreateParamsStreaming,
  parameter?: string | null,
): boolean {
  return Boolean(params.previous_response_id) && !failure.retryable && failure.status === 400 && failure.code === 'InvalidParameter' &&
    (!parameter || parameter === 'previous_response_id') && imageInputBlocks(params.input).next().done === true;
}
