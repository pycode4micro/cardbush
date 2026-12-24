import assert from 'node:assert/strict';
import { execFile, fork, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { finishVerificationChild } from './lib/verification-process.mjs';

const run = promisify(execFile);
const { values } = parseArgs({ options: { tarball: { type: 'string' }, name: { type: 'string', default: 'cardbush' },
  'simulate-worker-failure': { type: 'boolean' } } });
if (!values.tarball || !process.env.npm_execpath) throw new Error('Usage: npm run verify:npm-package -- --tarball /absolute/path/cardbush.tgz');
if (!/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(values.name)) throw new Error('Invalid package name.');
const tarball = resolve(values.tarball);
await access(tarball);
// Outside the checkout: Node must not accidentally find development dependencies.
// On Windows TEMP may use an 8.3 alias, while the installed tools resolve native paths.
// Unix peers derive and validate socket paths from tmpdir(). Keep these
// short even when the CI runner has a long TMPDIR.
const windows = process.platform === 'win32';
const tempRoot = await realpath(windows ? tmpdir() : '/tmp');
const verifyPrefix = windows ? 'cardbush-npm-verify-' : 'cb-npm-';
const temporary = await mkdtemp(join(tempRoot, verifyPrefix));
assert.ok(!temporary.startsWith(resolve(import.meta.dirname, '..') + sep));
const prefix = join(temporary, 'installation with spaces');
const workspace = join(temporary, 'workspace');
const serviceRoot = join(temporary, 'service');
const localRoot = join(temporary, 'local-agent');
const profile = join(temporary, 'no-app-profile');
const scratch = join(temporary, 'temp');
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:CARDBUSH_|NODE_PATH$|NODE_OPTIONS$|NODE_COMPILE_CACHE$|ELECTRON_|TEMP$|TMP$|TMPDIR$)/i.test(key)));
Object.assign(env, { CARDBUSH_CLI_DATA_DIR: localRoot, CARDBUSH_CLI_PROFILE_DIR: profile,
  TEMP: scratch, TMP: scratch, TMPDIR: scratch,
  CARDBUSH_CLI_CONFIG: join(temporary, 'cli.json'), CARDBUSH_RUNTIME_PROVIDER_MAX_ATTEMPTS: '1' });
