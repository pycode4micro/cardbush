import { commandInvocation, decodeCommandOutput as decodeProcessOutput, type CommandShell } from '@cardbush/platform';
import { randomUUID } from 'node:crypto';
import { spawnResourceManagedProcess, reserveProcessResources, isResourceAdmissionError, type ProcessResourceGovernor, type GuardedProcess, type ProcessResourceReport } from './processResourceGuard.js';
import { commandNotStarted, withToolFailureFacts } from './toolFailureFacts.js';
import { isWithin, normalizeIdentity } from './workspaceAccessPolicy.js';
import type { ExecutionSandboxPolicy } from './executionSandbox.js';
import { decodeExclusiveResources, runtimeExclusiveResources } from './exclusiveResources.js';
import { WindowsSandboxScopePool } from './windowsSandboxScope.js';
import { WindowsTerminalSupport } from './windowsTerminalSupport.js';
import { processExecutionDeadline } from './processExecutionDeadline.js';
import { TerminalDiagnosticStream, type TerminalShellDiagnostic } from './terminalDiagnostics.js';
import { inspectHostCommand, terminalEnvironmentDiagnostic, type HostCommandLookup } from './terminalEnvironmentDiagnostic.js';

export type TerminalShell = CommandShell;
interface TerminalPollInput { sessionId: string; yieldTimeMs: number }
interface TerminalWriteInput extends TerminalPollInput { chars: string }
const STOP_CONFIRM_MS = 1_000;
// Keep the total stop budget below the desktop's six-second shutdown deadline.
const EXIT_CLEANUP_GRACE_MS = 4_000;
const MAX_TERMINAL_OUTPUT_BYTES = 1024 * 1024;

type TerminalSessionState = "running" | "exited" | "failed" | "stopped";

interface ManagedTerminalSession {
  sessionId: string;
  ownerSessionId: string;
  ownership?: TerminalTurnOwnership;
  command: string;
  cwd: string;
  shell: TerminalShell;
  shellExecutable: string;
  child: GuardedProcess['child'];
  guarded: GuardedProcess;
  pid: number | null;
  state: TerminalSessionState;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  error: string;
  errorCode?: string;
  deadlineError?: Error & { code: string };
  commandStarted?: boolean;
  nativeErrorCode?: number;
  peakMemoryBytes?: number;
  resourceDiagnostic?: ProcessResourceReport['resourceDiagnostic'];
  sandboxPath?: string;
  sandboxOperation?: string;
  supervisorExitCode?: number;
  shellDiagnostic?: TerminalShellDiagnostic;
  hostCommandLookup?: HostCommandLookup;
  startedAt: number;
  endedAt?: number;
  lastOutputAt?: number;
  revision: number;
  stopRequested: boolean;
  closed: boolean;
  processExitedAt?: number;
  stdout: Buffer[];
  stderr: Buffer[];
  stdoutBytes: number;
  stderrBytes: number;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  waiters: Set<() => void>;
  exclusiveResources: string[];
}

interface TerminalTurnOwnership {
  turnId: string;
  persistent: boolean;
}

export class TerminalSessionManager {
  readonly #sessions = new Map<string, ManagedTerminalSession>();
  // Reserve before the async spawn: simultaneous identical calls must not race.
  readonly #runningCommands = new Map<string, string>();
  readonly #resourceGovernor?: ProcessResourceGovernor;
  readonly #sandboxScopes = new WindowsSandboxScopePool();
  readonly #windowsTerminalSupport = new WindowsTerminalSupport();
  readonly #starting = new Map<Promise<void>, { ownerSessionId: string; ownership?: TerminalTurnOwnership }>();
  #closing = false;

  constructor(options: { resourceGovernor?: ProcessResourceGovernor } = {}) {
    this.#resourceGovernor = options.resourceGovernor;
  }

  hasActiveProcesses(): boolean {
    return this.#starting.size > 0 || [...this.#sessions.values()].some(terminal => terminal.state === 'running');
  }

