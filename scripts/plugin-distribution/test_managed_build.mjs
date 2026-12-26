// Opt-in Windows integration. Uses real managed runtimes with isolated loopback mirrors.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import JSZip from 'jszip';
import { create as archive } from 'tar';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { activePluginRuntime } from '@cardbush/platform';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { installLocalProductPlugin } from '../../dist-electron/localPluginInstall.js';
import { installationFacts, privatePythonExecutable } from '../../dist-electron/pluginDependencyReceipt.mjs';
import { loadEnabledProductPluginMcpServers, removeProductPlugin } from '../../dist-electron/productPlugins.js';

const builder = resolve(import.meta.dirname, '../../assets/skills/cardbush-docs/scripts/pack-plugin');
const schema = 'https://agent-plugins.org/schemas/1.0.0/';
const run = promisify(execFile);
const json = (path, data) => writeFile(path, JSON.stringify(data));
const replies = {
  initialize: {protocolVersion: '2025-03-26', serverInfo: {name: 'fixture', version: '1.0'}, capabilities: {tools: {}}},
  'tools/list': {tools: [{name: 'ping', inputSchema: {type: 'object'}}]},
  'tools/call': {content: [{type: 'text', text: 'pong'}]},
};

async function startMirror(t, root, kind, version = '1.0.0') {
  const files = new Map(), requests = [];
  let integrity;
  if (kind === 'python') {
    const wheel = new JSZip(), info = `mirror_probe-${version}.dist-info/`;
    wheel.file('mirror_probe.py', `value = 'ok'\nversion = '${version}'`);
    wheel.file(info + 'WHEEL', 'Wheel-Version: 1.0\nRoot-Is-Purelib: true\nTag: py3-none-any\n');
    wheel.file(info + 'METADATA', 'Metadata-Version: 2.1\nName: mirror-probe\nVersion: ' + version + '\n');
    wheel.file(info + 'RECORD', 'mirror_probe.py,,\n');
    const name = `mirror_probe-${version}-py3-none-any.whl`;
    files.set('/mirror/simple/mirror-probe/', '<a href="' + name + '">' + name + '</a>');
    files.set('/mirror/simple/mirror-probe/' + name, await wheel.generateAsync({type:'nodebuffer'}));
  } else {
    await mkdir(join(root, 'package'));
    await json(join(root, 'package/package.json'), {name: 'mirror-probe', version});
    await writeFile(join(root, 'package/index.js'), 'module.exports = "ok"');
    const file = join(root, 'probe.tgz');
    await archive({cwd: root, gzip: true, file}, ['package']);
    const data = await readFile(file);
    integrity = 'sha512-' + createHash('sha512').update(data).digest('base64');
    files.set(`/mirror/mirror-probe/-/mirror-probe-${version}.tgz`, data);
  }
  const server = createServer((req, res) => {
    requests.push(req.url);
    const data = files.get(req.url);
    res.writeHead(data ? 200 : 404, {'Content-Type': typeof data === 'string' ? 'text/html' : 'application/octet-stream'});
    res.end(data);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return {url: 'http://127.0.0.1:' + server.address().port + '/mirror/' + (kind === 'python' ? 'simple' : ''), requests, integrity, files};
}

async function createSource(root, kind, integrity, direct = false, version = '1.0.0', name = 'fixture-' + kind) {
  const source = join(root, 'plugin source');
  await mkdir(source);
  const script = kind === 'python' ? 'server.py' : 'server.cjs';
  await json(join(source, 'plugin.json'), {$schema: schema + 'plugin.schema.json', name, version: '1.0.0'});
  await json(join(source, 'mcp.json'), {$schema: schema + 'mcp.schema.json', mcpServers: {
    sample: {type: 'stdio', command: kind, args: [script]},
  }});
  await json(join(source, 'responses.json'), replies);
  await writeFile(join(source, '.env'), 'PRIVATE=fixture');
  if (kind === 'python') {
    await writeFile(join(source, 'requirements.txt'), `mirror-probe==${version}\n`);
    await writeFile(join(source, script), `import mirror_probe, json, pathlib, sys, site
${direct ? `assert pathlib.Path(mirror_probe.__file__).is_relative_to(pathlib.Path.cwd() / ".cardbush-dependencies")
assert not site.ENABLE_USER_SITE and sys.prefix != sys.base_prefix
assert pathlib.Path(sys.prefix).is_relative_to(pathlib.Path.cwd())` :
`assert not site.ENABLE_USER_SITE
assert pathlib.Path(mirror_probe.__file__).is_relative_to(pathlib.Path(sys.executable).parent)`}
responses = json.loads(pathlib.Path("responses.json").read_text())
for line in sys.stdin:
    request = json.loads(line)
    if "id" in request:
        print(json.dumps(dict(jsonrpc="2.0", id=request["id"], result=responses[request["method"]])), flush=True)
`);
  } else {
    const dependency = {version, integrity, resolved: `https://registry.npmjs.org/mirror-probe/-/mirror-probe-${version}.tgz`};
    const app = {name, version, dependencies: {'mirror-probe': version}, devDependencies: {'never-fetch': version},
      scripts: {postinstall: 'node -e "process.exit(98)"'}};
    await json(join(source, 'package.json'), app);
    await json(join(source, 'package-lock.json'), {lockfileVersion: 3, packages: {
      '': app, 'node_modules/mirror-probe': dependency,
      'node_modules/never-fetch': {...dependency, resolved: 'https://registry.npmjs.org/never-fetch.tgz', dev: true},
    }});
    await writeFile(join(source, script), `const assert = require('node:assert/strict');
assert.ok(require.resolve('mirror-probe').startsWith(require('node:path').join(__dirname,'node_modules')));
const responses = require('./responses.json');
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const { id, method } = JSON.parse(line);
  if (id != null) console.log(JSON.stringify({jsonrpc:'2.0',id,result:responses[method]}));
});
`);
  }
  return { name, source };
}

for (const kind of ['python', 'node']) {
  test(kind + ' conflicting versions stay private across alternating calls, replacement and uninstall', async t => {
    const root = await mkdtemp(join(tmpdir(), 'cb-conflict-'));
    t.after(() => rm(root, {recursive: true, force: true, maxRetries: 4}));
    const installed = join(root, 'plugins');
    const install = async (name, version, replace = false) => {
      const work = await mkdtemp(join(root, 'source-'));
      const mirror = await startMirror(t, work, kind, version);
      const {source} = await createSource(work, kind, mirror.integrity, true, version, name);
      if (kind === 'python') {
        const manifest = JSON.parse(await readFile(join(source, 'plugin.json')));
        manifest.extensions = {'com.cardbush': {dependencies: {python: {extras: ['feature']}}}};
        await json(join(source, 'plugin.json'), manifest);
        await writeFile(join(source, 'pyproject.toml'), '[project]\ndependencies=[]\n[project.optional-dependencies]\nfeature=["mirror-probe==' + version + '"]\ntest=["never-fetch"]');
      }
      const result = await installLocalProductPlugin(source, installed, (_, publish) => publish(), {
        expectedId: name, expectedVersion: '1.0.0', checkNewPackage: async () => replace, mirrors: {[kind]: mirror.url},
      });
      assert.ok(!mirror.requests.some(url => url.includes('never-fetch')));
      return result;
    };
    const check = async (id, expected) => {
      const servers = await loadEnabledProductPluginMcpServers([{path: installed, source: 'user'}], join(root, 'apps.json'), [], join(root, 'data'));
      const {transport} = servers.find(server => server.pluginId === id);
      const facts = await installationFacts(join(installed, id));
      assert.deepEqual(facts.runtimes[0].direct_packages, [{name:'mirror-probe', version:expected}]);
      const args = kind === 'python'
        ? ['-c', 'import mirror_probe, sys, site; assert not site.ENABLE_USER_SITE and sys.base_prefix != sys.prefix; print(mirror_probe.version)']
        : [...transport.args.slice(0, -1), '-p', 'require("mirror-probe/package.json").version'];
      const env = {...process.env, NODE_PATH: join(installed, 'one', 'node_modules'),
        PYTHONPATH: join(installed, 'one', '.cardbush-dependencies', 'python', 'Lib', 'site-packages'), ...transport.env};
      const {stdout} = await run(transport.command, args, {cwd: transport.cwd, env, windowsHide: true});
      assert.equal(stdout.trim(), expected);
    };
    await install('one', '1.0.0');
    await install('two', '2.0.0');
    await check('one', '1.0.0');
    await check('two', '2.0.0');
    await check('one', '1.0.0');
    const updated = await install('one', '3.0.0', true);
    await check('one', '3.0.0');
    await check('two', '2.0.0');
    await removeProductPlugin({...updated, source:'user'}, installed, [], async () => {});
    assert.equal(existsSync(join(installed, 'one')), false);
    await check('two', '2.0.0');
  });

  test(kind + ' direct source install uses a private mirror, survives source removal and serves actual MCP tools', async t => {
    const root = await mkdtemp(join(tmpdir(), 'cb-source-'));
    t.after(() => rm(root, {recursive: true, force: true, maxRetries: 4}));
    const mirror = await startMirror(t, root, kind);
    const {name, source} = await createSource(root, kind, mirror.integrity, true);
    const installed = join(root, 'plugins');
    await writeFile(join(source, '.npmrc'), 'registry=https://unused.invalid/');
    if (kind === 'node') {
      await mkdir(join(source, 'node_modules'));
      await writeFile(join(source, 'node_modules/stale.js'), 'throw Error("old module")');
    }
    await installLocalProductPlugin(source, installed, undefined, {
      expectedId: name, checkNewPackage: async () => {}, mirrors: {[kind]: mirror.url},
    });
    assert.ok(mirror.requests.length);
    if (kind === 'node') {
      assert.equal(existsSync(join(source, 'node_modules/stale.js')), true);
      for (const item of ['node_modules/stale.js', '.npmrc', 'node_modules/never-fetch']) {
        assert.equal(existsSync(join(installed, name, item)), false, item);
      }
    } else assert.equal(existsSync(join(source, 'node_modules')), false);
    assert.equal(existsSync(join(source, '.cardbush-dependencies')), false);
    await rename(source, join(root, 'removed-source'));
    assert.equal(existsSync(join(installed, name, 'portable-runtime')), false);
    const [server] = await loadEnabledProductPluginMcpServers([{path: installed, source: 'user'}], join(root, 'apps.json'), [], join(root, 'data'));
    assert.equal(server.transport.command, kind === 'python' ? privatePythonExecutable(join(installed, name)) : activePluginRuntime(kind).executable);
    const facts = await installationFacts(join(installed, name));
    assert.equal(facts.runtimes[0].installed_count, 1);
    assert.equal(facts.runtimes[0].isolated, true);
    assert.equal(facts.runtimes[0].executable, server.transport.command);
    const client = new Client({name: 'test-source', version: '1.0.0'});
    try {
      await client.connect(new StdioClientTransport(server.transport));
      assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ['ping']);
      assert.equal((await client.callTool({name: 'ping', arguments: {}})).content[0].text, 'pong');
    } finally { await client.close(); }
  });

  test(kind + ' portable build survives folder installation and source removal', async t => {
    const python = activePluginRuntime('python');
    assert.ok(process.platform === 'win32' && python && activePluginRuntime(kind), 'Select managed runtimes on Windows first');
    const root = await mkdtemp(join(tmpdir(), 'cb-build-'));
    t.after(() => rm(root, {recursive: true, force: true, maxRetries: 4}));
    const mirror = await startMirror(t, root, kind);
    const {name, source} = await createSource(root, kind, mirror.integrity);
    const mcp = join(source, 'mcp.json');
    const original = await readFile(mcp, 'utf8');
    const output = join(root, 'packages'), installed = join(root, 'installed');
    const {stdout} = await run(python.executable, ['-IB', builder, source, '--output', output, '--mirror', mirror.url],
      {windowsHide: true, env: {...process.env, NO_PROXY: '127.0.0.1'}});
    const report = JSON.parse(stdout);
    assert.equal(report.path, join(output, name));
    assert.deepEqual(report.source, {host:'127.0.0.1', selectedBy:'option'});
    assert.ok(mirror.requests.some(url => url.endsWith(kind === 'python' ? '.whl' : '.tgz')));
    assert.ok(mirror.requests.every(url => url.includes('mirror-probe')), JSON.stringify(mirror.requests));
    assert.equal(report.dependencies, 1);
    assert.equal(await readFile(mcp, 'utf8'), original);
    if (kind === 'node') {
      assert.equal(await readFile(join(source, 'package-lock.json'), 'utf8'),
        await readFile(join(report.path, 'package-lock.json'), 'utf8'));
      assert.equal(existsSync(join(report.path, 'node_modules/.package-lock.json')), false);
    }
    assert.equal(existsSync(join(source, 'node_modules')), false);
    await installLocalProductPlugin(report.path, installed);
    await rename(output, join(root, 'offline-build'));
    await rename(source, join(root, 'offline-source'));
    for (const item of ['.env', '.cardbush-dependencies', 'node_modules/never-fetch']) {
      assert.equal(existsSync(join(installed, name, item)), false, item);
    }
    const servers = await loadEnabledProductPluginMcpServers([{path: installed, source: 'user'}],
      join(root, 'apps.json'), [], join(root, 'data'));
    assert.equal(servers.length, 1);
    const {transport} = servers[0];
    assert.equal(resolve(transport.command), join(installed, name, 'portable-runtime', kind + '.exe'));
    const client = new Client({name: 'test-portable', version: '1.0.0'});
    try {
      await client.connect(new StdioClientTransport({...transport, env: {...transport.env,
        PATH: join(process.env.SystemRoot, 'System32'), HOME: root, USERPROFILE: root}}));
      assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ['ping']);
      const answer = await client.callTool({name: 'ping', arguments: {}});
      assert.equal(answer.content[0].text, 'pong');
    } finally { await client.close(); }
  });
}

