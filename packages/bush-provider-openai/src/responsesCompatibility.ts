import type { ResponseCreateParamsStreaming, ResponseInputItem } from "openai/resources/responses/responses";
import type { ModelEvent } from "@cardbush/bush-protocol";

/** Policy observation, not a claim that every individual extension is unsupported. */
export const RESPONSES_COMPATIBILITY_CAPABILITY = "responses_generation_compatibility";

type Failure = Extract<ModelEvent, { kind: 'response_failed' }>;

function isUnsupported(failure: Failure) {
  const code = failure.code.toLowerCase();
  const message = failure.message;
  return /(?:unsupported|not_supported|not_implemented|unknown_(?:parameter|field|tool|type)|unrecognized_(?:parameter|field|tool|type))/.test(code) ||
    /\b(?:unsupported|not supported|does not support|not implemented|unknown (?:parameter|field|tool|type)|unrecognized (?:parameter|field|tool|type))\b/i.test(message);
}

/** A gateway can reject a function parameter without rejecting web search. */
export function webSearchRejected(failure: Failure, params: ResponseCreateParamsStreaming, parameter?: string | null) {
  if (!params.tools?.some(tool => tool.type === 'web_search') || failure.retryable ||
      (failure.status !== undefined && ![400, 422].includes(failure.status))) return false;
  const match = parameter?.match(/^tools(?:\[(\d+)\]|\.(\d+))(?:\.type)?$/);
  if (match && params.tools[Number(match[1] ?? match[2])]?.type !== 'web_search') return false;
  if (parameter && !match && !['tools', 'web_search'].includes(parameter)) return false;
  if (!match && parameter !== 'web_search' && !/\bweb_search\b/i.test(failure.message)) return false;
  return isUnsupported(failure) || failure.code === 'invalid_tool_type' ||
    (failure.code === 'invalid_value' && !!match && parameter?.endsWith('.type') === true);
}

/** A fallback can only address an explicitly rejected feature present on the wire.
 * HTTP/auth/transport failures and ordinary input validation are not that evidence. */
export function responsesCompatibilityRejection(
  failure: Failure,
  params: ResponseCreateParamsStreaming,
  parameter?: string | null,
): boolean {
  if (failure.retryable || (failure.status !== undefined && ![400, 422].includes(failure.status))) return false;
  if (parameter && /\b(?:parameters|schema)\b/i.test(parameter)) return false;
  if (!isUnsupported(failure)) return false;
  const message = failure.message;
  const feature = `${parameter ?? ''} ${message}`;
  const toolTypeIndex = parameter?.match(/^tools(?:\[(\d+)\]|\.(\d+))\.type$/);
  const rejectedNativeTool = toolTypeIndex && params.tools?.[Number(toolTypeIndex[1] ?? toolTypeIndex[2])]?.type === 'tool_search';
  if (params.tools?.some(tool => tool.type === 'tool_search') &&
      (/\b(?:tool_search|additional_tools)\b/i.test(feature) || rejectedNativeTool)) return true;
  if (params.previous_response_id && /\bprevious_response_id\b/i.test(feature)) return true;
  if (params.store && /\bstore\b/i.test(feature)) return true;
  return /\b(?:function_call_output|tool[_ ](?:output|result))\b/i.test(feature) && /\b(?:image|input_image)\b/i.test(feature) &&
    Array.isArray(params.input) && params.input.some(item => item.type === 'function_call_output' &&
      Array.isArray(item.output) && item.output.some(part => part.type === 'input_image'));
}

/** Portable tool images follow the complete result batch and retain call attribution. */
export function compatibleToolImageProjection() {
  const pending = new Set<string>();
  const observations: ResponseInputItem[] = [];
  return (items: ResponseInputItem[]): ResponseInputItem[] => {
    const projected = items.map((item): ResponseInputItem => {
      if (item.type === "function_call") pending.add(item.call_id);
      if (item.type !== "function_call_output") return item;
      if (item.call_id) pending.delete(item.call_id);
      if (!Array.isArray(item.output) || !item.output.some(part => part.type === "input_image")) return item;
      const images = item.output.filter(part => part.type === "input_image");
      observations.push({ type: "message", role: "user", content: [
        { type: "input_text", text: `[tool_image_observation data]\n${JSON.stringify({ source: "tool_output", call_id: item.call_id })}` },
        ...images.map(image => ({ type: "input_image" as const, image_url: image.image_url,
          file_id: image.file_id, detail: image.detail ?? "auto" })),
      ] });
      return { ...item, output: item.output.filter(part => part.type === "input_text").map(part => part.text).join("\n") };
    });
    return pending.size ? projected : [...projected, ...observations.splice(0)];
  };
}
