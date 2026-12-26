import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const installed = process.argv.includes('--installed');
const binary = process.argv.slice(2).find(value => value !== '--installed');
if (installed && (!binary || process.platform !== 'win32')) throw Error('Pass the installed Windows executable with --installed.');
const executable = binary ? path.resolve(binary) : packagedExecutable(root);
const temporaryRoot = await mkdtemp(path.join(tmpdir(), 'cardbush-packaged-smoke-'));
const resultPath = path.join(temporaryRoot, 'result.json');
const userDataPath = path.join(temporaryRoot, 'user-data');

try {
  // Running below the checkout lets missing packaged imports fall through to
  // the development node_modules. Copy the exact application outside that tree.
  const relativeToCheckout = path.relative(root, temporaryRoot);
  assert.ok(path.isAbsolute(relativeToCheckout) || relativeToCheckout === '..' || relativeToCheckout.startsWith(`..${path.sep}`),
    'Smoke application must be outside the source checkout.');
  const sourceDirectory = process.platform === 'darwin'
    ? path.resolve(path.dirname(executable), '..', '..')
    : path.dirname(executable);
  const isolatedDirectory = path.join(temporaryRoot, path.basename(sourceDirectory));
  if (!installed) await cp(sourceDirectory, isolatedDirectory, { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE });
  const isolatedExecutable = installed ? executable : path.join(isolatedDirectory, path.relative(sourceDirectory, executable));
  const exitCode = await launch(isolatedExecutable, [
    `--user-data-dir=${userDataPath}`,
    '--disable-gpu',
  ], {
    ...withoutProviderCredentials(process.env),
    CARDBUSH_PACKAGED_SMOKE_RESULT: resultPath,
    CARDBUSH_WINDOW_COMPOSITION_DEBUG: '0',
  });
  const report = JSON.parse(await readFile(resultPath, 'utf8'));
  const runtimeRelative = path.relative(root, isolatedExecutable);
  const outsideCheckout = path.isAbsolute(runtimeRelative) || runtimeRelative.startsWith(`..${path.sep}`);
  report.isolation = { outsideCheckout, installed, sourceExecutable: executable, executable: isolatedExecutable };
  if (process.platform === 'win32' && report.success) {
    const entries = (await readFile(path.join(userDataPath, 'logs', 'taskbar.log'), 'utf8')).trim().split('\n').map(line => JSON.parse(line).payload);
    const windowEntry = entries.find(entry => entry.stage === 'create-window');
    assert.equal(windowEntry?.success, true, 'The packaged window must load its Windows icon.');
    assert.equal(windowEntry.appId, installed ? undefined : 'com.cardbush.desktop',
      'Installed MSIX windows inherit the registered package identity; standalone windows use the installer identity.');
    assert.equal(Boolean(windowEntry.relaunchCommand), !installed, 'Use the Windows package activation entry for MSIX relaunch.');
    report.taskbarIdentity = installed ? 'windows_package' : windowEntry.appId;
  }
  // Preserve failures too; a package that cannot boot needs a useful receipt.
  if (process.env.CARDBUSH_SMOKE_REPORT) await writeFile(process.env.CARDBUSH_SMOKE_REPORT, JSON.stringify(report, null, 2) + '\n');
  assert.equal(exitCode, 0, report.error || `Packaged app exited with ${exitCode}.`);
  assert.equal(report.protocol, 'cardbush.packaged_smoke.v1');
  assert.equal(report.success, true, JSON.stringify(report, null, 2));
  assert.equal(report.packaged, true);
  assert.equal(report.rendererReady, true);
  assert.equal(report.runtimeCapabilitiesReady, true);
  assert.equal(report.productHostReady, true);
  assert.equal(report.pluginConfigurationSubmitted, true);
  assert.equal(report.pluginServerReady, true);
  assert.equal(report.pluginCatalogReady, true);
  assert.equal(report.shutdownClean, true);
  assert.equal(report.terminalReady, true);
  assert.equal(report.searchReady, true);
  if (process.platform === 'win32') assert.equal(report.workspaceSandboxReady, true);
  if (installed) assert.equal(report.storePackage, true, 'The application must run with its installed package identity.');
  assert.equal(Object.values(report.assets).every(Boolean), true);
  console.log('packaged application smoke passed', JSON.stringify({
    executable,
    isolated: true, installed,
    elapsedMs: report.elapsedMs,
    runtimeElapsedMs: report.runtimeStatus?.elapsedMs,
    taskbarIdentity: report.taskbarIdentity,
    assets: report.assets,
  }));
} finally {
  assert.equal(path.dirname(temporaryRoot), path.resolve(tmpdir()));
  assert.ok(path.basename(temporaryRoot).startsWith('cardbush-packaged-smoke-'));
  await rm(temporaryRoot, { recursive: true, force: true, maxRetries: 5 });
}

function packagedExecutable(repositoryRoot) {
  if (process.platform === 'win32') {
    return path.join(repositoryRoot, 'release-smoke', 'win-unpacked', 'CardBush.exe');
  }
  if (process.platform === 'darwin') {
    return path.join(
      repositoryRoot,
      'release-smoke',
      'mac',
      'CardBush.app',
      'Contents',
      'MacOS',
      'CardBush',
    );
  }
  return path.join(repositoryRoot, 'release-smoke', 'linux-unpacked', 'cardbush');
}

function launch(file, args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      cwd: temporaryRoot,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stderr = '';
    const timeout = setTimeout(() => {
      child.kill();
      reject(new Error(`Packaged application smoke timed out.\n${stderr}`));
    }, 75_000);
    child.stdout.on('data', (chunk) => process.stdout.write(chunk));
    child.stderr.on('data', (chunk) => {
      const text = String(chunk);
      stderr += text;
      process.stderr.write(text);
    });
    child.on('error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.on('exit', (code) => {
      clearTimeout(timeout);
      resolve(code ?? 1);
    });
  });
}

function withoutProviderCredentials(environment) {
  return Object.fromEntries(Object.entries(environment).filter(([key]) => ![
    'CARDBUSH_RUNTIME_PROVIDER_API_KEY',
    'CARDBUSH_RUNTIME_PROVIDER_BASE_URL',
    'CARDBUSH_RUNTIME_PROVIDER_TIMEOUT_MS',
    'NODE_PATH',
    'NODE_OPTIONS',
    'ELECTRON_RUN_AS_NODE',
  ].includes(key)));
}
