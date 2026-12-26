import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { activePluginRuntime, managedRuntimeInvocation, pluginRuntimeExecutable, pluginRuntimeRoot, runtimeVersionPattern, type PluginRuntime, type PluginRuntimeAction, type PluginRuntimeStatus } from '@cardbush/platform';
import { withFileLock } from './fileLock.mjs';
import { matchesRuntimeVersion, resolveRuntimeBuild, runtimeSelectorPattern, type RuntimeBuild } from './pluginRuntimeCatalog.mjs';
import { collectTemporaryDirectories, leaseTemporaryDirectory, mergeCleanup } from './cacheMaintenance.js';

const run = promisify(execFile);
const kinds = ['node', 'python'] as const;
const defaultSeries: Record<PluginRuntime, string> = { node: '24', python: '3.12' };

export async function listPluginRuntimeUsage(pluginRoot: string, root = pluginRuntimeRoot()) {
  const { pluginRuntimePins } = await import('./pluginDependencies.mjs');
  const [{ pins, unknown }, installed] = await Promise.all([pluginRuntimePins(pluginRoot), managePluginRuntime('list', undefined, undefined, root)]);
  return installed.map(item => ({
    ...item, referenced_by: pins[item.kind],
    protected_versions: [...new Set([...(unknown.length ? item.versions : []), ...(item.active ? [item.active] : []), ...Object.keys(pins[item.kind])])],
    ...(unknown.length ? { unknown_receipts: unknown } : {}),
  }));
}

export async function collectPluginRuntimeStaging(root = pluginRuntimeRoot()) {
  return mergeCleanup(...await Promise.all(kinds.map(kind =>
    collectTemporaryDirectories(join(root, kind), '.install-', 24 * 60 * 60_000))));
}
async function installed(kind: PluginRuntime, version: string, root: string) {
  return stat(pluginRuntimeExecutable(kind, version, root)).then(file => file.isFile(), (error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return false;
    throw error;
  });
}
async function status(kind: PluginRuntime, root: string): Promise<PluginRuntimeStatus> {
  const entries = await readdir(join(root, kind), {withFileTypes:true}).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const versions = [];
  for (const entry of entries) {
    if (entry.isDirectory() && runtimeVersionPattern.test(entry.name) && await installed(kind, entry.name, root)) versions.push(entry.name);
  }
  return {kind, active: activePluginRuntime(kind, root)?.version, versions: versions.sort((a,b) => b.localeCompare(a, 'en', {numeric:true}))};
}

async function download(build: RuntimeBuild, path: string, request: typeof fetch, cancellation?: AbortSignal) {
  const timeout = AbortSignal.timeout(600_000);
  const signal = cancellation ? AbortSignal.any([timeout, cancellation]) : timeout;
  const response = await request(build.url, {signal});
  if (!response.ok || !response.body) throw Error(`Runtime download failed (HTTP ${response.status}).`);
  let bytes = 0;
  const hash = createHash('sha256');
  const verify = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      bytes += chunk.length;
      if (bytes > 256 * 1024 * 1024) return done(Error('Runtime archive exceeds the download limit.'));
      hash.update(chunk); done(null, chunk);
    },
    flush(done) { done(hash.digest('hex') === build.digest ? undefined : Error('Runtime archive checksum mismatch.')); },
  });
  await pipeline(response.body, verify, createWriteStream(path, {flags:'wx', mode:0o600}), {signal});
}

function interpreterEnvironment() {
  const env = {...process.env};
  delete env.TAR_OPTIONS;
  delete env.NODE_OPTIONS;
  delete env.PYTHONHOME;
  delete env.PYTHONPATH;
  return env;
}

async function verifyInterpreter(kind: PluginRuntime, version: string, executable: string, cwd: string, signal?: AbortSignal) {
  const { stdout } = await run(executable, kind === 'python' ? ['-I', '--version'] : ['--version'],
    { cwd, env: interpreterEnvironment(), windowsHide: true, timeout: 15_000, signal });
  if (stdout.trim() !== (kind === 'python' ? 'Python ' : 'v') + version) {
    throw Error('Installed interpreter reported an unexpected version.');
  }
}

