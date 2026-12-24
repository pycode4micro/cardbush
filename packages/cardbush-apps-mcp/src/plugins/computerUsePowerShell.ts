import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createInterface } from 'node:readline';
import { addComputerUseTimings } from './computerUseTimings.js';

const execFileAsync = promisify(execFile);
const bootstrap = [
  "$ErrorActionPreference = 'Stop'",
  '$cardbushUtf8 = [System.Text.UTF8Encoding]::new($false)',
  '[Console]::InputEncoding = $cardbushUtf8',
  '[Console]::OutputEncoding = $cardbushUtf8',
  '$OutputEncoding = $cardbushUtf8',
  "if ($env:CARDBUSH_PREPARE_FOREGROUND -eq '1') { Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Application]::DoEvents() }",
  "[Console]::Error.WriteLine('CARDBUSH_NATIVE_READY')",
  '& ([ScriptBlock]::Create($cardbushUtf8.GetString([Convert]::FromBase64String([Console]::In.ReadLine()))))',
].join('\n');
const encodedBootstrap = Buffer.from(bootstrap, 'utf16le').toString('base64');

const actionPrefix = 'CARDBUSH_ACTION_COMPLETED:';
const timingPrefix = 'CARDBUSH_NATIVE_TIMINGS:';

export function computerUsePowerShellParameters(values: Record<string, string>): string {
  return Object.entries(values).map(([key, value]) => {
    if (!/^CARDBUSH_[A-Z0-9_]+$/.test(key)) throw new Error('Invalid Computer Use parameter name.');
    // Windows PowerShell also accepts smart quotes as string delimiters.
    // Preserve localized text literally instead of passing it to its parser.
    if (/[\u2018-\u201b]/u.test(value)) {
      return `$script:${key} = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(value).toString('base64')}'))`;
    }
    return `$script:${key} = '${value.replaceAll("'", "''")}'`;
  }).join('\n');
}

/** One request owns one short-lived process. The optional ACK handshake releases
 * input control before observation, without starting another PowerShell host. */
