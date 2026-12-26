import { installBudget } from './pluginInstallBudget.js';
import type { PluginInstallTrace, InstallPhase } from './pluginInstallTrace.js';
import { activePluginRuntime, pluginRuntimeCommand, pluginRuntimeExecutable } from '@cardbush/platform';
import { runResourceManagedCommand } from '@cardbush/bush-runtime/processes';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative } from 'node:path';

import { checkUnlockedNodeProject, installerEnvironment, packageSource, prepareNpmProject, type PluginMirrors } from './pluginPackageSource.mjs';
import { dependencyDeclaration, packageSummary, parseDependencyReceipt, pluginDependencyDirectory, privatePythonExecutable, receiptName, type Preparation } from './pluginDependencyReceipt.mjs';
export { pluginDependencyDirectory };
type Runtime = 'python' | 'node';

function runtimeAlias(command: unknown): Runtime | undefined {
  if (typeof command !== 'string') return;
  const name = process.platform === 'win32' ? command.toLowerCase().replace(/\.exe$/, '') : command;
  if (name === 'python' || name === 'python3') return 'python';
  if (name === 'node') return 'node';
}

async function regularFile(path: string) {
  return (await lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error; return undefined; }))?.isFile() === true;
}

async function dependencyFile(root: string, kind: Runtime, name: string) {
  const file = await lstat(join(root, name)).catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (file && !file.isFile()) throw failure(kind, 'dependency_plan_invalid', name + ' must be a regular file.');
  return !!file;
}

async function pythonPlanScript() {
  const file = 'cardbush-docs/scripts/pack-plugin/python_dependencies.py';
  // Feed the bundled parser over stdin so isolated Python never imports plugin code.
  const path = process.resourcesPath && !process.defaultApp
    ? join(process.resourcesPath, 'skills', file)
    : new URL('../assets/skills/' + file, import.meta.url);
  return readFile(path, 'utf8');
}

function failure(kind: Runtime, code: string, diagnostic: string, source?: ReturnType<typeof packageSource>,
  phase: InstallPhase = `${kind}_prepare`) {
  const detail = { status: 'failed', stage: 'dependencies', phase, runtime: kind, source: source?.receipt, code,
    diagnostic: diagnostic.replace(/[\w+.-]+:\/\/\S+/gi, '<url>').slice(-1000),
    hint: code === 'managed_runtime_required' ? 'Use ensure_managed_runtime, then retry installation.'
      : code === 'dependency_prepare_timeout' ? 'Local environment preparation timed out before the installer ran. Check host load and runtime availability.'
      : 'Check the manifest, wheel or lockfile and registry availability. For network errors use a trusted mirrors entry for this runtime.' };
  return Object.assign(new Error(detail.diagnostic), { code, detail });
}

function runtimeAliases(servers: Record<string, unknown>) {
  return Object.values(servers).map(server => {
    const entry = server as { type?: unknown; transport?: unknown; url?: unknown; command?: unknown };
    if ((entry.type ?? entry.transport ?? (entry.url ? 'http' : 'stdio')) === 'stdio') return runtimeAlias(entry.command);
  });
}

export async function dependencyCopyFilter(source: string, servers: Record<string, unknown>) {
  const exclude = new Set([join(source, pluginDependencyDirectory)]);
  if (runtimeAliases(servers).includes('node')) {
    exclude.add(join(source, '.npmrc'));
    if (await dependencyFile(source, 'node', 'package-lock.json')) exclude.add(join(source, 'node_modules'));
  }
  return (path: string) => !exclude.has(path);
}

