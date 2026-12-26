import { terminalToolOutcome } from '@cardbush/bush-protocol';

// Only the Runtime's command receipts have this presentation contract. A
// plugin may legitimately return JSON containing "state" or "stdout".
export function terminalReceipt(name: string, value: unknown, manifest: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  if (manifest && typeof manifest === 'object' && 'owner' in manifest &&
      manifest.owner !== 'runtime_workspace' && manifest.owner !== 'runtime') return;
  const result = value as Record<string, unknown>;
  if (manifest && typeof manifest === 'object' && 'operation' in manifest &&
      typeof manifest.operation === 'string' && /^terminal\.(execute|poll|write|stop|completion)$/.test(manifest.operation) &&
      typeof result.terminalSessionId === 'string') return result;
  const tool = name === 'exec_command' ? 'terminal_exec' : name === 'write_stdin' ? 'terminal_write' : name;
  if (terminalToolOutcome(tool, result)) return result;
}

export function toolResultOutput(name: string, value: unknown, manifest: unknown): string {
  // Keep one native receipt. The open detail reads its streams on demand.
  if (terminalReceipt(name, value, manifest)) return '';
  if (typeof value === 'string') return value;
  return JSON.stringify(value, null, 2) ?? 'null';
}