export async function runComputerUsePowerShell(script: string, options: {
  cwd: string;
  env: NodeJS.ProcessEnv;
  parameters?: Record<string, string>;
  signal?: AbortSignal;
  timeoutMs: number;
  onSample?: (sample: Record<string, unknown>) => Promise<boolean>;
  afterAction?: (acknowledgement: Record<string, unknown>) => Promise<void>;
  beforeExecute?: (processId: number) => Promise<Record<string, string>>;
}): Promise<string> {
  // Script-local values travel through stdin too. Assigning a large payload to
  // $env would still hit Windows' 32K per-environment-variable limit.
  const parameters = computerUsePowerShellParameters(options.parameters ?? {});
  const started = performance.now();
  addComputerUseTimings({ process_count: 1 });
  const execution = execFileAsync('powershell.exe', [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass',
    '-EncodedCommand', encodedBootstrap,
  ], {
    windowsHide: true,
    timeout: options.timeoutMs,
    signal: options.signal,
    maxBuffer: 8 * 1024 * 1024,
    encoding: 'utf8',
    cwd: options.cwd,
    env: { ...options.env, ...(options.beforeExecute ? { CARDBUSH_PREPARE_FOREGROUND: '1' } : {}) },
  });
  // A PID is published before Windows has initialized the new process. Granting
  // foreground eligibility then can fail with ERROR_INVALID_PARAMETER. Wait for
  // this worker's private readiness acknowledgement and initialized input queue.
  let resolveReady: () => void = () => undefined, rejectReady: (error: Error) => void = () => undefined;
  const ready = options.beforeExecute ? new Promise<void>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; }) : undefined;
  const startupFailed = () => rejectReady(new Error('Native worker closed before readiness.'));
  execution.child.once('error', startupFailed);
  execution.child.once('exit', startupFailed);
  let acknowledged = false;
  let callbackError: unknown;
  const outputLines = createInterface({ input: execution.child.stdout! });
  outputLines.on('line', (line) => {
    if (options.onSample && line.startsWith('CARDBUSH_WAIT_SAMPLE:')) {
      void (async () => {
        try {
          const again = await options.onSample!(JSON.parse(line.slice('CARDBUSH_WAIT_SAMPLE:'.length)));
          if (execution.child.killed || !execution.child.stdin?.writable) return;
          if (again) execution.child.stdin.write('again\n');
          else execution.child.stdin.end('stop\n');
        } catch (error) { callbackError = error; execution.child.kill(); }
      })();
      return;
    }
    if (!line.startsWith(actionPrefix)) return;
    if (acknowledged || !options.afterAction) { execution.child.kill(); return; }
    acknowledged = true;
    void (async () => {
      try {
        await options.afterAction!(JSON.parse(line.slice(actionPrefix.length)) as Record<string, unknown>);
        if (!execution.child.killed) execution.child.stdin?.end('observe\n');
      } catch (error) { callbackError = error; execution.child.kill(); }
    })();
  });
  const diagnostics = createInterface({ input: execution.child.stderr! });
  diagnostics.on('line', line => {
    if (line === 'CARDBUSH_NATIVE_READY') { addComputerUseTimings({ process_start_ms: performance.now() - started }); resolveReady(); }
    if (line.startsWith(timingPrefix)) {
      try { addComputerUseTimings(JSON.parse(line.slice(timingPrefix.length))); } catch { /* Ignore malformed diagnostics. */ }
    }
  });
  const wrapped = `$script:CardBushTimings = [ordered]@{ initialization_ms=0; input_ms=0; screenshot_ms=0; uia_ms=0; settle_ms=0 }
try {
& {
${parameters}
${script}
}
} finally { [Console]::Error.WriteLine('${timingPrefix}' + ($script:CardBushTimings | ConvertTo-Json -Compress)) }`;
  const source = Buffer.from(wrapped, 'utf8').toString('base64') + '\n';
  const input = new Promise<void>((resolve, reject) => {
    const stdin = execution.child.stdin;
    if (!stdin) { execution.child.kill(); reject(new Error('PowerShell input pipe is unavailable.')); return; }
    // A spawn failure, timeout or cancellation may close the pipe during a write.
    // Handle that error as part of the same call instead of emitting it unhandled.
    stdin.once('error', error => { execution.child.kill(); reject(error); });
    const sent = (error?: Error | null) => error ? reject(error) : resolve();
    const send = (extra: Record<string, string> = {}) => {
      options.signal?.throwIfAborted();
      if (execution.child.killed) throw new Error('Native worker terminated before dispatch.');
      const data = Object.keys(extra).length ? Buffer.from(computerUsePowerShellParameters(extra) + '\n' + wrapped, 'utf8').toString('base64') + '\n' : source;
      if (options.afterAction || options.onSample) stdin.write(data, 'utf8', sent);
      else stdin.end(data, 'utf8', sent);
    };
    if (options.beforeExecute) void ready!.then(() => {
      options.signal?.throwIfAborted();
      if (execution.child.killed || !execution.child.pid) throw new Error('Native worker terminated before foreground grant.');
      return options.beforeExecute!(execution.child.pid!);
    }).then(send).catch(error => { execution.child.kill(); reject(error); });
    else { try { send(); } catch (error) { execution.child.kill(); reject(error); } }
  });
  try {
    const [{ stdout }] = await Promise.all([execution, input]);
    if (callbackError) throw callbackError;
    if (options.onSample) return '';
    return stdout.split(/\r?\n/).filter(line => !line.startsWith(actionPrefix)).join('\n');
  } catch (error) {
    if (callbackError) throw callbackError;
    if (error && typeof error === 'object' && 'stderr' in error && typeof error.stderr === 'string') {
      error.stderr = error.stderr.split(/\r?\n/).filter(line => line !== 'CARDBUSH_NATIVE_READY' && !line.startsWith(timingPrefix)).join('\n');
    }
    throw error;
  } finally { outputLines.close(); diagnostics.close(); execution.child.removeListener('error', startupFailed); execution.child.removeListener('exit', startupFailed); }
}
