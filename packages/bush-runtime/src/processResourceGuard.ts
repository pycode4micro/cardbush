import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { promisify } from 'node:util';
import { commandNotStarted, withToolFailureFacts, toolFailureFacts } from './toolFailureFacts.js';
import { readFile } from "node:fs/promises";
import { freemem, totalmem } from "node:os";
import { join } from "node:path";
import { createProcessReceipt, releaseProcessReceipt } from './processReceipts.js';
import { runtimeDistributionRoot } from './distributionRoot.js';
import { ProcessResourceObserver, type ResourceSample } from './processResourceObserver.js';
import { LinuxProcessMemory } from './linuxProcessMemory.js';
import { windowsProcessFailure } from './windowsProcessFailure.js';
import { prepareExecutionSandbox, type ExecutionSandboxPolicy, type ExecutionSandboxStatus, type PreparedExecutionSandbox } from './executionSandbox.js';
import type { WindowsTerminalSupport } from './windowsTerminalSupport.js';
import type { WindowsSandboxScopePool } from './windowsSandboxScope.js';

const MiB = 1024 ** 2;
const GiB = 1024 ** 3;
const MEMORY_ADMISSION_WAIT_MS = 5_000;
const MEMORY_RECHECK_MS = 250;
const MEMORY_PRESSURE_IDLE_MS = 30_000;
type AdmissionQueue = {
  pending: Array<() => number>;
  timer?: ReturnType<typeof setTimeout>;
  pressure?: { deadline: number; lastCheck: number };
};
export type ProcessResourceKind = 'task' | 'service' | 'io';

export interface ProcessResourceLimits {
  taskMemoryBytes: number;
  totalMemoryBytes: number;
  memoryReserveBytes: number;
  criticalMemoryBytes: number;
  diskReserveBytes: number;
  cpuPercent: number;
  taskProcessLimit: number;
  totalProcessLimit: number;
  maxConcurrentTasks: number;
  maxConcurrentServices?: number;
  startupMemoryBytes?: number;
  serviceStartupMemoryBytes?: number;
  maxConcurrentIo?: number;
  ioStartupMemoryBytes?: number;
}

export function defaultProcessResourceLimits(physicalMemoryBytes = totalmem()): ProcessResourceLimits {
  return {
    taskMemoryBytes: Math.floor(physicalMemoryBytes * 0.25),
    totalMemoryBytes: Math.floor(physicalMemoryBytes * 0.5),
    memoryReserveBytes: Math.min(1 * GiB, Math.max(512 * MiB, Math.floor(physicalMemoryBytes * 0.1))),
    criticalMemoryBytes: Math.min(512 * MiB, Math.floor(physicalMemoryBytes * 0.025)),
    diskReserveBytes: 512 * MiB,
    cpuPercent: 80,
    taskProcessLimit: 64,
    totalProcessLimit: 256,
    maxConcurrentTasks: 8,
    maxConcurrentServices: 32,
    startupMemoryBytes: 256 * MiB,
    serviceStartupMemoryBytes: 128 * MiB,
    maxConcurrentIo: 2,
    ioStartupMemoryBytes: 64 * MiB,
  };
}

export class ProcessResourceGovernor {
  readonly groupName = `Local\\CardBush-Tasks-${process.pid}-${randomUUID()}`;
  readonly limits: ProcessResourceLimits;
  readonly #availableMemory: () => number;
  readonly #leases = new Map<string, { lifetime: ProcessResourceKind; reservation: number; replaces?: string; ready?: boolean }>();
  readonly #queues: Record<'io' | 'task', AdmissionQueue> = { io: { pending: [] }, task: { pending: [] } };
  readonly #observer?: ProcessResourceObserver;
  readonly #linuxMemory?: LinuxProcessMemory;
  #sample?: ResourceSample;
  #sampleAt = 0;
  #startedAt = 0;
  #applicationMemory = () => 0;
  #applicationRelief = () => false;
  #pressureSamples = 0;
  #reliefAt = 0;

