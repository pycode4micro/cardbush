import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

/** One explicit membership list for the desktop build and its freshness check.
 * A workspace directory on disk can also be an independently released plugin. */
export function runtimeWorkspaces(root) {
  const read = directory => JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
  const folders = read(root).runtimeWorkspaces;
  if (!Array.isArray(folders)) throw new Error('Missing runtimeWorkspaces in package.json');
  const packages = new Map();
  for (const folder of folders) {
    if (!/^[\w-]+$/.test(folder)) throw new Error(`Invalid workspace folder: ${folder}`);
    const directory = join(root, 'packages', folder);
    const manifest = read(directory);
    if (!manifest.name || packages.has(manifest.name)) throw new Error(`Missing or duplicate workspace name: ${folder}`);
    packages.set(manifest.name, { directory, manifest });
  }
  const ordered = [], active = new Set(), done = new Set();
  function visit(name) {
    if (done.has(name)) return;
    if (active.has(name)) throw new Error(`Cyclic build dependency: ${[...active, name].join(' -> ')}`);
    const workspace = packages.get(name);
    if (!workspace) throw new Error(`Missing runtime workspace: ${name}`);
    active.add(name);
    const { dependencies, devDependencies } = workspace.manifest;
    for (const dependency of Object.keys({ ...dependencies, ...devDependencies })) {
      if (dependency.startsWith('@cardbush/') || packages.has(dependency)) visit(dependency);
    }
    active.delete(name);
    done.add(name);
    ordered.push(workspace);
  }
  for (const name of packages.keys()) visit(name);
  return ordered;
}

// Native scope tests measure an account-wide authorization epoch. Even an unrelated
// sandbox writer correctly invalidates that epoch, so run this batch on its own.
export function runtimeTestBatches(root) {
  const shared = [], isolated = [];
  for (const { directory } of runtimeWorkspaces(root)) {
    const tests = join(directory, 'test');
    for (const file of readdirSync(tests).sort()) {
      if (!file.endsWith('.test.mjs')) continue;
      const batch = file === 'windowsSandboxScope.test.mjs' ? isolated : shared;
      batch.push(relative(root, join(tests, file)).split(sep).join('/'));
    }
  }
  return [{ concurrency: 3, tests: shared }, { concurrency: 1, tests: isolated }].filter(batch => batch.tests.length);
}

export function packageBuildOutputs({ directory: packageRoot, manifest }) {
  const targets = new Set();
  const collect = (value) => {
    if (typeof value === 'string' && /\.(?:[cm]?js)$/.test(value)) {
      targets.add(join(packageRoot, value));
    } else if (value && typeof value === 'object') {
      Object.values(value).forEach(collect);
    }
  };
  collect(manifest.exports);
  collect(manifest.main);
  return targets.size > 0 ? [...targets] : [join(packageRoot, 'dist', 'index.js')];
}
