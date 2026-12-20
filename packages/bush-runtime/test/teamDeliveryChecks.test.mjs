import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ToolExecutionCoordinator, ToolExecutionStore, ToolRegistry, childSubmission, registerTeamSubmission } from '../dist/index.js';
import { registerBuiltinToolDisclosure } from '../dist/builtinToolDisclosure.js';
import { registerAssetTools } from '../dist/assetTools.js';
import { modelToolDefinitions } from '../dist/mcpToolDiscovery.js';
import { toolExecutionPhases } from '../dist/toolScheduling.js';

const submitted = 'bush.team_submission.v1';
const pending = 'bush.team_delivery_pending.v1';
const root = join(tmpdir(), 'cardbush-delivery-fixture');

function fixture() {
  const registry = new ToolRegistry(), store = new ToolExecutionStore();
  registerBuiltinToolDisclosure(registry);
  registerAssetTools(registry, { root: join(tmpdir(), 'cardbush-delivery-assets'), get: () => ({ shared: true }) }, store);
  registerTeamSubmission(registry);
  const request = { sessionId: 'child', turnId: 'turn', tools: registry.definitions(), metadata: {
    agentRole: 'child', workspaceDir: root, parentSessionId: 'parent', teamRunId: 'run', teamMemberId: 'art' } };
  const team = registry.resolve('team_submit');
  const submit = (args = {}, r = request) => team.execute({ sessionId: r.sessionId, turnId: r.turnId,
    turn: { request: r, contextMessages: [] }, input: team.decodeInput({ status: 'submitted', summary: 'Done.', ...args }) });
  let round = 0;
  function record(name, input, result, changes = [], identity = {}, outcome = {}) {
    round++;
    const manifest = registry.resolve(name)?.manifest ?? { owner: 'runtime', operation: 'fixture', effect_kind: 'mutation',
      mutating: true, risk: 'low', dispatch_scope: 'session' };
    store.record({ protocol: 'bush.tool_call.v1', name, id: 'call' + round, argumentsText: JSON.stringify(input) },
      { requestId: 'r', sessionId: request.sessionId, turnId: request.turnId, round, ordinal: 0, ...identity },
      { kind: 'returned', result, actionManifest: { protocol: 'bush.tool.action_manifest.v1', manifest_id: 'm' + round, ...manifest },
        workspaceChanges: changes.map(change => ({ change_id: 'c' + round, metadata: {}, ...change })), ...outcome });
  }
  const write = (file = 'icon.svg', status = 'modified', identity) => record('write_file', {}, {},
    [{ path: join(root, file), status }], identity);
  const save = (files, result = { asset_id: randomUUID(), version: 1 }, identity) =>
    record('asset_submit', { name: 'Icon', entry: files[0], files }, result, [], identity);
  return { registry, request, submit, write, save, record };
}

test('only current attempt changes and genuine matching native receipts count, including after edits and idempotent retries', () => {
  const { submit, write, save, record } = fixture();
  const v1 = { asset_id: randomUUID(), version: 1 };
  write('icon.svg', 'added', { turnId: 'old' });
  write('icon.svg', 'added', { sessionId: 'other' });
  write('../outside.svg');
  assert.equal(submit().protocol, submitted);
  write();
  save(['icon.svg'], v1, { sessionId: 'other' });
  save(['icon.svg'], v1, { turnId: 'old' });
  record('impostor', { files: ['icon.svg'] }, v1);
  save(['icon.svg'], { error: 'failed' });
  save(['icon.svg'], { asset_id: 'forged', version: 1 });
  save(['other.svg']);
  assert.equal(submit().protocol, pending);
  save(['icon.svg'], v1);
  assert.equal(submit().protocol, submitted);
  write();
  save(['icon.svg'], v1);
  assert.equal(submit().protocol, pending, 'old version cannot cover a new edit');
  write('extra.svg');
  save(['icon.svg'], { ...v1, version: 2 });
  assert.equal(submit().protocol, pending);
  write('extra.svg', 'deleted');
  assert.equal(submit().protocol, submitted);
});

test('the author can skip with a reason or report a blocker, but claims cannot stand in for an actual receipt', () => {
  const { write, submit } = fixture();
  write();
  const check = { criterion: 'asset_submit', result: 'not_checked', evidence: 'Private draft. Only deliver the working copy.' };
  for (const wrong of [{ result: 'passed' }, { result: 'failed' }, { evidence: '  ' }, { criterion: 'asset_search' }]) {
    const reply = submit({ checks: [{ ...check, ...wrong }], artifacts: ['asset_submit v1'] });
    assert.equal(reply.protocol, pending);
    assert.deepEqual(Object.keys(reply.tools), ['asset_submit']);
    assert.equal(reply.submission, undefined);
  }
  assert.equal(submit({ status: 'blocked' }).submission.status, 'blocked');
  assert.deepEqual(submit({ checks: [check] }).submission.checks, [check]);
  assert.equal(submit().protocol, pending, 'skip is scoped to this declaration');
});

