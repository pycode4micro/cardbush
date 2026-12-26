import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { activePluginRuntime, pluginRuntimeExecutable } from '@cardbush/platform';
import { checkUnlockedNodeProject, packageSource, prepareNpmProject } from '../dist-electron/pluginPackageSource.mjs';
import { ensurePluginRuntime, managePluginRuntime, listPluginRuntimeUsage, collectPluginRuntimeStaging } from '../dist-electron/pluginRuntimeManager.mjs';
import { resolveRuntimeBuild } from '../dist-electron/pluginRuntimeCatalog.mjs';
import { installedPluginDependencyRuntime, pluginDependencyDirectory, preparePluginDependencies } from '../dist-electron/pluginDependencies.mjs';
import { installationFacts, packageSummary, privatePythonExecutable } from '../dist-electron/pluginDependencyReceipt.mjs';

const arch = process.arch, platform = process.platform;
const nodeFile = platform === 'win32' ? `win-${arch}-zip` : platform === 'darwin' ? `osx-${arch}-tar` : `linux-${arch}`;
const nodeArchive = v => `node-v${v}-${platform === 'win32' ? 'win' : platform}-${arch}.${platform === 'win32' ? 'zip' : 'tar.gz'}`;
const badChecksum = '0'.repeat(64);
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'cardbush-runtimes-'));
  t.after(() => rm(root, {recursive:true, force:true}));
  return root;
}
async function seed(kind, version, root) {
  const executable = pluginRuntimeExecutable(kind, version, root);
  await mkdir(dirname(executable), {recursive:true});
  await writeFile(executable, 'fixture');
}
const offline = () => { throw Error('Unexpected network access'); };

test('plugin dependency staging installs and launches with the same managed runtime', async t => {
  const root = await fixture(t), plugin = join(root, 'plugin');
  await mkdir(plugin);
  await writeFile(join(plugin, 'pyproject.toml'), '[project]\nname = "plugin-test"\nversion = "1.0.0"\n');
  const servers = { main: { command: 'python', args: ['-m', 'plugin_test'] } };
  await assert.rejects(preparePluginDependencies(plugin, servers, undefined, () => undefined, offline), /CardBush-managed python/);
  assert.equal(installedPluginDependencyRuntime(plugin, 'python', root), undefined);
  const staged = join(root, 'staged');
  await mkdir(staged);
  await writeFile(join(staged, 'pyproject.toml'), await readFile(join(plugin, 'pyproject.toml')));
  await seed('python', '3.12.1', root);
  const executable = pluginRuntimeExecutable('python', '3.12.1', root);
  const userBase = join(staged, pluginDependencyDirectory, 'python');
  const site = join(userBase, 'site-layout-from-interpreter', 'site-packages');
  const invocations = [];
  await preparePluginDependencies(staged, servers, undefined, kind => {
    assert.equal(kind, 'python'); return { executable, version: '3.12.1' };
  }, async invocation => {
    assert.equal(invocation.executable, executable);
    assert.equal(dirname(invocation.cwd), root);
    assert.notEqual(invocation.cwd, staged);
    assert.equal(invocation.env.PIP_CONFIG_FILE, platform === 'win32' ? 'nul' : '/dev/null');
    invocations.push(invocation);
    if (invocation.args[1] === '-S') {
      assert.equal(invocation.env.PYTHONUSERBASE, undefined);
      assert.deepEqual(invocation.args, ['-I', '-S', '-B', '-X', 'utf8', '-', staged, userBase, '[]']);
      await mkdir(dirname(privatePythonExecutable(staged)), {recursive:true});
      await writeFile(privatePythonExecutable(staged), '');
      await writeFile(join(userBase, 'pyvenv.cfg'), 'include-system-site-packages = false');
      assert.match(invocation.input, /dependency_plan/);
      return { exitCode: 0, stdout: JSON.stringify({ site, requirements: [], installProject: true }), stderr: '', outputTruncated: false };
    }
    assert.deepEqual(invocation.args.slice(0, 6), ['-I', '-B', '-m', 'pip', '--isolated', 'install']);
    assert.equal(invocation.args.at(-2), site);
    assert.equal(invocation.args.at(-1), staged);
    await writeFile(invocation.args[invocation.args.indexOf('--report') + 1], JSON.stringify({ install: [
      {requested:true, metadata:{name:'demo', version:'1.2.3', description:'private'}, download_info:{url:'https://private.invalid'}},
      {requested:false, metadata:{name:'indirect', version:'2.0.0'}},
    ] }));
    return { exitCode: 0, stdout: '', stderr: '', outputTruncated: false };
  });
  assert.equal(invocations.length, 2);
  assert.deepEqual(installedPluginDependencyRuntime(staged, 'python', root), {
    executable: privatePythonExecutable(staged), env: { VIRTUAL_ENV: userBase, PYTHONHOME: '', PYTHONPATH: '', PYTHONNOUSERSITE: '1', PYTHONDONTWRITEBYTECODE: '1' },
  });
  const facts = await installationFacts(staged, root);
  assert.equal(facts.runtimes[0].installed_count, 2);
  assert.deepEqual(facts.runtimes[0].direct_packages, [{name:'demo', version:'1.2.3'}]);
  assert.doesNotMatch(JSON.stringify(facts), /private.invalid|description|indirect/);
  assert.equal(facts.runtimes[0].managed_executable, executable);
  assert.equal(facts.runtimes[0].executable, privatePythonExecutable(staged));
  await writeFile(join(userBase, 'pyvenv.cfg'), 'include-system-site-packages = true');
  assert.throws(() => installedPluginDependencyRuntime(staged, 'python', root), {code:'plugin_dependency_runtime_unavailable'});
  await rm(join(userBase, 'pyvenv.cfg'));
  assert.throws(() => installedPluginDependencyRuntime(staged, 'python', root), {code:'plugin_dependency_runtime_unavailable'});
  await rm(join(staged, pluginDependencyDirectory, 'runtime.json'));
  assert.throws(() => installedPluginDependencyRuntime(staged, 'python', root), {code:'plugin_dependency_runtime_unavailable'});
  assert.equal(installedPluginDependencyRuntime(staged, process.execPath, root), undefined);
});