/** Prepare dependencies in the staged package, before its atomic publication. */
export async function preparePluginDependencies(root: string, servers: Record<string, unknown>,
  { signal, mirrors, manifest, trace }: {
    signal?: AbortSignal; mirrors?: PluginMirrors; manifest?: Record<string, unknown>; trace?: PluginInstallTrace;
  } = {},
  runtime = activePluginRuntime, run = runResourceManagedCommand) {
  const aliases = runtimeAliases(servers);
  let declared;
  try { declared = dependencyDeclaration(manifest); }
  catch (error) { throw failure(aliases.includes('node') ? 'node' : 'python', 'dependency_plan_invalid', (error as Error).message); }
  const extras = declared.python?.extras ?? [];
  const kinds: Runtime[] = [];
  if (aliases.includes('python')) {
    const project = await dependencyFile(root, 'python', 'pyproject.toml');
    const requirements = await dependencyFile(root, 'python', 'requirements.txt');
    if (extras.length && !project) throw failure('python', 'dependency_plan_invalid', 'Python extras require pyproject.toml.');
    if (project || requirements) kinds.push('python');
  }
  if (aliases.includes('node')) {
    const project = await dependencyFile(root, 'node', 'package.json');
    if (await dependencyFile(root, 'node', 'package-lock.json')) {
      if (!project) throw failure('node', 'dependency_plan_invalid', 'A lockfile requires package.json.');
      kinds.push('node');
    } else if (project) {
      try { await checkUnlockedNodeProject(root); }
      catch (error) { throw failure('node', 'dependency_plan_invalid', error instanceof Error ? error.message : String(error)); }
    }
  }
  if (!kinds.length && !declared.external?.length) return;
  const directory = join(root, pluginDependencyDirectory);
  await mkdir(directory);
  const versions: Partial<Record<Runtime, string>> = {};
  const prepared: Partial<Record<Runtime, Preparation>> = {};
  for (const kind of kinds) {
    signal?.throwIfAborted();
    let phase: InstallPhase = `${kind}_prepare`;
    trace?.enter(phase);
    const selected = runtime(kind);
    if (!selected) throw failure(kind, 'managed_runtime_required', 'A CardBush-managed ' + kind + ' runtime is required to install plugin dependencies.');
    const scratch = await mkdtemp(join(dirname(root), '.deps-'));
    let source: ReturnType<typeof packageSource> | undefined;
    let code = 'dependency_plan_invalid';
    try {
      source = packageSource(kind, mirrors?.[kind]);
      const executable = selected.executable;
      const env: NodeJS.ProcessEnv = await installerEnvironment(join(scratch, 'home'), dirname(executable));
      let args: string[], cwd = scratch, required: string[] = [];
      if (kind === 'python') {
        const userBase = join(directory, 'python');
        const plan = await run({ executable, args: ['-I', '-S', '-B', '-X', 'utf8', '-', root, userBase, JSON.stringify(extras)], input: await pythonPlanScript(),
          env, cwd, signal, timeoutMs: installBudget.pythonPrepare, maxOutputBytes: 256 * 1024 });
        signal?.throwIfAborted();
        if (plan.exitCode !== 0) throw Error(plan.stderr.trim().split('\n').at(-1) || 'Cannot determine Python dependencies.');
        const { site, requirements, installProject } = JSON.parse(plan.stdout);
        const subdirectory = relative(userBase, site);
        if (!isAbsolute(site) || !subdirectory || isAbsolute(subdirectory) || subdirectory.startsWith('..')) {
          throw Error('Invalid private Python site-packages directory.');
        }
        versions.python = selected.version;
        prepared.python = { ...packageSummary(0, []), extras };
        if (!requirements.length && !installProject) continue;
        args = ['-I', '-B', '-m', 'pip', '--isolated', 'install', '--no-input', '--disable-pip-version-check',
          '--ignore-installed', '--no-compile', '--no-cache-dir', '--retries', '2', '--index-url', source.url.href,
          '--report', join(scratch, 'pip-report.json'), '--target', site];
        if (!installProject) args.push('--only-binary=:all:');
        // Use validated names, never pass through an untrusted requirements file.
        if (requirements.length) {
          await writeFile(join(scratch, 'requirements.txt'), requirements.join('\n'));
          args.push('-r', 'requirements.txt');
        }
        if (installProject) args.push(root);
      } else {
        ({ dir: cwd, required } = await prepareNpmProject(root, scratch, source));
        const npm = pluginRuntimeCommand('npm', ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund',
          '--no-update-notifier', '--fetch-retries=1', '--fetch-retry-mintimeout=1000', '--fetch-timeout=30000',
          '--no-bin-links', '--workspaces=false', '--registry', source.url.href, '--replace-registry-host=never', '--prefix', cwd], selected);
        if (npm.command !== executable) throw Error('The selected Node runtime has no npm CLI.');
        args = npm.args;
      }
      signal?.throwIfAborted();
      phase = `${kind}_install`;
      trace?.enter(phase);
      code = 'dependency_install_failed';
      const result = await run({ executable, args, env, cwd, signal, timeoutMs: installBudget.dependencyInstall, maxOutputBytes: 64 * 1024, outputLimit: 'truncate' });
      signal?.throwIfAborted();
      if (result.exitCode !== 0) throw Error(result.stderr || 'Dependency installer exited with code ' + result.exitCode);
      if (kind === 'python') {
        const packages: Array<{ requested: boolean; metadata: { name: string; version: string } }> =
          JSON.parse(await readFile(join(scratch, 'pip-report.json'), 'utf8')).install;
        const direct = packages.filter(item => item.requested).map(({ metadata }) => ({ name: metadata.name, version: metadata.version }));
        prepared.python = { ...packageSummary(packages.length, direct), extras };
      } else {
        const modules = join(cwd, 'node_modules');
        prepared.node = { installed_count: 0 };
        for (const name of required) {
          if (!await regularFile(join(modules, name, 'package.json'))) throw Error('Missing production dependency: ' + name);
        }
        if (existsSync(modules)) {
          const lock = join(modules, '.package-lock.json');
          if (await regularFile(lock)) {
            const packages = JSON.parse(await readFile(lock, 'utf8')).packages ?? {};
            prepared.node = packageSummary(Object.keys(packages).length,
              required.map(name => ({ name, version: packages['node_modules/' + name]?.version })));
          }
          await rm(lock, { force: true });
          await rename(modules, join(root, 'node_modules'));
        }
      }
      versions[kind] = selected.version;
    } catch (error) {
      signal?.throwIfAborted();
      if ((error as NodeJS.ErrnoException).code === 'process_timeout') {
        code = phase === 'python_prepare' ? 'dependency_prepare_timeout' : 'dependency_install_timeout';
      }
      throw failure(kind, code, error instanceof Error ? error.message : String(error), source, phase);
    } finally {
      await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
    }
  }
  await writeFile(join(directory, receiptName), JSON.stringify({ ...versions, prepared, external: declared.external }), { flag: 'wx' });
}