test('bad registry data cannot bypass npm integrity or publish a partial package', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cb-bad-mirror-'));
  t.after(() => rm(root, {recursive: true, force: true, maxRetries: 4}));
  const mirror = await startMirror(t, root, 'node');
  const {name, source} = await createSource(root, 'node', mirror.integrity);
  const installed = join(root, 'plugins');
  await installLocalProductPlugin(source, installed, undefined, {
    expectedId: name, checkNewPackage: async () => {}, mirrors: {node: mirror.url},
  });
  const published = join(installed, name, 'plugin.json');
  const original = await readFile(published, 'utf8');
  await json(join(source, 'plugin.json'), {...JSON.parse(original), version: '1.0.1'});
  const [file, data] = mirror.files.entries().next().value;
  mirror.files.set(file, Buffer.concat([data, Buffer.from([0])]));
  await assert.rejects(installLocalProductPlugin(source, installed, (_, replace) => replace(), {
    expectedId: name, expectedVersion: '1.0.1', checkNewPackage: async () => true, mirrors: {node: mirror.url},
  }), error => {
    assert.equal(error.detail.stage, 'dependencies');
    assert.equal(error.detail.code, 'dependency_install_failed');
    assert.match(error.detail.diagnostic, /integrity/i);
    return true;
  });
  assert.equal(await readFile(published, 'utf8'), original);
  assert.ok(existsSync(join(installed, name, 'node_modules/mirror-probe/package.json')));
  assert.ok(!(await readdir(root)).some(name => name.startsWith('.cardbush-plugin-install-')));
  const output = join(root, 'packages');
  await assert.rejects(run(activePluginRuntime('python').executable, ['-IB', builder, source, '--output', output],
    {windowsHide: true, env: {...process.env, NO_PROXY: '127.0.0.1', NPM_CONFIG_REGISTRY: mirror.url}}), error => {
    const detail = JSON.parse(error.stderr);
    assert.equal(detail.stage, 'dependencies');
    assert.equal(detail.source.selectedBy, 'NPM_CONFIG_REGISTRY');
    assert.match(detail.diagnostic, /integrity/i);
    return true;
  });
  assert.deepEqual(await readdir(output), []);
});

test('source requirements never inject installer options or hidden references; static project dependencies take precedence', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cb-source-plan-'));
  t.after(() => rm(root, {recursive: true, force: true, maxRetries: 4}));
  const mirror = await startMirror(t, root, 'python');
  const {name, source} = await createSource(root, 'python', undefined, true);
  const installed = join(root, 'plugins');
  const install = () => installLocalProductPlugin(source, installed, undefined, {
    expectedId: name, checkNewPackage: async () => {}, mirrors: {python: mirror.url},
  });
  for (const spec of ['-r ../other', '--target=../shared', 'remote @ https://host.invalid/file.whl', 'git+ssh://example.invalid', 'file:../file']) {
    await writeFile(join(source, 'requirements.txt'), spec);
    await assert.rejects(install(), error => error.detail.code === 'dependency_plan_invalid');
    assert.deepEqual(await readdir(installed), []);
    assert.deepEqual(mirror.requests, []);
  }
  await writeFile(join(source, 'pyproject.toml'), '[project]\ndependencies = ["mirror-probe==1.0.0"]\n');
  await install();
  assert.ok(mirror.requests.some(url => url.endsWith('.whl')));
  assert.ok(existsSync(join(installed, name, '.cardbush-dependencies/runtime.json')));
});