test('delivery honors live policy, frozen catalogs, and unavailable gateways without rebinding existing tools', () => {
  const { submit, write, registry, request } = fixture();
  write();
  const restricted = meta => ({ ...request, metadata: { ...request.metadata, ...meta } });
  for (const meta of [{ teamRunId: undefined }, { registeredAgentReadOnly: true }, { workspaceDir: undefined },
    { pluginCommandDisallowedTools: ['asset_submit'] }, { disabledTools: ['asset_submit'] },
    { childToolAllowlist: ['team_submit', 'get_tool_schema', 'call_tool'] }]) {
    const turn = restricted(meta);
    assert.equal(submit({}, turn).protocol, submitted);
    assert.doesNotMatch(modelToolDefinitions(registry, turn).find(t => t.name === 'team_submit')?.description ?? '', /asset_submit/);
  }
  const saved = modelToolDefinitions(registry, restricted({ teamRunId: undefined }));
  const bound = tools => restricted({ mcpModelToolSnapshot: { identity: JSON.stringify(['child', 'turn']), tools } });
  const original = structuredClone(saved);
  const old = bound(saved);
  assert.equal(submit({}, old).protocol, pending);
  assert.deepEqual(modelToolDefinitions(registry, old), original);
  for (const gateway of ['get_tool_schema', 'call_tool']) {
    assert.equal(submit({}, bound(saved.filter(tool => tool.name !== gateway))).protocol, submitted);
  }
});

test('only a trusted tool can declare a delivery check or change batch scheduling', () => {
  const { registry, request, submit } = fixture();
  const tool = name => ({
    definition: { name, description: 'fixture', inputSchema: { type: 'object' } },
    manifest: { effect_kind: 'observation', operation: 'fixture', risk: 'low', owner: 'runtime', dispatch_scope: 'session', mutating: false },
    deferredSchema: true, deliveryBoundary: true, deferredUsage: { when: 'Check attribution.', needsDeliveryCheck: () => true },
    decodeInput: x => x, execute: () => assert.fail('no automatic action') });
  registry.register(tool('attribution'));
  registry.replaceOwned('extension:fixture', [tool('injected')]);
  const turn = { ...request, tools: registry.definitions() };
  assert.deepEqual(submit({}, turn).tools, { attribution: 'Check attribution.' });
  const checks = [{ criterion: 'attribution', result: 'not_checked', evidence: 'Original.' }];
  assert.equal(submit({ checks }, turn).protocol, submitted);
  const calls = ['summary_for_user', 'team_submit', 'injected', 'write_file', 'attribution'].map(name => ({ name }));
  assert.deepEqual(toolExecutionPhases(calls, undefined, name => registry.resolve(name)?.deliveryBoundary), [[2, 3], [1, 4], [0]]);
});

test('a pending resubmission supersedes the same attempt, never another turn or a forged receipt', () => {
  const { submit, write } = fixture();
  const turn = { turnId: 'turn', messages: [] };
  function append(name, value) {
    const id = String(turn.messages.length);
    turn.messages.push({ message: { role: 'assistant', toolCalls: [{ id, name }] } },
      { message: { role: 'tool', toolCallId: id, content: JSON.stringify(value) } });
  }
  append('team_submit', submit());
  write();
  append('team_submit', { ...submit(), turnId: 'other' });
  append('other', submit());
  assert.equal(childSubmission(turn, 'child').status, 'submitted');
  append('team_submit', submit());
  assert.equal(childSubmission(turn, 'child'), undefined);
});

test('local handoff does not require sharing, explicit and inherited Team cross-project shares need a human', () => {
  const { registry, request } = fixture();
  const authorize = (input, turn = request) => registry.resolve('asset_submit').authorize({
    sessionId: turn.sessionId, turn: { request: turn }, input: { files: ['icon.svg'], ...input } });
  const base = { asset_id: randomUUID(), version: 1 };
  assert.equal(authorize({}).kind, 'allow');
  assert.equal(authorize({ base, shared: false }).kind, 'allow');
  for (const input of [{ shared: true }, { base }]) {
    const auth = authorize(input);
    assert.equal(auth.kind, 'ask');
    assert.equal(auth.request.requiresHuman, true);
    assert.deepEqual(auth.request.actions, ['asset.share']);
  }
  const normal = authorize({ shared: true }, { ...request, metadata: { ...request.metadata, teamRunId: undefined } });
  assert.equal(normal.kind, 'ask');
  assert.equal(normal.request.requiresHuman, undefined);
});

test('full access and an allow hook cannot silently share a Team drawing across projects', async () => {
  const { registry, request } = fixture();
  const approvals = [];
  const coordinator = new ToolExecutionCoordinator({ registry,
    hooks: { before: async () => ({ messages: [] }), after: async () => ({ messages: [] }),
      permission: async () => ({ messages: [], permissionDecision: 'allow' }) },
    permissions: { request: async permission => {
      approvals.push(permission);
      return { decision: 'deny', grantedCapabilityIds: [] };
    } } });
  const result = await coordinator.execute({ protocol: 'bush.tool_call.v1', id: 'share', name: 'asset_submit',
    argumentsText: JSON.stringify({ name: 'Icon', entry: 'icon.svg', files: ['icon.svg'], shared: true }) },
    { requestId: 'r', sessionId: request.sessionId, turnId: request.turnId, round: 1, ordinal: 0 }, undefined,
    { request: { ...request, permissionMode: 'all_free', messages: [] }, contextMessages: [] });
  assert.equal(approvals.length, 1, JSON.stringify(result));
  assert.equal(approvals[0].requiresHuman, true);
  assert.equal(result.error?.code, 'permission_rejected');
});
