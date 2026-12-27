import { returnedToolError } from '@cardbush/bush-protocol';
import { terminalEnvironmentDiagnostic } from './terminalEnvironmentDiagnostic.js';
import { diagnosticExcerpt } from './toolResultProjection.js';

function terminalNotice(value: Record<string, unknown>): string | undefined {
  const failure = returnedToolError('terminal_exec', value);
  if (value.state === 'disconnected' && (value.errorCode === 'terminal_runtime_shutdown' ||
      value.errorCode === 'terminal_runtime_interrupted')) return undefined;
  if (failure && value.commandStarted === false) return 'The protected command was not started. Inspect errorCode/nativeErrorCode and sandbox scope; do not treat the supervisor exit code as a command exit.';
  if (failure?.kind === 'permission') return 'The shell reported a permission denial. Check sandbox scope and OS permissions; inspect partial effects before requesting additional_permissions. Changing shells does not grant access.';
  if (failure?.code === 'terminal_working_directory_failed') return failure.message;
  if (failure?.code === 'resource_memory_limit' || failure?.code === 'resource_memory_pressure') return undefined;
  if (failure) return value.sandbox
    ? 'The command failed inside an active sandbox. Its cause is not established by the exit code or empty output. Inspect diagnostics, cwd and access scope; verify partial effects before retrying.'
    : 'The terminal tool returned, but the command failed. Inspect exitCode, error and output; verify partial effects before retrying.';
  if (value.shellDiagnostic) return 'PowerShell recorded errors which may have been caught or suppressed. Check shellDiagnostic and verify the requested effects even with exitCode 0; do not repeat completed side effects.';
  if (typeof value.stderr === 'string' && value.stderr.trim())
    return 'stderr contains diagnostic output, which may include warnings or non-terminating errors even with exitCode 0. Inspect it and verify the requested output before claiming success; do not repeat completed side effects.';
}

/** Tool-owned text presentation. Metadata is structured; text is never JSON-quoted. */
export function renderTextFields(result: unknown, fields: readonly string[]): string | undefined {
  if (!result || typeof result !== "object" || Array.isArray(result)) return undefined;
  const value = result as Record<string, unknown>;
  const texts = fields.filter((field) => typeof value[field] === "string");
  if (!texts.length) return undefined;
  const metadata = Object.fromEntries(Object.entries(value).filter(([key]) => !texts.includes(key)));
  return [
    JSON.stringify(metadata),
    ...texts.map((field) => `[${field}]\n${value[field] as string}`),
  ].join("\n\n");
}

/** A returned terminal receipt is not proof that the command achieved its goal. */
export function renderTerminalResult(result: unknown): string | undefined {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return undefined;
  const value = result as Record<string, unknown>;
  const notice = terminalNotice(value);
  const environmentDiagnostic = value.environmentDiagnostic ?? terminalEnvironmentDiagnostic(value);
  return renderTextFields({ ...value, ...(notice ? { runtime_notice: notice } : {}),
    ...(environmentDiagnostic ? { environmentDiagnostic } : {}) }, ['stdout', 'stderr']);
}

/** An idle poll carries no new stream data. Keep the process and delivery facts;
 * the native execution record still has the entire environment. */
export function renderTerminalPoll(result: unknown): string | undefined {
  const value = result as Record<string, unknown> | null;
  if (value?.state !== 'running' || value.stdout !== '' || value.stderr !== '' ||
      value.stdoutTruncated || value.stderrTruncated || value.errorCode || value.error ||
      value.shellDiagnostic || value.environmentDiagnostic) return renderTerminalResult(result);
  const { terminalSessionId, state, phase, stopRequested, durationMs, outputIdleMs,
    task_id, completion_task_id, completion_notification, result_delivery } = value;
  return JSON.stringify({ terminalSessionId, state, phase, stopRequested, durationMs, outputIdleMs,
    new_output: false, task_id, completion_task_id, completion_notification, result_delivery });
}

/** Preserve process status and diagnostic tails under the final shared ingress
 * budget, including completion notifications. Full native output stays archived. */
