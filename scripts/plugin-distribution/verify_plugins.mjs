import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const root = path.resolve(process.argv[2]);
const isolated = await mkdtemp(path.join(tmpdir(), 'cardbush-plugin-distribution-'));
const results = [];
async function manifestAt(directory) {
  for (const name of ['plugin.json', '.codex-plugin/plugin.json', '.claude-plugin/plugin.json']) {
    try { return JSON.parse(await readFile(path.join(directory, name), 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  throw Error('Missing plugin manifest');
}
async function launch(directory, build, env) {
  if (!build.runtimeVersion) return { command: path.join(directory, build.id + '.exe'), args: [], cwd: env.HOME };
  const manifest = JSON.parse(await readFile(path.join(directory, 'mcp.json'), 'utf8'));
  const server = manifest.mcpServers[build.server];
  const binary = build.kind === 'python' ? 'python.exe' : 'node.exe';
  assert.equal(server.command, '${PLUGIN_ROOT}/portable-runtime/' + binary);
  const expand = value => value.replaceAll('${PLUGIN_ROOT}', directory);
  for (const [key, value] of Object.entries(server.env ?? {})) {
    if (/^(?:PYTHONUTF8|PYTHONUNBUFFERED|NODE_ENV)$/.test(key)) env[key] = expand(value);
  }
  return { command: expand(server.command), args: server.args.map(expand), cwd: directory };
}

async function verify() {
  for (const name of await readdir(root)) {
    const directory = path.join(root, name);
    const manifest = await manifestAt(directory);
    assert.equal(manifest.name, name);
    const build = JSON.parse(await readFile(path.join(directory, 'portable-build.json'), 'utf8'));
    if (!['python', 'node'].includes(build.kind)) {
      results.push({ id: name, kind: build.kind, passed: true, validation: 'manifest-only; remote authorization is user-specific' });
      continue;
    }
    const user = path.join(isolated, name);
    await mkdir(user, { recursive: true });
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      /^(SystemRoot|windir|ComSpec|SystemDrive|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS)$/i.test(key)));
    Object.assign(env, { APPDATA: user, LOCALAPPDATA: user, USERPROFILE: user, HOME: user, TEMP: user, TMP: user,
      PATH: path.join(process.env.SystemRoot, 'System32'), PYTHONUTF8: '1' });
    if (name === 'qianchuan') {
      const config = path.join(user, 'qianchuan-plugin'); await mkdir(config);
      await writeFile(path.join(config, 'config.env'), [
        'APP_ENV=test', 'LOCAL_API_KEY=isolated-test-key-01234567890123456789',
        'QIANCHUAN_ACCESS_TOKEN=isolated-nonfunctional-test-token',
        'QIANCHUAN_API_BASE_URL=http://127.0.0.1:1', 'QIANCHUAN_ALLOWED_ADVERTISER_IDS=1',
      ].join('\n'));
    }
    assert.equal(build.id, name);
    const { command, args, cwd } = await launch(directory, build, env);
    const child = spawn(command, args, { cwd, env, windowsHide: true, stdio: 'pipe' });
    let stderr = ''; child.stderr.on('data', x => { stderr += x; });
    const pending = new Map();
    const lines = createInterface({ input: child.stdout });
    lines.on('line', line => {
      try { const value = JSON.parse(line); pending.get(value.id)?.resolve(value); pending.delete(value.id); }
      catch { /* A protocol timeout reports unexpected stdout without printing secrets. */ }
    });
    child.on('error', error => { for (const item of pending.values()) item.reject(error); });
    child.on('exit', code => { for (const item of pending.values()) item.reject(Error(`Exited ${code}: ${stderr.slice(-3000)}`)); });
    const call = (id, method, params) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('Protocol timeout: ' + stderr.slice(-3000))), 30000);
      pending.set(id, { resolve: x => { clearTimeout(timer); resolve(x); }, reject: e => { clearTimeout(timer); reject(e); } });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
    try {
      const initialized = await call(1, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'isolated-packaging-check', version: '1' } });
      assert.ok(initialized.result?.serverInfo, JSON.stringify(initialized));
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
      const listed = await call(2, 'tools/list', {});
      assert.ok(Array.isArray(listed.result?.tools));
      const names = listed.result.tools.map(t => t.name);
      if (name === 'qianchuan') {
        assert.ok(names.includes('qianchuan_upload_video') && names.includes('qianchuan_upload_image'));
        for (const denied of ['qianchuan_call_raw_tool', 'qianchuan_create_ad', 'qianchuan_update_budget',
          'qianchuan_update_ad_status', 'qianchuan_delete_images', 'qianchuan_run_autonomous_budget']) {
          assert.ok(!names.includes(denied));
          const response = await call(10 + names.indexOf(denied), 'tools/call', { name: denied, arguments: {} });
          assert.ok(response.error || response.result?.isError, 'Direct call must also be denied: ' + denied);
        }
      }
      child.stdin.end();
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(Error('Server did not exit after stdin EOF')), 10000);
        child.once('exit', code => { clearTimeout(timer); code === 0 ? resolve() : reject(Error(`Exit ${code}: ${stderr.slice(-3000)}`)); });
      });
      results.push({ id: name, version: manifest.version, passed: true, toolCount: names.length, tools: names, isolatedRuntime: true });
      console.log(JSON.stringify({ id: name, passed: true, toolCount: names.length }));
    } catch (error) {
      results.push({ id: name, passed: false, error: error.message });
      console.error(JSON.stringify({ id: name, passed: false, error: error.message }));
    } finally { child.kill(); lines.close(); }
  }
}

try { await verify(); }
finally { await rm(isolated, { recursive: true, force: true, maxRetries: 4 }); }
await writeFile(path.join(path.dirname(root), 'plugin-verification.json'), JSON.stringify({ results }, null, 2));
process.exitCode = results.every(item => item.passed) ? 0 : 1;
