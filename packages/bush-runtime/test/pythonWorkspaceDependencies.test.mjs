import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import JSZip from 'jszip';
import { activePluginRuntime } from '@cardbush/platform';
import { ToolRegistry } from '../dist/toolRegistry.js';
import { registerWorkspacePythonDependencies } from '../dist/workspacePythonDependencies.js';
import { registerBuiltinToolDisclosure } from '../dist/builtinToolDisclosure.js';
import { modelToolDefinitions } from '../dist/mcpToolDiscovery.js';
import { runResourceManagedCommand } from '../dist/managedProcessCommand.js';

const tool = 'prepare_python_dependencies';
const index = 'https://pypi.org';
const distribution = 'https://files.pythonhosted.org/packages/fixture/';
const makeWheel = (name, version, tag = 'py3-none-any') => {
  const filename = `${name}-${version}-${tag}.whl`;
  const body = Buffer.from(filename);
  return { body, file: { filename, url: distribution + filename, size: body.length,
    digests: { sha256: createHash('sha256').update(body).digest('hex') } } };
};
const numpy = makeWheel('numpy', '2.5.5', 'cp312-cp312-win_amd64');
const pillow = makeWheel('pillow', '13.0.0', 'cp312-cp312-win_amd64');
const inputs = { packages: [{ name: 'NumPy', version: '2.5.5', imports: ['numpy'], sha256: numpy.file.digests.sha256 },
  { name: 'Pillow', version: '13.0.0', imports: ['PIL'] }] };

async function fixture(t, options = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'cardbush-python-dependencies-')));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const workspace = join(root, 'workspace');
  const runtimeRoot = join(root, 'runtime');
  const runtime = { version: '3.12.16', executable: join(runtimeRoot, process.platform === 'win32' ? 'python.exe' : 'bin/python3') };
  await mkdir(workspace);
  await mkdir(join(runtimeRoot, 'bin'), { recursive: true });
  await writeFile(runtime.executable, 'interpreter fixture');
  const requests = [], commands = [];
  const registry = new ToolRegistry();
  registerBuiltinToolDisclosure(registry);
  registerWorkspacePythonDependencies(registry, {
    cacheDirectory: join(root, 'cache'),
    runtime: () => runtime,
    loadSandbox: async () => options.policy ?? { mode: 'auto', network: 'disabled', readableRoots: [], writableRoots: [] },
    fetch: async (url, init) => {
      requests.push(String(url));
      assert.equal(init.redirect, 'error');
      const response = await options.intercept?.(String(url), init);
      if (response) return response;
      for (const [pkg, wheel] of Object.entries({ numpy, pillow })) {
        if (url.startsWith(`${index}/pypi/${pkg}/`)) return Response.json({ urls: [wheel.file] });
        if (url === wheel.file.url) return new Response(wheel.body);
      }
      assert.fail(`Unexpected network request to ${url}`);
    },
    run: async command => {
      commands.push(command);
      assert.equal(command.executable, runtime.executable);
      assert.equal(command.sandbox.network, 'disabled');
      assert.equal(command.sandbox.requireCanonicalRoots, true);
      assert.deepEqual(command.sandbox.readableRoots, [runtimeRoot]);
      assert.deepEqual(command.sandbox.writableRoots, [command.cwd]);
      assert.equal(await realpath(join(command.cwd, '..')), workspace);
      if (command.args.includes('pip')) {
        for (const flag of ['--no-index', '--require-hashes', '--only-binary=:all:', '--no-deps']) assert.ok(command.args.includes(flag));
        const lockfile = await readFile(command.args.at(-1), 'utf8');
        assert.match(lockfile, /numpy==2\.5\.5 --hash=sha256:[a-f0-9]{64}/);
        assert.match(lockfile, /pillow==13\.0\.0 --hash=sha256:[a-f0-9]{64}/);
      } else if (!command.args[2].includes('sys_tags')) {
        assert.deepEqual(JSON.parse(await readFile(command.args.at(-1), 'utf8')), [
          { name: 'numpy', version: '2.5.5', imports: ['numpy'], sha256: numpy.file.digests.sha256 },
          { name: 'pillow', version: '13.0.0', imports: ['PIL'] },
        ]);
      }
      return { exitCode: 0, stdout: command.args[2].includes('sys_tags') ? '["cp312-cp312-win_amd64","py3-none-any"]' : '', stderr: '', outputTruncated: false };
    },
  });
  const registration = registry.resolve(tool);
  const context = (packages = inputs, signal, workspaceDir = workspace) => ({
    input: registration.decodeInput(packages), signal, sessionId: 'child', turnId: 'turn',
    turn: { request: { metadata: { workspaceDir }, permissionMode: 'ask_for_approval' } },
  });
  const approve = async ctx => {
    const admission = await registration.authorize(ctx);
    assert.equal(admission.kind, 'ask');
    return { ...ctx, capabilityIds: admission.request.capabilityIds };
  };
  return { registration, registry, context, approve, root, workspace, requests, commands };
}