export function projectTerminalResult(result: unknown, maxChars: number): string | undefined {
  const full = renderTerminalResult(result);
  if (full === undefined || full.length <= maxChars) return full;
  const value = result as Record<string, unknown>;
  const essentials: Record<string, unknown> = Object.fromEntries(['state', 'phase', 'stopRequested', 'completion_notification', 'result_delivery',
    'stdoutTruncated', 'stderrTruncated', 'exitCode', 'signal', 'errorCode', 'nativeErrorCode', 'commandStarted', 'supervisorExitCode', 'sandboxPath', 'sandboxOperation', 'cwd', 'resolvedShell',
    'taskMemoryBytes', 'totalMemoryBytes', 'peakMemoryBytes'].flatMap(key => {
    const item = value[key];
    return item === null || typeof item === 'number' || typeof item === 'string' || typeof item === 'boolean'
      ? [[key, typeof item === 'string' ? item.slice(0, key === 'sandboxPath' ? 1024 : 160) : item]] : [];
  }));
  // These opaque handles are needed to observe the running command, even with no output budget.
  for (const key of ['terminalSessionId', 'task_id', 'completion_task_id']) {
    if (typeof value[key] === 'string') essentials[key] = value[key];
  }
  const diagnostic = value.shellDiagnostic as Record<string, unknown> | undefined;
  if (diagnostic?.source === 'powershell') essentials.shellDiagnostic = {
    source: 'powershell', ...(typeof diagnostic.phase === 'string' && { phase: diagnosticExcerpt(diagnostic.phase, 160) }),
    permissionDenied: diagnostic.permissionDenied === true,
  };
  const sandbox = value.sandbox as Record<string, unknown> | undefined;
  if (sandbox && ['windows-appcontainer', 'linux-bubblewrap'].includes(String(sandbox.backend))) essentials.sandbox = { backend: sandbox.backend, network: sandbox.network };
  const environmentDiagnostic = value.environmentDiagnostic ?? terminalEnvironmentDiagnostic(value);
  if (environmentDiagnostic) essentials.environmentDiagnostic = environmentDiagnostic;
  const notice = terminalNotice(value);
  let minimum = JSON.stringify({ ...essentials, ...(notice ? { runtime_notice: notice } : {}) });
  // The registry accepts at most 1024 characters at zero budget. Long environment
  // metadata must not force the whole running receipt, including its handles, out.
  if (minimum.length > 1024 && value.state === 'running' && maxChars < minimum.length) {
    const { terminalSessionId, task_id, completion_task_id, completion_notification, result_delivery,
      state, phase, stopRequested, stdoutTruncated, stderrTruncated } = essentials;
    minimum = JSON.stringify({ terminalSessionId, task_id, completion_task_id, completion_notification, result_delivery,
      state, phase, stopRequested, stdoutTruncated, stderrTruncated });
  }
  if (maxChars <= minimum.length) return minimum;
  const fields = ['error', 'stderr', 'stdout'].filter(key => typeof value[key] === 'string' && (value[key] as string).length > 0);
  const fullMetadata = JSON.stringify({ ...Object.fromEntries(Object.entries(value).filter(([key]) => !fields.includes(key))),
    ...(environmentDiagnostic ? { environmentDiagnostic } : {}) });
  const metadata = fullMetadata.length <= Math.floor(maxChars / 3)
    ? JSON.stringify({ ...JSON.parse(fullMetadata), ...(notice ? { runtime_notice: notice } : {}) })
    : minimum;
  let available = Math.max(0, maxChars - metadata.length - fields.reduce((sum, key) => sum + key.length + 5, 0));
  const sections: string[] = [];
  for (const [index, key] of fields.entries()) {
    const text = value[key] as string;
    // Give diagnostics first claim on space, leaving room for stdout's tail.
    const budget = index === fields.length - 1 ? available : Math.min(text.length, Math.floor(available * 0.6));
    const excerpt = diagnosticExcerpt(text, budget, key === 'stdout' ? 0.5 : 0.2);
    available -= excerpt.length;
    sections.push(`[${key}]\n${excerpt}`);
  }
  const preview = [metadata, ...sections].join('\n\n');
  return preview.length <= maxChars ? preview : minimum;
}