test('plugin declarations are data only and external resources are not certified by installation', async t => {
  const summary = packageSummary(30, [{name:'../secret',version:'1'}, ...Array(29).fill({name:'package',version:'2'})]);
  assert.ok(summary.packages_truncated && summary.direct_packages.length <= 12);
  assert.doesNotMatch(JSON.stringify(summary), /secret/);
  const root = await fixture(t);
  const options = dependencies => ({manifest: {extensions: {'com.cardbush': {dependencies}}}});
  const resource = {name: 'speech-model', capability: 'transcribe', required: true};
  for (const bad of [{external: [{...resource, command: 'download'}]}, {python: {extras: ['--index-url']}},
    {python: {extras: Array(17).fill('example')}}, {external: [{...resource, name:'https://example.invalid'}]},
    {python: {extras: ['missing-project']}}]) {
    await assert.rejects(preparePluginDependencies(root, {main:{command:'python'}}, options(bad), offline, offline),
      {code:'dependency_plan_invalid'});
  }
  await preparePluginDependencies(root, {}, options({external:[resource]}), offline, offline);
  assert.deepEqual((await installationFacts(root)).external, [{...resource, status:'unverified'}]);
  await writeFile(join(root, pluginDependencyDirectory, 'runtime.json'), '{"python":"../../untrusted"}');
  assert.deepEqual(await installationFacts(root), {path:root,mode:'copied',dependency_receipt:'unverified'});
});