let service, client, localHost, lease, report, serviceLog = '', calls = 0;
let delegationCallId, waited = false, delivered = false;
const workerAnswer = 'INSTALLED_WORKER_RESULT_OK';
const workerCalls = [];
// Adversarial smoke run: let the parent finish first, then fail both the
// outstanding worker and its automatic return. This mode must never publish a pass.
const failure = values['simulate-worker-failure'] ? Promise.withResolvers() : undefined;
let failedWakes = 0, parentFinished = false;
const answer = 'NPM_AGENT_CLI_SMOKE_OK';
const model = createServer(async (request, response) => {
  try {
    let raw = ''; for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw);
    if (request.url.endsWith('/input_tokens')) {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ input_tokens: 100 })); return;
    }
    calls++;
    if (body.model === 'smoke-worker') workerCalls.push(body);
    // Title generation also receives the user's text, but only the actual parent turn can delegate.
    const canDelegate = body.tools?.some(tool => tool.type === 'function' && tool.name === 'subagent');
    const parent = canDelegate && body.model === 'smoke-parent' && JSON.stringify(body.input).includes('npm registered worker conversation');
    if (failure && (body.model === 'smoke-worker' || (parent && parentFinished))) {
      if (parent) failedWakes++;
      await failure.promise;
      response.writeHead(502, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: 'Simulated outage' } }));
      return;
    }
    const callId = `call-${calls}`;
    let call;
    if (parent && !delegationCallId) {
      delegationCallId = callId;
      call = { name: 'subagent', arguments: { display_title: { en: 'Verify worker installation', zh: '验证工作节点安装' },
        agent_id: 'npm-smoke-worker', prompt: 'Return the installed worker verification result.' } };
    } else if (parent) {
      // A final answer releases the parent turn. Await the actual task receipt first.
      const receipt = body.input.find(item => item.type === 'function_call_output' && item.call_id === delegationCallId);
      delivered = JSON.stringify(body.input).includes(workerAnswer);
      if (!failure && receipt && !delivered && !waited) {
        waited = true;
        call = { name: 'wait', arguments: { task_ids: [JSON.parse(receipt.output).taskId] } };
      }
    }
    const reply = body.model === 'smoke-worker' ? workerAnswer : answer;
    const item = call
      ? { id: `function-${calls}`, call_id: callId, type: 'function_call', name: call.name, status: 'completed',
        arguments: JSON.stringify(call.arguments) }
      : { id: `message-${calls}`, type: 'message', role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text: reply, annotations: [] }] };
    const result = { id: `response-${calls}`, object: 'response', model: body.model, status: 'in_progress', store: false, output: [] };
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const emit = value => response.write(`data: ${JSON.stringify(value)}\n\n`);
    emit({ type: 'response.created', response: result });
    emit({ type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } });
    emit(call
      ? { type: 'response.function_call_arguments.delta', output_index: 0, delta: item.arguments }
      : { type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: reply });
    emit({ type: 'response.output_item.done', output_index: 0, item });
    emit({ type: 'response.completed', response: { ...result, status: 'completed', output: [item],
      usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 } } });
    response.end();
  } catch { response.writeHead(500).end(); }
});
async function until(check, description, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  do { if (await check()) return; await delay(100); } while (Date.now() < deadline);
  throw new Error(`Timed out: ${description}`);
}
const options = { cwd: workspace, env, windowsHide: true, timeout: 60_000, maxBuffer: 4 * 1024 * 1024 };
try {
  await mkdir(workspace);
  await mkdir(scratch);
  console.log('Installing the tarball outside the checkout (no global user installation is changed)...');
  const installStarted = Date.now();
  try {
    await run(process.execPath, [process.env.npm_execpath, 'install', '--global', '--prefix', prefix,
      '--prefer-offline', '--ignore-scripts', '--no-audit', '--no-fund', tarball], { ...options, timeout: 600_000 });
  } catch (error) {
    console.error(`npm install failed after ${Date.now() - installStarted} ms.`);
    throw error;
  }
  console.log(`npm install completed in ${Date.now() - installStarted} ms.`);
  const installed = join(prefix, ...(process.platform === 'win32' ? [] : ['lib']), 'node_modules', values.name);
  // Headless Unix requires a credential key. Share a fresh one only within
  // this verification's service and CLI so the copied model config can be read.
  if (process.platform !== 'win32') env.CARDBUSH_CREDENTIAL_KEY = randomBytes(32).toString('hex');
  const manifest = JSON.parse(await readFile(join(installed, 'package.json'), 'utf8'));
  assert.equal(manifest.private, undefined); assert.equal(manifest.workspaces, undefined);
  assert.ok(manifest.bundleDependencies.length > 0);
  for (const name of manifest.bundleDependencies) await access(join(installed, 'node_modules', name, 'package.json'));
  await assert.rejects(access(join(installed, 'node_modules/electron')), { code: 'ENOENT' });
  const cli = args => run(process.execPath, [join(installed, 'bin/cardbush.mjs'), ...args], options);
  const shim = process.platform === 'win32'
    ? await run(process.env.ComSpec || 'cmd.exe', ['/d', '/c', 'cardbush.cmd --version'], { ...options, cwd: prefix })
    : await run(join(prefix, 'bin/cardbush'), ['--version'], options);
  assert.equal(shim.stdout.trim(), `CardBush ${manifest.version}`);
  assert.match((await cli(['--help'])).stdout, /cardbush serve --data-dir/);
  assert.match((await cli(['serve', '--help'])).stdout, /CardBush Agent service/);
  assert.match((await run(process.execPath, [join(installed, 'bin/cardbush-agent.mjs'), '--help'], options)).stdout, /CardBush Agent service/);
  assert.equal((await run(process.execPath, [join(installed, 'bin/cardbush-agent.mjs'), '--version'], options)).stdout.trim(), shim.stdout.trim());
  console.log('Installed entry points and bundled workspaces passed. Checking native assets...');
  const moduleUrl = path => pathToFileURL(join(installed, path)).href;
  const probe = join(workspace, 'probe.mjs');
  await writeFile(probe, `import assert from 'node:assert/strict';
    import { execFileSync } from 'node:child_process';
    import { createRequire } from 'node:module';
    import { verifyProcessResourceHost } from ${JSON.stringify(moduleUrl('node_modules/@cardbush/bush-runtime/dist/processes.js'))};
    import { trustedSearchExecutable } from ${JSON.stringify(moduleUrl('node_modules/@cardbush/bush-runtime/dist/workspaceSearch.js'))};
    const require = createRequire(${JSON.stringify(moduleUrl('package.json'))});
    const host = await verifyProcessResourceHost();
    if (process.platform === 'win32') assert.ok(host.startsWith(${JSON.stringify(installed + sep)}));
    const rg = await trustedSearchExecutable(process.cwd(), process.cwd());
    assert.ok(rg?.startsWith(${JSON.stringify(installed + sep)}), 'ripgrep must resolve from the installed release');
    assert.match(execFileSync(rg, ['--version'], { encoding: 'utf8', windowsHide: true }), /^ripgrep /);
    const sharp = require('sharp');
    assert.ok((await sharp({ create: { width: 4, height: 4, channels: 4, background: '#ffffff' } }).png().toBuffer()).length);
    assert.ok(require('@napi-rs/canvas').createCanvas(4, 4).toBuffer('image/png').length);
    console.log('INSTALLED_NATIVE_ASSETS_OK');
  `);
  assert.match((await run(process.execPath, [probe], options)).stdout, /INSTALLED_NATIVE_ASSETS_OK/);
  model.listen(0, '127.0.0.1'); await once(model, 'listening');
  await mkdir(join(serviceRoot, 'config'), { recursive: true });
  await writeFile(join(serviceRoot, 'config/apps.json'), JSON.stringify({ protocol: 'cardbush.apps.config.v1', revision: 1,
    serviceEnabled: true, plugins: ['computer-use', 'chrome'].map(id => ({ id, installed: true, enabled: true,
      config: id === 'computer-use' ? { screenshotDirectory: '', allowOpenApp: true, allowWindowClose: true, yieldToUser: true, restorePointer: true } : {} })) }));
  service = spawn(process.execPath, [join(installed, 'bin/cardbush-agent.mjs'), '--data-dir', serviceRoot, '--port', '0'],
    { cwd: workspace, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  service.stdout.on('data', data => { serviceLog += data; }); service.stderr.on('data', data => { serviceLog += data; });
  service.on('error', error => { serviceLog += error.message; });
  await until(() => {
    if (service.exitCode !== null) throw new Error(`Installed service exited: ${serviceLog}`);
    return /listening on http:\/\/127\.0\.0\.1:\d+/.test(serviceLog);
  }, 'installed service startup');
  const url = /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(serviceLog)[1] + '/';
  const tokenFile = join(serviceRoot, 'access-token');
  const token = (await readFile(tokenFile, 'utf8')).trim();
  assert.equal((await fetch(new URL('api/agent/v1/info', url))).status, 401);
  const { AgentHttpClient } = await import(moduleUrl('dist-electron/agentHttpClient.mjs'));
  client = new AgentHttpClient(url, token); const info = await client.info();
  assert.equal(info.capabilities.tools, true);
  await until(async () => {
    const servers = (await client.call('mcp.list', {})).runtime?.servers ?? [];
    return ['cardbush_apps', 'browser_use'].every(id => servers.some(server => server.id === id && server.health === 'ready' && server.tools.length > 0));
  }, 'installed browser and computer-use MCP discovery');
  await client.call('product.command', { kind: 'models.update', config: { defaultModelId: 'smoke', models: [
    { id: 'smoke', provider: 'openai', model: 'smoke-worker', apiKey: 'local-fixture-only', baseURL: `http://127.0.0.1:${model.address().port}/v1` },
  ] } });
  const config = join(profile, 'product-host/config'); await mkdir(config, { recursive: true });
  const models = JSON.parse(await readFile(join(serviceRoot, 'config/models.json'), 'utf8'));
  models.models[0].model = 'smoke-parent';
  await writeFile(join(config, 'models.json'), JSON.stringify(models));
  console.log('Registering the installed service through the installed worker CLI...');
  const added = await cli(['worker', 'add', '--name', 'Npm smoke worker', '--url', url, '--token-file', tokenFile]);
  const connectionId = added.stdout.trim().split(/\r?\n/)[0].split('\t')[0];
  assert.match(connectionId, /^[a-f0-9-]{36}$/);
  assert.match((await cli(['worker', 'verify', connectionId])).stdout, new RegExp(info.id));
  assert.ok((await cli(['worker', 'list'])).stdout.includes(connectionId));
  // Keep an actual child handle for the emergency path. The installed CLI
  // attaches normally, and one private lease spans all the short CLI calls.
  const bundled = await realpath(join(installed, 'assets'));
  localHost = fork(join(installed, 'dist-electron/agentLocalRuntimeHost.mjs'), [localRoot, profile, bundled], {
    cwd: installed, env, windowsHide: true, execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const [ready] = await once(localHost, 'message', { signal: AbortSignal.timeout(60_000) });
  assert.ok(ready.ready, ready.error);
  const { connectLocalRuntime } = await import(moduleUrl('dist-electron/agentLocalRuntime.mjs'));
  const priorTmp = process.env.TMPDIR;
  if (!windows) process.env.TMPDIR = scratch;
  try { lease = await connectLocalRuntime(localRoot, profile, bundled); }
  finally {
    if (priorTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = priorTmp;
  }
  assert.equal((await readFile(join(localRoot, 'agent.lock'), 'utf8')).trim(), String(localHost.pid));
  const registration = join(temporary, 'register-worker.mjs');
  await writeFile(registration, `
    import { openLocalChatClient } from ${JSON.stringify(moduleUrl('dist-electron/agentLocalChat.mjs'))};
    const client = await openLocalChatClient();
    try {
      await client.call('runtime.command', { kind: 'runtime.agent_registry', payload: {
        action: 'save', expected_revision: 0, definition: { id: 'npm-smoke-worker', name: 'Npm smoke worker',
          system_prompt: 'Complete the assigned deployment verification task.',
          remote: { connection_id: ${JSON.stringify(connectionId)}, agent_id: ${JSON.stringify(info.id)} } }
      } });
    } finally { await client.close(); }
  `);
  await run(process.execPath, [registration], options);
  assert.match((await cli(['--prompt', 'npm registered worker conversation'])).stdout, new RegExp(answer));
  assert.ok(delegationCallId, 'the parent must dispatch the registered role');
  if (failure) {
    parentFinished = true;
    await until(() => workerCalls.length > 0, 'in-flight worker');
    throw Error('Simulated verification failure with an outstanding worker');
  }
  assert.equal(workerCalls.length, 1, 'the service must execute the delegated task exactly once');
  assert.ok(delivered, 'the parent must receive the worker result before replying');
  const jobs = await client.call('chat.jobs', {});
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].status, 'completed');
  assert.ok(jobs[0].delegation?.parentSessionId, 'the service job must belong to a parent');
  const child = await client.call('sessions.get', { sessionId: jobs[0].sessionId });
  assert.equal(child.metadata.agentRole, 'child');
  await client.call('runtime.command', { kind: 'runtime.collect_cache', payload: {} });
  const retainedChild = await client.call('sessions.get', { sessionId: jobs[0].sessionId });
  assert.equal(retainedChild?.turns.length, child.turns.length, 'worker history must survive collection without a local parent');
  console.log('Testing a separate local CLI runtime with an isolated profile and no App authorization...');
  assert.match((await cli(['--local', '--prompt', 'npm local conversation'])).stdout, new RegExp(answer));
  assert.match((await cli(['--sessions'])).stdout, /session-/);
  assert.ok(calls >= 2, 'both service and local CLI must reach the mock provider');
  assert.equal((await client.info()).id, info.id, 'exiting the CLI must not stop the service');
  const state = JSON.parse(await readFile(join(localRoot, 'agent.json'), 'utf8'));
  assert.ok(state.jobs.some(job => job.status === 'completed'));
  report = { tarball, version: manifest.version, platform: process.platform, installedOutsideCheckout: true,
    bundledWorkspaces: manifest.bundleDependencies.length, nativeAssets: 'passed', registeredWorkerDelegation: 'passed', workerHistoryRetention: 'passed',
    bundledMcpDiscovery: 'passed', independentLocalChat: 'passed', provider: 'local mock only', modelCalls: calls };
} finally {
  // Drain the local Runtime while its Worker and model are still reachable.
  // Always attempt later releases and preserve the original verification error.
  const cleanup = async action => {
    try { await action(); }
    catch (error) { process.exitCode = 1; console.error('Verification cleanup failed:', error.message); }
  };
  failure?.resolve();
  await cleanup(() => lease?.close());
  await cleanup(() => finishVerificationChild(localHost, 'Local Runtime'));
  if (failure) {
    console.error(`Outage simulation: worker requests=${workerCalls.length}, automatic wake requests=${failedWakes}`);
    await cleanup(() => {
      assert.equal(workerCalls.length, 1, 'worker should not retry');
      assert.equal(failedWakes, 1, 'one automatic wake, without retries');
    });
  }
  if (service?.pid && service.exitCode === null && service.signalCode === null) {
    await cleanup(async () => {
      if (!client) throw Error('Installed service did not publish its authenticated endpoint.');
      const response = await client.localRequest('stop', AbortSignal.timeout(5000));
      await response.body?.cancel();
    });
  }
  client?.close();
  await cleanup(() => finishVerificationChild(service, 'Installed service', client ? 30_000 : 0));
  if (model.listening) { model.closeAllConnections(); await new Promise(done => model.close(done)); }
  await cleanup(async () => {
    await assert.rejects(access(join(localRoot, 'agent.lock')), { code: 'ENOENT' });
    await assert.rejects(access(join(serviceRoot, 'agent.lock')), { code: 'ENOENT' });
  });
  await cleanup(async () => {
    assert.equal(dirname(resolve(temporary)), tempRoot);
    assert.equal(await realpath(temporary), temporary);
    assert.ok(temporary.startsWith(join(tempRoot, verifyPrefix)));
    assert.match(temporary.slice(join(tempRoot, verifyPrefix).length), /^[a-zA-Z0-9]{6}$/);
    await rm(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });
}
if (!process.exitCode) {
  await writeFile(join(dirname(tarball), 'verification-report.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report, null, 2));
}
