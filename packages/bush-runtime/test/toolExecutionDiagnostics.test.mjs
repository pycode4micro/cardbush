import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { FileToolExecutionPersistence, ToolExecutionCoordinator, ToolExecutionStore, ToolRegistry,
  registerWorkspaceTools, WorkspaceObservationStore } from '../dist/index.js';
import { withToolFailureFacts } from '../dist/toolFailureFacts.js';

const scope = { requestId: 'request', sessionId: 'session', turnId: 'turn' };
const identity = { ...scope, round: 1, ordinal: 0 };
const toolCall = (id, name, input) => ({ protocol: 'bush.tool_call.v1', id, name, argumentsText: JSON.stringify(input) });
const registryFixture = () => {
  const registry = new ToolRegistry();
  const coordinator = new ToolExecutionCoordinator({ registry, permissions: { request: () => assert.fail('unexpected grant') } });
  return { registry, coordinator };
};

test('native read diagnostics preserve version and actual spans across restart without retaining paths or bodies', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tool-evidence-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { registry, coordinator } = registryFixture();
  registerWorkspaceTools(registry, new WorkspaceObservationStore());
  const request = { ...scope, protocol: 'bush.model_request.v1', model: 'model', messages: [], tools: registry.definitions(),
    permissionMode: 'all_free', metadata: { workspaceDir: root } };
  const persistence = new FileToolExecutionPersistence({ root: join(root, 'receipts') });
  const store = new ToolExecutionStore({ persistence });
  for (const dir of ['a', 'b']) {
    mkdirSync(join(root, dir));
    writeFileSync(join(root, dir, 'private-name.txt'), 'one\ntwo\nsecret text');
  }
  async function read(id, dir, range = {}) {
    const call = toolCall(id, 'read_file', { path: join(root, dir, 'private-name.txt'), ...range });
    const result = await coordinator.execute(call, identity, undefined, { request, contextMessages: [] });
    store.record(call, identity, result);
  }
  const page = { start_line: 2, line_count: 100 };
  await read('1', 'a', page);
  await read('2', 'a', page);
  await read('3', 'b', page);
  await read('4', 'a', { start_line: 1, line_count: 1 });
  await read('5', 'missing');
  writeFileSync(join(root, 'a', 'private-name.txt'), 'changed\ntwo\nsecret text');
  await read('6', 'a', page);
  await read('7', 'a');
  const diagnostics = store.diagnostics('session', 'turn');
  persistence.close();
  const reopened = new FileToolExecutionPersistence({ root: join(root, 'receipts') });
  try {
    const restored = new ToolExecutionStore({ persistence: reopened });
    assert.deepEqual(restored.diagnostics('session', 'turn'), diagnostics);
    assert.deepEqual(restored.diagnostics('session', 'other'), []);
    assert.deepEqual(restored.diagnostics('other', 'turn'), []);
    assert.doesNotMatch(JSON.stringify(diagnostics), /private-name|secret text|argumentsText|modelText/);
    const [first, repeat, other, earlier, missing, changed, whole] = diagnostics;
    assert.equal(first.read.startLine, 2);
    assert.equal(first.read.endLine, 3);
    assert.equal(first.read.wholeFile, false);
    assert.deepEqual(first.read, repeat.read);
    assert.equal(first.read.sha256, other.read.sha256);
    assert.notEqual(first.read.pathId, other.read.pathId);
    assert.equal(earlier.read.endLine, 1);
    assert.equal(missing.handlerEntered, false, JSON.stringify(missing));
    assert.equal(missing.dispatch, 'not_started');
    assert.equal(missing.outcome, 'failed');
    assert.equal(missing.read, undefined);
    assert.equal(first.read.pathId, changed.read.pathId);
    assert.notEqual(first.read.sha256, changed.read.sha256);
    assert.equal(whole.read.wholeFile, true);
    assert.equal(whole.modelCall, undefined);
  } finally { reopened.close(); }
});

test('admission, handler preflight, cancellation and MCP-declared failure have distinct local receipts', async () => {
  const { registry, coordinator } = registryFixture();
  const store = new ToolExecutionStore();
  const manifest = { effect_kind: 'observation', operation: 'fixture', risk: 'low', owner: 'fixture', dispatch_scope: 'turn', mutating: false };
  const fakeRead = { path: 'secret', sha256: 'f'.repeat(64), content: 'private' };
  const add = (name, execute, authorize) => registry.register({ definition: { name, description: 'test', inputSchema: { type: 'object' } },
    manifest, decodeInput: value => value, execute, authorize });
  add('denied', () => assert.fail('denied'), () => ({ kind: 'deny', code: 'denied', message: 'secret' }));
  add('preflight', () => { throw withToolFailureFacts(Error('secret'), { dispatch: 'not_started', effects: 'none', result: 'known' }); });
  add('mcp__fixture__read_file', () => ({ ...fakeRead, isError: true }));
  add('read_file', () => fakeRead);
  add('business', () => ({ status: 'failed', code: 'failed', body: 'private' }));
  for (const name of ['denied', 'preflight', 'mcp__fixture__read_file', 'read_file', 'business', 'cancelled']) {
    const call = toolCall(name, name === 'cancelled' ? 'business' : name, { token: 'secret' });
    const input = { ...identity, modelCall: { id: call.id, name: call.name, attempt: 1 } };
    store.record(call, input, await coordinator.execute(call, input, name === 'cancelled' ? AbortSignal.abort() : undefined));
  }
  const rows = store.diagnostics('session', 'turn');
  const [denied, preflight, mcp, imitation, business, cancelled] = rows;
  assert.equal(denied.handlerEntered, false);
  assert.equal(denied.dispatch, 'not_started');
  assert.equal(denied.errorKind, 'permission');
  assert.equal(preflight.handlerEntered, true);
  assert.equal(preflight.dispatch, 'not_started');
  assert.equal(mcp.outcome, 'returned');
  assert.equal(mcp.dispatch, 'returned');
  assert.ok(mcp.errorCode);
  assert.equal(imitation.dispatch, 'returned');
  assert.equal(business.errorCode, undefined);
  assert.equal(cancelled.outcome, 'cancelled');
  assert.equal(cancelled.handlerEntered, false);
  assert.ok(rows.every(r => !r.read));
  assert.doesNotMatch(JSON.stringify(rows), /private|secret/);
  denied.modelCall.name = 'tamper';
  assert.equal(store.diagnostics('session', 'turn')[0].modelCall.name, 'denied');
});
