import type { McpDiscoveryIssue, McpSnapshotResult } from '@cardbush/bush-protocol';
import { withToolFailureFacts } from '@cardbush/bush-runtime';
import { McpProcessError } from './managedStdio.js';

type Server = McpSnapshotResult['servers'][number];
type Phase = McpDiscoveryIssue['phase'];

export function startupFailure(error: unknown, phase: Phase): NonNullable<Server['lastFailure']> {
  const cause = error instanceof Error ? error.cause : undefined;
  const codeOf = (value: unknown) => value && typeof value === 'object' && 'code' in value &&
    (typeof value.code === 'string' || typeof value.code === 'number') ? String(value.code) : undefined;
  return { code: codeOf(error) ?? codeOf(cause) ?? 'mcp_startup_failed',
    message: error instanceof Error ? error.message : String(error), occurredAt: new Date().toISOString(),
    details: { ...(error instanceof McpProcessError ? error.details : {}), phase } };
}

export function mcpDiscoveryIssue(server: Server): McpDiscoveryIssue | undefined {
  if (server.health === 'ready' || server.health === 'idle' || server.updateState && server.updateState !== 'failed') return;
  const failure = server.lastFailure;
  const phase = failure?.details?.phase;
  const auth = server.health === 'auth_required' || server.health === 'configuration_required';
  const code = auth ? `mcp_${server.health}` : failure?.code ?? 'mcp_service_unavailable';
  const retryable = ['mcp_connection_timeout', 'ETIMEDOUT', 'ECONNREFUSED', 'ECONNRESET', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT'].includes(code);
  const nextAction = server.health === 'restarting' ? 'wait_for_recovery'
    : auth ? 'configure_then_reconnect' : retryable ? 'reconnect' : 'inspect_service_then_reconnect';
  return { server: server.id, code,
    phase: phase === 'handshake' || phase === 'transport' || phase === 'tool_discovery' ? phase : 'connection',
    nextAction,
    ...(typeof failure?.details?.exitCode === 'number' ? { exitCode: failure.details.exitCode } : {}) };
}

export function mcpDiscoveryError(issue: McpDiscoveryIssue, diagnostic: string) {
  const { code: causeCode, ...details } = issue;
  return withToolFailureFacts(Object.assign(new Error(`MCP service ${issue.server} is unavailable during ${issue.phase}. ${diagnostic}`), {
    code: 'mcp_discovery_unavailable', details: { ...details, availability: 'server_unavailable', causeCode, targetDispatched: false },
  }), { effects: 'none', result: 'known', recovery: 'inspect_existing' });
}
