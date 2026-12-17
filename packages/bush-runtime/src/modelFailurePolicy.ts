import { modelFailureCategory, type ModelEvent } from '@cardbush/bush-protocol';

/** Classify structured failures, never keywords in provider prose. */
export type ModelFailureAction = 'retry' | 'compact_context' | 'repair_tool_call' | 'stop';
export type ModelFailureFacts = Pick<Extract<ModelEvent, { kind: 'response_failed' }>, 'code' | 'status' | 'stage'> & { retryable?: boolean };

export function isLocalModelInputFailure(error: ModelFailureFacts): boolean {
  return error.stage === 'model_input_preparation' && error.status === undefined;
}

const NON_RETRYABLE_CODES = new Set([
  'invalid_api_key', 'authentication_error', 'permission_error', 'invalid_request_error', 'invalid_prompt',
]);
const STOP_CODES = new Set(['request_aborted', 'chatgpt_account_changed']);
export type ModelRetryScope = 'route' | 'service' | 'quota';
const TRANSIENT_CODES = new Map<string, ModelRetryScope>([
  ['server_error', 'service'], ['internal_server_error', 'service'], ['api_error', 'service'],
  ['overloaded_error', 'service'], ['service_unavailable', 'service'],
  ['rate_limit_exceeded', 'quota'], ['rate_limit_error', 'quota'],
  ['request_timeout', 'route'], ['timeout', 'route'], ['provider_timeout', 'route'],
  ['provider_connection_error', 'route'], ['provider_stream_incomplete', 'route'], ['provider_terminal_event_missing', 'route'],
]);

export function isToolCallValidationFailure(error: { code: string }): boolean {
  return ['incomplete_tool_call', 'provider_tool_call_incomplete',
    'provider_tool_call_changed', 'provider_tool_search_invalid'].includes(error.code);
}

export function isContextLengthFailure(error: { code: string; status?: number }): boolean {
  return (error.status === undefined || [400, 413, 422].includes(error.status)) &&
    ['context_length_exceeded', 'context_window_exceeded', 'max_context_length_exceeded', 'input_tokens_exceeded'].includes(error.code);
}

export function modelFailureAction(error: ModelFailureFacts): ModelFailureAction {
  if (isContextLengthFailure(error)) return 'compact_context';
  if (isToolCallValidationFailure(error) && (error.status === undefined || [400, 422].includes(error.status))) return 'repair_tool_call';
  if (STOP_CODES.has(error.code) || modelFailureCategory(error.code)) return 'stop';
  // HTTP status is authoritative, including when an SDK supplies a socket-like
  // code or a caller accidentally sets retryable=true on a permanent refusal.
  if (error.status !== undefined) {
    // A provider may further refuse retry (for example a plan entitlement limit).
    // It cannot turn a permanent HTTP status into a transient failure.
    return error.retryable !== false && ([408, 409, 429].includes(error.status) ||
      (error.status >= 500 && error.status <= 599 && ![501, 505].includes(error.status))) ? 'retry' : 'stop';
  }
  if (NON_RETRYABLE_CODES.has(error.code)) return 'stop';
  return (error.retryable ?? TRANSIENT_CODES.has(error.code)) ? 'retry' : 'stop';
}

/** Only share failures with an established scope. Other recoveries stay local to the round. */
export function modelRetryScope(error: ModelFailureFacts & { diagnostics?: { causeCodes?: readonly string[] } }): ModelRetryScope | undefined {
  if (modelFailureAction(error) !== 'retry') return;
  if (error.status !== undefined) {
    if (error.status === 429) return 'quota';
    if (error.status >= 500) return 'service';
    if (error.status === 408) return 'route';
    return;
  }
  return TRANSIENT_CODES.get(error.code) ?? (error.diagnostics?.causeCodes?.includes(error.code) ? 'route' : undefined);
}
