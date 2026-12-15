import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { SandboxSetup, sandboxInstaller } from '../dist-electron/sandboxSetup.mjs';
import { runtimeCommandSandbox } from '../dist-electron/runtimeCommandSandbox.mjs';
import { loadCommandSandboxConfiguration, registerWorkspaceTools, ToolRegistry } from '../packages/bush-runtime/dist/index.js';
import { ProductHost } from '../packages/cardbush-product-host/dist/index.js';

async function fixture(t, override = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'cardbush-setup-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const state = { probe: { state: 'missing', installed: false }, installs: 0 };
  const options = { path: join(directory, 'sandbox.json'), env: { CARDBUSH_EXECUTION_SANDBOX: undefined }, platform: 'linux',
    probe: async () => ({ ...state.probe }), installer: async () => ({ name: 'fixture', executable: '/usr/bin/fixture', args: ['install', 'bubblewrap'] }),
    install: async () => { state.installs++; state.probe = { state: 'ready', installed: true }; }, ...override };
  return { options, state, setup: new SandboxSetup(options) };
}

test('desktop settings and concurrent command admissions share the first check through the policy write', async t => {
  const gate = Promise.withResolvers();
  let checks = 0, requests = 0;
  const f = await fixture(t, { probe: async () => { checks++; await gate.promise; return { state: 'ready', installed: true }; } });
  const startup = f.setup.get();
  const policy = runtimeCommandSandbox({ CARDBUSH_SANDBOX_STARTUP_CHECK: '1', CARDBUSH_SANDBOX_SETTINGS_PATH: f.options.path }, {
    async request(operation) {
      assert.equal(operation, 'sandbox.initialized'); requests++;
      return (await startup).state;
    },
  });
  const settings = f.setup.get();
  const registry = new ToolRegistry();
  let start;
  registerWorkspaceTools(registry, undefined, { ...policy,
    terminals: { list: () => [], start: async options => { start = options; return {}; } } });
  const terminal = registry.resolve('terminal_exec');
  const call = { sessionId: 'fixture', turn: { request: { permissionMode: 'ask_for_approval', metadata: { workspaceDir: process.cwd() } } },
    input: terminal.decodeInput({ command: 'echo fixture', cwd: process.cwd(), shell: process.platform === 'win32' ? 'cmd' : 'posix', yield_time_ms: 1 }) };
  let decision;
  const approval = terminal.authorize(call).then(result => { decision = result; });
  let admitted = 0;
  const commands = Array.from({ length: 6 }, async () => {
    const snapshot = await policy.loadCommandSandbox();
    admitted++;
    return snapshot;
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(checks, 1);
  assert.equal(admitted, 0);
  assert.equal(decision, undefined, 'authorization waits for the initial policy');
  assert.equal(policy.sandboxCheckPending(), true);
  gate.resolve();
  assert.equal((await settings).enabled, true);
  const snapshots = await Promise.all(commands);
  assert.ok(snapshots.every(config => config.mode === 'auto'));
  await approval;
  assert.equal(decision.kind, 'allow');
  assert.equal(policy.sandboxCheckPending(), false);
  assert.equal(requests, 1);
  assert.equal(checks, 1);
  const write = f.setup.update(false);
  const next = f.setup.get();
  await write;
  assert.equal((await next).enabled, false);
  assert.equal((await policy.loadCommandSandbox()).mode, 'off', 'the next command reads the new setting');
  assert.equal(snapshots[0].mode, 'auto', 'already admitted commands keep their policy');
  await terminal.execute(call);
  assert.equal(start.sandbox.network, 'disabled');
  assert.deepEqual(start.sandbox.writableRoots, [process.cwd()]);
});

test('failed desktop check cannot silently opt out, override explicit policy or accept corrupt settings', async t => {
  const f = await fixture(t);
  const policy = mode => runtimeCommandSandbox({ CARDBUSH_SANDBOX_STARTUP_CHECK: '1', CARDBUSH_SANDBOX_SETTINGS_PATH: f.options.path,
    CARDBUSH_EXECUTION_SANDBOX: mode }, { request: async () => 'blocked' });
  const desktop = policy();
  assert.equal((await desktop.loadCommandSandbox()).mode, 'auto');
  assert.equal((await policy('off').loadCommandSandbox()).mode, 'off');
  await writeFile(f.options.path, JSON.stringify({ version: 1, enabled: false }));
  assert.equal((await desktop.loadCommandSandbox()).mode, 'off');
  assert.equal((await policy('required').loadCommandSandbox()).mode, 'required');
  await writeFile(f.options.path, '{bad');
  await assert.rejects(desktop.loadCommandSandbox(), { code: 'sandbox_policy_invalid' });
  for (const env of [{}, { CARDBUSH_SANDBOX_STARTUP_CHECK: '1', CARDBUSH_SERVICE_ID: 'service' }]) {
    const other = runtimeCommandSandbox(env, { request: () => assert.fail('not a desktop worker') });
    assert.equal(other.sandboxCheckPending(), false);
    assert.equal((await other.loadCommandSandbox()).mode, 'off');
  }
});

test('shutdown during a check prevents a late first-run setting write', async t => {
  const gate = Promise.withResolvers(), started = Promise.withResolvers();
  const f = await fixture(t, { probe: async () => { started.resolve(); return gate.promise; } });
  const status = f.setup.get();
  await started.promise;
  f.setup.dispose();
  gate.resolve({ state: 'ready', installed: true });
  await assert.rejects(status, { name: 'AbortError' });
  await assert.rejects(stat(f.options.path), { code: 'ENOENT' });
});

test('installer detection recognizes package-manager capabilities without requiring distribution metadata', async () => {
  const detect = (available, trusted = true) => sandboxInstaller({ PATH: '/usr/bin:.:relative:/usr/sbin' }, {
    find: (name, context) => {
      assert.equal(context.env.PATH, '/usr/bin:/usr/sbin');
      return available.includes(name) ? `/usr/bin/${name}` : undefined;
    },
    validate: async path => { if (!trusted) throw Error('Untrusted installer'); return path; },
  });
  for (const [manager, args] of [
    ['apt-get', ['install', '-y', 'bubblewrap']], ['dnf', ['install', '-y', 'bubblewrap']],
    ['dnf5', ['install', '-y', 'bubblewrap']], ['yum', ['install', '-y', 'bubblewrap']],
    ['pacman', ['-S', '--needed', '--noconfirm', 'bubblewrap']],
    ['zypper', ['--non-interactive', 'install', 'bubblewrap']], ['apk', ['add', 'bubblewrap']],
  ]) {
    const plan = await detect([manager]);
    assert.equal(plan.name, manager);
    assert.equal(plan.executable, `/usr/bin/${manager}`);
    assert.deepEqual(plan.args, args);
  }
  assert.equal((await detect(['dnf', 'dnf5', 'yum'])).name, 'dnf');
  assert.equal((await detect(['dnf5', 'yum'])).name, 'dnf5');
  assert.equal(await detect(['unknown-manager']), undefined);
  assert.equal(await detect([]), undefined);
  assert.equal(await detect(['apt-get'], false), undefined, 'an untrusted executable disables installation instead of crashing detection');
});

test('untrusted or vanished installers cannot become executable plans, and discovery can still recover', async () => {
  const examined = [];
  const plan = await sandboxInstaller({ PATH: '/home/user/bin:.:relative:/usr/bin', NODE_OPTIONS: '--require injected.js' }, {
    find: (name, context) => {
      assert.equal(context.env.PATH, '/home/user/bin:/usr/bin');
      assert.equal(context.env.NODE_OPTIONS, undefined);
      return { 'apt-get': '/home/user/bin/apt-get', dnf: '/usr/bin/dnf', dnf5: '/usr/bin/dnf5' }[name];
    },
    validate: async path => {
      examined.push(path);
      if (path.includes('/home/')) throw Error('Untrusted installer');
      if (path.endsWith('/dnf')) throw Object.assign(Error('Installer disappeared'), { code: 'ENOENT' });
      return '/usr/libexec/dnf5';
    },
  });
  assert.deepEqual(examined, ['/home/user/bin/apt-get', '/usr/bin/dnf', '/usr/bin/dnf5']);
  assert.equal(plan.name, 'dnf5');
  assert.equal(plan.executable, '/usr/libexec/dnf5', 'only the validated canonical executable may run');
  assert.deepEqual(plan.args, ['install', '-y', 'bubblewrap']);
});

test('undetected installation support disables setup and cannot be bypassed through the host API', async t => {
  const f = await fixture(t, { installer: async () => undefined });
  const status = await f.setup.get();
  assert.equal(status.canInstall, false);
  assert.equal(status.manualCommand, undefined);
  const host = new ProductHost(undefined, undefined, undefined, undefined, undefined, f.setup);
  const result = await host.execute({ protocol: 'cardbush.product_host_ipc.v1', kind: 'sandbox.install', confirm: true });
  assert.equal(result.ok, false); assert.match(result.error.message, /No supported sandbox installer/);
  assert.equal(f.state.installs, 0);
  await assert.rejects(stat(f.options.path), { code: 'ENOENT' });
});

test('detection never installs; explicit install enables automatically and persists across host restart', async t => {
  const { setup, options, state } = await fixture(t);
  assert.equal((await setup.get()).enabled, false);
  assert.equal(state.installs, 0);
  await assert.rejects(stat(options.path), { code: 'ENOENT' });
  const [one, two] = await Promise.all([setup.install(), setup.install()]);
  assert.equal(state.installs, 1, 'concurrent clicks cannot install twice');
  assert.equal(one.enabled, true); assert.equal(two.enabled, true);
  assert.equal((await new SandboxSetup(options).get()).enabled, true);
  assert.equal((await loadCommandSandboxConfiguration(options.env, options.path)).mode, 'auto');
  await setup.update(false);
  assert.equal((await new SandboxSetup(options).get()).enabled, false, 'startup never erases opt-out');
  assert.equal((await loadCommandSandboxConfiguration(options.env, options.path)).mode, 'off');
});

test('a burst of install, check and toggle requests is serialized and the final user choice survives restart', async t => {
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  t.after(() => release.resolve());
  let active = 0, maxActive = 0;
  const f = await fixture(t, { install: async () => {
    f.state.installs++; active++; maxActive = Math.max(maxActive, active);
    started.resolve(); await release.promise;
    f.state.probe = { state: 'ready', installed: true }; active--;
  } });
  const first = f.setup.install(); await started.promise;
  const pending = [first];
  for (let i = 0; i < 40; i++) pending.push(f.setup.install(), f.setup.get(), f.setup.update(i % 2 === 0));
  pending.push(f.setup.update(false));
  assert.equal(f.state.installs, 1, 'queued requests cannot start another installer while one is running');
  release.resolve();
  const results = await Promise.all(pending);
  assert.equal(results.length, 122); assert.equal(maxActive, 1); assert.equal(f.state.installs, 1);
  assert.equal(results.at(-1).enabled, false);
  assert.equal((await new SandboxSetup(f.options).get()).enabled, false);
  assert.deepEqual(JSON.parse(await readFile(f.options.path, 'utf8')), { version: 1, enabled: false });
  assert.deepEqual(await readdir(join(f.options.path, '..')), ['sandbox.json'], 'no temporary settings files leak');
});

test('a failed install does not poison queued status requests or an explicit retry', async t => {
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  t.after(() => release.resolve());
  const f = await fixture(t, { install: async () => {
    f.state.installs++;
    if (f.state.installs === 1) { started.resolve(); await release.promise; throw Error('package manager interrupted'); }
    f.state.probe = { state: 'ready', installed: true };
  } });
  const failure = assert.rejects(f.setup.install(), /interrupted/); await started.promise;
  const check = f.setup.get(), retry = f.setup.install(); release.resolve();
  await failure;
  assert.equal((await check).enabled, false);
  assert.equal((await retry).enabled, true); assert.equal(f.state.installs, 2);
});

test('an unreadable settings target cannot report success or block later requests', async t => {
  const f = await fixture(t);
  f.state.probe = { state: 'ready', installed: true };
  await writeFile(f.options.path, JSON.stringify({ version: 1, enabled: false }));
  await rm(f.options.path); await mkdir(f.options.path);
  await assert.rejects(f.setup.update(true), /saved sandbox setting/);
  await rmdir(f.options.path);
  await writeFile(f.options.path, JSON.stringify({ version: 1, enabled: false }));
  assert.equal((await f.setup.get()).enabled, false);
  assert.equal((await f.setup.update(true)).enabled, true);
});

test('bundled/externally installed components enable by default; a later backend failure never silently disables protection', async t => {
  const { setup, options, state } = await fixture(t);
  state.probe = { state: 'ready', installed: true };
  assert.equal((await setup.get()).enabled, true);
  state.probe = { state: 'blocked', installed: true, detail: 'namespace denied' };
  const status = await new SandboxSetup(options).get();
  assert.equal(status.state, 'blocked'); assert.equal(status.enabled, true);
  assert.equal((await loadCommandSandboxConfiguration(options.env, options.path)).mode, 'auto');
  assert.equal(state.installs, 0);
});

test('failed package installation or capability verification cannot enable the sandbox', async t => {
  const f = await fixture(t, { install: async () => { throw Error('no administrator authorization'); } });
  await assert.rejects(f.setup.install(), /administrator/);
  assert.equal((await f.setup.get()).enabled, false);
  const blocked = new SandboxSetup({ ...f.options, install: async () => { f.state.probe = { state: 'blocked', installed: true, detail: 'LSM denied' }; } });
  await assert.rejects(blocked.install(), /LSM denied/);
  assert.equal((await blocked.get()).enabled, false);
  await assert.rejects(stat(f.options.path), { code: 'ENOENT' });
});

test('administrator policies and corrupt saved settings cannot be overridden through settings', async t => {
  const f = await fixture(t);
  f.state.probe = { state: 'ready', installed: true };
  for (const mode of ['off', 'required']) {
    const env = { CARDBUSH_EXECUTION_SANDBOX: ` ${mode} ` };
    const setup = new SandboxSetup({ ...f.options, env });
    assert.equal((await setup.get()).managed, true);
    await assert.rejects(setup.install(), /administrator/);
    await assert.rejects(setup.update(true), /administrator/);
    await writeFile(f.options.path, JSON.stringify({ version: 1, enabled: mode === 'off' }));
    assert.equal((await loadCommandSandboxConfiguration(env, f.options.path)).mode, mode);
  }
  await writeFile(f.options.path, '{bad');
  await assert.rejects(f.setup.get(), /saved sandbox setting/);
  await assert.rejects(loadCommandSandboxConfiguration({}, f.options.path), /saved sandbox setting/);
  assert.equal(await readFile(f.options.path, 'utf8'), '{bad', 'a failed check cannot rewrite saved policy');
});

test('invalid saved policy variants and interrupted temporary writes never silently disable protection', async t => {
  const f = await fixture(t);
  f.state.probe = { state: 'ready', installed: true };
  for (const value of ['null', '[]', '{}', '{"version":2,"enabled":true}', '{"version":1,"enabled":"false"}', '{"version":1,"enabled":0}']) {
    await writeFile(f.options.path, value);
    await assert.rejects(f.setup.get(), /saved sandbox setting/);
    await assert.rejects(f.setup.update(false), /saved sandbox setting/);
    assert.equal(await readFile(f.options.path, 'utf8'), value);
  }
  await writeFile(f.options.path, JSON.stringify({ version: 1, enabled: true }));
  await writeFile(`${f.options.path}.interrupted.tmp`, '{"version":1,"enabled":');
  assert.equal((await new SandboxSetup(f.options).get()).enabled, true);
  assert.equal((await loadCommandSandboxConfiguration({}, f.options.path)).mode, 'auto');
});

test('product API requires explicit installation and rejects arbitrary commands and paths', async t => {
  const f = await fixture(t);
  const host = new ProductHost(undefined, undefined, undefined, undefined, undefined, f.setup);
  const run = command => host.execute({ protocol: 'cardbush.product_host_ipc.v1', ...command });
  assert.equal((await run({ kind: 'sandbox.get' })).ok, true);
  for (const input of [{ kind: 'sandbox.install' }, { kind: 'sandbox.install', confirm: true, executable: '/tmp/evil' },
    { kind: 'sandbox.update', enabled: 'true' }, { kind: 'sandbox.update', enabled: true, path: '/etc' }]) assert.equal((await run(input)).ok, false);
  assert.equal(f.state.installs, 0);
  assert.equal((await run({ kind: 'sandbox.install', confirm: true })).ok, true);
  assert.equal(f.state.installs, 1);
});

test('actual host detects its sandbox without installing packages and retains enabled state', { skip: !['win32', 'linux'].includes(process.platform) }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cardbush-setup-live-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const setup = new SandboxSetup({ path: join(directory, 'sandbox.json'), env: { CARDBUSH_EXECUTION_SANDBOX: undefined } });
  const status = await setup.get();
  assert.equal(status.state, 'ready', JSON.stringify(status));
  assert.equal(status.enabled, true); assert.equal(status.canInstall, false);
  assert.equal((await setup.update(false)).enabled, false);
  assert.equal((await setup.get()).enabled, false);
});

test('Windows EBUSY cleanup cannot replace a successful probe or the original shell error', { skip: process.platform !== 'win32' }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cardbush-cleanup-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const warn = t.mock.method(console, 'warn', () => {});
  const cleanupError = Object.assign(new Error('locked probe directory'), { code: 'EBUSY' });
  const cleanups = [];
  const removeProbeDirectory = async (path, options) => {
    cleanups.push(options);
    await rm(path, options);
    throw cleanupError;
  };
  for (const broken of [false, true]) {
    const setup = new SandboxSetup({ path: join(directory, 'sandbox.json'), removeProbeDirectory,
      env: { CARDBUSH_EXECUTION_SANDBOX: undefined, CARDBUSH_TERMINAL_SHELL: broken ? join(directory, 'missing-shell.exe') : undefined } });
    const status = await setup.get();
    assert.equal(status.state, broken ? 'blocked' : 'ready', JSON.stringify(status));
    assert.equal(status.enabled, true);
    if (broken) {
      assert.ok(status.detail);
      assert.doesNotMatch(status.detail, /EBUSY|locked probe directory/);
    }
  }
  assert.equal(cleanups.length, 2);
  assert.ok(cleanups.every(options => options.maxRetries > 0 && options.retryDelay > 0));
  assert.deepEqual(warn.mock.calls.map(call => call.arguments[1]), [cleanupError, cleanupError]);
});

