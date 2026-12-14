import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import ts from 'typescript';

function imports(path) {
  const source = readFileSync(new URL('../' + path, import.meta.url), 'utf8');
  return ts.preProcessFile(source, true, true).importedFiles.map(item => item.fileName);
}

test('pricing and shared usage types stay independent of transport, UI and storage', () => {
  for (const name of ['usageTypes', 'usageTariffs', 'usageCosts']) {
    for (const id of imports('electron/' + name + '.ts')) {
      assert.ok(['./usageTypes', './usageTariffs'].includes(id), name + ' imports ' + id);
    }
  }
  const queries = imports('electron/usageStatistics.ts');
  assert.ok(!queries.includes('./usageCosts') && !queries.includes('./usageTariffs'), 'reading historical costs must not reprice them');
  for (const path of ['src/features/settings/usageActivity.ts', 'src/types/electron.d.ts', 'electron/preload.ts']) {
    assert.ok(!imports(path).some(id => /usage(Ledger|Statistics|Costs)$/.test(id)), path + ' must use the data contract');
  }
});

test('transport does not depend on billing or construct a provider SDK', () => {
  for (const name of ['modelNetwork', 'modelRoute', 'modelBackoff']) {
    for (const id of imports('electron/' + name + '.mts')) {
      assert.doesNotMatch(id, /usage|sqlite|modelProviderBinding|bush-provider-|^openai$|^@anthropic-ai\//i);
    }
  }
});

test('process deltas are independent of the host, prompt loader and session persistence', () => {
  for (const id of imports('packages/bush-runtime/src/processObservation.ts')) {
    assert.ok(['node:crypto', 'zod', './environmentEncoding.js'].includes(id), 'Unexpected process projection dependency ' + id);
  }
});