  hasRunningWithin(root: string): boolean {
    return [...this.#sessions.values()].some(terminal => terminal.state === "running" && isWithin(root, terminal.cwd));
  }

  async #stopSessions(root?: string): Promise<void> {
    // An unconfirmed stop must neither strand siblings nor release a live sandbox.
    const results = await Promise.allSettled([...this.#sessions.values()]
      .filter(terminal => terminal.state === 'running' && (root === undefined || isWithin(root, terminal.cwd)))
      .map(terminal => this.stop(terminal.ownerSessionId, terminal.sessionId)));
    const failure = results.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
  }

  async stopWithin(root: string): Promise<void> {
    await this.#stopSessions(root);
    await this.#sandboxScopes.releaseWithin(root);
  }

  async close(): Promise<void> {
    this.#closing = true;
    await Promise.all(this.#starting.keys());
    await this.#stopSessions();
    try { await this.#sandboxScopes.close(); }
    finally { await this.#windowsTerminalSupport.close(); }
  }

  async start(input: {
    ownerSessionId: string;
    ownership?: TerminalTurnOwnership;
    command: string;
    cwd: string;
    yieldTimeMs: number;
    timeoutMs?: number;
    foregroundOnly?: boolean;
    signal?: AbortSignal;
    shell: TerminalShell;
    sandbox?: ExecutionSandboxPolicy;
    exclusiveResources?: string[];
    workspaceWrites?: { paths: string[]; validate: () => Promise<void> };
    unscopedWorkspace?: string;
  }): Promise<Record<string, unknown>> {
    if (this.#closing) throw codedError('terminal_manager_closed', 'The terminal host is shutting down.');
    let started!: () => void;
    const pending = new Promise<void>(resolve => { started = resolve; });
    this.#starting.set(pending, { ownerSessionId: input.ownerSessionId, ownership: input.ownership });
    const ready = () => { started(); this.#starting.delete(pending); };
    try { return await this.#start(input, ready); }
    finally { ready(); }
  }

  async #start(input: Parameters<TerminalSessionManager['start']>[0], ready: () => void): Promise<Record<string, unknown>> {
    const diagnosticToken = input.shell === 'powershell' || input.shell === 'powershell5' ? randomUUID().replaceAll('-', '') : undefined;
    let invocation: ReturnType<typeof commandInvocation>;
    try {
      if (input.signal?.aborted) throw abortReason(input.signal);
      invocation = commandInvocation(input.shell, input.command, undefined, diagnosticToken);
    } catch (error) {
      // Shell discovery is host preflight: neither admission nor spawn has run.
      throw withToolFailureFacts(error instanceof Error ? error : new Error(String(error)), {
        dispatch: 'not_started', effects: 'none', result: 'known', recovery: 'correct_input',
      });
    }
    const sessionId = `terminal_${randomUUID()}`;
    const exclusiveResources = decodeExclusiveResources(input.exclusiveResources);
    let releaseResources: () => void;
    try {
      releaseResources = runtimeExclusiveResources.acquire(sessionId, input.cwd, exclusiveResources, 'terminal_resource_busy', {
        paths: input.workspaceWrites?.paths,
        guardUnscoped: input.workspaceWrites !== undefined,
        unscopedWorkspace: input.unscopedWorkspace,
        sessionId: input.ownerSessionId,
      });
    } catch (error) {
      throw withToolFailureFacts(error instanceof Error ? error : new Error(String(error)), {
        dispatch: 'not_started', effects: 'none', result: 'known',
      });
    }
    const commandKey = JSON.stringify([input.ownerSessionId, normalizeIdentity(input.cwd), input.shell, input.command]);
    const existingId = this.#runningCommands.get(commandKey);
    if (existingId) {
      releaseResources();
      throw Object.assign(codedError('terminal_command_already_running', 'This exact command is already running in this session. Continue independent work; use its existing handle when the result is needed. Do not restart it.'), {
        details: { terminalSessionId: existingId, state: this.#sessions.get(existingId)?.state ?? 'starting' },
      });
    }
    this.#runningCommands.set(commandKey, sessionId);
    let guarded: GuardedProcess;
    let admitted = false;
    try {
      // Reserve through the existing governor before spawn, so an admission
      // rejection is distinguishable from a process that ran and then failed.
      const resourceLease = this.#resourceGovernor
        ? await this.#resourceGovernor.acquireQueued('task', input.signal) : await reserveProcessResources('task', input.signal);
      try {
        input.signal?.throwIfAborted();
        await input.workspaceWrites?.validate();
        input.signal?.throwIfAborted();
        if (this.#closing) throw codedError('terminal_manager_closed', 'The terminal host is shutting down.');
      } catch (error) { resourceLease.release(); throw error; }
      admitted = true;
      guarded = await spawnResourceManagedProcess({
        executable: invocation.executable,
        args: invocation.args,
        cwd: input.cwd,
        env: { ...process.env, UV_LINK_MODE: 'copy' },
        resourceLease,
        sandbox: input.sandbox,
        sandboxScopePool: this.#sandboxScopes,
        terminalSupport: this.#windowsTerminalSupport,
      });
    } catch (error) {
      this.#runningCommands.delete(commandKey); releaseResources();
      if (!admitted) throw withToolFailureFacts(error instanceof Error ? error : new Error(String(error)), {
        dispatch: 'not_started', effects: 'none', result: 'known',
        recovery: isResourceAdmissionError(error) ? 'retry' : 'correct_input',
      });
      throw error;
    }
    const child = guarded.child;
    const terminal: ManagedTerminalSession = {
      sessionId,
      ownerSessionId: input.ownerSessionId,
      ownership: input.ownership,
      command: input.command,
      cwd: input.cwd,
      shell: input.shell,
      shellExecutable: invocation.executable,
      child,
      guarded,
      pid: child.pid ?? null,
      state: "running",
      exitCode: null,
      signal: null,
      error: "",
      startedAt: Date.now(),
      revision: 0,
      stopRequested: false,
      closed: false,
      stdout: [],
      stderr: [],
      stdoutBytes: 0,
      stderrBytes: 0,
      stdoutTruncated: false,
      stderrTruncated: false,
      waiters: new Set(),
      exclusiveResources,
    };
    this.#sessions.set(terminal.sessionId, terminal);
    const cancelDeadline = input.timeoutMs === undefined ? undefined : processExecutionDeadline(guarded, input.timeoutMs, error => {
      if (terminal.stopRequested || terminal.processExitedAt !== undefined) return;
      terminal.deadlineError = error;
      guarded.stop();
    });
    child.stdout?.on("data", (chunk: Buffer) => {
      appendTerminalOutput(terminal, "stdout", chunk);
      this.#notify(terminal);
    });
    const appendError = (chunk: Buffer) => {
      appendTerminalOutput(terminal, "stderr", chunk);
      this.#notify(terminal);
    };
    const diagnostics = diagnosticToken ? new TerminalDiagnosticStream(diagnosticToken, appendError,
      value => { terminal.shellDiagnostic = value;
        terminal.hostCommandLookup = !value.permissionDenied && value.commandName ? inspectHostCommand(value.commandName) : undefined; }) : undefined;
    child.stderr?.on("data", (chunk: Buffer) => diagnostics ? diagnostics.write(chunk) : appendError(chunk));
    let finishing = false;
    const finish = async (exitCode: number | null, signal: NodeJS.Signals | null) => {
      if (finishing) return;
      finishing = true;
      let report;
      try { report = await guarded.complete(); }
      catch (error) {
        terminal.error = error instanceof Error ? error.message : String(error);
        terminal.errorCode = 'terminal_cleanup_failed';
      }
      finally { this.#runningCommands.delete(commandKey); releaseResources(); }
      if (report?.code && (!terminal.stopRequested || report.code === 'sandbox_cleanup_failed')) {
        terminal.error = report.message;
        terminal.errorCode = report.code;
      }
      if (terminal.deadlineError && terminal.errorCode !== 'sandbox_cleanup_failed' && terminal.errorCode !== 'terminal_cleanup_failed') {
        terminal.error = terminal.deadlineError.message;
        terminal.errorCode = terminal.deadlineError.code;
      }
      terminal.commandStarted = report?.commandStarted;
      terminal.resourceDiagnostic = report?.resourceDiagnostic;
      if (report && Number.isSafeInteger(report.peakMemoryBytes) && report.peakMemoryBytes > 0) terminal.peakMemoryBytes = report.peakMemoryBytes;
      terminal.nativeErrorCode = report?.nativeErrorCode || undefined;
      terminal.sandboxPath = report?.sandboxPath;
      terminal.sandboxOperation = report?.sandboxOperation;
      terminal.state = terminal.stopRequested ? "stopped" : terminal.error || terminal.errorCode ? "failed" : "exited";
      terminal.exitCode = report?.commandStarted === false ? null : exitCode;
      if (report?.commandStarted === false && exitCode !== null) terminal.supervisorExitCode = exitCode;
      terminal.signal = signal;
      terminal.endedAt = Date.now();
      this.#notify(terminal);
      const releaseStreams = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
      }, 100);
      releaseStreams.unref?.();
    };
    child.on("error", error => {
      terminal.error = error.message;
      // Node emits close after a failed spawn as well; drain diagnostics first.
    });
    // Exit precedes pipe drain and the native guard receipt. Neither is a
    // completion notification until finish() has released the resources.
    const recordExit = () => {
      if (terminal.processExitedAt !== undefined) return;
      terminal.processExitedAt = Date.now();
      cancelDeadline?.();
    };
    child.once("exit", recordExit);
    child.on("close", (exitCode, signal) => {
      recordExit();
      diagnostics?.flush();
      terminal.closed = true;
      void finish(exitCode, signal);
    });

    ready();
    try {
      await this.#waitForExit(terminal, input.yieldTimeMs, input.signal);
      if (input.foregroundOnly && terminal.state === 'running') throw Error('Collector command exceeded its verified wait window.');
    } finally {
      if (input.foregroundOnly && terminal.state === 'running') await this.stop(input.ownerSessionId, sessionId);
    }
    const result = this.#consume(terminal);
    if (terminal.state !== "running") this.#sessions.delete(terminal.sessionId);
    return result;
  }

  async poll(
    ownerSessionId: string,
    input: TerminalPollInput,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const terminal = this.#owned(ownerSessionId, input.sessionId);
    if (
      terminal.state === "running" &&
      terminal.stdoutBytes === 0 &&
      terminal.stderrBytes === 0
    ) {
      await this.#waitForRevision(terminal, terminal.revision, input.yieldTimeMs, signal);
    }
    const result = this.#consume(terminal);
    if (terminal.state !== "running") this.#sessions.delete(terminal.sessionId);
    return result;
  }

  /** Observe exit without draining stdout/stderr or taking ownership from manual poll. */
  async waitForCompletion(ownerSessionId: string, sessionId: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const terminal = this.#owned(ownerSessionId, sessionId);
    // Exit subscriptions live until process cleanup or cancellation. A caller's
    // bounded wait and the process execution deadline have their own lifetimes.
    await this.#wait(terminal, undefined, signal, () => terminal.closed && terminal.state !== 'running');
    signal?.throwIfAborted();
    return this.#consume(terminal, false);
  }

  async write(
    ownerSessionId: string,
    input: TerminalWriteInput,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const terminal = this.#owned(ownerSessionId, input.sessionId);
    if (terminal.state !== "running" || terminal.processExitedAt !== undefined || terminal.stopRequested || terminal.deadlineError || !terminal.child.stdin?.writable) {
      throw codedError("terminal_session_not_writable", `Terminal session ${input.sessionId} is not writable.`);
    }
    await new Promise<void>((resolvePromise, reject) => {
      terminal.child.stdin!.write(input.chars, (error) => {
        if (error) reject(error);
        else resolvePromise();
      });
    });
    return this.poll(ownerSessionId, input, signal);
  }

  async stop(ownerSessionId: string, sessionId: string): Promise<Record<string, unknown>> {
    const terminal = this.#owned(ownerSessionId, sessionId);
    await this.#stopProcess(terminal);
    const result = this.#consume(terminal);
    this.#sessions.delete(terminal.sessionId);
    terminal.child.stdout?.destroy();
    terminal.child.stderr?.destroy();
    terminal.child.stdin?.destroy();
    return result;
  }

  /** A failed child can only settle terminals launched by that exact Turn. Keep the output readable. */
  async settleTurn(ownerSessionId: string, turnId: string, includePersistent = false) {
    const owns = (item: { ownerSessionId: string; ownership?: TerminalTurnOwnership }) =>
      item.ownerSessionId === ownerSessionId && item.ownership?.turnId === turnId;
    await Promise.all([...this.#starting].filter(([, starting]) => owns(starting)).map(([pending]) => pending));
    await Promise.allSettled([...this.#sessions.values()]
      .filter(terminal => owns(terminal) && terminal.state === 'running' && (includePersistent || !terminal.ownership?.persistent))
      .map(terminal => this.#stopProcess(terminal)));
    return this.runningForTurn(ownerSessionId, turnId);
  }

  runningForTurn(ownerSessionId: string, turnId: string) {
    return [...this.#sessions.values()]
      .filter(terminal => terminal.ownerSessionId === ownerSessionId && terminal.ownership?.turnId === turnId && terminal.state === 'running')
      .map(terminal => ({ terminalSessionId: terminal.sessionId, persistent: terminal.ownership!.persistent,
        stopRequested: terminal.stopRequested }));
  }

  async #stopProcess(terminal: ManagedTerminalSession): Promise<void> {
    if (terminal.state !== 'running') return;
    if (!terminal.deadlineError && terminal.processExitedAt === undefined) {
      terminal.stopRequested = true;
      terminal.guarded.stop();
    }
    // Keep the original bound for an unconfirmed kill. Only an observed exit
    // qualifies for extra cleanup time. A pending receipt retains all ownership.
    await this.#waitForClose(terminal, STOP_CONFIRM_MS);
    if (terminal.state === 'running' && terminal.processExitedAt !== undefined) {
      await this.#waitForClose(terminal, EXIT_CLEANUP_GRACE_MS);
      if (terminal.state === 'running') {
        throw codedError('terminal_cleanup_pending', 'The process exited. Output or resource cleanup is still pending.');
      }
    }
    if (terminal.state === "running") {
      throw codedError("terminal_stop_unconfirmed", "The terminal has not confirmed exit. Its process and session remain tracked; wait or retry stopping it.");
    }
  }

  describe(ownerSessionId: string, sessionId: string) {
    const terminal = this.#owned(ownerSessionId, sessionId);
    return {
      sessionId: terminal.sessionId,
      command: terminal.command,
      pid: terminal.pid,
      state: terminal.state,
      cwd: terminal.cwd,
      sandbox: terminal.guarded.sandbox ?? null,
      exclusiveResources: terminal.exclusiveResources,
    };
  }

  /** Non-consuming status for local UI observers. */
  status(ownerSessionId: string, sessionId: string, archived?: () => Record<string, unknown> | undefined): Record<string, unknown> {
    if (!this.#sessions.has(sessionId)) {
      const previous = archived?.();
      if (previous) return previous;
    }
    const terminal = this.#owned(ownerSessionId, sessionId);
    return { terminalSessionId: terminal.sessionId, state: terminal.state, pid: terminal.pid,
      exitCode: terminal.exitCode, ...(terminal.errorCode && { errorCode: terminal.errorCode }), ...terminalTiming(terminal) };
  }

  list(ownerSessionId: string): Array<Record<string, unknown>> {
    return [...this.#sessions.values()]
      .filter((terminal) => terminal.ownerSessionId === ownerSessionId)
      .map((terminal) => ({
        terminalSessionId: terminal.sessionId,
        pid: terminal.pid,
        state: terminal.state,
        command: terminal.command,
        cwd: terminal.cwd,
        shell: terminal.shell,
        exclusiveResources: terminal.exclusiveResources,
        sandbox: terminal.guarded.sandbox ?? null,
        ...terminalTiming(terminal),
        pendingOutput: terminal.stdoutBytes + terminal.stderrBytes > 0,
      }));
  }

  #owned(ownerSessionId: string, sessionId: string): ManagedTerminalSession {
    const terminal = this.#sessions.get(sessionId);
    if (!terminal || terminal.ownerSessionId !== ownerSessionId) {
      throw codedError("terminal_session_not_found", `Terminal session ${sessionId} is not available in this Runtime session.`);
    }
    return terminal;
  }

  #consume(terminal: ManagedTerminalSession, consume = true): Record<string, unknown> {
    const stdout = decodeProcessOutput(Buffer.concat(terminal.stdout));
    const stderr = decodeProcessOutput(Buffer.concat(terminal.stderr));
    const stdoutTruncated = terminal.stdoutTruncated;
    const stderrTruncated = terminal.stderrTruncated;
    if (consume) {
      terminal.stdout = []; terminal.stderr = [];
      terminal.stdoutBytes = 0; terminal.stderrBytes = 0;
      terminal.stdoutTruncated = false; terminal.stderrTruncated = false;
    }
    const receipt = {
      terminalSessionId: terminal.sessionId,
      pid: terminal.pid,
      state: terminal.state,
      cwd: terminal.cwd,
      resolvedShell: terminal.shell,
      shellExecutable: terminal.shellExecutable,
      ...(terminal.exclusiveResources.length ? { exclusiveResources: terminal.exclusiveResources } : {}),
      sandbox: terminal.guarded.sandbox ?? null,
      ...terminal.guarded.memoryLimits,
      ...(terminal.peakMemoryBytes === undefined ? {} : { peakMemoryBytes: terminal.peakMemoryBytes }),
      ...(terminal.resourceDiagnostic && { resourceDiagnostic: terminal.resourceDiagnostic }),
      ...terminalTiming(terminal),
      exitCode: terminal.exitCode,
      signal: terminal.signal,
      stdout,
      stderr,
      stdoutTruncated,
      stderrTruncated,
      ...(terminal.error ? { error: terminal.error } : {}),
      ...(terminal.errorCode ? { errorCode: terminal.errorCode } : {}),
      ...(terminal.commandStarted === undefined ? {} : { commandStarted: terminal.commandStarted }),
      ...(terminal.nativeErrorCode === undefined ? {} : { nativeErrorCode: terminal.nativeErrorCode }),
      ...(terminal.sandboxPath ? { sandboxPath: terminal.sandboxPath } : {}),
      ...(terminal.sandboxOperation ? { sandboxOperation: terminal.sandboxOperation } : {}),
      ...(terminal.supervisorExitCode === undefined ? {} : { supervisorExitCode: terminal.supervisorExitCode }),
      ...(terminal.shellDiagnostic ? { shellDiagnostic: terminal.shellDiagnostic } : {}),
      ...(() => {
        const environmentDiagnostic = terminalEnvironmentDiagnostic({ state: terminal.state, exitCode: terminal.exitCode,
          shellExecutable: terminal.shellExecutable, commandStarted: terminal.commandStarted, nativeErrorCode: terminal.nativeErrorCode,
          shellDiagnostic: terminal.shellDiagnostic, sandbox: terminal.guarded.sandbox }, terminal.hostCommandLookup);
        return environmentDiagnostic ? { environmentDiagnostic } : {};
      })(),
    };
    return terminal.commandStarted === false ? withToolFailureFacts(receipt, commandNotStarted) : receipt;
  }

  #notify(terminal: ManagedTerminalSession): void {
    terminal.revision += 1;
    for (const waiter of [...terminal.waiters]) waiter();
  }

  #waitForExit(
    terminal: ManagedTerminalSession,
    yieldTimeMs: number,
    signal?: AbortSignal,
  ): Promise<void> {
    if (terminal.state !== "running") return Promise.resolve();
    return this.#wait(terminal, yieldTimeMs, signal, () => terminal.state !== "running");
  }

  #waitForClose(
    terminal: ManagedTerminalSession,
    yieldTimeMs: number,
  ): Promise<void> {
    if (terminal.closed && terminal.state !== "running") return Promise.resolve();
    return this.#wait(terminal, yieldTimeMs, undefined, () => terminal.closed && terminal.state !== "running");
  }

  #waitForRevision(
    terminal: ManagedTerminalSession,
    revision: number,
    yieldTimeMs: number,
    signal?: AbortSignal,
  ): Promise<void> {
    if (terminal.revision !== revision || terminal.state !== "running") return Promise.resolve();
    return this.#wait(
      terminal,
      yieldTimeMs,
      signal,
      () => terminal.revision !== revision || terminal.state !== "running",
    );
  }

  #wait(
    terminal: ManagedTerminalSession,
    yieldTimeMs: number | undefined,
    signal: AbortSignal | undefined,
    completed: () => boolean,
  ): Promise<void> {
    if (completed()) return Promise.resolve();
    if (signal?.aborted) return Promise.reject(abortReason(signal));
    return new Promise((resolvePromise, reject) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        terminal.waiters.delete(onChange);
        signal?.removeEventListener("abort", onAbort);
        resolvePromise();
      };
      const onChange = () => {
        if (completed()) finish();
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        terminal.waiters.delete(onChange);
        signal?.removeEventListener("abort", onAbort);
        reject(abortReason(signal!));
      };
      const timer = yieldTimeMs === undefined ? undefined : setTimeout(finish, yieldTimeMs);
      terminal.waiters.add(onChange);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
}

function appendTerminalOutput(
  terminal: ManagedTerminalSession,
  channel: "stdout" | "stderr",
  chunk: Buffer,
): void {
  if (chunk.length) terminal.lastOutputAt = Date.now();
  const chunks = terminal[channel];
  const byteKey = channel === "stdout" ? "stdoutBytes" : "stderrBytes";
  const truncatedKey = channel === "stdout" ? "stdoutTruncated" : "stderrTruncated";
  chunks.push(Buffer.from(chunk));
  terminal[byteKey] += chunk.length;
  while (terminal[byteKey] > MAX_TERMINAL_OUTPUT_BYTES && chunks.length > 0) {
    const overflow = terminal[byteKey] - MAX_TERMINAL_OUTPUT_BYTES;
    const first = chunks[0]!;
    if (first.length <= overflow) {
      chunks.shift();
      terminal[byteKey] -= first.length;
    } else {
      chunks[0] = first.subarray(overflow);
      terminal[byteKey] -= overflow;
    }
    terminal[truncatedKey] = true;
  }
}

function terminalTiming(terminal: ManagedTerminalSession) {
  const observedAt = terminal.endedAt ?? Date.now();
  return { ...(terminal.stopRequested && terminal.state === 'running' ? { stopRequested: true } : {}),
    phase: terminal.state !== 'running' ? 'finished' : terminal.processExitedAt !== undefined
      ? 'finalizing' : terminal.guarded.phase?.() ?? 'executing',
    ...(terminal.processExitedAt !== undefined && terminal.state === 'running' && {
      processExitedAt: new Date(terminal.processExitedAt).toISOString(),
    }),
    startedAt: new Date(terminal.startedAt).toISOString(), durationMs: observedAt - terminal.startedAt,
    lastOutputAt: terminal.lastOutputAt ? new Date(terminal.lastOutputAt).toISOString() : null,
    outputIdleMs: observedAt - (terminal.lastOutputAt ?? terminal.startedAt) };
}

function abortReason(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  const error = new Error("Terminal wait was cancelled; the terminal session remains available.");
  error.name = "AbortError";
  return error;
}

function codedError(code: string, message: string) { return Object.assign(new Error(message), { code }); }