test('Windows sandbox readiness runs the actual cmd probe without pwsh', { skip: process.platform !== 'win32' }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cardbush-setup-cmd-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const setup = new SandboxSetup({ path: join(directory, 'sandbox.json'),
    env: { PATH: '', ProgramFiles: '', LOCALAPPDATA: '', CARDBUSH_TERMINAL_SHELL: undefined, CARDBUSH_EXECUTION_SANDBOX: undefined } });
  const status = await setup.get();
  assert.equal(status.state, 'ready', JSON.stringify(status));
});

test('Windows readiness rejects a selected shell that crashes or returns without running its probe', { skip: process.platform !== 'win32', timeout: 45000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cardbush-shell-check-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const exit of ['0', 'unchecked((int)0xc0000142)']) {
    const installation = join(directory, exit === '0' ? 'user shell' : '其他用户 shell'); await mkdir(installation);
    const source = join(installation, 'Probe.cs'), executable = join(installation, 'pwsh.exe');
    await writeFile(source, `class Probe { static int Main() { return ${exit}; } }`);
    const build = spawnSync(join(process.env.SystemRoot, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'),
      ['/nologo', '/target:exe', '/platform:x64', `/out:${executable}`, source], { windowsHide: true, encoding: 'utf8' });
    assert.equal(build.status, 0, build.stdout + build.stderr);
    const setup = new SandboxSetup({ path: join(directory, 'sandbox.json'), env: { PATH: installation, CARDBUSH_EXECUTION_SANDBOX: undefined } });
    const status = await setup.get();
    assert.equal(status.state, 'blocked', JSON.stringify(status)); assert.equal(status.installed, true);
    assert.match(status.detail, exit === '0' ? /probe\.txt|file check/i : /3221225794|0xC0000142/i);
  }
});