test('ordinary sessions and Assistant children can recall the exact tool without exposing it in the default catalog', async t => {
  const f = await fixture(t);
  for (const agentRole of ['session', 'child']) {
    const request = { sessionId: agentRole, metadata: { workspaceDir: f.workspace, agentRole }, tools: f.registry.definitions() };
    assert.ok(!modelToolDefinitions(f.registry, request).some(entry => entry.name === tool));
    const schema = await f.registry.resolve('get_tool_schema').execute({
      input: { name: tool }, sessionId: request.sessionId, turn: { request },
    });
    assert.equal(schema.matches[0].source, 'native');
    assert.equal(schema.invocation.tool, 'call_tool');
    assert.equal(schema.invocation.arguments.name, tool);
    assert.equal(f.registration.visibleToChild, true);
  }
  assert.deepEqual(f.requests, []);
});

test('a pinned batch uses one approval, verifies actual wheel hashes, and survives a registry outage with cached bytes', async t => {
  let offline = false;
  const f = await fixture(t, { intercept: async () => { if (offline) throw Error('Connection refused'); } });
  const ctx = f.context();
  const grant = await f.approve(ctx);
  assert.deepEqual(f.requests, []);
  await assert.rejects(f.registration.execute({ ...ctx, capabilityIds: [] }), /missing its approval/);
  assert.deepEqual(f.commands, []);
  const first = await f.registration.execute(grant);
  assert.equal(first.status, 'ready', JSON.stringify(first));
  assert.deepEqual(first.packages.map(p => [p.name, p.cached, p.imports]), [['numpy', false, ['numpy']], ['pillow', false, ['PIL']]]);
  assert.equal(f.requests.length, 4);
  assert.equal(f.commands.length, 3);
  assert.match(first.importRoot, /[\\/]packages[\\/]Lib[\\/]site-packages$/);
  offline = true;
  const retry = await f.registration.execute(await f.approve(f.context()));
  assert.equal(retry.status, 'ready', JSON.stringify(retry));
  assert.deepEqual(retry.packages.map(p => p.cached), [true, true]);
  assert.equal(f.requests.length, 4, 'the cache works without a metadata request');
});

const managedPython = process.platform === 'win32' ? activePluginRuntime('python') : undefined;
test('real Windows pip installs a verified offline wheel and cleans its private temporary directories',
  { skip: !managedPython, timeout: 120_000 }, async t => {
    const base = await realpath(tmpdir());
    const root = await realpath(await mkdtemp(join(base, 'cardbush-python-dependencies-')));
    t.after(async () => {
      assert.equal(dirname(root).toLowerCase(), base.toLowerCase());
      assert.ok(basename(root).startsWith('cardbush-python-dependencies-'));
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    });
    const workspace = join(root, 'workspace');
    await mkdir(workspace);
    const name = 'cardbushfixture', version = '0.0.1', metadata = `${name}-${version}.dist-info`;
    const zip = new JSZip();
    const files = {
      [`${name}/__init__.py`]: 'VALUE = 42\n',
      [`${metadata}/METADATA`]: `Metadata-Version: 2.1\nName: ${name}\nVersion: ${version}\n\n`,
      [`${metadata}/WHEEL`]: 'Wheel-Version: 1.0\nGenerator: fixture\nRoot-Is-Purelib: true\nTag: py3-none-any\n\n',
    };
    const records = Object.entries(files).map(([path, contents]) => {
      zip.file(path, contents);
      return `${path},sha256=${createHash('sha256').update(contents).digest('base64url')},${Buffer.byteLength(contents)}`;
    });
    zip.file(`${metadata}/RECORD`, [...records, `${metadata}/RECORD,,`, ''].join('\n'));
    const body = await zip.generateAsync({ type: 'nodebuffer' });
    const filename = `${name}-${version}-py3-none-any.whl`;
    const wheel = { filename, url: distribution + filename, size: body.length,
      digests: { sha256: createHash('sha256').update(body).digest('hex') } };

    const registry = new ToolRegistry();
    registerWorkspacePythonDependencies(registry, {
      cacheDirectory: join(root, 'cache'), runtime: () => managedPython,
      loadSandbox: async () => ({ mode: 'auto', network: 'disabled', readableRoots: [], writableRoots: [] }),
      fetch: async url => {
        if (String(url) === `${index}/pypi/${name}/${version}/json`) return Response.json({ urls: [wheel] });
        assert.equal(String(url), wheel.url);
        return new Response(body);
      },
      run: async command => {
        assert.equal(command.sandbox.network, 'disabled');
        const result = await runResourceManagedCommand(command);
        assert.doesNotMatch(result.stderr, /Failed to remove contents in a temporary directory/);
        return result;
      },
    });
    const registration = registry.resolve(tool);
    const context = { input: registration.decodeInput({ packages: [{ name, version, imports: [name] }] }), sessionId: 'child', turnId: 'turn',
      turn: { request: { metadata: { workspaceDir: workspace }, permissionMode: 'ask_for_approval' } } };
    const admission = await registration.authorize(context);
    assert.equal(admission.kind, 'ask');
    const result = await registration.execute({ ...context, capabilityIds: admission.request.capabilityIds });
    assert.equal(result.status, 'ready', JSON.stringify(result));
    assert.equal(await readFile(join(result.importRoot, name, '__init__.py'), 'utf8'), files[`${name}/__init__.py`]);
  });

