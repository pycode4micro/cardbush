import { activePluginRuntime, managedRuntimeInvocation } from '@cardbush/platform';
import { createHash } from 'node:crypto';
import { copyFile, mkdtemp, mkdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join, parse } from 'node:path';
import { runResourceManagedCommand } from './managedProcessCommand.js';
import { windowsPythonScratch } from './windowsPythonScratch.js';
import { commandSandboxPolicyForRequest, type CommandSandboxConfiguration } from './commandSandboxPolicy.js';
import { getPythonWheel, PythonDependencyError, pythonDigestPattern, pythonPackageIndex, pythonPackageName, type LockedPythonPackage } from './pythonWheelCache.js';
import { verifyPreparedPythonPackages } from './pythonDependencyVerification.js';
import type { ToolRegistry } from './toolRegistry.js';
import { isWithin, workspaceRoot, workspaceRootFromMetadata } from './workspaceAccessPolicy.js';
import { isSshExecution } from './workspaceExecutionMode.js';
import { objectInput, objectSchema, workspaceToolManifest } from './workspaceToolSupport.js';

const toolName = 'prepare_python_dependencies';
const maxPackages = 16;
const namePattern = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const versionPattern = /^[0-9][a-zA-Z0-9.!+_]{0,63}$/;
const importPattern = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/;
const tagProbe = 'import json; from pip._vendor.packaging.tags import sys_tags; print(json.dumps(list(map(str, sys_tags()))))';

// Isolated Python ignores PYTHONPATH, so invoke the same scratch adapter here.
const offlinePip = windowsPythonScratch + `
import os, runpy, sys
_cardbush_install_scratch(os.environ['TMPDIR'])
sys.argv.pop(0)
runpy.run_module('pip', run_name='__main__')
`;

type Runtime = NonNullable<ReturnType<typeof activePluginRuntime>>;
interface DependencyToolOptions {
  cacheDirectory: string;
  fetch: typeof fetch;
  loadSandbox: () => Promise<CommandSandboxConfiguration>;
  runtime?: () => Runtime | undefined;
  run?: typeof runResourceManagedCommand;
}

function decodePackages(value: unknown): LockedPythonPackage[] {
  const { packages, ...extra } = objectInput(value);
  if (Object.keys(extra).length || !Array.isArray(packages) || packages.length < 1 || packages.length > maxPackages) {
    throw Error(`Supply one to ${maxPackages} pinned Python packages.`);
  }
  const names = new Set<string>();
  return packages.map(value => {
    const { name, version, sha256, imports = [], ...extra } = objectInput(value);
    if (Object.keys(extra).length || typeof name !== 'string' || !namePattern.test(name) ||
        typeof version !== 'string' || !versionPattern.test(version) ||
        sha256 !== undefined && (typeof sha256 !== 'string' || !pythonDigestPattern.test(sha256)) ||
        !Array.isArray(imports) || imports.length > 8 || imports.some(item => typeof item !== 'string' || item.length > 128 || !importPattern.test(item))) {
      throw Error('Use an exact PyPI package name and version, optional SHA-256, and Python module names to import.');
    }
    const normalized = pythonPackageName(name);
    if (names.has(normalized)) throw Error(`Duplicate Python package: ${normalized}.`);
    names.add(normalized);
    return { name: normalized, version, ...(sha256 ? { sha256 } : {}), imports: [...new Set(imports)] };
  }).sort((a, b) => a.name.localeCompare(b.name));
}

async function directoryIdentity(path: string) {
  const info = await stat(path, { bigint: true });
  if (!info.isDirectory()) throw new PythonDependencyError('python_dependency_workspace_unavailable', 'This operation needs an existing directory.');
  return `${info.dev}:${info.ino}`;
}

