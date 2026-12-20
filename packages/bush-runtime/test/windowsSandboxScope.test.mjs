import assert from 'node:assert/strict';
import childProcess, { spawn, spawnSync } from 'node:child_process';
import { linkSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { once } from 'node:events';
import { copyFile, mkdtemp, mkdir, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createConnection, createServer } from 'node:net';
import test from 'node:test';
import { WindowsSandboxScopePool, sandboxPowerShellArgs } from '../dist/windowsSandboxScope.js';
import { spawnResourceManagedProcess, resolveProcessResourceHost } from '../dist/processResourceGuard.js';
import { runResourceManagedCommand } from '../dist/processes.js';
import { TerminalSessionManager } from '../dist/terminalSessionManager.js';
import { commandInvocation } from '@cardbush/platform';
import { windowsInterpreterRoots } from '../dist/executionSandbox.js';

const windows = process.platform === 'win32';
// libuv 1.53 added the Windows AppContainer namespace for child pipes. An
// explicit binary also allows exercising a downstream backport of that change.
const [libuvMajor, libuvMinor] = process.versions.uv.split('.').map(Number);
const supportsAppContainerPipes = libuvMajor > 1 || (libuvMajor === 1 && libuvMinor >= 53);
const appContainerNode = process.env.CARDBUSH_TEST_APPCONTAINER_NODE ?? (supportsAppContainerPipes ? process.execPath : undefined);
const quote = value => `'${value.replaceAll("'", "''")}'`;
async function fixture(t) {
  const temporary = await realpath(tmpdir());
  const root = await realpath(await mkdtemp(join(temporary, 'cardbush-scope-test-')));
  const work = join(root, 'work'), tools = join(root, 'tools'), outside = join(root, 'outside'), reference = join(root, 'reference');
  await Promise.all([work, tools, outside, reference].map(path => mkdir(path)));
  const pool = new WindowsSandboxScopePool();
  const pools = [pool], tasks = [], leases = [];
  t.after(async () => {
    for (const task of tasks) { task.stop(); await task.complete(); }
    for (const lease of leases) lease.release();
    for (const p of pools) await p.close();
    assert.equal(dirname(root).toLowerCase(), temporary.toLowerCase()); await rm(root, { recursive: true, force: true });
  });
  const executable = join(tools, 'worker.exe');
  const compiler = join(process.env.SystemRoot, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe');
  const built = spawnSync(compiler, ['/nologo', '/target:exe', `/out:${executable}`, fileURLToPath(new URL('./fixtures/SandboxWorker.cs', import.meta.url))], { windowsHide: true, encoding: 'utf8' });
  assert.equal(built.status, 0, built.stderr + built.stdout);
  const acl = path => {
    const result = spawnSync(executable, ['acl', path], { windowsHide: true, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr); return result.stdout;
  };
  return { root, work, tools, outside, reference, pool, pools, tasks, leases, executable, acl };
}

test('native authorization rejects a directory replaced after JavaScript preparation without changing its ACL', { skip: !windows }, async t => {
  const f = await fixture(t), info = statSync(f.work, { bigint: true });
  const before = f.acl(f.work), old = join(f.root, 'old-work');
  const original = childProcess.spawn; let swapped = false;
  t.mock.method(childProcess, 'spawn', (executable, args, options) => {
    if (args.includes('--sandbox')) { renameSync(f.work, old); mkdirSync(f.work); swapped = true; }
    return original(executable, args, options);
  }); syncBuiltinESMExports();
  try {
    await assert.rejects(runResourceManagedCommand({ executable: f.executable, args: ['wait-write', join(f.work, 'unexpected')], cwd: f.work,
      sandbox: { readableRoots: [f.tools], writableRoots: [f.work], network: 'disabled', requireCanonicalRoots: true,
        expectedIdentities: { [f.work]: `${info.dev}:${info.ino}` } }, timeoutMs: 5000 }),
      error => error.code === 'resource_protection_failed' && /object changed before startup/.test(error.message));
    assert.equal(swapped, true);
    assert.equal(f.acl(f.work), before); assert.equal(f.acl(old), before);
    await assert.rejects(readFile(join(f.work, 'unexpected')), { code: 'ENOENT' });
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
});

test('npm cache paths above MAX_PATH work with fresh and reused native directory grants', { skip: !windows, timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const input = { executable: f.executable, args: ['read-private', join(f.work, 'input.txt')], cwd: f.work,
    sandbox: { readableRoots: [f.tools], writableRoots: [f.work], network: 'disabled' } };
  await writeFile(input.args[1], 'render input');
  let result = await runResourceManagedCommand({ ...input, sandboxScopePool: f.pool });
  assert.equal(result.exitCode, 0, result.stderr);
  const cache = join(f.work, '.npm-cache', '_cacache', 'content-v2', 'sha512', '00', '6c');
  const nested = join(cache, 'a'.repeat(160), 'deeper');
  await mkdir(nested, { recursive: true });
  const hashEntry = join(cache, 'b'.repeat(262 - cache.length - 1));
  assert.equal(hashEntry.length, 262);
  assert.ok(nested.length > 260, 'directory enumeration itself must support long paths');
  await writeFile(hashEntry, 'reproducible package cache');
  await writeFile(join(nested, 'data'), 'nested file');
  for (const pool of [f.pool, undefined]) {
    result = await runResourceManagedCommand({ ...input, sandboxScopePool: pool });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.match(result.stdout, /peerPrivateRead=allowed/);
  }
});

const childPipeFixture = fileURLToPath(new URL('./fixtures/nodeChildProcessPipes.cjs', import.meta.url));
const childPipeModes = ['spawn', 'sync', 'fork', 'extra-descriptors'];

test('the native managed job preserves Node stdio, synchronous commands, extra descriptors and IPC', { skip: !windows, timeout: 20_000 }, async t => {
  const f = await fixture(t);
  await copyFile(childPipeFixture, join(f.work, 'nodeChildProcessPipes.cjs'));
  for (const mode of childPipeModes) {
    const result = await runResourceManagedCommand({ executable: process.execPath, args: ['nodeChildProcessPipes.cjs', mode],
      cwd: f.work, timeoutMs: 5000 }).catch(cause => { throw Error(`Managed Node ${mode} failed`, { cause }); });
    assert.equal(result.exitCode, 0, `${mode}: ${result.stderr}`);
    assert.match(result.stdout, new RegExp(`passed ${mode}`));
  }
});

test('a candidate AppContainer Node passes the same pipe suite and keeps child file access restricted', {
  skip: !windows || !appContainerNode, timeout: 60_000,
}, async t => {
  const f = await fixture(t);
  const executable = join(f.tools, 'node.exe'), outside = join(f.outside, 'ungranted.txt');
  await copyFile(await realpath(appContainerNode), executable);
  await copyFile(childPipeFixture, join(f.work, 'nodeChildProcessPipes.cjs'));
  await writeFile(outside, 'original');
  for (const mode of [...childPipeModes, 'exec']) {
    const result = await runResourceManagedCommand({ executable, args: ['--preserve-symlinks-main', 'nodeChildProcessPipes.cjs', mode, outside],
      cwd: f.work, sandbox: { readableRoots: [f.tools], writableRoots: [f.work], network: 'disabled' },
      sandboxScopePool: f.pool, timeoutMs: 5000 }).catch(cause => { throw Error(`AppContainer Node ${mode} failed`, { cause }); });
    assert.equal(result.exitCode, 0, `${mode}: ${result.stderr}`);
    assert.match(result.stdout, new RegExp(`passed ${mode}`));
  }
  assert.equal(await readFile(outside, 'utf8'), 'original');
});

test('a timed-out AppContainer command releases its lease and a user stop remains distinct', { skip: !windows, timeout: 20_000 }, async t => {
  const terminals = new TerminalSessionManager();
  t.after(() => terminals.close());
  const f = await fixture(t);
  const output = join(f.work, 'after-input.txt');
  const input = { ownerSessionId: 'deadline', cwd: f.work, shell: 'cmd', yieldTimeMs: 1,
    command: `"${f.executable}" wait-write "${output}"`, exclusiveResources: ['deadline-fixture'],
    sandbox: { readableRoots: [f.tools], writableRoots: [f.work], network: 'disabled' } };
  const timed = await terminals.start({ ...input, timeoutMs: 1000 });
  assert.equal(timed.state, 'running');
  const failed = await terminals.waitForCompletion('deadline', timed.terminalSessionId);
  assert.equal(failed.state, 'failed');
  assert.equal(failed.errorCode, 'process_timeout');
  assert.equal(failed.exitCode, null);
  assert.match(failed.stdout, /ready/);
  assert.equal(terminals.hasActiveProcesses(), false);
  await assert.rejects(readFile(output), { code: 'ENOENT' });

  const again = await terminals.start({ ...input, timeoutMs: 10_000 });
  const stopped = await terminals.stop('deadline', again.terminalSessionId);
  assert.equal(stopped.state, 'stopped');
  assert.equal(stopped.errorCode, undefined);
  await assert.rejects(readFile(output), { code: 'ENOENT' });
});

test('a reused directory capability rejects a new hard-link alias at native startup', { skip: !windows }, async t => {
  const f = await fixture(t), secret = join(f.outside, 'private.txt'), path = join(f.work, 'allowed.txt');
  await writeFile(secret, 'outside secret'); await writeFile(path, 'allowed');
  const sandbox = { readableRoots: [f.tools], writableRoots: [f.work], network: 'disabled' };
  const first = await runResourceManagedCommand({ executable: f.executable, args: ['read-private', path], cwd: f.work,
    sandbox, sandboxScopePool: f.pool });
  assert.equal(first.exitCode, 0, first.stderr);
  const nested = join(f.work, 'a'.repeat(165), 'b'.repeat(65));
  await mkdir(nested, { recursive: true });
  const alias = join(nested, 'late-alias.txt');
  assert.ok(alias.length > 260);
  const original = childProcess.spawn; let injected = false;
  t.mock.method(childProcess, 'spawn', (executable, args, options) => {
    if (args.includes('--sandbox')) { linkSync(secret, alias); injected = true; }
    return original(executable, args, options);
  }); syncBuiltinESMExports();
  try {
    await assert.rejects(runResourceManagedCommand({ executable: f.executable, args: ['read-private', secret], cwd: f.work,
      sandbox, sandboxScopePool: f.pool }), error => error.code === 'resource_protection_failed' && /multiple hard links/.test(error.message) &&
        error.message.includes('late-alias.txt'));
    assert.equal(injected, true); assert.equal(await readFile(secret, 'utf8'), 'outside secret');
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
});

test('PowerShell 7 uses the admitted cwd for relative IO and native child commands without parent grants', { skip: !windows, timeout: 30_000 }, async t => {
  const { work: parent, root } = await fixture(t);
  const work = join(parent, 'project [1]');
  await mkdir(work);
  const executable = commandInvocation('powershell', '').executable;
  const source = `"cwd="+(Get-Location).ProviderPath; Set-Content -LiteralPath './relative.txt' -Value 'inside' -ErrorAction Stop; Get-Content './relative.txt'; & "$env:SystemRoot\\System32\\cmd.exe" /d /c echo CHILD_OK; try { [IO.File]::GetAttributes(${quote(root)}); throw 'parent unexpectedly accessible' } catch [UnauthorizedAccessException] { 'PARENT_DENIED' }`;
  const result = await runResourceManagedCommand({ executable, args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', source], cwd: work,
    sandbox: { writableRoots: [work], readableRoots: windowsInterpreterRoots(executable), network: 'disabled' }, timeoutMs: 15_000 });
  assert.equal(result.exitCode, 0, JSON.stringify(result));
  assert.equal(result.stderr, ''); assert.ok(result.stdout.includes(work));
  assert.match(result.stdout, /CHILD_OK/); assert.match(result.stdout, /PARENT_DENIED/);
  assert.equal((await readFile(join(work, 'relative.txt'), 'utf8')).trim(), 'inside');
});

for (const shell of ['powershell', 'powershell5']) test(`${shell} bootstrap works before filesystem drives and modules are available`, { skip: !windows, timeout: 30_000 }, async t => {
  const f = await fixture(t), executable = commandInvocation(shell, '').executable;
  const tracePath = join(f.work, 'bootstrap-trace.txt');
  const trace = stage => `[IO.File]::AppendAllText(${quote(tracePath)}, ${quote(stage + '\n')})`;
  const command = `${trace('user command entered')}; Set-Content './bootstrapped.txt' 'ok' -ErrorAction Stop; @{cwd=(Get-Location).ProviderPath; progress=[string]$ProgressPreference} | ConvertTo-Json -Compress`;
  const bootstrap = sandboxPowerShellArgs(executable, ['-Command', command]).at(-1)
    .replace("    foreach ($cardbushModule", `    ${trace('authorized cwd set')}\n    foreach ($cardbushModule`)
    .replace("        if ($PSVersionTable.PSEdition", `        ${trace('importing foundational module')}\n        if ($PSVersionTable.PSEdition`);
  const reset = String.raw`
$null = $ExecutionContext.SessionState.Path.SetLocation('Env:\')
foreach ($drive in $ExecutionContext.SessionState.Drive.GetAll()) {
  if ($drive.Provider.Name -eq 'FileSystem') { $ExecutionContext.SessionState.Drive.Remove($drive.Name, $true, 'Global') }
}
Remove-Module Microsoft.PowerShell.Management,Microsoft.PowerShell.Utility -Force -ErrorAction SilentlyContinue
$env:PSModulePath = ''
$ProgressPreference = 'Continue'
`;
  const source = [trace('script entered'), reset, trace('fixture drives and modules removed'), bootstrap].join('\n');
  const result = await runResourceManagedCommand({ executable, args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(source, 'utf16le').toString('base64')], cwd: f.work,
    sandbox: { writableRoots: [f.work], readableRoots: windowsInterpreterRoots(executable), network: 'disabled' }, timeoutMs: 20000 }).catch(async error => {
    const stages = await readFile(tracePath, 'utf8').catch(() => 'none');
    throw Error(`${shell} startup stages before failure: ${stages.trim()}`, { cause: error });
  });
  assert.equal(result.exitCode, 0, JSON.stringify(result)); assert.equal(result.stderr, '');
  const observed = JSON.parse(result.stdout);
  assert.equal(resolve(observed.cwd), f.work);
  assert.equal(observed.progress, 'Continue');
  assert.equal((await readFile(join(f.work, 'bootstrapped.txt'), 'utf8')).trim(), 'ok');
});

test('PowerShell 5.1 deletes relative workspace items without enlarging the admitted directory', { skip: !windows, timeout: 30_000 }, async t => {
  const { work: parent, outside } = await fixture(t);
  const work = join(parent, 'project [1]');
  await mkdir(work);
  const terminals = new TerminalSessionManager();
  const sentinel = join(outside, 'keep.txt');
  await writeFile(sentinel, 'outside');
  await writeFile(join(work, 'keep.txt'), 'inside');
  const command = [
    "New-Item -ItemType Directory -Path './frames[1]' -ErrorAction Stop | Out-Null",
    "Set-Content -LiteralPath './frames[1]/frame.png' -Value 'fixture' -ErrorAction Stop",
    "Remove-Item -LiteralPath './frames[1]' -Recurse -Force -WhatIf -ErrorAction Stop",
    "if (!(Test-Path -LiteralPath './frames[1]/frame.png')) { throw 'WhatIf removed a file' }",
    "Remove-Item -LiteralPath './frames[1]' -Recurse -Force -ErrorAction Stop",
    "New-Item -ItemType Directory -Path './frames-a', './frames-b' -ErrorAction Stop | Out-Null",
    "Get-ChildItem -Directory -Filter 'frames-*' | Remove-Item -Recurse -ErrorAction Stop",
    "Set-Content -LiteralPath './prune-delete.tmp' -Value 'fixture' -ErrorAction Stop",
    "Set-Content -LiteralPath './prune-keep.tmp' -Value 'fixture' -ErrorAction Stop",
    "Remove-Item -Path './prune-*.tmp' -Exclude 'prune-keep.tmp' -ErrorAction Stop",
    `$blocked = $false; try { Remove-Item -LiteralPath ${quote(sentinel)} -ErrorAction Stop } catch { $blocked = $true }`,
    "if (!$blocked) { throw 'Outside cleanup was accepted' }",
    "Write-Output 'WORKSPACE_CLEANUP_OK'",
  ].join('\n');
  try {
    const result = await terminals.start({ ownerSessionId: 'cleanup', cwd: work, shell: 'powershell5', command, yieldTimeMs: 15000,
      sandbox: { writableRoots: [work], network: 'disabled' } });
    assert.equal(result.exitCode, 0, JSON.stringify(result));
    assert.match(result.stdout, /WORKSPACE_CLEANUP_OK/);
    assert.deepEqual((await readdir(work)).sort(), ['keep.txt', 'prune-keep.tmp']);
    assert.equal(await readFile(sentinel, 'utf8'), 'outside');
  } finally { await terminals.close(); }
});

test('pooled directory capabilities preserve exact rights, network isolation, descendants and ACL restoration', { skip: !windows, timeout: 60_000 }, async t => {
  const f = await fixture(t);
  await writeFile(join(f.outside, 'secret.txt'), 'outside'); await writeFile(join(f.reference, 'reference.txt'), 'read only');
  await symlink(f.outside, join(f.work, 'escape'), 'junction');
  const original = new Map([f.work, f.reference, f.tools, f.outside].map(p => [p, f.acl(p)]));
  const server = createServer(s => s.end()); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const control = createConnection({ host: '127.0.0.1', port: server.address().port }); await once(control, 'close');
  let connections = 0; server.on('connection', () => connections++);
  const policy = { writableRoots: [f.work], readableRoots: [f.tools, f.reference], network: 'disabled' };
  const run = sandbox => runResourceManagedCommand({ executable: f.executable,
    args: ['probe', f.work, f.outside, f.reference, String(server.address().port)], cwd: f.work, sandbox, sandboxScopePool: f.pool, timeoutMs: 15_000 });
  const check = result => {
    assert.equal(result.exitCode, 0, JSON.stringify(result));
    const facts = Object.fromEntries(result.stdout.trim().split(/\r?\n/).map(line => line.split('=')));
    assert.equal(facts.insideWrite, 'allowed'); assert.equal(facts.readOnlyRead, 'allowed');
    for (const key of ['outsideWrite', 'outsideRead', 'readOnlyWrite', 'linkedWrite', 'childOutsideWrite']) assert.equal(facts[key], 'UnauthorizedAccessException', JSON.stringify(facts));
    assert.notEqual(facts.network, 'allowed'); assert.equal(facts.hostSecret, 'absent');
  };
  check(await run(policy)); check(await run(policy));
  const expanded = await run({ ...policy, writableRoots: [f.work, f.outside, f.reference], readableRoots: [f.tools] });
  assert.match(expanded.stdout, /outsideWrite=allowed/); assert.match(expanded.stdout, /readOnlyWrite=allowed/);
  check(await run(policy)); // A cached expanded capability must not attach to a later baseline command.
  const stateProbe=await runResourceManagedCommand({executable:f.executable,args:['host-scope-state'],cwd:f.work,sandbox:policy,sandboxScopePool:f.pool});
  assert.match(stateProbe.stdout,/hostScopeStateWrite=(UnauthorizedAccessException|SecurityException)/);
  assert.equal(connections, 0);
  await f.pool.close();
  for (const [path, acl] of original) assert.equal(f.acl(path), acl, path);
});

test('commands sharing a directory capability retain separate private identities and survive peer cancellation', { skip: !windows, timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const policy = { writableRoots: [f.work], readableRoots: [f.tools], network: 'disabled' };
  const start = args => spawnResourceManagedProcess({ executable: f.executable, args, cwd: f.work, sandbox: policy, sandboxScopePool: f.pool });
  const first = await start(['private-wait']); f.tasks.push(first);
  t.after(async () => { first.stop(); await first.complete(); });
  const [privateLine] = await once(first.child.stdout, 'data', { signal: AbortSignal.timeout(10_000) });
  const privateFile = String(privateLine).trim();
  assert.match(f.acl(dirname(privateFile)), /^D:P/);
  const result = await runResourceManagedCommand({ executable: f.executable, args: ['read-private', privateFile], cwd: f.work, sandbox: policy, sandboxScopePool: f.pool });
  assert.match(result.stdout, /peerPrivateRead=UnauthorizedAccessException/);
  const second = await start(['wait-write', join(f.work, 'continued.txt')]); f.tasks.push(second);
  t.after(async () => { second.stop(); await second.complete(); });
  const [ready] = await once(second.child.stdout, 'data', { signal: AbortSignal.timeout(10_000) }); assert.match(String(ready), /ready/);
  first.stop(); await first.complete();
  await assert.rejects(readFile(privateFile), { code: 'ENOENT' });
  second.child.stdin.end('\n'); assert.equal((await second.complete()).code, '');
  assert.equal(await readFile(join(f.work, 'continued.txt'), 'utf8'), 'after peer exit');
});

test('temporary expansion cannot carry a reusable baseline capability on files moved outside the workspace', { skip: !windows, timeout: 20_000 }, async t => {
  const f=await fixture(t),otherPool=new WindowsSandboxScopePool(); f.pools.push(otherPool);
  const baseline={writableRoots:[f.work],readableRoots:[f.tools],network:'disabled'};
  const run=(args,sandbox=baseline,pool=f.pool)=>runResourceManagedCommand({executable:f.executable,args,cwd:f.work,sandbox,sandboxScopePool:pool??undefined});
  for(const [index,pool] of [f.pool,otherPool,null].entries()) {
    const source=join(f.work,`moving-${index}.txt`),target=join(f.outside,`moved-${index}.txt`);
    await writeFile(source,'data');
    assert.match((await run(['read-private',source])).stdout,/peerPrivateRead=allowed/);
    await run(['move',source,target],{...baseline,writableRoots:[f.work,f.outside]},pool);
    assert.match((await run(['read-private',target])).stdout,/peerPrivateRead=UnauthorizedAccessException/);
  }
});

test('idle authorization pins directory identities and revokes after expiry', { skip: !windows, timeout: 20_000 }, async t => {
  const f = await fixture(t), pool = new WindowsSandboxScopePool(250);
  f.pools.push(pool);
  t.after(() => pool.close());
  const original = f.acl(f.work);
  const lease = await pool.acquire(resolveProcessResourceHost(), [], [f.work]);
  f.leases.push(lease);
  // Readiness is awaited by command supervisors, not by acquire. A tiny command
  // makes this assertion independent of grant scheduling.
  const result = await runResourceManagedCommand({ executable: process.env.ComSpec, args: ['/d', '/c', 'echo ready'], cwd: f.work,
    sandbox: { writableRoots: [f.work], network: 'disabled' }, sandboxScopePool: pool });
  assert.match(result.stdout, /ready/);
  await assert.rejects(rename(f.work, join(f.root, 'moved')));
  lease.release();
  for (let i = 0; i < 100 && f.acl(f.work) !== original; i++) await new Promise(r => setTimeout(r, 50));
  assert.equal(f.acl(f.work), original);
  await rename(f.work, join(f.root, 'moved'));
});

test('a broader live writer cannot smuggle a cached capability onto a moved file', { skip: !windows, timeout: 30_000 }, async t => {
  const f = await fixture(t), source = join(f.work, 'moving.txt'), target = join(f.outside, 'moved.txt');
  await writeFile(source, 'private');
  const baseline = { readableRoots: [f.tools], writableRoots: [f.work], network: 'disabled' };
  const writer = await spawnResourceManagedProcess({ executable: f.executable, args: ['wait-move', source, target], cwd: f.work,
    sandbox: { ...baseline, writableRoots: [f.work, f.outside] } });
  f.tasks.push(writer);
  await once(writer.child.stdout, 'data', { signal: AbortSignal.timeout(10_000) });
  const read = path => runResourceManagedCommand({ executable: f.executable, args: ['read-private', path], cwd: f.work,
    sandbox: baseline, sandboxScopePool: f.pool });
  // Create the narrower cache while the broader writer is already alive.
  assert.match((await read(source)).stdout, /peerPrivateRead=allowed/);
  const moved = once(writer.child.stdout, 'data', { signal: AbortSignal.timeout(10_000) });
  writer.child.stdin.write('\n'); await moved;
  assert.match((await read(target)).stdout, /peerPrivateRead=UnauthorizedAccessException/);
  writer.child.stdin.end('\n'); await writer.complete();
  assert.match((await read(target)).stdout, /peerPrivateRead=UnauthorizedAccessException/);
});

test('exact file reads do not invalidate a reusable directory scope', { skip: !windows, timeout: 20_000 }, async t => {
  const f = await fixture(t), file = join(f.outside, 'readable.txt'); await writeFile(file, 'data');
  const baseline = { readableRoots: [f.tools], writableRoots: [f.work], network: 'disabled' };
  await runResourceManagedCommand({ executable: f.executable, args: ['read-private', file], cwd: f.work, sandbox: baseline, sandboxScopePool: f.pool });
  await runResourceManagedCommand({ executable: f.executable, args: ['read-private', file], cwd: f.tools,
    sandbox: { readableRoots: [f.tools], readableFiles: [file], writableRoots: [], network: 'disabled' } });
  const task = await spawnResourceManagedProcess({ executable: f.executable, args: ['read-private', file], cwd: f.work, sandbox: baseline, sandboxScopePool: f.pool });
  f.tasks.push(task); task.child.stdout.resume(); task.child.stderr.resume();
  assert.equal((await task.complete()).sandboxScopeStale, false);
});

test('a crashed broader writer invalidates scopes created during its lifetime and permits fresh reuse', { skip: !windows, timeout: 30_000 }, async t => {
  const f = await fixture(t), source = join(f.work, 'moving.txt'), target = join(f.outside, 'moved.txt');
  await writeFile(source, 'data');
  const baseline = { readableRoots: [f.tools], writableRoots: [f.work], network: 'disabled' };
  const writer = await spawnResourceManagedProcess({ executable: f.executable, args: ['wait-move', source, target], cwd: f.work,
    sandbox: { ...baseline, writableRoots: [f.work, f.outside] } });
  f.tasks.push(writer); await once(writer.child.stdout, 'data', { signal: AbortSignal.timeout(10_000) });
  // Keep an idle capability alive without issuing it to a command yet.
  const lease = await f.pool.acquire(resolveProcessResourceHost(), [f.tools], [f.work]); f.leases.push(lease);
  let ready = false;
  for (let i = 0; i < 250; i++) {
    try { await readFile(lease.reference.policyPath + '.ready'); ready = true; break; } catch { await new Promise(resolve => setTimeout(resolve, 20)); }
  }
  assert.equal(ready, true);
  const moved = once(writer.child.stdout, 'data', { signal: AbortSignal.timeout(10_000) }); writer.child.stdin.write('\n'); await moved;
  process.kill(writer.child.pid); await writer.complete(); // Skip the native writer's finally block.
  const probe = async () => {
    const task = await spawnResourceManagedProcess({ executable: f.executable, args: ['read-private', target], cwd: f.work, sandbox: baseline, sandboxScopePool: f.pool });
    f.tasks.push(task); let output = ''; task.child.stdout.on('data', chunk => { output += chunk; }); task.child.stderr.resume();
    const report = await task.complete(); assert.match(output, /peerPrivateRead=UnauthorizedAccessException/); return report;
  };
  assert.equal((await probe()).sandboxScopeStale, true);
  lease.release();
  assert.equal((await probe()).sandboxScopeStale, false, 'dead writer records must not permanently disable caching');
});

test('losing a directory supervisor stops its command and repairs interrupted ACL cleanup', { skip: !windows, timeout: 30_000 }, async t => {
  const f = await fixture(t), original = f.acl(f.work);
  const lease = await f.pool.acquire(resolveProcessResourceHost(), [f.tools], [f.work]);
  f.leases.push(lease);
  const command = await spawnResourceManagedProcess({ executable: f.executable, args: ['wait-write', join(f.work, 'unexpected.txt')], cwd: f.work,
    sandbox: { writableRoots: [f.work], readableRoots: [f.tools], network: 'disabled' }, sandboxScopePool: f.pool });
  f.tasks.push(command);
  t.after(async () => { command.stop(); await command.complete(); lease.release(); });
  await once(command.child.stdout, 'data', { signal: AbortSignal.timeout(10_000) });
  process.kill(lease.reference.processId);
  assert.equal((await command.complete()).code, 'sandbox_authorization_lost');
  lease.release(); await f.pool.close();
  assert.equal(f.acl(f.work), original);
  await assert.rejects(readFile(join(f.work, 'unexpected.txt')), { code: 'ENOENT' });
});

test('Runtime exit revokes pooled authorization even without JavaScript disposal', { skip: !windows, timeout: 30_000 }, async t => {
  const f = await fixture(t), original = f.acl(f.work);
  const source = `import {WindowsSandboxScopePool} from ${JSON.stringify(new URL('../dist/windowsSandboxScope.js',import.meta.url).href)};
    import {spawnResourceManagedProcess,resolveProcessResourceHost} from ${JSON.stringify(new URL('../dist/processResourceGuard.js',import.meta.url).href)};
    const pool=new WindowsSandboxScopePool();
    const lease=await pool.acquire(resolveProcessResourceHost(),[${JSON.stringify(f.tools)}],[${JSON.stringify(f.work)}]);
    const task=await spawnResourceManagedProcess({executable:${JSON.stringify(f.executable)},args:['wait-orphan',${JSON.stringify(join(f.work,'orphan.txt'))}],cwd:${JSON.stringify(f.work)},sandbox:{writableRoots:[${JSON.stringify(f.work)}],readableRoots:[${JSON.stringify(f.tools)}],network:'disabled'},sandboxScopePool:pool});
    task.child.stdout.once('data',()=>{console.log(JSON.stringify({owner:process.pid,reference:lease.reference}));process.stdin.resume()});`;
  const owner = spawn(process.execPath, ['--input-type=module', '-e', source], { stdio: 'pipe', windowsHide: true });
  owner.stderr.resume();
  t.after(() => { owner.kill(); });
  const [ready] = await once(owner.stdout, 'data', { signal: AbortSignal.timeout(10_000) });
  const metadata=JSON.parse(String(ready)); assert.equal(metadata.owner,owner.pid);
  t.after(async()=>{
    spawnSync(resolveProcessResourceHost(),['--sandbox-scope-cleanup',metadata.reference.policyPath],{windowsHide:true});
    const directory=dirname(metadata.reference.policyPath);
    assert.equal(dirname(directory).toLowerCase(),(await realpath(tmpdir())).toLowerCase());
    assert.ok(directory.includes('cardbush-scope-')); await rm(directory,{recursive:true,force:true});
  });
  const exited = once(owner, 'exit'); owner.kill(); await exited;
  for (let i=0;i<150 && f.acl(f.work)!==original;i++) await new Promise(resolve=>setTimeout(resolve,50));
  let finished; try {finished=await readFile(metadata.reference.policyPath+'.finished','utf8')}catch{}
  assert.equal(f.acl(f.work),original,JSON.stringify({metadata,exit:owner.exitCode,finished}));
  await new Promise(resolve=>setTimeout(resolve,2100));
  await assert.rejects(readFile(join(f.work,'orphan.txt')), {code:'ENOENT'});
});

test('terminal shutdown drains pending startup and exposes execution phases before completion', { skip: !windows, timeout: 30_000 }, async t => {
  const f = await fixture(t), terminals=new TerminalSessionManager();
  t.after(()=>terminals.close());
  const original=f.acl(f.work);
  const running=await terminals.start({ownerSessionId:'test',cwd:f.work,shell:'cmd',command:'set /p value=',yieldTimeMs:1,sandbox:{writableRoots:[f.work],network:'disabled'}});
  assert.equal(running.state,'running'); assert.ok(['preparing_sandbox','executing'].includes(running.phase));
  for(let i=0;i<100 && terminals.status('test',running.terminalSessionId).phase!=='executing';i++) await new Promise(r=>setTimeout(r,20));
  assert.equal(terminals.status('test',running.terminalSessionId).phase,'executing');
  const pending=terminals.start({ownerSessionId:'test',cwd:f.work,shell:'cmd',command:'echo pending-start',yieldTimeMs:30000,sandbox:{writableRoots:[f.work],network:'disabled'}});
  // Admission yields before spawn. Closing the host must reject a still-pending start and release its lease.
  const cancelled = assert.rejects(pending, { code: 'terminal_manager_closed' });
  await terminals.close(); await cancelled;
  assert.equal(f.acl(f.work),original);
  await assert.rejects(terminals.start({ownerSessionId:'test',cwd:f.work,shell:'cmd',command:'echo after-close',yieldTimeMs:1}),{code:'terminal_manager_closed'});
});

test('the selected host PowerShell resolves relative IO through the terminal manager', { skip: !windows, timeout: 30_000 }, async t => {
  const f=await fixture(t),terminals=new TerminalSessionManager(); t.after(()=>terminals.close());
  const shell=commandInvocation('powershell','').executable;
  const command=`Set-Content './managed.txt' 'managed' -ErrorAction Stop; Get-Content './managed.txt'; & "$env:SystemRoot\\System32\\cmd.exe" /d /c cd`;
  const result=await terminals.start({ownerSessionId:'test',cwd:f.work,shell:'powershell',command,yieldTimeMs:20000,sandbox:{writableRoots:[f.work],readableRoots:windowsInterpreterRoots(shell),network:'disabled'}});
  assert.equal(result.state,'exited',JSON.stringify(result)); assert.equal(result.exitCode,0,JSON.stringify(result));
  assert.equal(result.stderr,''); assert.match(result.stdout,/managed/); assert.ok(result.stdout.includes(f.work));
  await terminals.close();
});