test('bad wheel tags, metadata URLs and corrupt bytes fail before starting pip', async t => {
  for (const kind of ['compatibility', 'origin', 'integrity']) {
    const f = await fixture(t, { intercept: async url => {
      if (url.startsWith(index)) {
        let { file } = numpy;
        if (kind === 'compatibility') ({ file } = makeWheel('numpy', '2.5.5', 'cp313-cp313-win_amd64'));
        if (kind === 'origin') file = { ...file, url: 'https://untrusted.example/numpy-2.5.5-cp312-cp312-win_amd64.whl' };
        return Response.json({ urls: [file] });
      }
      assert.equal(kind, 'integrity');
      return new Response(Buffer.alloc(numpy.body.length, 42));
    } });
    const result = await f.registration.execute(await f.approve(f.context()));
    assert.equal(result.status, 'failed', JSON.stringify(result));
    assert.equal(result.phase, 'download');
    assert.equal(result.code, kind === 'integrity' ? 'python_dependency_integrity_failed' : 'python_dependency_wheel_incompatible');
    assert.equal(f.commands.length, 1, 'only the interpreter compatibility probe may run');
    assert.deepEqual(await readdir(join(f.root, 'cache')), []);
    assert.deepEqual(await readdir(f.workspace), []);
  }
});

test('source errors remain distinguishable and cancellation removes the unpublished task install', async t => {
  const controller = new AbortController();
  let cancel = false;
  const f = await fixture(t, { intercept: async (_url, { signal }) => {
    if (cancel) {
      controller.abort();
      assert.equal(signal.aborted, true);
    }
    throw Error('Local proxy is unreachable');
  } });
  const failure = await f.registration.execute(await f.approve(f.context()));
  assert.deepEqual([failure.status, failure.phase, failure.code], ['failed', 'download', 'python_dependency_source_unreachable']);
  cancel = true;
  await assert.rejects(f.registration.execute(await f.approve(f.context(inputs, controller.signal))), { name: 'AbortError' });
  assert.deepEqual(await readdir(f.workspace), []);
  assert.deepEqual(await readdir(join(f.root, 'cache')), []);
});

test('changed workspaces and host-enforced isolation prevent a download before dispatch', async t => {
  const f = await fixture(t);
  const approved = await f.approve(f.context());
  await rename(f.workspace, join(f.root, 'original'));
  await mkdir(f.workspace);
  await assert.rejects(f.registration.execute(approved), { code: 'python_dependency_scope_changed' });
  assert.deepEqual(f.requests, []);
  const required = await fixture(t, { policy: { mode: 'required', network: 'disabled', readableRoots: [], writableRoots: [] } });
  assert.equal((await required.registration.authorize(required.context())).code, 'sandbox_host_limit');
  assert.deepEqual(required.requests, []);
});
