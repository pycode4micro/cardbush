export const agentBusyMessage = 'Wait for this Agent’s tasks to finish or stop them first.';

export const modelReadinessCodes: ReadonlySet<string> = new Set([
  'product_model_not_configured', 'product_model_credential_missing', 'invalid_model_configuration',
  'credential_key_file_required', 'credential_key_invalid', 'credential_key_file_unavailable_or_not_private',
  'credential_key_must_be_external', 'credential_config_redirected', 'credential_decryption_failed',
  'credential_protection_failed',
]);

/** A temporary scheduling conflict, not a failed task or configuration. */
export class AgentBusyError extends Error {
  readonly code = 'agent_busy';
  constructor() { super(agentBusyMessage); }
}

export class AgentWebFileUnavailableError extends Error {
  readonly code = 'web_file_unavailable';
  constructor() { super('File unavailable.'); }
}

export function isAgentWebFileUnavailable(error: unknown): error is AgentWebFileUnavailableError {
  return error instanceof Error && 'code' in error && error.code === 'web_file_unavailable';
}