  // Host configuration only: tool arguments cannot raise or disable these limits.
  constructor(options: { limits?: ProcessResourceLimits; availableMemory?: () => number; observe?: boolean } = {}) {
    this.limits = options.limits ?? defaultProcessResourceLimits();
    this.#availableMemory = options.availableMemory ?? freemem;
    for (const [name, value] of Object.entries(this.limits)) {
      if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`Invalid process resource limit: ${name}`);
    }
    if (this.limits.cpuPercent > 100 || this.limits.taskMemoryBytes > this.limits.totalMemoryBytes) {
      throw new Error("Invalid process resource budget.");
    }
    if (process.platform === 'win32' && (options.observe ?? !options.availableMemory)) {
      this.#observer = new ProcessResourceObserver(this.groupName, resolveProcessResourceHost, sample => this.observe(sample));
    }
    if (process.platform === 'linux' && (options.observe ?? !options.availableMemory)) this.#linuxMemory = new LinuxProcessMemory();
  }

  /** Native measurements are transient accounting, never a second plugin/configuration store. */
  observe(sample: ResourceSample): void {
    this.#sample = sample;
    this.#sampleAt = Date.now();
    const critical = Math.min(this.#availableMemory(), sample.availableMemoryBytes, sample.availableCommitBytes ?? Infinity) < this.limits.criticalMemoryBytes;
    this.#pressureSamples = critical ? this.#pressureSamples + 1 : 0;
    if (this.#pressureSamples < 2 || Date.now() - this.#reliefAt < 6_000) return;
    if (this.#applicationRelief()) { this.#reliefAt = Date.now(); return; }
    // Release one substantial consumer, then remeasure. Small idle MCP services
    // must not all be killed because an unrelated application is using RAM.
    const candidates = sample.jobs.filter(job => this.#leases.has(job.id) && job.memoryBytes >= 256 * MiB)
      .sort((a, b) => Number(this.#leases.get(a.id)!.lifetime === 'service') - Number(this.#leases.get(b.id)!.lifetime === 'service') || b.memoryBytes - a.memoryBytes);
    if (candidates[0] && this.#observer?.relieve(candidates[0].id)) this.#reliefAt = Date.now();
  }

  /** Main/renderer/Runtime memory is measured by Electron; managed trees by Windows. */
  setApplicationMemoryProvider(provider: () => number, relieve = () => false): void {
    this.#applicationMemory = provider; this.#applicationRelief = relieve;
  }

  acquireQueued(lifetime: ProcessResourceKind = 'task', signal?: AbortSignal, replace?: string): Promise<ProcessResourceLease> {
    signal?.throwIfAborted();
    if (lifetime === 'service') return Promise.resolve(this.acquire(lifetime, replace));
    const queue = this.#queues[lifetime];
    const queuedAt = Date.now();
    return new Promise((resolve, reject) => {
      const abort = () => {
        const index = queue.pending.indexOf(grant);
        if (index >= 0) queue.pending.splice(index, 1);
        reject(signal!.reason);
        if (index === 0) this.#drain(lifetime);
      };
      // Only the pre-launch reservation can wait. No handler, command or write
      // is retried, and each check uses the current host measurements and limits.
      const grant = () => {
        try { signal?.throwIfAborted(); resolve(this.acquire(lifetime)); }
        catch (error) {
          if ((error as NodeJS.ErrnoException)?.code === 'resource_memory_pressure') {
            // Short bursts can recover locally. A continuously pressured host
            // gets one wait budget per reservation class, even across turns.
            const now = Date.now();
            if (!queue.pressure || queuedAt - queue.pressure.lastCheck > MEMORY_PRESSURE_IDLE_MS)
              queue.pressure = { deadline: now + MEMORY_ADMISSION_WAIT_MS, lastCheck: now };
            queue.pressure.lastCheck = now;
            const remaining = Math.min(queue.pressure.deadline, queuedAt + MEMORY_ADMISSION_WAIT_MS) - now;
            if (remaining > 0) return Math.min(remaining, MEMORY_RECHECK_MS);
            const failure = error as Error & { details?: Record<string, unknown> };
            failure.details = { ...failure.details, admissionWaitMs: now - queuedAt, retryAfter: 'memory_recovery' };
          }
          reject(error);
        }
        signal?.removeEventListener('abort', abort);
        return 0;
      };
      if (queue.pending.length >= 256) {
        reject(lifetime === 'io' ? resourceError('resource_io_capacity_busy', 'The bounded file I/O queue is full. Wait before requesting more file operations.')
          : resourceError('resource_capacity_busy', 'The task admission queue is full. Wait before requesting more tasks.'));
        return;
      }
      queue.pending.push(grant); signal?.addEventListener('abort', abort, { once: true });
      if (queue.pending.length === 1) this.#drain(lifetime);
    });
  }

  #drain(lifetime: 'io' | 'task') {
    const queue = this.#queues[lifetime];
    clearTimeout(queue.timer);
    while (queue.pending.length) {
      if (lifetime === 'io' && [...this.#leases.values()].filter(lease => lease.lifetime === 'io').length >= (this.limits.maxConcurrentIo ?? 2)) return;
      const wait = queue.pending[0]!();
      if (wait) {
        queue.timer = setTimeout(() => this.#drain(lifetime), wait);
        return;
      }
      queue.pending.shift();
    }
  }

  acquire(lifetime: ProcessResourceKind = 'task', replace?: string): ProcessResourceLease {
    const records = [...this.#leases.values()];
    const services = records.filter(lease => lease.lifetime === 'service').length;
    const transitions = records.filter(lease => lease.replaces && this.#leases.has(lease.replaces)).length;
    const replaces = lifetime === 'service' && replace && this.#leases.get(replace)?.lifetime === 'service'
      && !records.some(lease => lease.replaces === replace) ? replace : undefined;
    if (lifetime === 'service' && services - transitions >= (this.limits.maxConcurrentServices ?? 32) && !replaces) {
      throw resourceError('resource_service_capacity_busy', "The host's managed service budget is full. Disable an unneeded plugin service before starting another.");
    }
    if (lifetime === 'task' && records.filter(lease => lease.lifetime === 'task').length >= this.limits.maxConcurrentTasks) {
      throw resourceError("resource_capacity_busy", "The host's concurrent task budget is full. Wait for an existing terminal task to finish, or stop an unneeded task before starting another.");
    }
    if (lifetime === 'io' && records.filter(lease => lease.lifetime === 'io').length >= (this.limits.maxConcurrentIo ?? 2)) {
      throw resourceError('resource_io_capacity_busy', 'The bounded file I/O budget is full. Wait for an existing file operation to finish.');
    }
    let sample = Date.now() - this.#sampleAt < 5_000 ? this.#sample : undefined;
    if (this.#linuxMemory) {
      const jobs = this.#linuxMemory.sample();
      sample = jobs ? { jobs, totalMemoryBytes: jobs.reduce((sum, job) => sum + job.memoryBytes, 0),
        availableMemoryBytes: this.#availableMemory() } : undefined;
    }
    if (this.#observer && this.#leases.size > 0 && !sample && Date.now() - this.#startedAt > 5_000) {
      throw resourceError('resource_monitor_pending', 'Resource measurements are recovering. No command was started.');
    }
    const reservation = Math.min(this.limits.taskMemoryBytes, lifetime === 'service'
      ? this.limits.serviceStartupMemoryBytes ?? 128 * MiB : lifetime === 'io'
        ? this.limits.ioStartupMemoryBytes ?? 64 * MiB : this.limits.startupMemoryBytes ?? 256 * MiB);
    let pendingMemory = 0;
    for (const [id, lease] of this.#leases) {
      const measured = sample?.jobs.find(job => job.id === id);
      // After handshake, measured service memory still counts against the shared
      // limit. Unused startup capacity is not a second permanent reservation.
      pendingMemory += lease.ready && measured ? 0 : Math.max(0, lease.reservation - (measured?.memoryBytes ?? 0));
    }
    const availableMemoryBytes = this.#availableMemory();
    const applicationMemoryBytes = this.#applicationMemory();
    const available = Math.min(availableMemoryBytes, sample?.availableCommitBytes ?? Infinity)
      - this.limits.memoryReserveBytes - pendingMemory;
    const sharedAvailable = this.limits.totalMemoryBytes - (sample?.totalMemoryBytes ?? 0) - pendingMemory - applicationMemoryBytes;
    if (Math.min(available, sharedAvailable) < reservation) {
      const limitingBudget = sharedAvailable < available ? 'managed_group' :
        (sample?.availableCommitBytes ?? Infinity) < availableMemoryBytes ? 'system_commit' : 'system_memory';
      throw resourceError('resource_memory_pressure',
        `Process admission blocked by ${limitingBudget}: ${Math.max(0, Math.floor(Math.min(available, sharedAvailable) / MiB))} MiB headroom after reserves; ${Math.ceil(reservation / MiB)} MiB required to start. No process was started. Wait for memory to be released before retrying; do not bypass the resource guard with another launcher.`,
        { lifetime, limitingBudget, availableMemoryBytes, availableCommitBytes: sample?.availableCommitBytes ?? null,
          applicationMemoryBytes, managedMemoryBytes: sample?.totalMemoryBytes ?? 0,
          pendingMemoryBytes: pendingMemory, memoryReserveBytes: this.limits.memoryReserveBytes,
          startupMemoryBytes: reservation, systemHeadroomBytes: Math.max(0, available),
          groupHeadroomBytes: Math.max(0, sharedAvailable), totalMemoryBytes: this.limits.totalMemoryBytes,
          taskMemoryBytes: this.limits.taskMemoryBytes });
    }
    if (lifetime !== 'service') this.#queues[lifetime].pressure = undefined;
    const id = randomUUID();
    if (!this.#leases.size) this.#startedAt = Date.now();
    this.#leases.set(id, { lifetime, reservation, replaces });
    this.#observer?.track([...this.#leases.keys()]);
    let released = false;
    return {
      id, groupName: this.groupName, limits: this.limits,
      // Services may start work hours after admission. A startup free-memory
      // snapshot must not become their permanent limit; live system pressure
      // and the shared native job still constrain their later allocations.
      taskMemoryBytes: lifetime === 'service' ? this.limits.taskMemoryBytes
        : Math.min(this.limits.taskMemoryBytes, Math.floor(available), Math.floor(sharedAvailable)),
      // A persistent service cannot freeze the shared ceiling at yesterday's
      // free-memory low point. Admission uses live usage; Windows caps the group.
      totalMemoryBytes: this.limits.totalMemoryBytes,
      ...(this.#linuxMemory ? { trackProcess: (pid: number) => this.#linuxMemory!.track(id, pid) } : {}),
      markReady: () => { const lease = this.#leases.get(id); if (lease?.lifetime === 'service') lease.ready = true; },
      release: () => {
        if (released) return;
        released = true;
        this.#leases.delete(id);
        this.#linuxMemory?.release(id);
        this.#observer?.track([...this.#leases.keys()]);
        if (!this.#leases.size) { this.#sample = undefined; this.#sampleAt = 0; }
        this.#drain('io');
        this.#drain('task');
      },
    };
  }
}

export interface ProcessResourceLease {
  id: string;
  groupName: string;
  limits: ProcessResourceLimits;
  taskMemoryBytes: number;
  totalMemoryBytes: number;
  release: () => void;
  trackProcess?: (pid: number) => void | Promise<void>;
  markReady?: () => void | Promise<void>;
}
export type ProcessResourceGrant = Omit<ProcessResourceLease, 'release' | 'trackProcess' | 'markReady'>;
export interface ProcessResourceClient {
  acquire(lifetime: ProcessResourceKind, signal?: AbortSignal, replace?: string): Promise<ProcessResourceLease>;
}
// The desktop Runtime installs a private RPC client to the main process's
// governor. Standalone/CLI runtimes use their own single governor.
const sharedGovernor = new ProcessResourceGovernor();
let resourceClient: ProcessResourceClient | undefined;
export function configureProcessResourceClient(client?: ProcessResourceClient): void { resourceClient = client; }
export function getProcessResourceGovernor(): ProcessResourceGovernor { return sharedGovernor; }
export function reserveProcessResources(lifetime: ProcessResourceKind = 'task', signal?: AbortSignal, replace?: string): Promise<ProcessResourceLease> {
  signal?.throwIfAborted();
  return resourceClient ? resourceClient.acquire(lifetime, signal, replace) : sharedGovernor.acquireQueued(lifetime, signal, replace);
}
export function isResourceAdmissionError(error: unknown): boolean {
  return ['resource_memory_pressure', 'resource_capacity_busy', 'resource_service_capacity_busy', 'resource_io_capacity_busy', 'resource_monitor_pending']
    .includes(String((error as { code?: unknown })?.code));
}

export interface ProcessResourceReport {
  phase: "finished";
  code: string;
  message: string;
  peakMemoryBytes: number;
  resourceDiagnostic?: {
    trigger: 'supervisor' | 'host_relief' | 'watchdog' | 'working_directory' | 'temporary_directory';
    observedAt: string;
    criticalMemoryBytes: number;
    availableMemoryBytes?: number;
    availableCommitBytes?: number;
    diskFreeBytes?: number;
    diskReserveBytes?: number;
  };
  taskMemoryBytes: number;
  totalMemoryBytes: number;
  nativeErrorCode?: number;
  /** Native supervisor fact: the protected shell/command was resumed. */
  commandStarted?: boolean;
  /** Only requested for a managed Windows service whose files may be replaced. */
  treeDrained?: boolean;
  drainStage?: string;
  blockedExecutable?: string;
  sandboxPath?: string;
  sandboxOperation?: string;
  sandboxCleaned?: boolean;
  sandboxScopeStale?: boolean;
}

export function processReportError(report: ProcessResourceReport, code = report.code) {
  const failure = Object.assign(new Error(report.message), { code, details: {
    ...(report.resourceDiagnostic && { resourceDiagnostic: report.resourceDiagnostic }),
    ...(report.commandStarted === undefined ? {} : { commandStarted: report.commandStarted }),
    ...(report.nativeErrorCode === undefined ? {} : { nativeErrorCode: report.nativeErrorCode }),
    ...(report.sandboxPath ? { sandboxPath: report.sandboxPath } : {}),
    ...(report.sandboxOperation ? { sandboxOperation: report.sandboxOperation } : {}),
  } });
  return report.commandStarted === false ? withToolFailureFacts(failure, commandNotStarted) : failure;
}

export interface GuardedProcess {
  markReady?: () => void | Promise<void>;
  phase?: () => 'preparing_sandbox' | 'executing' | 'cleaning_up';
  resourceId: string;
  child: ChildProcessWithoutNullStreams;
  protected: boolean;
  sandbox?: ExecutionSandboxStatus;
  memoryLimits?: Pick<ProcessResourceReport, 'taskMemoryBytes' | 'totalMemoryBytes'>;
  stop: () => void;
  complete: () => Promise<ProcessResourceReport | undefined>;
}

export interface ManagedProcessOptions {
  sandboxScopePool?: WindowsSandboxScopePool;
  terminalSupport?: WindowsTerminalSupport;
  executable: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  governor?: ProcessResourceGovernor;
  hostPath?: string;
  /** Host-owned persistent services have separate slots, but share the RAM/CPU/process budget. */
  lifetime?: ProcessResourceKind;
  /** Require the native owner to drain the service job before releasing its lease. */
  drainServiceTree?: boolean;
  /** An admission acquired before replacing a service; consumed by this spawn. */
  resourceLease?: ProcessResourceLease;
  /** Host-owned preview/helper ceiling. It can only narrow the granted limit. */
  memoryCeilingBytes?: number;
  /** Host-owned access isolation; independent of resource protection. */
  sandbox?: ExecutionSandboxPolicy;
}

/** A lifetime owned by a host, window or operation, never by an unrelated turn. */
export class ManagedProcessScope {
  readonly #controller = new AbortController();
  readonly #pending = new Set<Promise<unknown>>();

  spawn(input: ManagedProcessOptions): Promise<GuardedProcess> {
    const signal = input.signal
      ? AbortSignal.any([this.#controller.signal, input.signal]) : this.#controller.signal;
    const started = spawnResourceManagedProcess({ ...input, signal });
    const lifetime = started.then(managed => managed.complete(), () => undefined);
    this.#pending.add(lifetime);
    void lifetime.finally(() => this.#pending.delete(lifetime));
    return started;
  }

  async close(): Promise<void> {
    this.#controller.abort();
    await Promise.allSettled(this.#pending);
  }
}

let pinnedProcessHost: string | undefined;
export function resolveProcessResourceHost(env: NodeJS.ProcessEnv = process.env): string {
  const supplied = env.CARDBUSH_PROCESS_HOST_PATH;
  if (pinnedProcessHost && env === process.env && !supplied) return pinnedProcessHost;
  const directory = env.CARDBUSH_PROCESS_HOST_DIRECTORY
    || join(runtimeDistributionRoot(), 'dist-native', 'process-guard');
  let fileName = "";
  if (!supplied) {
    try {
      const manifest = JSON.parse(readFileSync(join(directory, "current.json"), "utf8"));
      if (/^CardBushProcessHost-[a-f0-9]{16}\.exe$/.test(manifest.fileName)) fileName = manifest.fileName;
    } catch { /* Refuse execution below if the complete native asset is unavailable. */ }
  }
  const candidate = supplied || (fileName ? join(directory, fileName) : "");
  let available = false;
  try { available = statSync(candidate).isFile(); } catch { /* Fail closed below. */ }
  if (!available) {
    throw resourceError("resource_protection_unavailable", "The Windows process resource host is missing. Rebuild or reinstall CardBush. The command was not started without protection.");
  }
  if (!supplied && env === process.env) pinnedProcessHost = candidate;
  return candidate;
}

/** Deployment preflight: probe only the trusted supervisor, never a user command. */
export async function verifyProcessResourceHost(env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  if (process.platform !== 'win32') return undefined;
  const hostPath = resolveProcessResourceHost(env);
  try {
    const { stdout } = await promisify(execFile)(hostPath, ['--capabilities'], {
      env, windowsHide: true, timeout: 10_000, maxBuffer: 64 * 1024, encoding: 'utf8',
    });
    const capabilities = JSON.parse(stdout);
    if (capabilities.protocol !== 'cardbush.process-host.v1' || capabilities.sandboxVersion !== 1 || capabilities.sandboxFileVersion !== 3 ||
      capabilities.sandboxScopeVersion !== 4 || capabilities.sandboxTerminalVersion !== 1 || capabilities.serviceDrainVersion !== 1) {
      throw Error('Incompatible process host capabilities.');
    }
    return hostPath;
  } catch (error) {
    throw resourceError('resource_protection_unavailable',
      `The Windows process resource host failed its startup check: ${hostPath}. Install the matching trusted component; resource protection remains required.`,
      { causeCode: (error as NodeJS.ErrnoException).code });
  }
}

// Pin a complete native version when Runtime loads, so a later in-place build
// cannot pair an already-running JS host with a different native argument ABI.
// Missing assets do not prevent app startup; execution still fails closed.
if (process.platform === "win32") {
  try { resolveProcessResourceHost(); } catch { /* Resolved again at execution. */ }
}

export async function spawnResourceManagedProcess(input: ManagedProcessOptions): Promise<GuardedProcess> {
  if (input.signal?.aborted) input.resourceLease?.release();
  input.signal?.throwIfAborted();
  const lease = input.resourceLease ?? (input.governor
    ? await input.governor.acquireQueued(input.lifetime, input.signal) : await reserveProcessResources(input.lifetime, input.signal));
  let reportDirectory: string | undefined;
  let sandbox: PreparedExecutionSandbox | undefined;
  let nativeStarted = false;
  try {
    input.signal?.throwIfAborted();
    if (input.memoryCeilingBytes !== undefined) {
      if (!Number.isSafeInteger(input.memoryCeilingBytes) || input.memoryCeilingBytes <= 0) throw new Error('Invalid process memory ceiling.');
      lease.taskMemoryBytes = Math.min(lease.taskMemoryBytes, input.memoryCeilingBytes);
    }
    const hostPath = process.platform === 'win32' ? input.hostPath ?? resolveProcessResourceHost() : undefined;
    if (input.sandbox) {
      sandbox = await prepareExecutionSandbox({ ...input, policy: input.sandbox, windowsHostPath: hostPath, scopePool: input.sandboxScopePool });
      input = { ...input, executable: sandbox.executable, args: sandbox.args, cwd: sandbox.cwd, env: sandbox.env };
    }
    if (process.platform !== "win32") {
      const child = spawn(input.executable, input.args, { cwd: input.cwd, env: input.env, detached: true, stdio: "pipe" });
      nativeStarted = Boolean(child.pid);
      const lifecycle = manageLifecycle(child, false, input.signal);
      const completion = lifecycle.exited.then(async () => { lease.release(); return cleanupSandbox(sandbox, lease); });
      try { if (child.pid) await lease.trackProcess?.(child.pid); }
      catch (error) { lifecycle.stop(); await completion; throw error; }
      return { child, resourceId: lease.id, protected: false, markReady: lease.markReady, sandbox: sandbox?.status, stop: lifecycle.stop, complete: () => completion };
    }
    reportDirectory = await createProcessReceipt();
    // Cancellation can arrive while the receipt directory is being created.
    input.signal?.throwIfAborted();
    const reportPath = join(reportDirectory, "result.json");
    const limits = lease.limits;
    const drainService = input.lifetime === 'service' && input.drainServiceTree === true;
    const child = spawn(hostPath!, [
      lease.groupName,
      String(process.pid),
      String(lease.taskMemoryBytes),
      String(lease.totalMemoryBytes),
      String(limits.cpuPercent),
      String(limits.taskProcessLimit),
      String(limits.totalProcessLimit),
      String(limits.criticalMemoryBytes),
      String(limits.diskReserveBytes),
      reportPath,
      drainService ? '--service-lease' : '--lease', lease.id,
      ...(sandbox?.windowsPolicyPath ? ['--sandbox', sandbox.windowsPolicyPath] : []),
      input.executable,
      ...input.args,
    ], { cwd: input.cwd, env: input.env, windowsHide: true, stdio: "pipe" });
    nativeStarted = Boolean(child.pid);
    const lifecycle = manageLifecycle(child, true, input.signal, drainService ? { hostPath: hostPath!, lease } : undefined);
    let completion: Promise<ProcessResourceReport | undefined> | undefined;
    const complete = () => completion ??= (async () => {
      // A caller may wait immediately after spawn; never read an unfinished receipt.
      await lifecycle.exited;
      try {
        const report = JSON.parse(await readFile(reportPath, "utf8")) as ProcessResourceReport;
        if (report.phase !== "finished") throw new Error("Resource host did not finish.");
        const cleanupFailure = await cleanupSandbox(sandbox, lease, report.sandboxCleaned === true, report.sandboxScopeStale === true);
        const policyFailure = report.code === 'resource_spawn_failed' || report.commandStarted === false
          ? windowsProcessFailure(report.nativeErrorCode, input.executable) : undefined;
        const result = policyFailure ? { ...report, ...policyFailure,
          message: [policyFailure.message, report.message].filter(Boolean).join(' ') } : report;
        return cleanupFailure ? { ...result, code: cleanupFailure.code, message: [result.message, cleanupFailure.message].filter(Boolean).join(' ') } : result;
      } catch {
        const cleanupFailure = await cleanupSandbox(sandbox, lease, !child.pid);
        if (cleanupFailure) return cleanupFailure;
        return {
          phase: "finished" as const,
          code: "resource_host_interrupted",
          message: "The resource host exited before confirming completion. Its managed task tree has been terminated.",
          peakMemoryBytes: 0,
          taskMemoryBytes: lease.taskMemoryBytes,
          totalMemoryBytes: lease.totalMemoryBytes,
        };
      } finally {
        lease.release();
        // This directory contains only our receipt, never task input/output.
        await releaseProcessReceipt(reportDirectory!);
      }
    })();
    void complete();
    let observedPhase: 'preparing_sandbox' | 'executing' | 'cleaning_up' = sandbox ? 'preparing_sandbox' : 'executing';
    const phase = () => {
      try {
        const value = readFileSync(reportPath + '.phase', 'utf8');
        if (value === 'preparing_sandbox' || value === 'executing' || value === 'cleaning_up') observedPhase = value;
      } catch { /* Supervisor has not published a phase, or already finished. */ }
      return observedPhase;
    };
    return { child, resourceId: lease.id, protected: true, markReady: lease.markReady, sandbox: sandbox?.status, stop: lifecycle.stop, complete, phase,
      memoryLimits: { taskMemoryBytes: lease.taskMemoryBytes, totalMemoryBytes: lease.totalMemoryBytes } };
  } catch (error) {
    lease.release();
    try { await sandbox?.dispose(!nativeStarted); }
    finally { if (reportDirectory) await releaseProcessReceipt(reportDirectory); }
    throw !nativeStarted && error instanceof Error && !toolFailureFacts(error) ? withToolFailureFacts(error,
      { dispatch: 'not_started', effects: 'none', result: 'known', recovery: 'correct_input' }) : error;
  }
}

async function cleanupSandbox(sandbox: PreparedExecutionSandbox | undefined, lease: ProcessResourceLease, nativeCleanupConfirmed = false, scopeStale = false): Promise<ProcessResourceReport | undefined> {
  try { await sandbox?.dispose(nativeCleanupConfirmed, scopeStale); return undefined; }
  catch (error) {
    return { phase: 'finished', code: 'sandbox_cleanup_failed', message: error instanceof Error ? error.message : String(error),
      peakMemoryBytes: 0, taskMemoryBytes: lease.taskMemoryBytes, totalMemoryBytes: lease.totalMemoryBytes };
  }
}

function manageLifecycle(child: ChildProcessWithoutNullStreams, protectedTree: boolean, signal?: AbortSignal,
  service?: { hostPath: string; lease: ProcessResourceLease }) {
  let ended = false;
  let fallback: NodeJS.Timeout | undefined;
  let notifier: ReturnType<typeof execFile> | undefined;
  const killGroup = () => {
    if (child.pid) {
      try { process.kill(-child.pid, "SIGKILL"); return; } catch { /* Already exited. */ }
    }
    child.kill("SIGKILL");
  };
  const stop = () => {
    if (ended || fallback) return;
    if (service && child.pid) {
      // Preserve the supervisor through job termination. Only a broken supervisor
      // needs the kill-on-close fallback (signal startup + 15 s native drain).
      fallback = setTimeout(() => { if (!ended) child.kill(); }, 19_000);
      fallback.unref();
      const { hostPath, lease } = service;
      notifier = execFile(hostPath, ['--stop-service', lease.groupName, lease.id],
        { windowsHide: true, timeout: 2500, maxBuffer: 4096 }, error => {
          if (error && !ended) child.kill();
        });
    }
    else if (protectedTree) child.kill(); // Closing the supervisor closes its kill-on-close job.
    else killGroup();
  };
  const exited = new Promise<void>(resolveExit => {
    const finish = () => {
      if (ended) return;
      ended = true;
      clearTimeout(fallback);
      if (notifier?.exitCode === null) notifier.kill();
      signal?.removeEventListener("abort", stop);
      if (!protectedTree) killGroup();
      resolveExit();
    };
    child.once("exit", finish);
    child.once("error", finish);
  });
  signal?.addEventListener("abort", stop, { once: true });
  if (signal?.aborted) stop();
  return { stop, exited };
}

function resourceError(code: string, message: string, details?: Record<string, unknown>): Error & { code: string } {
  return withToolFailureFacts(Object.assign(new Error(message), { code, ...(details ? { details } : {}) }),
    { dispatch: 'not_started', effects: 'none', result: 'known', recovery: code === 'resource_protection_unavailable' ? 'do_not_retry' : 'retry' });
}
