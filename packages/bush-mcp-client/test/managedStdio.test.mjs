import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { ToolRegistry, ToolExecutionCoordinator, registerMcpDiscovery } from '@cardbush/bush-runtime';
import { McpClientManager, mcpDiscoveryIssue } from '../dist/index.js';
import { ManagedStdioClientTransport, stdioEnvironment } from '../dist/managedStdio.js';

const windows = { skip: process.platform !== 'win32', timeout: 15_000 };
const snapshot = transport => ({ protocol: 'bush.mcp_snapshot.v2', snapshotId: 'stdio-errors', revision: 1,
  servers: [{ id: 'fixture', startupTimeoutMs: 5_000, transport: { kind: 'stdio', ...transport } }] });

test('Windows environment preserves command essentials and applies case-insensitive overrides', windows, () => {
  const env = stdioEnvironment({ Path: 'fixture-path', pAtHeXt: '.CMD;.EXE', temp: 'fixture-temp', Example: 'first', EXAMPLE: 'last' });
  assert.equal(env.PATH, 'fixture-path');
  assert.equal(env.PATHEXT, '.CMD;.EXE');
  assert.equal(env.TEMP, 'fixture-temp');
  assert.equal(env.EXAMPLE, 'last');
  assert.equal(Object.keys(env).filter(key => key.toUpperCase() === 'PATH').length, 1);
  for (const key of ['SYSTEMROOT', 'COMSPEC', 'PATHEXT', 'TMP']) {
    assert.equal(stdioEnvironment()[key], process.env[key]);
  }
  assert.equal(stdioEnvironment({ PATHEXT: '' }).PATHEXT, '', 'explicit empty values are not silently replaced');
});

test('POSIX environment names remain case-sensitive', { skip: process.platform === 'win32' }, () => {
  const env = stdioEnvironment({ PATH: '/one', Path: '/two', PATHEXT: '' });
  assert.equal(env.PATH, '/one'); assert.equal(env.Path, '/two');
});

test('Windows PowerShell finds and runs a bare command from a mixed-case Path override', windows, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cardbush-stdio-env-'));
  t.after(async () => {
    assert.equal(dirname(resolve(dir)), resolve(tmpdir()));
    assert.ok(basename(dir).startsWith('cardbush-stdio-env-'));
    await rm(dir, { recursive: true, force: true });
  });
  const launcher = join(dir, 'command with spaces.cmd');
  await writeFile(launcher, '@echo off\r\necho command-ran\r\n');
  const script = "$ErrorActionPreference = 'Stop'; "
    + "$command = Get-Command 'command with spaces' -CommandType Application; "
    + "[Console]::Error.WriteLine('resolved=' + [IO.Path]::GetExtension($command.Source)); "
    + "[Console]::Error.WriteLine('result=' + (& $command.Source)); "
    + "[Console]::Error.WriteLine('systemRoot=' + [bool]$env:SYSTEMROOT)";
  const transport = new ManagedStdioClientTransport({
    command: join(process.env.SYSTEMROOT, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    args: ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script], env: { Path: dir }, cwd: dir,
  });
  let output = '', timer;
  transport.stderr.on('data', chunk => { output += chunk.toString(); });
  const finished = new Promise((resolve, reject) => {
    transport.onclose = resolve;
    // Cold PowerShell startup can exceed five seconds on shared Windows runners.
    timer = setTimeout(() => reject(Error('Command probe did not finish: ' + output)), 12_000);
  });
  try { await transport.start(); await finished; }
  finally { clearTimeout(timer); await transport.close(); }
  assert.match(output, /resolved=\.cmd/i);
  assert.match(output, /result=command-ran/);
  assert.match(output, /systemRoot=True/);
});

test('startup failure reports the process exit and bounded UTF-8 stderr instead of a handshake symptom', { timeout: 15_000 }, async t => {
  const messages = [];
  const manager = new McpClientManager({ registry: new ToolRegistry(), onServerStderr: entry => messages.push(entry.message) });
  t.after(() => manager.close());
  const code = `process.stderr.write('x'.repeat(20000));
    const bytes=Buffer.from('缺少运行依赖：fixture');
    process.stderr.write(bytes.subarray(0,2));
    setTimeout(()=>{process.stderr.write(bytes.subarray(2));process.exitCode=17},30);`;
  const result = await manager.apply(snapshot({ command: process.execPath, args: ['-e', code] }));
  const failed = result.servers[0];
  assert.equal(failed.health, 'unavailable');
  assert.equal(failed.restartAttempts, 0);
  assert.match(failed.lastError, /exited with code 17/);
  assert.match(failed.lastError, /缺少运行依赖：fixture/);
  assert.ok(failed.lastError.length < 8_400);
  assert.doesNotMatch(failed.lastError, /version negotiation|�/i);
  assert.match(messages.join(''), /缺少运行依赖：fixture/);
});

test('a missing command reports its launch error rather than only a closed connection', { timeout: 15_000 }, async t => {
  const manager = new McpClientManager({ registry: new ToolRegistry() });
  t.after(() => manager.close());
  const result = await manager.apply(snapshot({ command: 'cardbush-command-that-does-not-exist-8d740' }));
  assert.equal(result.servers[0].health, 'unavailable');
  assert.match(result.servers[0].lastError, /ENOENT/);
  assert.equal(result.servers[0].restartAttempts, 0);
});

