import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { after, test } from 'node:test';
import { defaultProcessResourceLimits, ProcessResourceGovernor, spawnResourceManagedProcess, TerminalSessionManager } from '../dist/index.js';
import { ProcessResourceObserver } from '../dist/processResourceObserver.js';
import { resolveProcessResourceHost } from '../dist/processes.js';

const MiB = 1024 ** 2;
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const fixtureRoot = mkdtempSync(join(tmpdir(), 'cardbush-resource-test-'));
const fixture = join(fixtureRoot, 'resource worker.exe');
const defaults = defaultProcessResourceLimits(8 * 1024 ** 3);
const governor = overrides => new ProcessResourceGovernor({
  limits: { ...defaults, taskMemoryBytes: 256 * MiB, totalMemoryBytes: 512 * MiB, startupMemoryBytes: 8 * MiB, serviceStartupMemoryBytes: 8 * MiB, ...overrides },
  availableMemory: () => 4 * 1024 ** 3,
});

if (process.platform === 'win32') {
  const compiler = join(process.env.SystemRoot || 'C:\\Windows', 'Microsoft.NET/Framework64/v4.0.30319/csc.exe');
  const result = spawnSync(compiler, ['/nologo', '/optimize+', '/target:exe', '/platform:x64', `/out:${fixture}`,
    join(root, 'packages/bush-runtime/test/fixtures/ResourceWorker.cs')], { windowsHide: true, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr || result.stdout);
}
after(() => {
  const target = resolve(fixtureRoot);
  assert.equal(dirname(target).toLowerCase(), resolve(tmpdir()).toLowerCase());
  assert.match(target, /cardbush-resource-test-/);
  rmSync(target, { recursive: true, force: true });
});

test('budgets scale with host RAM and admission is shared, bounded and released once', () => {
  assert.equal(defaults.taskMemoryBytes, 2 * 1024 ** 3);
  assert.equal(defaults.totalMemoryBytes, 4 * 1024 ** 3);
  const budget = governor({ maxConcurrentTasks: 2 });
  const first = budget.acquire(), second = budget.acquire();
  assert.throws(() => budget.acquire(), { code: 'resource_capacity_busy' });
  first.release(); first.release();
  const third = budget.acquire();
  assert.throws(() => budget.acquire(), { code: 'resource_capacity_busy' });
  second.release(); third.release();
  const pressure = new ProcessResourceGovernor({ limits: defaults, availableMemory: () => 64 * MiB });
  assert.throws(() => pressure.acquire(), { code: 'resource_memory_pressure' });
});

test('persistent service slots do not consume terminal slots and retain the shared resource ceiling', () => {
  const budget = new ProcessResourceGovernor({ limits: { ...defaults, maxConcurrentTasks: 1, maxConcurrentServices: 2 }, availableMemory: () => 8 * 1024 ** 3 });
  const first = budget.acquire('service'), second = budget.acquire('service'), terminal = budget.acquire();
  assert.equal(first.totalMemoryBytes, terminal.totalMemoryBytes);
  assert.throws(() => budget.acquire('service'), { code: 'resource_service_capacity_busy' });
  assert.throws(() => budget.acquire(), { code: 'resource_capacity_busy' });
  second.release(); second.release();
  const replacement = budget.acquire('service');
  replacement.release(); first.release(); terminal.release();
});

test('persistent services do not freeze either ceiling at a temporary low-memory startup', () => {
  let free = 2 * 1024 ** 3;
  const budget = new ProcessResourceGovernor({ limits: defaults, availableMemory: () => free });
  const first = budget.acquire('service');
  assert.equal(first.totalMemoryBytes, defaults.totalMemoryBytes);
  assert.equal(first.taskMemoryBytes, defaults.taskMemoryBytes);
  const constrainedTask = budget.acquire();
  assert.ok(constrainedTask.taskMemoryBytes < first.taskMemoryBytes);
  constrainedTask.release();
  free = 6 * 1024 ** 3;
  const second = budget.acquire();
  assert.equal(second.totalMemoryBytes, first.totalMemoryBytes);
  assert.equal(second.taskMemoryBytes, first.taskMemoryBytes);
  first.release(); second.release();
  const fresh = budget.acquire();
  assert.equal(fresh.totalMemoryBytes, defaults.totalMemoryBytes);
  fresh.release();
});

test('simultaneous startups reserve memory; measured allocations replace rather than duplicate reservations', () => {
  let free = defaults.memoryReserveBytes + 300 * MiB;
  const budget = new ProcessResourceGovernor({ limits: defaults, availableMemory: () => free });
  const first = budget.acquire('service'), second = budget.acquire('service');
  assert.throws(() => budget.acquire('service'), { code: 'resource_memory_pressure' });
  second.release();
  budget.observe({ availableMemoryBytes: free, availableCommitBytes: 8 * 1024 ** 3, totalMemoryBytes: 128 * MiB, jobs: [{ id: first.id, memoryBytes: 128 * MiB }] });
  const third = budget.acquire('service'); third.release();
  free = defaults.memoryReserveBytes - 1;
  assert.throws(() => budget.acquire(), { code: 'resource_memory_pressure' });
  first.release();
});

test('admission includes application memory and commit headroom', () => {
  const budget = governor();
  budget.setApplicationMemoryProvider(() => 510 * MiB);
  assert.throws(() => budget.acquire(), error => {
    assert.equal(error.code, 'resource_memory_pressure');
    assert.equal(error.details.limitingBudget, 'managed_group');
    assert.equal(error.details.applicationMemoryBytes, 510 * MiB);
    assert.equal(error.details.groupHeadroomBytes, 2 * MiB);
    assert.equal(error.details.startupMemoryBytes, 8 * MiB);
    assert.match(error.message, /2 MiB.*8 MiB/);
    return true;
  });
  budget.setApplicationMemoryProvider(() => 0);
  budget.observe({ availableMemoryBytes: 4 * 1024 ** 3, availableCommitBytes: 1, totalMemoryBytes: 0, jobs: [] });
  assert.throws(() => budget.acquire(), error => {
    assert.equal(error.details.limitingBudget, 'system_commit');
    assert.equal(error.details.availableCommitBytes, 1);
    assert.equal(error.details.systemHeadroomBytes, 0);
    return true;
  });
});

test('ready services release unused startup reservations only when measured, without raising any limits', () => {
  const limits = defaultProcessResourceLimits(2 * 1024 ** 3);
  const budget = new ProcessResourceGovernor({ limits, availableMemory: () => 950 * MiB });
  const services = [budget.acquire('service'), budget.acquire('service'), budget.acquire('service')];
  assert.throws(() => budget.acquire(), { code: 'resource_memory_pressure' });
  services.forEach(lease => lease.markReady());
  assert.throws(() => budget.acquire(), { code: 'resource_memory_pressure' }, 'unmeasured services retain their startup reservations');
  budget.observe({ availableMemoryBytes: 950 * MiB, totalMemoryBytes: 150 * MiB,
    jobs: services.map(lease => ({ id: lease.id, memoryBytes: 50 * MiB })) });
  const task = budget.acquire();
  assert.equal(task.totalMemoryBytes, limits.totalMemoryBytes);
  assert.ok(task.taskMemoryBytes <= limits.taskMemoryBytes);
  task.release();
  budget.observe({ availableMemoryBytes: 950 * MiB, totalMemoryBytes: limits.totalMemoryBytes - 10 * MiB,
    jobs: services.map(lease => ({ id: lease.id, memoryBytes: 50 * MiB })) });
  assert.throws(() => budget.acquire(), error => error.code === 'resource_memory_pressure' && error.details.limitingBudget === 'managed_group');
  services.forEach(lease => lease.release());
});

test('process resource host is built and included outside asar', { skip: process.platform !== 'win32' }, () => {
  const packaging = readFileSync(join(root, 'electron-builder.yml'), 'utf8');
  assert.match(packaging, /from: dist-native\/process-guard/);
  assert.match(packaging, /to: process-guard/);
  const { fileName } = JSON.parse(readFileSync(join(root, 'dist-native/process-guard/current.json'), 'utf8'));
  assert.match(fileName, /^CardBushProcessHost-[a-f0-9]{16}\.exe$/);
  assert.ok(existsSync(join(root, 'dist-native/process-guard', fileName)));
});

async function start(t, args, budget = governor(), options = {}) {
  const managed = await spawnResourceManagedProcess({ executable: fixture, args, cwd: fixtureRoot, governor: budget, ...options });
  let stdout = '', stderr = '';
  managed.child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
  managed.child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
  const done = once(managed.child, 'close').then(async ([exitCode]) => ({ exitCode, report: await managed.complete(), stdout, stderr }));
  t.after(async () => {
    if (managed.child.exitCode === null && managed.child.signalCode === null) managed.child.kill();
    await done;
  });
  return { ...managed, done, stdout: () => stdout };
}
async function ready(task) {
  const deadline = Date.now() + 5000;
  while (!task.stdout().includes('ready=') && Date.now() < deadline && task.child.exitCode === null) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.match(task.stdout(), /ready=/);
}
async function assertGone(pid) {
  const deadline = Date.now() + 2500;
  while (Date.now() < deadline) {
    try { process.kill(pid, 0); } catch { return; }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.fail(`Managed child ${pid} is still alive.`);
}

const native = { skip: process.platform !== 'win32', timeout: 15000 };

test('native host preserves Unicode/quotes/empty args, stdin and exact exit codes', native, async t => {
  const args = ['echo', '中文😀', 'path with space\\', 'a"b', '', 'line\nnext'];
  const task = await start(t, args);
  const result = await task.done;
  assert.equal(result.exitCode, 0, JSON.stringify(result));
  assert.equal(result.stdout.trimEnd(), args.slice(1).join('|'));
  assert.equal(result.report.code, '');
  const stdin = await start(t, ['stdin']);
  stdin.child.stdin.write('hello 中文\n');
  assert.match((await stdin.done).stdout, /hello 中文/);
  const nonzero = await start(t, ['exit', '7']);
  assert.equal((await nonzero.done).exitCode, 7);
});

test('task memory is capped before an eager allocation can exhaust the host', native, async t => {
  const task = await start(t, ['allocate'], governor({ taskMemoryBytes: 128 * MiB }));
  const result = await task.done;
  assert.notEqual(result.exitCode, 0);
  assert.equal(result.report.code, 'resource_memory_limit', JSON.stringify(result));
  // Windows' peak job accounting can include the rejected allocation attempt.
  // Assert successful committed/touched allocations, not that accounting peak.
  const committed = [...result.stdout.matchAll(/committed=(\d+)/g)].map(match => Number(match[1]));
  assert.ok(committed.length > 0);
  assert.ok(Math.max(...committed) < 128 * MiB, JSON.stringify(result));
  assert.ok(result.stdout.includes('allocation-denied') || result.report.code === 'resource_memory_limit');
  assert.doesNotMatch(result.stdout, /allocation-finished/);
});

test('native sampling measures only owned jobs and pressure relief stops only the selected tree', native, async t => {
  const budget = governor();
  const first = await start(t, ['hold-memory', '4'], budget), second = await start(t, ['hold-memory', '2'], budget);
  await ready(first); await ready(second);
  let sample;
  const observer = new ProcessResourceObserver(budget.groupName, resolveProcessResourceHost, value => { sample = value; });
  t.after(() => observer.track([]));
  observer.track([first.resourceId, second.resourceId]);
  const deadline = Date.now() + 5_000;
  while ((!sample || sample.jobs.length !== 2) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(sample.jobs.length, 2);
  assert.ok(sample.jobs.find(job => job.id === first.resourceId).memoryBytes >= 64 * MiB);
  assert.ok(sample.availableMemoryBytes > 0); assert.ok(sample.availableCommitBytes > 0);
  assert.equal(observer.relieve('unowned'), false);
  assert.equal(observer.relieve(first.resourceId), true);
  const { report } = await first.done;
  assert.equal(report.code, 'resource_memory_pressure');
  assert.equal(report.resourceDiagnostic.trigger, 'host_relief');
  assert.ok(Number.isFinite(Date.parse(report.resourceDiagnostic.observedAt)));
  assert.ok(report.resourceDiagnostic.availableMemoryBytes >= 0);
  assert.ok(report.resourceDiagnostic.availableCommitBytes >= 0);
  assert.equal(report.resourceDiagnostic.criticalMemoryBytes, budget.limits.criticalMemoryBytes);
  assert.equal(second.child.exitCode, null, 'sibling process remains available');
});

test('simultaneous tasks share the native memory budget across separate launches', native, async t => {
  const budget = governor({ taskMemoryBytes: 160 * MiB, totalMemoryBytes: 160 * MiB });
  const first = await start(t, ['hold-memory', '6'], budget);
  await ready(first);
  const second = await start(t, ['hold-memory', '6'], budget);
  const failed = await second.done;
  assert.notEqual(failed.exitCode, 0, JSON.stringify(failed));
  assert.ok(failed.report.code === 'resource_memory_limit' || failed.stdout.includes('allocation-denied'), JSON.stringify(failed));
  assert.equal(first.child.exitCode, null, 'another task must remain alive');
  const short = await start(t, ['echo', 'still-responsive'], budget);
  assert.equal((await short.done).stdout.trim(), 'still-responsive');
});

test('child process count is enforced and orphan descendants are cleaned up', native, async t => {
  const task = await start(t, ['children'], governor({ taskProcessLimit: 3 }));
  const result = await task.done;
  assert.equal(result.report.code, 'resource_process_limit', JSON.stringify(result));
  for (const match of result.stdout.matchAll(/child=(\d+)/g)) await assertGone(Number(match[1]));
  const orphan = await start(t, ['orphan']);
  const orphanResult = await orphan.done;
  assert.equal(orphanResult.exitCode, 0, JSON.stringify(orphanResult));
  const pid = Number(orphanResult.stdout.match(/child=(\d+)/)?.[1]);
  assert.ok(pid > 0);
  await assertGone(pid);
});

test('explicit service stop drains the job once without stopping a sibling task or reporting STILL_ACTIVE', native, async t => {
  const budget = governor();
  const sibling = await start(t, ['hold'], budget);
  const controller = new AbortController();
  const service = await start(t, ['hold'], budget, { lifetime: 'service', drainServiceTree: true, signal: controller.signal });
  await Promise.all([ready(sibling), ready(service)]);
  const pid = Number(service.stdout().match(/ready=(\d+)/)[1]);
  const result = service.complete();
  controller.abort(); service.stop(); service.stop();
  const report = await result;
  assert.equal(report.treeDrained, true);
  assert.equal(report.code, '');
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  assert.equal((await service.done).exitCode, 1);
  assert.equal(sibling.child.exitCode, null);
  sibling.stop();
  assert.equal((await sibling.done).report.treeDrained, undefined);
});

test('stopping the supervisor kills its task even without cooperative cancellation', native, async t => {
  const task = await start(t, ['hold']);
  await ready(task);
  const pid = Number(task.stdout().match(/ready=(\d+)/)[1]);
  task.child.kill();
  await task.done;
  await assertGone(pid);
});

test('stopping during process creation closes every stream without terminating a sibling task', native, async t => {
  const sibling = await start(t, ['hold']);
  await ready(sibling);
  for (const delay of [0, 1, 3, 5, 10, 20, 40, 80]) {
    const task = await start(t, ['hold']);
    if (delay) await new Promise(resolve => setTimeout(resolve, delay));
    task.stop();
    const result = await task.done;
    for (const match of result.stdout.matchAll(/ready=(\d+)/g)) await assertGone(Number(match[1]));
    assert.equal(sibling.child.exitCode, null, `stopping after ${delay}ms must preserve sibling ownership`);
  }
  sibling.stop(); await sibling.done;
});

test('exiting a Runtime parent cleans up its managed work automatically', native, async t => {
  const receipts = mkdtempSync(join(fixtureRoot, 'receipts-'));
  const intermediary = join(fixtureRoot, 'parent.mjs');
  const moduleUrl = pathToFileURL(join(root, 'packages/bush-runtime/dist/processResourceGuard.js')).href;
  writeFileSync(intermediary, `
import { spawnResourceManagedProcess } from ${JSON.stringify(moduleUrl)};
const task = await spawnResourceManagedProcess({ executable: process.argv[2], args: ['hold'], cwd: process.cwd() });
task.child.stdout.on('data', chunk => {
  process.stdout.write(chunk, () => { if (chunk.toString().includes('ready=')) process.exit(0); });
});
task.child.stderr.resume();
`);
  const parent = spawn(process.execPath, [intermediary, fixture], { cwd: fixtureRoot, windowsHide: true, stdio: 'pipe',
    env: { ...process.env, TEMP: receipts, TMP: receipts } });
  let stdout = '';
  parent.stdout.on('data', chunk => { stdout += chunk; });
  parent.stderr.resume();
  const closed = once(parent, 'close');
  t.after(() => { if (parent.exitCode === null) parent.kill(); });
  assert.equal((await closed)[0], 0);
  const pid = Number(stdout.match(/ready=(\d+)/)?.[1]);
  assert.ok(pid > 0, stdout);
  await assertGone(pid);
  assert.deepEqual(readdirSync(receipts).filter(name => name.startsWith('cardbush-process-')), []);
});

test('a replacement worker only reclaims dead-owned receipts, preserving live, unknown and contaminated directories',
  { timeout: 15000 }, async t => {
    const base = mkdtempSync(join(fixtureRoot, 'owned-'));
    const env = { ...process.env, TEMP: base, TMP: base, TMPDIR: base };
    const moduleUrl = new URL('../dist/processReceipts.js', import.meta.url).href;
    const init = `import { createProcessReceipt, releaseProcessReceipt } from ${JSON.stringify(moduleUrl)};
      import {writeFileSync} from 'node:fs'; import {join} from 'node:path';
      const receipt = await createProcessReceipt();
      writeFileSync(join(receipt, 'result.json.phase'), 'executing');`;
    const owner = spawn(process.execPath, ['--input-type=module', '-e',
      init + "process.stdout.write(receipt + '\\n'); setInterval(() => {}, 10000);"], { env, windowsHide: true });
    t.after(() => { if (owner.exitCode === null && owner.signalCode === null) owner.kill(); });
    const receipt = (await once(owner.stdout, 'data'))[0].toString().trim();
    const phase = join(receipt, 'result.json.phase');
    const other = mkdtempSync(join(base, 'cardbush-process-'));
    const unmarked = mkdtempSync(join(dirname(receipt), owner.pid + '-'));
    const sentinel = join(receipt, 'keep.txt');
    const recover = () => {
      const result = spawnSync(process.execPath, ['--input-type=module', '-e', init + 'await releaseProcessReceipt(receipt);'],
        { env, windowsHide: true, encoding: 'utf8', timeout: 5000 });
      assert.equal(result.status, 0, result.stderr);
      return result.stderr;
    };
    recover();
    assert.equal(readFileSync(phase, 'utf8'), 'executing');
    const exited = once(owner, 'exit');
    owner.kill('SIGKILL');
    await exited;
    writeFileSync(sentinel, 'untouched');
    writeFileSync(join(unmarked, 'result.json'), 'foreign');
    assert.match(recover(), /process_receipt_cleanup_failed/);
    assert.equal(readFileSync(sentinel, 'utf8'), 'untouched');
    assert.equal(readFileSync(phase, 'utf8'), 'executing');
    rmSync(sentinel);
    recover();
    assert.equal(existsSync(receipt), false);
    assert.equal(existsSync(other), true);
    assert.equal(readFileSync(join(unmarked, 'result.json'), 'utf8'), 'foreign');
  });

test('CPU hard cap limits a saturated worker without polling from the runtime', native, async t => {
  const task = await start(t, ['cpu'], governor({ cpuPercent: 10 }));
  const result = await task.done;
  assert.equal(result.exitCode, 0, JSON.stringify(result));
  const cpuMs = Number(result.stdout.match(/cpuMs=([\d.]+)/)[1]);
  const elapsedMs = Number(result.stdout.match(/elapsedMs=([\d.]+)/)[1]);
  const cores = Number(result.stdout.match(/cores=(\d+)/)[1]);
  assert.ok(elapsedMs >= 2000 && cpuMs > 0, result.stdout);
  // Compare the same measurement interval; CLR startup and host descheduling
  // are not part of the worker's two-second saturated workload.
  assert.ok(cpuMs < elapsedMs * cores * 0.3, `CPU budget did not apply: ${cpuMs} CPU ms over ${elapsedMs} elapsed ms across ${cores} cores`);
});

test('disk pressure stops a writer using a small controlled test file', native, async t => {
  const stat = statfsSync(fixtureRoot);
  const budget = governor({ diskReserveBytes: Math.floor(stat.bavail * stat.bsize + 128 * MiB) });
  const task = await start(t, ['write', join(fixtureRoot, 'pressure.bin')], budget);
  const result = await task.done;
  assert.equal(result.report.code, 'resource_disk_pressure', JSON.stringify(result));
  const { resourceDiagnostic: sample } = result.report;
  assert.match(sample.trigger, /^(working_directory|temporary_directory)$/);
  assert.equal(sample.diskReserveBytes, budget.limits.diskReserveBytes);
  assert.ok(sample.diskFreeBytes < sample.diskReserveBytes);
});

test('terminal managers share admission and expose resource failures to the agent', native, async t => {
  const budget = governor({ maxConcurrentTasks: 1, taskMemoryBytes: 192 * MiB });
  const first = new TerminalSessionManager({ resourceGovernor: budget });
  const second = new TerminalSessionManager({ resourceGovernor: budget });
  t.after(async () => { await Promise.all([first.close(), second.close()]); });
  const input = { ownerSessionId: 'one', command: `& '${fixture}' hold`, cwd: fixtureRoot, yieldTimeMs: 100, shell: 'powershell' };
  const running = await first.start(input);
  assert.equal(running.taskMemoryBytes, 192 * MiB);
  assert.equal(running.totalMemoryBytes, budget.limits.totalMemoryBytes);
  await assert.rejects(second.start({ ...input, ownerSessionId: 'two' }), { code: 'resource_capacity_busy' });
  const stopped = await first.stop('one', running.terminalSessionId);
  assert.equal(stopped.state, 'stopped');
  let allocation = await second.start({ ...input, ownerSessionId: 'two', command: `& '${fixture}' allocate`, yieldTimeMs: 1000 });
  while (allocation.state === 'running') allocation = await second.poll('two', { sessionId: allocation.terminalSessionId, yieldTimeMs: 1000 });
  assert.equal(allocation.state, 'failed', JSON.stringify(allocation));
  assert.equal(allocation.errorCode, 'resource_memory_limit');
  assert.equal(allocation.resourceDiagnostic.trigger, 'supervisor');
  assert.ok(allocation.resourceDiagnostic.availableMemoryBytes >= 0);
  assert.equal(allocation.taskMemoryBytes, 192 * MiB);
  assert.equal(allocation.totalMemoryBytes, budget.limits.totalMemoryBytes);
  assert.ok(allocation.peakMemoryBytes > 0, JSON.stringify(allocation));
});

test('missing native host refuses execution and releases admission', native, async () => {
  const budget = governor({ maxConcurrentTasks: 1 });
  await assert.rejects(spawnResourceManagedProcess({ executable: fixture, args: ['echo', 'unexpected'], cwd: fixtureRoot,
    governor: budget, hostPath: join(fixtureRoot, 'missing.exe') }).then(async managed => {
      await once(managed.child, 'close');
  }));
  // The asynchronous spawn error cleanup may still be completing its receipt removal.
  await new Promise(resolve => setTimeout(resolve, 50));
  budget.acquire().release();
});