test('Node packages with a lock file stage production dependencies under managed npm', async t => {
  const root = await fixture(t), plugin = join(root, 'plugin');
  await mkdir(plugin);
  await writeFile(join(plugin, 'package.json'), '{}');
  await writeFile(join(plugin, 'package-lock.json'), '{"lockfileVersion":3,"packages":{"":{}}}');
  await seed('node', '24.2.0', root);
  const executable = pluginRuntimeExecutable('node', '24.2.0', root);
  const npm = join(dirname(executable), ...(platform === 'win32' ? [] : ['..', 'lib']), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  await mkdir(dirname(npm), { recursive: true });
  await writeFile(npm, 'fixture');
  await preparePluginDependencies(plugin, { main: { command: 'node', args: ['index.js'] } }, undefined,
    kind => { assert.equal(kind, 'node'); return { executable, version: '24.2.0' }; }, async invocation => {
      assert.equal(invocation.executable, executable);
      assert.deepEqual(invocation.args.slice(0, 6), [npm, 'ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund']);
      assert.notEqual(invocation.cwd, plugin);
      assert.deepEqual((await readdir(invocation.cwd)).sort(), ['package-lock.json', 'package.json']);
      assert.ok(invocation.args.includes('--no-bin-links'));
      assert.ok(invocation.args.includes('--registry'));
      return { exitCode: 0, stdout: '', stderr: '', outputTruncated: false };
    });
  assert.deepEqual(installedPluginDependencyRuntime(plugin, 'node', root), { executable, env: { NODE_PATH: '', NODE_OPTIONS: '' } });
  const receipt = join(plugin, pluginDependencyDirectory, 'runtime.json');
  const parsed = JSON.parse(await readFile(receipt));
  parsed.prepared.node.installed_count = 1;
  await writeFile(receipt, JSON.stringify(parsed));
  assert.throws(() => installedPluginDependencyRuntime(plugin, 'node', root), {code:'plugin_dependency_runtime_unavailable'});
});

test('opening settings is offline, activation validates installed versions and rollback survives restart', async t => {
  const root = await fixture(t);
  assert.deepEqual((await managePluginRuntime('list', undefined, undefined, root, offline)).map(x => x.versions), [[], []]);
  assert.deepEqual(await readdir(root), []);
  for (const version of ['3.11.1','3.12.1']) await seed('python', version, root);
  await managePluginRuntime('install','python','3.12.1',root,offline);
  await managePluginRuntime('use','python','3.11.1',root,offline);
  assert.equal(activePluginRuntime('python',root).version, '3.11.1');
  await assert.rejects(managePluginRuntime('use','python','3.10.1',root,offline), /not installed/);
  await assert.rejects(managePluginRuntime('install','python','../other',root,offline), /numeric/);
  await assert.rejects(managePluginRuntime('install','../outside','3.12',root,offline), /runtime --help/);
});

test('updating selects a numeric version in the active series and leaves the current interpreter intact on download failure', async t => {
  const root = await fixture(t);
  await seed('node','24.2.0',root);
  await managePluginRuntime('use','node','24.2.0',root,offline);
  const request = async url => {
    if (url.endsWith('/index.json')) return Response.json(['25.0.0','24.8.0','24.12.0'].map(version => ({version:'v' + version, files:[nodeFile]})));
    if (url.endsWith('/SHASUMS256.txt')) return new Response(badChecksum + '  ' + nodeArchive('24.12.0'));
    assert.ok(url.endsWith('/v24.12.0/' + nodeArchive('24.12.0')));
    return new Response('corrupt archive');
  };
  assert.equal((await resolveRuntimeBuild('node','24',request)).version,'24.12.0');
  await assert.rejects(managePluginRuntime('update','node',undefined,root,request), /checksum mismatch/);
  assert.equal(await readFile(join(root,'node','active'),'utf8'),'24.2.0\n');
  assert.deepEqual((await readdir(join(root,'node'))).sort(), ['24.2.0','active']);
});

test('ensuring a managed version reuses a verified interpreter offline and preserves an existing selection', async t => {
  const root = await fixture(t);
  const version = process.versions.node;
  const executable = pluginRuntimeExecutable('node', version, root);
  await mkdir(dirname(executable), { recursive: true });
  await copyFile(process.execPath, executable);
  const selector = version.split('.').slice(0, 2).join('.');
  const receipts = await Promise.all([
    ensurePluginRuntime('node', selector, root, offline),
    ensurePluginRuntime('node', version, root, offline),
  ]);
  assert.deepEqual(receipts[0], receipts[1]);
  assert.deepEqual(receipts[0], { status: 'ready', action: 'reused', kind: 'node', version, executable,
    active: true, readRoot: platform === 'win32' ? dirname(executable) : dirname(dirname(executable)) });
  assert.equal(activePluginRuntime('node', root).version, version);
  assert.equal(await readFile(join(root, 'node', 'active'), 'utf8'), version + '\n');

  const preferred = '1.2.3';
  await seed('node', preferred, root);
  await managePluginRuntime('use', 'node', preferred, root, offline);
  const sideBySide = await ensurePluginRuntime('node', version, root, offline);
  assert.deepEqual(sideBySide, { ...receipts[0], active: false });
  assert.equal(activePluginRuntime('node', root).version, preferred);
  await assert.rejects(ensurePluginRuntime('node', preferred, root, offline));
});

test('a cancelled or unverified runtime download leaves no selection or staging directory', async t => {
  const root = await fixture(t);
  const version = '24.12.0';
  const cancelled = new AbortController();
  const request = async (url, { signal }) => {
    if (url.endsWith('/index.json')) return Response.json([{ version: 'v' + version, files: [nodeFile] }]);
    if (url.endsWith('/SHASUMS256.txt')) return new Response(badChecksum + '  ' + nodeArchive(version));
    assert.ok(url.endsWith('/v24.12.0/' + nodeArchive(version)));
    cancelled.abort();
    assert.equal(signal.aborted, true);
    signal.throwIfAborted();
  };
  await assert.rejects(ensurePluginRuntime('node', version, root, request, cancelled.signal), { name: 'AbortError' });
  assert.equal(activePluginRuntime('node', root), undefined);
  assert.deepEqual(await readdir(join(root, 'node')), []);
  await assert.rejects(ensurePluginRuntime('node', version, root, async (url, options) => {
    if (url.endsWith(nodeArchive(version))) return new Response('corrupt archive');
    return request(url, options);
  }), /checksum mismatch/);
  assert.equal(activePluginRuntime('node', root), undefined);
  assert.deepEqual(await readdir(join(root, 'node')), []);
});

test('package sources are local to one install, explicit options win and untrusted locations fail closed', async t => {
  const env = { PIP_INDEX_URL: 'https://python.example/simple', NPM_CONFIG_REGISTRY: 'https://node.example/' };
  assert.equal(packageSource('python', undefined, env).url.hostname, 'python.example');
  assert.equal(packageSource('node', undefined, env).url.hostname, 'node.example');
  assert.equal(packageSource('node', 'http://127.0.0.1:8080/', env).receipt.selectedBy, 'option');
  assert.equal(packageSource('node', undefined, {}).receipt.selectedBy, 'default');
  for (const input of ['file:///c:/tmp', 'http://bad.example', 'http://localhost.bad.example',
    'https://user:pass@a.example/', 'https://a.example/?token=secret', 'https://a.example/#fragment', 'https://a.example/\n']) {
    assert.throws(() => packageSource('python', input, env), /HTTPS/);
  }
  const root = await fixture(t);
  await writeFile(join(root, 'package.json'), JSON.stringify({ dependencies: { mod: '1.0.0' } }));
  const source = packageSource('node', undefined, env);
  await assert.rejects(checkUnlockedNodeProject(root), /package-lock/);
  for (const [resolved, integrity] of [['https://private.example/mod.tgz', 'sha512-ZA=='], ['https://registry.npmjs.org/mod.tgz', ''], ['file:../mod', 'bad']]) {
    await writeFile(join(root, 'package-lock.json'), JSON.stringify({lockfileVersion: 3, packages: {'': {}, 'node_modules/mod': {resolved, integrity}}}));
    await assert.rejects(prepareNpmProject(root, root, source), /integrity|conflicts/);
  }
});

test('runtime references survive version changes, uncertain receipts protect all and cleanup leaves installed versions alone', async t => {
  const root = await fixture(t), plugins = join(root, 'plugins');
  for (const version of ['3.12.1','3.12.2','3.12.3']) await seed('python', version, root);
  await managePluginRuntime('use', 'python', '3.12.3', root, offline);
  const receipt = join(plugins, 'disabled', pluginDependencyDirectory, 'runtime.json');
  await mkdir(dirname(receipt), { recursive: true });
  await writeFile(receipt, JSON.stringify({ python: '3.12.1' }));
  const status = async () => (await listPluginRuntimeUsage(plugins, root)).find(item => item.kind === 'python');
  assert.deepEqual((await status()).referenced_by, { '3.12.1': ['disabled'] });
  assert.deepEqual((await status()).protected_versions.sort(), ['3.12.1','3.12.3']);
  await writeFile(receipt, '{"python":"../escape"}');
  assert.deepEqual((await status()).unknown_receipts, ['disabled']);
  assert.deepEqual((await status()).protected_versions.sort(), ['3.12.1','3.12.2','3.12.3']);
  await assert.rejects(managePluginRuntime('remove','python','3.12.1',root,offline), /runtime --help/);
  await collectPluginRuntimeStaging(root);
  assert.equal(await readFile(pluginRuntimeExecutable('python','3.12.1',root),'utf8'), 'fixture');
});

test('aborted dependency setup and installer failures discard scratch and omit credentials', async t => {
  for (const cancel of [false, true]) {
    const root = await fixture(t), plugin = join(root, 'stage'), controller = new AbortController();
    await mkdir(plugin);
    await writeFile(join(plugin, 'requirements.txt'), 'example');
    const op = preparePluginDependencies(plugin, {main: {command: 'python'}}, { signal: controller.signal, mirrors: { python: 'https://mirror.example/simple/' } },
      () => ({ executable: process.execPath, version: '3.12.1' }), async ({args, env}) => {
        if (args[1] === '-S') return { exitCode: 0, stdout: JSON.stringify({ site: join(args.at(-2), 'site'), requirements: ['example'] }) };
        if (cancel) controller.abort();
        return {exitCode: 1, stderr: 'connection error https://username:password@mirror.example/path?key=secret'};
      });
    await assert.rejects(op, e => {
      if (cancel) return e.name === 'AbortError';
      assert.equal(e.detail.code, 'dependency_install_failed');
      assert.equal(e.detail.source.host, 'mirror.example');
      assert.doesNotMatch(JSON.stringify(e.detail), /secret|password/);
      return true;
    });
    assert.deepEqual(await readdir(root), ['stage']);
    assert.equal(installedPluginDependencyRuntime(plugin, 'python', root), undefined);
  }
});

test('unrelated manifests do not activate installers; incomplete or non-file dependency inputs fail before launch', async t => {
  const root = await fixture(t);
  const python = { main: {command: 'python'} };
  const node = { main: {command: 'node'} };
  const unattended = servers => preparePluginDependencies(root, servers, {}, offline, offline);
  await mkdir(join(root, 'requirements.txt'));
  await writeFile(join(root, 'package-lock.json'), '{}');
  await unattended({ remote: {type: 'http', url: 'https://example.invalid'}, bundled: { command: './portable-runtime/python.exe' } });
  for (const servers of [python, node]) {
    await assert.rejects(unattended(servers), e => e.detail.code === 'dependency_plan_invalid');
  }
  const clean = await fixture(t);
  await writeFile(join(clean, 'package.json'), '{"devDependencies":{"dev":"1"}}');
  await preparePluginDependencies(clean, node, {}, offline, offline);
  assert.deepEqual(await readdir(clean), ['package.json']);
});

test('environment and install deadlines are distinct and cancellation never starts another process', async t => {
  const { installBudget } = await import('../dist-electron/pluginInstallBudget.js');
  const { PluginInstallTrace } = await import('../dist-electron/pluginInstallTrace.js');
  for (const scenario of ['plan', 'pip', 'cancel']) {
    const parent = await fixture(t), root = join(parent, 'source');
    await mkdir(root);
    await writeFile(join(root, 'requirements.txt'), 'example');
    const trace = new PluginInstallTrace(), abort = new AbortController(), commands = [];
    const task = preparePluginDependencies(root, { tool: { command: 'python' } },
      { signal: abort.signal, trace, mirrors: { python: 'https://mirror.example/simple' } },
      () => ({ executable: process.execPath, version: '3.12.1' }), async input => {
        commands.push(input.timeoutMs);
        if (input.args.includes('-S') && scenario !== 'plan') {
          if (scenario === 'cancel') abort.abort(new Error('user cancelled'));
          return { exitCode: 0, stdout: JSON.stringify({ site: join(input.args.at(-2), 'site'), requirements: ['example'] }) };
        }
        throw Object.assign(new Error('time expired'), { code: 'process_timeout' });
      });
    await assert.rejects(task, e => {
      if (scenario === 'cancel') return e === abort.signal.reason;
      assert.equal(e.detail.code, scenario === 'plan' ? 'dependency_prepare_timeout' : 'dependency_install_timeout');
      assert.equal(e.detail.phase, scenario === 'plan' ? 'python_prepare' : 'python_install');
      if (scenario === 'plan') assert.doesNotMatch(e.detail.hint, /mirror/i);
      return true;
    });
    assert.deepEqual(commands, scenario === 'pip' ? [installBudget.pythonPrepare, installBudget.dependencyInstall] : [installBudget.pythonPrepare]);
    assert.ok(installBudget.pythonPrepare > 15000);
    assert.equal(installBudget.dependencyInstall, 300000);
    assert.deepEqual(await readdir(parent), ['source']);
    assert.deepEqual(await readdir(join(root, pluginDependencyDirectory)), []);
    const receipt = trace.finish(scenario === 'cancel' ? 'cancelled' : 'failed')['cardbush/installation'];
    assert.equal(receipt.published, false);
    assert.equal(receipt.phases.at(-1).phase, scenario === 'pip' ? 'python_install' : 'python_prepare');
  }
});