test('discovery keeps healthy tools, reuses the failed handshake and recovers after a dependency repair', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cardbush-discovery-'));
  const registry = new ToolRegistry(), manager = new McpClientManager({ registry });
  t.after(async () => { await manager.close(); await rm(dir, { recursive: true, force: true }); });
  const ids = ['assets', 'clips', 'audio'];
  const script = `
    import { appendFileSync } from 'node:fs';
    import { pathToFileURL } from 'node:url';
    import { McpServer } from '@modelcontextprotocol/server';
    import { serveStdio } from '@modelcontextprotocol/server/stdio';
    appendFileSync(process.env.STARTS, 'start\\n');
    if (process.env.MODULE_PATH) await import(pathToFileURL(process.env.MODULE_PATH).href);
    await serveStdio(() => {
      const server = new McpServer({ name:'fixture', version:'1' });
      server.registerTool('lookup', {}, async () => { throw Error('Discovery must not call business tools'); });
      return server;
    });`;
  const modulePath = join(dir, 'dependency.mjs');
  const config = { protocol: 'bush.mcp_snapshot.v2', snapshotId: 'sources', revision: 1, servers: ids.map(id => ({
    id, transport: { kind: 'stdio', command: process.execPath, args: ['--input-type=module', '-e', script],
      env: { STARTS: join(dir, id), ...(id === 'assets' ? { MODULE_PATH: modulePath } : {}) } },
  })) };
  registerMcpDiscovery(registry, undefined, async (id, signal) => {
    if (id) await manager.waitForServer(id, signal);
    return manager.snapshot().servers.map(server => ({ server: server.id, description: server.id, failure: mcpDiscoveryIssue(server) }));
  });
  await manager.apply(config);
  const coordinator = new ToolExecutionCoordinator({ registry });
  const request = { sessionId: 's', turnId: 't', tools: registry.definitions(), metadata: {
    mcpCatalogUpdates: 'additions', mcpToolDiscovery: true, agentRole: 'child', inheritedPluginDiscovery: true,
  } };
  let ordinal = 0;
  const search = input => coordinator.execute({ protocol: 'bush.tool_call.v1', id: 'search-' + ++ordinal, name: 'search_plugins', argumentsText: JSON.stringify(input) },
    { requestId: 'r', sessionId: 's', turnId: 't', round: 1, ordinal }, undefined, { request, contextMessages: [] });
  for (let i = 0; i < 2; i++) {
    const failed = await search({ query: '*', server: 'assets' });
    assert.equal(failed.error.code, 'mcp_discovery_unavailable');
    assert.equal(failed.error.details.availability, 'server_unavailable');
    assert.match(failed.error.message, /dependency\.mjs/);
    assert.deepEqual(failed.execution, { dispatch: 'started', effects: 'none', result: 'known', recovery: 'inspect_existing' });
    assert.equal(failed.error.details.targetDispatched, false);
    assert.equal(failed.error.details.nextAction, 'inspect_service_then_reconnect');
    const all = await search({ query: '*', mode: 'mcp' });
    assert.deepEqual(all.result.matches.map(item => item.server).sort(), ['audio', 'clips']);
    assert.deepEqual(all.result.unavailable_servers, [{ server: 'assets', code: 'MCP_PROCESS_EXITED', phase: 'handshake',
      exitCode: 1, nextAction: 'inspect_service_then_reconnect' }]);
    assert.equal(all.result.available_servers, undefined);
  }
  assert.equal((await search({ query: '', server: 'assets' })).execution.recovery, 'correct_input');
  assert.equal(await readFile(join(dir, 'assets'), 'utf8'), 'start\n');
  await writeFile(modulePath, 'export {};');
  await manager.refresh('assets', config);
  assert.deepEqual((await search({ query: '*', server: 'assets' })).result.matches.map(item => item.name), ['mcp__assets__lookup']);
  assert.equal((await search({ query: '*', mode: 'mcp' })).result.unavailable_servers, undefined);
  for (const id of ids) assert.equal(await readFile(join(dir, id), 'utf8'), id === 'assets' ? 'start\nstart\n' : 'start\n');
});

test('native exit receipts retain the exit code and resource limits', { timeout: 15_000 }, async t => {
  const transport = new ManagedStdioClientTransport({ command: process.execPath, args: ['-e', 'process.exitCode=17'] });
  t.after(() => transport.close());
  let failure;
  const closed = new Promise(resolve => { transport.onclose = resolve; });
  transport.onerror = error => { failure = error; };
  await transport.start(); await closed;
  assert.equal(failure.code, 'MCP_PROCESS_EXITED');
  assert.equal(failure.details.exitCode, 17);
  if (process.platform === 'win32') {
    assert.ok(failure.details.resource.taskMemoryBytes > 0);
    assert.ok(failure.details.resource.totalMemoryBytes >= failure.details.resource.taskMemoryBytes);
  }
});