// Disabled plugins still own their dependencies. An unreadable receipt is never evidence of no references.
export async function pluginRuntimePins(pluginRoot: string) {
  const pins: Record<Runtime, Record<string, string[]>> = { node: {}, python: {} };
  const unknown: string[] = [];
  const folders = await readdir(pluginRoot, { withFileTypes: true }).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return [];
  });
  for (const folder of folders) {
    if (!folder.isDirectory()) continue;
    const directory = join(pluginRoot, folder.name, pluginDependencyDirectory);
    try {
      const info = await lstat(directory).catch(error => { if (error.code !== 'ENOENT') throw error; });
      if (!info) continue;
      const file = join(directory, receiptName);
      if (!info.isDirectory() || !await regularFile(file)) { unknown.push(folder.name); continue; }
      const receipt = parseDependencyReceipt(await readFile(file, 'utf8'));
      for (const kind of ['node', 'python'] as const) {
        const version = receipt[kind];
        if (version) (pins[kind][version] ??= []).push(folder.name);
      }
    } catch { unknown.push(folder.name); }
  }
  return { pins, unknown };
}

export function installedPluginDependencyRuntime(root: string, command: string, runtimeRoot?: string) {
  const kind = runtimeAlias(command);
  if (!kind) return;
  const directory = join(root, pluginDependencyDirectory), receipt = join(directory, receiptName);
  if (!existsSync(directory)) return;
  // A cancelled preparation or repaired package may leave an empty directory with no binding.
  // Lost metadata for an existing dependency tree must never switch to a different interpreter.
  if (!existsSync(receipt) && !existsSync(join(directory, 'python')) && !existsSync(join(root, 'node_modules'))) return;
  const unavailable = (message: string) => Object.assign(Error(message), { code: 'plugin_dependency_runtime_unavailable' });
  let record;
  try {
    const file = lstatSync(receipt);
    if (!lstatSync(directory).isDirectory() || !file.isFile() || file.size > 16384) throw Error();
    record = parseDependencyReceipt(readFileSync(receipt, 'utf8'));
  } catch {
    throw unavailable('Missing or invalid private dependency receipt. Reinstall this plugin.');
  }
  const version = record[kind];
  if (version === undefined) return;
  const executable = pluginRuntimeExecutable(kind, version, runtimeRoot);
  if (!existsSync(executable)) throw unavailable(`This plugin requires CardBush ${kind} ${version}. Use ensure_managed_runtime with that exact version when available, or reinstall the plugin with an available managed runtime.`);
  if (kind === 'node') {
    if (record.prepared?.node?.installed_count && !lstatSync(join(root, 'node_modules'), { throwIfNoEntry: false })?.isDirectory()) {
      throw unavailable('Missing private Node dependencies. Reinstall this plugin.');
    }
    return { executable, env: { NODE_PATH: '', NODE_OPTIONS: '' } };
  }
  const base = join(directory, 'python');
  if (!record.prepared) return { executable, env: { PYTHONUSERBASE: base, PYTHONPATH: '', PYTHONNOUSERSITE: '' } };
  const privateExecutable = privatePythonExecutable(root);
  const config = join(base, 'pyvenv.cfg');
  if (!existsSync(privateExecutable) || !existsSync(config) || !/^include-system-site-packages\s*=\s*false\s*$/im.test(readFileSync(config, 'utf8'))) {
    throw unavailable('Missing or invalid private Python environment. Reinstall this plugin.');
  }
  return { executable: privateExecutable, env: { VIRTUAL_ENV: base, PYTHONHOME: '', PYTHONPATH: '', PYTHONNOUSERSITE: '1', PYTHONDONTWRITEBYTECODE: '1' } };
}
