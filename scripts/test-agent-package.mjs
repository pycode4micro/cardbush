import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, writeFile, readFile, rm, cp, access } from 'node:fs/promises';
import { join, dirname, resolve, sep } from 'node:path';
import { list } from 'tar';
import { writeAgentArchive } from './lib/agent-archive.mjs';
import { packageAgent, verifyAgentPackage } from './package-agent.mjs';

const base = resolve('tmp/agent-package-tests');
async function fixture(t) {
  await mkdir(base, { recursive: true });
  const root = await mkdtemp(join(base, 'case-')), source = join(root, 'source');
  t.after(async () => { assert.ok(resolve(root).startsWith(base + sep)); await rm(root, { recursive: true, force: true, maxRetries: 3 }); });
  for (const path of ['package.json', 'package-lock.json', 'bin/cardbush.mjs', 'bin/cardbush-agent.mjs', 'dist-electron/agentServiceCli.mjs', 'dist-electron/agentServiceProcess.mjs', 'dist-electron/agentService.mjs',
  'deploy/bots/README.md', 'deploy/bots/desktop.md',
    'dist-electron/pluginRuntimeCli.mjs', 'dist-electron/pluginRuntimeManager.mjs', 'dist-electron/pluginRuntimeCatalog.mjs', 'dist-electron/fileLock.mjs',
    'dist-electron/agentChatCli.mjs', 'dist-electron/agentLocalChat.mjs', 'dist-electron/agentChatModels.mjs', 'dist-electron/agentChatDiagnostics.mjs', 'dist-electron/agentChatShell.mjs',
    'dist-electron/agentLocalRuntime.mjs', 'dist-electron/agentLocalRuntimeHost.mjs', 'dist-electron/agentServer.mjs',
    'dist-electron/agentThreadCli.mjs', 'dist-electron/agentThreadTransport.mjs', 'assets/skills/cardbush-docs/references/agent-threads.md',
    'dist-electron/localModelAccess.mjs', 'dist-electron/siwcOAuth.mjs',
    'dist-electron/agentChatTerminal.mjs', 'dist-electron/agentChatPresentation.mjs', 'dist-electron/agentChatInput.mjs', 'dist-electron/agentChatCompletion.mjs', 'dist-electron/composerResourceCatalog.js', 'dist-electron/agentChatViewport.mjs', 'packages/bush-protocol/package.json', 'packages/bush-protocol/dist/transcriptPresentation.js',
    'dist-electron/rotatingLog.js', 'dist-electron/pluginTroubleshooting.mjs', 'dist-electron/agentHttpClient.mjs',
    'dist-electron/agentBundledAssets.mjs', 'dist-electron/agentDesktopProbe.mjs', 'dist-electron/runtimeHostWorker.mjs', 'packages/bush-runtime/package.json', 'packages/bush-runtime/dist/processResourceGuard.js',
    'dist-electron/agentInteractiveDesktopCli.mjs', 'dist-electron/agentDesktopBridge.mjs', 'dist-electron/desktopMcpServer.mjs', 'deploy/agent/install-windows-desktop.ps1',
    'deploy/agent/README.md', 'assets/skills/cardbush-docs/SKILL.md',
    'assets/skills/cardbush-docs/references/agent-deploy.md', 'assets/skills/cardbush-docs/references/agent-deployment.md',
    'dist-electron/agentBrowserConnector.mjs', 'dist-electron/sharedBrowserConnector.js', 'dist-electron/browserConnectorProfile.js', 'dist-electron/browserConnectorBroker.js', 'dist-electron/browserConnectorFiles.js', 'dist-electron/browserConnectorWebSocket.js', 'dist-electron/browserConnectorConstants.js',
    'scripts/agent-desktop/worker.py','scripts/agent-desktop/computer.py','scripts/agent-desktop/browser.py',
    'packages/cardbush-platform/package.json', 'packages/cardbush-platform/dist/index.js', 'packages/cardbush-platform/dist-cjs/index.js', 'assets/fixture.txt']) {
    await mkdir(dirname(join(source, path)), { recursive: true }); await writeFile(join(source, path), '{}');
  }
  for (const command of ['cardbush', 'cardbush-agent']) {
    await writeFile(join(source, 'bin', command + '.mjs'), '#!/usr/bin/env node\r\nconsole.log(42);\r\n');
  }
  const tools = join(source, 'assets/runtime-tools/ripgrep');
  await mkdir(join(tools, 'linux-x64'), { recursive: true });
  await writeFile(join(tools, 'linux-x64/rg'), 'test executable', { mode: 0o644 });
  await writeFile(join(tools, 'manifest.json'), JSON.stringify({ platforms: {
    'linux-x64': { executableSha256: createHash('sha256').update('test executable').digest('hex') },
  } }));
  for (const name of ['cardbush-apps-mcp', 'cardbush-chrome-mcp']) {
    await mkdir(join(source, 'packages', name, 'dist'), { recursive: true });
    await writeFile(join(source, 'packages', name, 'package.json'), '{}');
    await writeFile(join(source, 'packages', name, 'dist/index.js'), '');
  }
  const targets = {
    'bush-runtime': './dist/processResourceGuard.js', 'bush-protocol': './dist/transcriptPresentation.js',
    'cardbush-platform': './dist/index.js', 'cardbush-apps-mcp': './dist/index.js', 'cardbush-chrome-mcp': './dist/index.js',
  };
  await writeFile(join(source, 'package.json'), JSON.stringify({ runtimeWorkspaces: Object.keys(targets) }));
  for (const [name, main] of Object.entries(targets))
    await writeFile(join(source, 'packages', name, 'package.json'), JSON.stringify({ name, main }));
  const browserEntry = join(source, 'assets/plugins/browser/runtime/chrome-devtools-mcp/build/src/bin');
  await mkdir(browserEntry, { recursive: true }); await writeFile(join(browserEntry, 'chrome-devtools-mcp.js'), '');
  await mkdir(join(source,'assets/skills'),{recursive:true});
  await mkdir(join(source,'assets/plugins/fixture/.codex-plugin'),{recursive:true});
  await writeFile(join(source,'assets/plugins/marketplace.json'),JSON.stringify({plugins:[{name:'fixture',source:{source:'local',path:'./fixture'},policy:{installation:'AVAILABLE'}}]}));
  await writeFile(join(source,'assets/plugins/fixture/.codex-plugin/plugin.json'),JSON.stringify({name:'fixture',version:'1.0.0',description:'Fixture'}));
  return { root, source, output: join(root, 'output') };
}
const executables = ['bin/cardbush.mjs', 'bin/cardbush-agent.mjs', 'assets/runtime-tools/ripgrep/linux-x64/rg'];
async function archiveFiles(file) {
  const files = new Map();
  await list({ file, onReadEntry: entry => {
    if (entry.type === 'File') files.set(entry.path.replace(/^\.\//, ''), entry.mode & 0o7777);
  } });
  return files;
}

test('Linux tarball retains only staged files and restores executable modes without changing data files', async t => {
  const f = await fixture(t);
  await writeFile(join(f.source, 'assets/.env'), 'excluded');
  await packageAgent(f.source, f.output, 'linux');
  const files = await archiveFiles(f.output + '.tgz');
  for (const executable of executables) assert.equal(files.get(executable), 0o755);
  for (const command of executables.slice(0, 2)) {
    assert.equal(await readFile(join(f.output, command), 'utf8'), '#!/usr/bin/env node\nconsole.log(42);\r\n');
    assert.match(await readFile(join(f.source, command), 'utf8'), /^#!\/usr\/bin\/env node\r\n/);
  }
  assert.equal(files.get('assets/fixture.txt') & 0o111, 0);
  assert.ok(files.has('DEPLOY.txt'));
  assert.ok(!files.has('assets/.env'));
  await assert.rejects(writeAgentArchive(f.output, f.output + '.tgz'), { code: 'EEXIST' });
});

test('portable npm archive respects the exact pack list and rejects missing or corrupted tools', async t => {
  const f = await fixture(t), file = join(f.root, 'npm.tgz');
  const npmFiles = new Set([...executables, 'package.json']);
  await assert.rejects(writeAgentArchive(f.source, file, { npmFiles: new Set(['package.json']) }), /Missing executable/);
  await writeAgentArchive(f.source, file, { npmFiles });
  const files = await archiveFiles(file);
  assert.deepEqual(new Set(files.keys()), new Set([...npmFiles].map(name => 'package/' + name)));
  for (const executable of executables) assert.equal(files.get('package/' + executable), 0o755);
  await writeFile(join(f.source, executables[2]), 'wrong executable');
  await assert.rejects(packageAgent(f.source, f.output, 'linux'), /checksum mismatch/);
  await assert.rejects(access(f.output + '.tgz'), { code: 'ENOENT' });
});

test('only runtime workspaces ship and their secondary public entry points are checked', async t => {
  const f = await fixture(t);
  const other = join(f.source, 'packages', 'unrelated');
  await mkdir(join(other, 'dist'), { recursive: true });
  await writeFile(join(other, 'package.json'), '{"name":"unrelated"}');
  await writeFile(join(other, 'dist/index.js'), 'unused');
  const runtime = join(f.source, 'packages', 'bush-runtime');
  await writeFile(join(runtime, 'package.json'), JSON.stringify({ name: 'bush-runtime', main: './dist/processResourceGuard.js',
    exports: { './agent-thread-client': { import: './dist/agentThreadClient.js' } } }));
  await assert.rejects(verifyAgentPackage(f.source, 'linux'), /agentThreadClient/);
  await writeFile(join(runtime, 'dist/agentThreadClient.js'), 'export {}');
  await packageAgent(f.source, f.output, 'linux');
  await access(join(f.output, 'packages/bush-runtime/dist/agentThreadClient.js'));
  await assert.rejects(access(join(f.output, 'packages/unrelated')), { code: 'ENOENT' });
});

test('Linux Agent packaging retains runtime and CommonJS dependencies without requiring Windows helpers', async t => {
  const f = await fixture(t);
  await writeFile(join(f.source, 'dist-electron/browserBootstrapRegistration.js'), 'obsolete registry bootstrap');
  await writeFile(join(f.source, 'dist-electron/botGatewayCli.mjs'), 'obsolete gateway build');
  await writeFile(join(f.source, 'deploy/bots/example.json'), 'obsolete gateway config');
  await mkdir(join(f.source, 'assets/skills/demo/__pycache__'), { recursive: true });
  await writeFile(join(f.source, 'assets/skills/demo/__pycache__/demo.pyc'), 'cache');
  await writeFile(join(f.source, 'assets/.env'), 'PRIVATE_FIXTURE');
  await mkdir(join(f.source, 'scripts/agent-desktop/__pycache__'));
  await writeFile(join(f.source, 'scripts/agent-desktop/__pycache__/browser.pyc'), 'cache');
  await packageAgent(f.source, f.output, 'linux');
  await assert.rejects(access(join(f.output, 'dist-electron/browserBootstrapRegistration.js')), { code: 'ENOENT' });
  await assert.rejects(access(join(f.output, 'assets/skills/demo/__pycache__')), { code: 'ENOENT' });
  await assert.rejects(access(join(f.output, 'assets/.env')), { code: 'ENOENT' });
  await assert.rejects(access(join(f.output, 'scripts/agent-desktop/__pycache__')), { code: 'ENOENT' });
  await verifyAgentPackage(f.output, 'linux');
  await access(join(f.output, 'packages/cardbush-platform/dist-cjs/index.js'));
  await access(join(f.output, 'dist-electron/agentChatCli.mjs'));
  await access(join(f.output, 'dist-electron/agentThreadCli.mjs'));
  await access(join(f.output, 'dist-electron/agentChatCompletion.mjs'));
  await access(join(f.output, 'dist-electron/agentChatShell.mjs'));
  await assert.rejects(access(join(f.output, 'dist-electron/botGatewayCli.mjs')));
  await assert.rejects(access(join(f.output, 'deploy/bots/example.json')), { code: 'ENOENT' });
  await access(join(f.output, 'bin/cardbush.mjs'));
  assert.match(await readFile(join(f.output, 'DEPLOY.txt'), 'utf8'), /cardbush --resume <session-id>/);
  await access(join(f.output,'assets/skills/cardbush-docs/references/agent-deployment.md'));
  await assert.rejects(access(join(f.output,'deploy/agent/install-windows-agent.ps1')),{code:'ENOENT'});
  await assert.rejects(packageAgent(f.source, f.output, 'linux'), { code: 'EEXIST' });
  await assert.rejects(packageAgent(f.source, f.root, 'linux'), /must not contain/);
});
test('Agent packaging checks declared bundled plugins in both source and staged releases', async t => {
  const f=await fixture(t);
  const manifest='assets/plugins/fixture/.codex-plugin/plugin.json';
  const original=await readFile(join(f.source,manifest));
  await rm(join(f.source,manifest));
  await assert.rejects(packageAgent(f.source,f.output,'linux'),/bundled plugin is missing/);
  await assert.rejects(access(f.output),{code:'ENOENT'});
  await writeFile(join(f.source,manifest),original);
  await packageAgent(f.source,f.output,'linux');
  await rm(join(f.output,manifest));
  await assert.rejects(verifyAgentPackage(f.output,'linux'),/bundled plugin is missing/);
});

test('Agent packaging includes the actual desktop/browser MCP entry points, not only their manifests', async t => {
  const f = await fixture(t);
  await packageAgent(f.source, f.output, 'linux');
  const entry = join(f.output, 'packages/cardbush-chrome-mcp/dist/index.js');
  await access(entry); await rm(entry);
  await assert.rejects(verifyAgentPackage(f.output, 'linux'), /ENOENT|MCP entry is missing/);
});
test('Windows packaging cannot omit the manifest or executable and checks the staged output', { skip: process.platform !== 'win32' }, async t => {
  const f = await fixture(t);
  await assert.rejects(packageAgent(f.source, f.output, 'win32'), { code: 'ENOENT' });
  await assert.rejects(access(f.output), { code: 'ENOENT' });
  const native = join(f.source, 'dist-native/process-guard'); await mkdir(native, { recursive: true });
  const manifest = JSON.parse(await readFile(resolve('dist-native/process-guard/current.json'), 'utf8'));
  await cp(resolve('dist-native/process-guard/current.json'), join(native, 'current.json'));
  await assert.rejects(verifyAgentPackage(f.source, 'win32'), { code: 'ENOENT' });
  await cp(resolve('dist-native/process-guard', manifest.fileName), join(native, manifest.fileName));
  await assert.rejects(verifyAgentPackage(f.source, 'win32'), { code: 'ENOENT' });
  await cp(resolve('dist-native/chrome-connector'), join(f.source, 'dist-native/chrome-connector'), { recursive: true });
  await packageAgent(f.source, f.output, 'win32');
  await verifyAgentPackage(f.output, 'win32');
  const connector = join(f.output, 'dist-native/chrome-connector/CardBushBrowserHost.exe');
  await access(connector); await rm(connector);
  await assert.rejects(verifyAgentPackage(f.output, 'win32'), { code: 'ENOENT' });
  await cp(resolve('dist-native/chrome-connector/CardBushBrowserHost.exe'), connector);
  await writeFile(join(f.output, 'dist-native/process-guard', manifest.fileName), 'broken');
  await assert.rejects(verifyAgentPackage(f.output, 'win32'), { code: 'resource_protection_unavailable' });
});