async function installBuild(kind: PluginRuntime, build: RuntimeBuild, root: string, request: typeof fetch, signal?: AbortSignal) {
  if (await installed(kind, build.version, root)) return;
  const directory = join(root, kind);
  const stage = await mkdtemp(join(directory, '.install-'));
  let release: (() => void) | undefined;
  try {
    release = await leaseTemporaryDirectory(stage);
    const archive = join(stage, 'download');
    await download(build, archive, request, signal);
    // Only upstream archives verified against their release digest reach the platform extractor.
    const tar = process.platform === 'win32' ? join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : '/usr/bin/tar';
    await run(tar, ['--no-same-owner', '-xf', archive], {cwd: stage, env: interpreterEnvironment(), windowsHide:true, timeout:180_000, signal});
    const staged = join(stage, build.directory);
    const executable = join(staged, process.platform === 'win32' ? '' : 'bin', basename(pluginRuntimeExecutable(kind, build.version, root)));
    await verifyInterpreter(kind, build.version, executable, stage, signal);
    signal?.throwIfAborted();
    await rename(staged, join(directory, build.version));
  } finally {
    try { await rm(stage, {recursive:true, force:true, maxRetries:3}); }
    finally { release?.(); }
  }
}

async function activateVersion(directory: string, version: string, signal?: AbortSignal) {
  const temporary = join(directory, '.active-' + randomUUID());
  try {
    await writeFile(temporary, version + '\n', {flag:'wx', mode:0o600, signal});
    signal?.throwIfAborted();
    await rename(temporary, join(directory, 'active'));
  } finally { await rm(temporary, {force:true}); }
}

function validateSelector(selector: string | undefined) {
  if (selector !== undefined && (typeof selector !== 'string' || !runtimeSelectorPattern.test(selector))) {
    throw Error('Expected a numeric runtime version.');
  }
}

export async function ensurePluginRuntime(kind: PluginRuntime, selector?: string,
  root = pluginRuntimeRoot(), request: typeof fetch = fetch, signal?: AbortSignal) {
  if (!kinds.includes(kind)) throw Error('Select Node.js or Python.');
  validateSelector(selector);
  signal?.throwIfAborted();
  const directory = join(root, kind);
  await mkdir(directory, {recursive:true, mode:0o700});
  return withFileLock(join(directory, 'active'), async () => {
    signal?.throwIfAborted();
    const current = await status(kind, root);
    const series = selector ?? defaultSeries[kind];
    let version = current.active && (!selector || matchesRuntimeVersion(current.active, selector))
      ? current.active
      : current.versions.find(candidate => matchesRuntimeVersion(candidate, series));
    const reused = !!version;
    if (version) {
      await verifyInterpreter(kind, version, pluginRuntimeExecutable(kind, version, root), directory, signal);
    } else {
      const build = await resolveRuntimeBuild(kind, series, request, signal);
      await installBuild(kind, build, root, request, signal);
      version = build.version;
    }
    if (!current.active) await activateVersion(directory, version, signal);
    return { status: 'ready', action: reused ? 'reused' : 'installed', kind, active: !current.active || current.active === version,
      ...managedRuntimeInvocation(kind, { version, executable: pluginRuntimeExecutable(kind, version, root) }) };
  });
}

export async function managePluginRuntime(action: PluginRuntimeAction, kind?: PluginRuntime, selector?: string,
  root = pluginRuntimeRoot(), request: typeof fetch = fetch): Promise<PluginRuntimeStatus[]> {
  if (action === 'list' && kind === undefined && selector === undefined) return Promise.all(kinds.map(item => status(item, root)));
  if (!kind || !kinds.includes(kind) || !['install','update','use'].includes(action)) throw Error('Use cardbush runtime --help.');
  validateSelector(selector);
  if (action === 'use' && (!selector || !runtimeVersionPattern.test(selector))) throw Error('Select an exact installed version.');
  if (action === 'update' && selector !== undefined) throw Error('Update follows the active series. Use install to change series.');
  const directory = join(root, kind);
  await mkdir(directory, {recursive:true, mode:0o700});
  await withFileLock(join(directory, 'active'), async () => {
    const active = activePluginRuntime(kind, root)?.version;
    if (action === 'update' && !active) throw Error('Install the runtime before updating it.');
    let version = selector;
    if (!version || !runtimeVersionPattern.test(version) || !await installed(kind, version, root)) {
      if (action === 'use') throw Error('This version is not installed.');
      const series = action === 'update' ? active!.split('.').slice(0, kind === 'node' ? 1 : 2).join('.') : defaultSeries[kind];
      const build = await resolveRuntimeBuild(kind, selector ?? series, request);
      if (action === 'update' && active!.localeCompare(build.version, 'en', {numeric:true}) > 0) return;
      await installBuild(kind, build, root, request);
      version = build.version;
    }
    if (version === active) return;
    await activateVersion(directory, version);
  });
  return Promise.all(kinds.map(item => status(item, root)));
}
