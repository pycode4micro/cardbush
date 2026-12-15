import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

const code = ts.transpileModule(readFileSync(new URL('../src/features/sidebar/recentConversations.ts', import.meta.url), 'utf8'),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
const api = {};
new Function('exports', code)(api);

test('recent conversations are immutable, ordered and independent of retired archive and pin preferences', () => {
  const input = Object.freeze([
    { id: 'formerly-pinned', updatedAt: '2026-10-10' },
    { id: 'internal', updatedAt: '2026-10-14', metadata: { hidden: true } },
    { id: 'formerly-archived', updatedAt: '2026-10-12' },
    { id: 'latest', updatedAt: '2026-10-13' },
  ]);
  const result = api.recentVisibleConversations(input);
  assert.deepEqual(result.map(row => row.id), ['latest', 'formerly-archived', 'formerly-pinned']);
  assert.equal(api.recentVisibleConversations(input), result);
  assert.deepEqual(api.recentVisibleConversations(input.slice(1)), result.slice(0, 2));
});