async function interpreterIdentity(path: string) {
  const info = await stat(path, { bigint: true });
  if (!info.isFile()) throw new PythonDependencyError('python_dependency_runtime_unavailable', 'The selected managed interpreter is unavailable.');
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}`;
}

export function registerWorkspacePythonDependencies(registry: ToolRegistry, options: DependencyToolOptions) {
  const selectedRuntime = options.runtime ?? (() => activePluginRuntime('python'));
  interface Plan {
    workspace: string;
    workspaceIdentity: string;
    interpreter: Runtime & { readRoot: string };
    interpreterRootIdentity: string;
    executableIdentity: string;
    grant: string;
  }
  const plans = new WeakMap<LockedPythonPackage[], Plan>();
  const runCommand = options.run ?? runResourceManagedCommand;
  registry.register<LockedPythonPackage[]>({
    definition: {
      name: toolName,
      description: 'Prepare pinned Python wheels for the current Windows desktop task. Supply the complete dependency set with exact PyPI versions, including transitive requirements. Use optional SHA-256 lockfile hashes and import module names. Uses the selected managed Python, the configured host network route for verified wheel downloads, and offline pip inside an isolated task directory. Reuses verified wheels on retry. Use the returned executable and importRoot for later commands. Obtain a missing interpreter through ensure_managed_runtime first.',
      inputSchema: objectSchema({
        packages: { type: 'array', minItems: 1, maxItems: maxPackages, items: objectSchema({
          name: { type: 'string', pattern: namePattern.source },
          version: { type: 'string', pattern: versionPattern.source },
          sha256: { type: 'string', pattern: pythonDigestPattern.source },
          imports: { type: 'array', maxItems: 8, items: { type: 'string', maxLength: 128, pattern: importPattern.source } },
        }, ['name', 'version']) },
      }, ['packages']),
    },
    manifest: workspaceToolManifest('python.dependencies.prepare', 'process_execution', true),
    modelAvailable: request => !isSshExecution(request.metadata) && !!workspaceRootFromMetadata(request.metadata),
    visibleToChild: true,
    deferredSchema: true,
    parallelSafe: false,
    resources: context => context.input.map(wheel => ({ key: `python-wheel:${wheel.name}==${wheel.version}`, mode: 'write' as const })),
    decodeInput: decodePackages,
    authorize: async context => {
      const root = workspaceRoot(context);
      if (!root || isSshExecution(context.turn?.request.metadata ?? {}) || !isAbsolute(root) || parse(root).root === root) {
        return { kind: 'deny', code: 'python_dependency_workspace_unavailable', message: 'Select a local Windows task workspace first.' };
      }
      const selected = selectedRuntime();
      if (!selected) return { kind: 'deny', code: 'python_dependency_runtime_unavailable', message: 'Use ensure_managed_runtime for Python before preparing task dependencies.' };
      const configuration = await options.loadSandbox();
      const workspace = await realpath(root);
      const observed = managedRuntimeInvocation('python', selected);
      const readRoot = await realpath(observed.readRoot);
      const interpreter = { ...observed, executable: await realpath(observed.executable), readRoot };
      const policy = commandSandboxPolicyForRequest(configuration, context.turn?.request);
      if (!isWithin(readRoot, interpreter.executable) || configuration.mode === 'required' &&
        (policy?.network !== 'enabled' || !policy.readableRoots?.some(path => isWithin(path, readRoot)))) {
        return { kind: 'deny', code: 'sandbox_host_limit', message: 'The host-enforced sandbox does not admit the registry or this managed interpreter.' };
      }
      const workspaceIdentity = await directoryIdentity(workspace);
      const interpreterRootIdentity = await directoryIdentity(readRoot);
      const executableIdentity = await interpreterIdentity(interpreter.executable);
      const grant = 'python.dependency:' + createHash('sha256')
        .update(JSON.stringify([workspace, workspaceIdentity, interpreter, interpreterRootIdentity, executableIdentity, context.input])).digest('hex');
      plans.set(context.input, { workspace, workspaceIdentity, interpreter, interpreterRootIdentity, executableIdentity, grant });
      return { kind: 'ask', request: {
        reason: 'Download the pinned PyPI wheels and install them in a private directory inside this task workspace.',
        actions: ['network_download', 'dependency_install', 'verify_imports'],
        targets: [{ kind: 'filesystem_path', value: workspace },
          { kind: 'opaque', value: pythonPackageIndex, label: context.input.map(item => `${item.name}==${item.version}`).join(', ') }],
        capabilityIds: [grant],
        reuseApprovalForTurn: true,
      } };
    },
    execute: async context => {
      const plan = plans.get(context.input);
      if (!plan || !context.capabilityIds.includes(plan.grant)) throw Error('Python dependency preparation is missing its approval.');
      const { workspace, interpreter } = plan;
      if (await directoryIdentity(workspace) !== plan.workspaceIdentity || await directoryIdentity(interpreter.readRoot) !== plan.interpreterRootIdentity ||
          await interpreterIdentity(interpreter.executable) !== plan.executableIdentity) {
        throw new PythonDependencyError('python_dependency_scope_changed', 'The authorized workspace or interpreter directory changed. Request a new approval.');
      }
      const signal = context.signal ?? new AbortController().signal;
      signal.throwIfAborted();
      const stage = await mkdtemp(join(workspace, '.cardbush-python-'));
      const wheels = join(stage, 'wheels');
      const requirements = join(stage, 'requirements.lock');
      const verification = join(stage, 'verify.json');
      const prefix = join(stage, 'packages');
      const importRoot = join(prefix, 'Lib', 'site-packages');
      let ready = false;
      let phase = 'interpreter';
      const packageReceipts: Array<{ name: string; version: string; wheel: string; sha256: string; source: string; cached: boolean; imports: string[] }> = [];
      try {
        if (!isWithin(workspace, await realpath(stage)) || await directoryIdentity(workspace) !== plan.workspaceIdentity) {
          throw new PythonDependencyError('python_dependency_scope_changed', 'The workspace changed while preparing its dependency directory.');
        }
        const sandbox = { network: 'disabled' as const, readableRoots: [interpreter.readRoot], writableRoots: [stage],
          expectedIdentities: { [interpreter.readRoot]: plan.interpreterRootIdentity, [stage]: await directoryIdentity(stage) },
          requireCanonicalRoots: true };
        const run = async (args: string[], timeoutMs: number) => {
          const result = await runCommand({ executable: interpreter.executable, args, cwd: stage, sandbox, signal,
            timeoutMs, maxOutputBytes: 64 * 1024, outputLimit: 'truncate' });
          if (result.exitCode !== 0) throw new PythonDependencyError(`python_dependency_${phase}_failed`,
            result.stderr.slice(-1800) || result.stdout.slice(-1800) || `Python exited with code ${result.exitCode}.`);
          return result.stdout;
        };
        // Keep generated dependencies out of Git-based workspace review.
        await writeFile(join(stage, '.gitignore'), '*\n', { flag: 'wx', signal });
        const supported = JSON.parse(await run(['-I', '-c', tagProbe], 15_000)) as string[];
        const tags = new Map(supported.map((tag, index) => [tag, index]));
        await mkdir(wheels);
        phase = 'download';
        for (const item of context.input) {
          const artifact = await getPythonWheel(options.cacheDirectory, options.fetch, item, tags, signal);
          signal.throwIfAborted();
          await copyFile(artifact.path, join(wheels, artifact.filename));
          packageReceipts.push({ name: item.name, version: item.version, wheel: artifact.filename, sha256: artifact.sha256,
            source: artifact.url, cached: artifact.cached, imports: item.imports });
        }
        phase = 'install';
        await writeFile(requirements, packageReceipts.map(item => `${item.name}==${item.version} --hash=sha256:${item.sha256}`).join('\n') + '\n', { signal });
        const pip = process.platform === 'win32' ? ['-c', offlinePip, 'pip'] : ['-m', 'pip'];
        await run(['-I', ...pip, '--isolated', 'install', '--prefix', prefix, '--no-index', '--find-links', wheels,
          '--require-hashes', '--only-binary=:all:', '--no-deps', '--no-input', '--no-cache-dir', '--disable-pip-version-check', '-r', requirements], 120_000);
        phase = 'verify';
        await writeFile(verification, JSON.stringify(context.input), { signal });
        await run(['-I', '-c', verifyPreparedPythonPackages, importRoot, verification], 30_000);
        signal.throwIfAborted();
        await Promise.all([rm(wheels, { recursive: true, force: true }), rm(verification, { force: true })]);
        signal.throwIfAborted();
        ready = true;
        return { status: 'ready', executable: interpreter.executable, version: interpreter.version, readRoot: interpreter.readRoot,
          importRoot, requirements, packages: packageReceipts };
      } catch (error) {
        signal.throwIfAborted();
        const failure = error as { code?: string; message?: string };
        return { status: 'failed', phase, code: failure.code ?? 'python_dependency_failed',
          message: failure.message ?? String(error), packages: packageReceipts };
      } finally { if (!ready) await rm(stage, { recursive: true, force: true, maxRetries: 3 }); }
    },
  });
}
