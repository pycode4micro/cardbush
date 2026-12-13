import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { runtimeTestBatches, runtimeWorkspaces } from './lib/runtime-workspaces.mjs';

test('each direct CardBush import has a declared workspace dependency and uses its public entry point', () => {
  const workspaces = runtimeWorkspaces(path.resolve(import.meta.dirname, '..'));
  const manifests = new Map(workspaces.map(({ manifest }) => [manifest.name, manifest]));
  const issues = [];
  for (const { directory, manifest } of workspaces) {
    const source = path.join(directory, 'src');
    if (!fs.existsSync(source)) continue;
    const dependencies = { ...manifest.dependencies, ...manifest.devDependencies };
    for (const name of fs.readdirSync(source, { recursive: true })) {
      if (!/\.[cm]?[jt]sx?$/.test(name)) continue;
      const file = path.join(source, name);
      const imports = ts.preProcessFile(fs.readFileSync(file, 'utf8'), true, true).importedFiles;
      for (const { fileName } of imports) {
        const owner = fileName.split('/').slice(0, 2).join('/');
        if (fileName.startsWith('.')) {
          const target = path.relative(directory, path.resolve(path.dirname(file), fileName));
          if (target === '..' || target.startsWith('..' + path.sep))
            issues.push([manifest.name, name, 'relative import outside package', fileName]);
          continue;
        }
        if (!owner.startsWith('@cardbush/')) continue;
        if (owner !== manifest.name && !Object.hasOwn(dependencies, owner))
          issues.push([manifest.name, name, 'undeclared dependency', fileName]);
        const provider = manifests.get(owner);
        const key = '.' + fileName.slice(owner.length);
        if (!provider || !(provider.exports ? Object.hasOwn(provider.exports, key) : key === '.'))
          issues.push([manifest.name, name, 'private import', fileName]);
      }
    }
  }
  assert.deepEqual(issues, []);
});

test('runtime and release gates cover every built package and isolate the Windows authorization epoch', () => {
  const root = path.resolve(import.meta.dirname, '..');
  const [main, isolated] = runtimeTestBatches(root);
  assert.deepEqual(isolated, { concurrency: 1, tests: ['packages/bush-runtime/test/windowsSandboxScope.test.mjs'] });
  assert.ok(!main.tests.some(file => isolated.tests.includes(file)));
  for (const { directory } of runtimeWorkspaces(root))
    assert.ok(main.tests.some(file => file.startsWith('packages/' + path.basename(directory) + '/test/')), directory);
});
