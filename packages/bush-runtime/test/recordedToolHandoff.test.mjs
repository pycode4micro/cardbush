import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { InMemoryRuntimeHost, SessionStore, ToolRegistry, assembleContext, assembleContextProjection,
  FileSessionEventPersistence, InMemoryRuntimeCheckpointStore, InMemoryRuntimeEventLog } from '../dist/index.js';
import { findRecordedToolHandoff, validateToolHandoff } from '../dist/recordedToolHandoff.js';
import { RuntimeSessionCoordinator } from '../dist/runtimeSessionCoordinator.js';
import { patchAction } from '../dist/workspaceToolAction.js';
import { parseWorkspacePatch } from '@cardbush/bush-protocol';
import { validateConversation } from '../dist/sessionStore.js';
import { collectCheckpointSkillExcerpts } from '../dist/checkpointSkillEvidence.js';
import { readConversationHistory } from '../dist/conversationHistory.js';
import { checkpointEvidence, projectAssistantReceipts } from '../dist/assistantHistoryProjection.js';
import { preparedCompactionCases } from '../../../scripts/fixtures/prepared-compaction-cases.mjs';

const now = '2026-10-23T08:00:00Z', sessionId = 'recorded';
const user = content => ({ role: 'user', content });
const assistant = content => ({ role: 'assistant', content, toolCalls: [] });
const call = (id, name, args = {}) => ({ role: 'assistant', content: 'Progress, not a final reply.', reasoningContent: 'hidden reasoning',
  toolCalls: [{ id, name, argumentsText: JSON.stringify(args) }] });
const receipt = (id, value) => ({ role: 'tool', toolCallId: id, content: typeof value === 'string' ? value : JSON.stringify(value) });
const log = 'unchanged sample\n'.repeat(4000);
const final = 'Draft V-12 exists; R-12 is running. Listening review and approval remain outstanding.';
const facts = () => [user('Create a draft only. Never publish or repeat a submitted job.'),
  call('render', 'fixture_render', { reason: 'Prepare the draft', version: 'V-12' }),
  receipt('render', { status: 'ok', currentJob: { id: 'R-12', status: 'running' },
    previousJob: { id: 'R-11', status: 'failed', reason: 'missing codec' }, listening: false, log }), assistant(final)];
function turn(id = 'old', messages = facts(), sequence = 1, checkpoint) {
  return { turnId: id, turnSequence: sequence, createdAt: now, completedAt: now, status: 'completed',
    reason: 'model_response_completed', usage: {}, ...(checkpoint ? { contextCheckpoint: checkpoint } : {}),
    messages: messages.map((message, messageIndex) => ({ messageId: `${id}-${messageIndex}`, turnId: id,
      turnSequence: sequence, messageIndex, createdAt: now, message })) };
}
function seed(store, value = turn()) { store.commitTurn(sessionId, value); return store.snapshot(sessionId).turns.at(-1); }
function apply(store, value) { return store.summarizeTurns({ sessionId, expectedRevision: store.snapshot(sessionId).revision,
  summaries: [{ turnId: value.turnId, toolHandoff: findRecordedToolHandoff(value) }] }); }
function projected(messages = facts()) {
  const store = new SessionStore(), value = seed(store, turn('old', messages)); apply(store, value);
  return assembleContext({ session: store.snapshot(sessionId) }).messages;
}
const blocks = messages => messages.filter(m => m.content.startsWith('<recorded_tool_exchange>'))
  .map(m => JSON.parse(m.content.split('\n')[1]));
const entries = messages => blocks(messages).flatMap(block => block.entries);

test('a turn-local title reminder is not task evidence and leaves adjacent tool receipts and other guidance intact', () => {
  const messages = facts();
  const guidance = { role: 'developer', name: 'plugin_hook_feedback', content: 'Keep the task scoped.' };
  messages.splice(-1, 0, { role: 'developer', name: 'tool_display_guidance', content: 'Temporary title reminder' }, guidance);
  const result = projected(messages);
  assert.equal(result.some(m => m.name === 'tool_display_guidance'), false);
  assert.deepEqual(result.find(m => m.name === guidance.name), guidance);
  assert.deepEqual(entries(result), entries(projected()));
  assert.equal(result.at(-1).content, final);
});
function temp(t) { const root = mkdtempSync(join(tmpdir(), 'cardbush-recorded-'));
  t.after(() => { assert.equal(dirname(resolve(root)), resolve(tmpdir())); rmSync(root, { recursive: true, force: true }); }); return root; }
const event = (request, sequence, kind, payload = {}) => ({ protocol: 'bush.model_event.v1',
  requestId: request.requestId, sequence, createdAt: now, kind, ...payload });
const count = async request => ({ source: 'provider', inputTokens: Math.ceil(JSON.stringify(request.messages).length / 4) });
const maintenance = request => request.messages.some(message => message.name === 'context_pressure');
function* done(request, content = final) {
  yield event(request, 0, 'text_delta', { delta: content });
  yield event(request, 1, 'response_completed', { finishReason: 'stop' });
}
function* invoke(request, id, name, args) {
  yield event(request, 0, 'tool_call_delta', { index: 0, toolCallId: id, nameDelta: name, argumentsDelta: JSON.stringify(args) });
  yield event(request, 1, 'response_completed', { finishReason: 'tool_calls' });
}
function* compact(request, id) {
  const rows = request.messages.findLast(message => message.name === 'context_pressure').content.split('\n')
    .filter(line => line.startsWith('{')).map(JSON.parse).filter(row => row.target !== 'not_requested');
  yield* invoke(request, id, 'checkpoint_context', { updates: rows.map(row => ({ source: row.source, summary: final })) });
}
const request = (turnId = 'next', overrides = {}) => ({ protocol: 'bush.session_turn_request.v1',
  requestId: turnId, sessionId, turnId, model: 'fixture', reasoningEffort: 'high', maxOutputTokens: 4000,
  prefixMessages: [{ role: 'system', content: 'Stable policy. Never fabricate verification.' }],
  inputMessages: [{ messageId: `${turnId}-user`, message: user('Inspect the existing job. Never resubmit it.') }],
  metadata: { contextWindowTokens: 20000 }, ...overrides });
const shutdown = host => host.sendCommand({ kind: 'runtime.shutdown', payload: {} });

test('a local handoff emits one environment delta for lost schemas and keeps the new prefix frozen', async t => {
  const registry = new ToolRegistry(), seen = [], name = 'mcp__fixture__report';
  let executed = 0;
  registry.register({ definition: { name, description: 'Fixture report', inputSchema: { type: 'object' } },
    manifest: { effect_kind: 'observation', operation: 'fixture.read', risk: 'low', owner: 'fixture', dispatch_scope: 'parent_session', mutating: false },
    mcpHook: { server: 'fixture', tool: 'report', call: async () => ({}) },
    decodeInput: input => input, execute: () => { executed++; return { report: log }; } });
  const host = new InMemoryRuntimeHost({ toolRegistry: registry, registerDefaultWorkspaceTools: false,
    provider: { countInputTokens: count, async *stream(input) {
      seen.push(structuredClone(input));
      if (seen.length === 1 || seen.length === 4) yield* invoke(input, 'load-' + seen.length, 'get_tool_schema', { name });
      else if (seen.length === 2) yield* invoke(input, 'report', 'call_tool', { name, arguments: { content: log } });
      else yield* done(input);
    } } });
  t.after(() => shutdown(host));
  for (const id of ['initial', 'compact', 'after']) {
    const result = await host.runSessionTurn(request(id, { tools: registry.definitions(), permissionMode: 'all_free',
      metadata: { contextWindowTokens: id === 'compact' ? 18000 : 150000, environmentContext: true, mcpToolDiscovery: true } }));
    assert.equal(result.payload.status, 'completed', result.payload.reason);
  }
  assert.equal(executed, 1);
  assert.equal(seen.length, 6);
  const deltas = r => r.messages.filter(m => m.name === 'runtime_environment').flatMap(m => JSON.parse(m.content).schemaDelta ?? []);
  assert.ok(seen.every(r => !maintenance(r)));
  assert.deepEqual(seen.map(r => deltas(r).length), [0, 0, 0, 1, 1, 1]);
  assert.deepEqual(deltas(seen[3])[0], { noLongerLoaded: [{ name }], reloadBeforeUse: 'get_tool_schema' });
  for (const input of seen.slice(4)) {
    assert.deepEqual(input.tools, seen[0].tools);
    assert.deepEqual(input.messages.slice(0, seen[3].messages.length), seen[3].messages);
  }
  const traces = host.events(sessionId, 'after').filter(e => e.kind === 'cache_chain_observed');
  assert.ok(traces.length && traces.every(e => e.payload.prefixComparisonAvailable &&
    !e.payload.frozenPrefixBreak && !e.payload.parametersChanged));
});

test('workspace dispatch facts shorten only a new handoff; replay keeps the original call and frozen prefixes', async t => {
  const registry = new ToolRegistry(), persistence = new FileSessionEventPersistence({ root: temp(t) });
  const store = new SessionStore({ persistence }), seen = [];
  let invocations = 0;
  const patch = '*** Begin Patch\n*** Add File: folder/art.py\n+' + 'a'.repeat(60000) + '\n*** End Patch';
  registry.register({ definition: { name: 'apply_patch', description: 'Offline fixture', inputSchema: { type: 'object',
      properties: { patch: { type: 'string' } }, required: ['patch'], additionalProperties: false } },
    manifest: { effect_kind: 'filesystem_change', operation: 'filesystem.patch', risk: 'medium',
      owner: 'runtime_workspace', dispatch_scope: 'resource', mutating: true },
    decodeInput: args => ({ files: parseWorkspacePatch(args.patch) }), describeAction: patchAction,
    execute: context => {
      invocations++;
      context.recordWorkspaceChange({ change_id: 'id', path: 'folder/art.py', status: 'added', metadata: {} });
      return { applied: true, files: [{ path: 'folder/art.py', status: 'added', sha256: 'original-hash' }] };
    } });
  const host = new InMemoryRuntimeHost({ sessionStore: store, toolRegistry: registry, registerDefaultWorkspaceTools: false,
    provider: { countInputTokens: count, async *stream(input) {
      seen.push(structuredClone(input));
      if (seen.length === 1) yield* invoke(input, 'patch-id', 'apply_patch', { patch });
      else yield* done(input);
    } } });
  t.after(() => shutdown(host));
  const run = (id, contextWindowTokens) => host.runSessionTurn(request(id, {
    tools: registry.definitions(), permissionMode: 'all_free', metadata: { contextWindowTokens } }));
  for (const id of ['initial', 'follow', 'compact', 'after']) {
    assert.equal((await run(id, id === 'compact' ? 18000 : 150000)).payload.status, 'completed');
  }
  assert.equal(invocations, 1);
  assert.equal(seen.length, 5);
  const originalCall = seen[1].messages.find(m => m.toolCalls?.[0]?.id === 'patch-id');
  assert.equal(originalCall.toolCalls[0].argumentsText, JSON.stringify({ patch }));
  assert.deepEqual(seen[2].messages.find(m => m.toolCalls?.[0]?.id === 'patch-id'), originalCall);
  assert.equal(JSON.stringify(seen[1].messages).includes('toolExecution'), false);
  assert.ok(seen.every(r => !maintenance(r)));
  for (const id of ['follow', 'after']) {
    const traces = host.events(sessionId, id).filter(e => e.kind === 'cache_chain_observed');
    assert.ok(traces.length && traces.every(e => e.payload.prefixComparisonAvailable &&
      !e.payload.frozenPrefixBreak && !e.payload.parametersChanged));
  }
  const entry = entries(seen[3].messages)[0];
  assert.equal(entry.reason, undefined);
  assert.deepEqual(entry.arguments.patch, { omitted_chars: patch.length });
  assert.equal(entry.execution.action.files[0].file, 'art.py');
  assert.equal(entry.execution.effects, 'recorded');
  assert.equal(entry.receipt.files[0].sha256, 'original-hash');
  const reboot = new SessionStore({ persistence }), restored = reboot.snapshot(sessionId);
  assert.equal(restored.turns[0].contextToolHandoff.projectionVersion, 'recorded_v3');
  assert.deepEqual(entries(assembleContext({ session: restored }).messages)[0], entry);
  assert.deepEqual(entries(seen[4].messages)[0], entry);
  reboot.ensureSession('forked');
  const fork = reboot.fork(sessionId, 'forked');
  assert.deepEqual(entries(assembleContext({ session: fork }).messages)[0], entry);
  const old = restored.turns[0], original = structuredClone(old);
  old.messages.find(item => item.metadata?.toolExecution).metadata.toolExecution.action.files[0].file = 'forged';
  assert.throws(() => validateToolHandoff(old, original.contextToolHandoff), /unchanged/);
});

test('parallel receipts bind by ID; v1, unknown tools, nested arguments and unverified operations keep their evidence', () => {
  const execution = { dispatch: 'returned', result: 'known', effects: 'possible', recovery: 'none',
    action: { kind: 'command', program: 'node' } };
  const command = 'node ' + 'code'.repeat(700);
  const args = { command, _display_title: 'Check inventory', cwd: 'project', yield_time_ms: 500 };
  const plugin = { name: 'third_party', arguments: { command, _display_title: 'product', title: 'keep', execution } };
  const group = { ...assistant(''), toolCalls: [...call('a', 'terminal_exec', args).toolCalls,
    ...call('b', 'terminal_exec', args).toolCalls, ...call('c', 'call_tool', plugin).toolCalls] };
  const value = turn('old', [user('Inspect'), group, receipt('c', { ok: true, execution }),
    receipt('b', { state: 'running' }), receipt('a', { state: 'exited', exitCode: 0 }), assistant(final)]);
  const previous = findRecordedToolHandoff(value, 'recorded_v1');
  assert.equal(previous.projectionVersion, 'recorded_v1');
  const view = handoff => entries(assembleContext({ session: { sessionId, revision: 1, turns: [{ ...value, contextToolHandoff: handoff }] } }).messages);
  const baseline = view(previous);
  value.messages[4].metadata = { toolExecution: execution };
  assert.deepEqual(view(previous), baseline);
  const [a, b, c] = view(findRecordedToolHandoff(value));
  assert.equal(a.reason, 'Check inventory');
  assert.equal(a.arguments.cwd, 'project');
  assert.equal(a.arguments.command.original_chars, command.length);
  assert.deepEqual(a.execution, execution);
  assert.deepEqual(b, baseline[1]);
  assert.deepEqual(c.arguments, plugin);
  assert.deepEqual(c, baseline[2]);
  for (const invalid of [{ result: 'unknown' }, { dispatch: 'not_started' }, { recovery: 'inspect_existing' },
    { action: { kind: 'command', program: 'node --password' } }]) {
    value.messages[4].metadata = { toolExecution: { ...execution, ...invalid } };
    assert.deepEqual(view(findRecordedToolHandoff(value)), baseline);
  }
});

function multiExchange() {
  const parallel = call('b', 'inspect', { reason: 'Check permissions' });
  parallel.toolCalls.push(...call('c', 'inspect', { reason: 'Check permissions' }).toolCalls);
  return [user('Check files'), call('a', 'inspect'), receipt('a', { ok: true }),
    user('Do not overwrite.'), call('rules', 'read_file', { path: 'AGENTS.md' }), receipt('rules', 'Read only.'),
    parallel, receipt('c', { status: 'denied' }), receipt('b', { status: 'running' }),
    call('d', 'inspect'), receipt('d', { status: 'failed', error: 'No access' }), assistant(final)];
}

test('only the first visible record carries the turn header across coverage, corrections and native pairs', () => {
  const store = new SessionStore(), old = seed(store, turn('old', multiExchange()));
  apply(store, old);
  const session = store.snapshot(sessionId), messages = assembleContext({ session }).messages;
  const [first, second, third] = blocks(messages);
  assert.match(first.note, /Runtime-recorded evidence/);
  assert.equal(first.history, 'conversation-history://turns/old/old');
  for (const later of [second, third]) assert.deepEqual(Object.keys(later), ['entries']);
  assert.deepEqual(messages.slice(2, 5), multiExchange().slice(3, 6));
  assert.deepEqual(entries(messages).map(e => [e.call_id, e.receipt_message_id]), [
    ['a', 'old-2'], ['b', 'old-8'], ['c', 'old-7'], ['d', 'old-10']]);
  assert.deepEqual(second.entries.map(e => [e.reason, e.receipt.status]),
    [['Check permissions', 'running'], ['Check permissions', 'denied']]);
  const remaining = assembleContext({ session, coveredMessageIds: old.messages.slice(0, 3).map(m => m.messageId) }).messages;
  validateConversation(remaining);
  assert.deepEqual(blocks(remaining), [{ history: first.history, note: first.note, ...second }, third]);
  assert.deepEqual(remaining.at(-1), assistant(final));
  assert.throws(() => validateToolHandoff(old, { ...findRecordedToolHandoff(old), projectionVersion: 'recorded_v2' }), /unchanged/);
});

for (const version of ['recorded_v1', 'recorded_v2']) test(`${version} keeps the per-exchange prefix after replay and fork`, t => {
  const persistence = new FileSessionEventPersistence({ root: temp(t) });
  const store = new SessionStore({ persistence }), old = seed(store, turn('old', multiExchange()));
  store.summarizeTurns({ sessionId, expectedRevision: store.snapshot(sessionId).revision,
    summaries: [{ turnId: old.turnId, toolHandoff: findRecordedToolHandoff(old, version) }] });
  const original = assembleContext({ session: store.snapshot(sessionId) }).messages;
  assert.equal(blocks(original).length, 3);
  assert.ok(blocks(original).every(b => b.note && b.history === 'conversation-history://turns/old/old'));
  assert.deepEqual(entries(original), entries(projected(multiExchange())));
  const reboot = new SessionStore({ persistence });
  reboot.ensureSession('forked');
  for (const session of [reboot.snapshot(sessionId), reboot.fork(sessionId, 'forked')]) {
    assert.equal(session.turns[0].contextToolHandoff.projectionVersion, version);
    assert.deepEqual(assembleContext({ session }).messages, original);
  }
});

test('mixed pressure keeps expanding short turns verbatim and admits only savings in one ordinary request', async t => {
  const store = new SessionStore(), seen = [], measured = [];
  const short = [user('Inspect'), call('s', 'inspect'), receipt('s', { ok: true }), assistant('OK')];
  seed(store, turn('short', short));
  seed(store, turn('large', facts(), 2));
  seed(store, turn('tiny', [user('Edit'), call('p', 'apply_patch', { patch: 'short patch' }), receipt('p', 'OK'), assistant('Done')], 3));
  const host = new InMemoryRuntimeHost({ sessionStore: store, registerDefaultWorkspaceTools: false,
    provider: { countInputTokens(input) { measured.push(input.messages); return count(input); },
      async *stream(input) { seen.push(input); yield* done(input); } } });
  t.after(() => shutdown(host));
  assert.equal((await host.runSessionTurn(request())).payload.status, 'completed');
  assert.equal(seen.length, 1);
  assert.ok(!maintenance(seen[0]));
  assert.deepEqual(store.snapshot(sessionId).turns.slice(0, 3).map(t => t.contextToolHandoff?.projectionVersion),
    [undefined, 'recorded_v3', undefined]);
  assert.deepEqual(seen[0].messages.slice(1, 5), short);
  assert.deepEqual(entries(seen[0].messages).map(e => e.call_id), ['render']);
  assert.ok(measured.length && measured.every(ms => ms.some(m => m.toolCallId === 's') &&
    ms.some(m => m.toolCallId === 'p') && ms.some(m => m.content === request().inputMessages[0].message.content)),
    'no per-turn provider counts');
  assert.equal((await host.runSessionTurn(request('after'))).payload.status, 'completed');
  assert.equal(seen.length, 2);
  const traces = host.events(sessionId, 'after').filter(e => e.kind === 'cache_chain_observed');
  assert.ok(traces.length && traces.every(e => e.payload.prefixComparisonAvailable &&
    !e.payload.frozenPrefixBreak && !e.payload.parametersChanged));
});

test('hidden reasoning and replay cannot justify an expanding record or a speculative write', () => {
  const store = new SessionStore();
  const action = { ...call('s', 'inspect'), reasoningContent: 'x'.repeat(50000), providerReplay: { format: 'opaque', model: 'fixture',
    messageHash: 'a'.repeat(64), data: { signed: 'x'.repeat(50000) } } };
  const old = seed(store, turn('short', [user('Read'), action, receipt('s', 'OK'), assistant('Done')]));
  const coordinator = new RuntimeSessionCoordinator({ store });
  assert.ok(findRecordedToolHandoff(old));
  const original = store.snapshot(sessionId);
  assert.ok(!coordinator.prepareToolHandoffContext({ sessionId, prefix: [], current: [] }));
  assert.deepEqual(store.snapshot(sessionId), original);
});

test('previously covered logs do not subsidize short turns and a second pass never rewrites a chosen turn', () => {
  const store = new SessionStore();
  const old = seed(store, turn('old', [...facts().slice(0, 3), user('Recheck'), call('s', 'inspect'),
    receipt('s', 'OK'), assistant('Done')]));
  seed(store, turn('checkpoint', [user('Keep the latest check'), call('cp', 'checkpoint_context'),
    receipt('cp', 'Prior job running.'), assistant('Continuing')], 2, {
    projectionVersion: 'exchange_v1', inputMessageCount: 1, throughMessageId: 'checkpoint-2',
    exchangeMessageIds: ['checkpoint-1', 'checkpoint-2'], coveredTurnIds: [],
    coveredMessageIds: old.messages.slice(0, 3).map(m => m.messageId),
  }));
  const coordinator = new RuntimeSessionCoordinator({ store }), input = { sessionId, prefix: [], current: [] };
  assert.equal(coordinator.prepareToolHandoffContext(input), undefined);
  const many = Array.from({ length: 60 }, (_, i) => [call(`log-${i}`, 'inspect', { reason: 'Read report' }),
    receipt(`log-${i}`, { status: 'ok', log: 'x'.repeat(4000) })]).flat();
  seed(store, turn('batch', [user('Check reports'), ...many, assistant('Checked')], 3));
  const { expectedRevision, summaries, context } = coordinator.prepareToolHandoffContext(input);
  assert.deepEqual(summaries.map(item => item.turnId), ['batch']);
  assert.equal(blocks(context.messages).filter(block => block.note).length, 1);
  assert.equal(entries(context.messages).length, 60);
  assert.ok(context.messages.some(m => m.toolCallId === 's'));
  assert.ok(context.messages.every(m => m.toolCallId !== 'render'));
  store.summarizeTurns({ sessionId, expectedRevision, summaries });
  assert.equal(coordinator.prepareToolHandoffContext(input), undefined);
  assert.deepEqual(assembleContext({ session: store.snapshot(sessionId) }).messages, context.messages);
});

for (const limit of ['token count', 'body headroom']) test(`whole-request ${limit} rejects a locally smaller candidate`, async t => {
  const store = new SessionStore(); seed(store);
  let rejected = 0, checkpoints = 0;
  const host = new InMemoryRuntimeHost({ sessionStore: store, registerDefaultWorkspaceTools: false,
    provider: { async countInputTokens(input, options) {
      if (blocks(input.messages).length) {
        rejected++;
        if (limit === 'token count') return { source: 'provider', inputTokens: 30000 };
        options.onRequestBodyBudget({ bytes: 9001, maxBytes: 10000 });
      }
      return count(input);
    }, async *stream(input) {
      if (maintenance(input)) yield* compact(input, `checkpoint-${++checkpoints}`); else yield* done(input);
    } } });
  t.after(() => shutdown(host));
  assert.equal((await host.runSessionTurn(request())).payload.status, 'completed');
  assert.equal(rejected, 1);
  assert.ok(checkpoints);
  assert.equal(store.snapshot(sessionId).turns[0].contextToolHandoff, undefined);
  assert.equal(host.events(sessionId, 'next').find(e => e.kind === 'context_compaction_completed').payload.method, 'checkpoint');
});

test('default path needs no summary call, preserves original facts, and replays at pressure', async t => {
  const journal = [], persistence = { load: () => structuredClone(journal), append: item => journal.push(structuredClone(item)) };
  const store = new SessionStore({ persistence }), old = seed(store), original = structuredClone(old.messages);
  assert.ok(assembleContext({ session: store.snapshot(sessionId) }).messages.some(m => m.role === 'tool'));
  const seen = [], host = new InMemoryRuntimeHost({ sessionStore: store, registerDefaultWorkspaceTools: false,
    provider: { countInputTokens: count, async *stream(input) { seen.push(structuredClone(input)); yield* done(input); } } });
  t.after(() => shutdown(host));
  assert.equal((await host.runSessionTurn(request())).payload.status, 'completed');
  assert.equal(seen.length, 1); assert.equal(maintenance(seen[0]), false);
  assert.equal(entries(seen[0].messages)[0].reason, 'Prepare the draft');
  const retained = entries(seen[0].messages)[0].receipt;
  assert.equal(retained.currentJob.id, 'R-12'); assert.equal(retained.currentJob.status, 'running');
  assert.equal(retained.previousJob.status, 'failed'); assert.equal(retained.listening, false);
  assert.ok(retained.log.omitted_chars > 50000);
  assert.ok(seen[0].messages.some(m => m.content === final));
  assert.equal(seen[0].messages.some(m => m.reasoningContent), false);
  assert.deepEqual(store.snapshot(sessionId).turns[0].messages, original);
  const restored = new SessionStore({ persistence }).snapshot(sessionId);
  assert.deepEqual(assembleContext({ session: restored, prefix: request().prefixMessages }).messages.slice(0, seen[0].messages.length), seen[0].messages);
  const completed = host.events(sessionId, 'next').find(e => e.kind === 'context_compaction_completed').payload;
  assert.equal(completed.method, 'recorded_tool_handoff');
  assert.ok(completed.inputTokensAfter < completed.inputTokensBefore / 5);
  assert.ok(completed.inputTokensAfter <= completed.targetInputTokens);
  const originalPage = readConversationHistory(restored, { locator: 'conversation-history://turns/old/old', offset: 0, maxChars: 50000 });
  assert.ok(originalPage.text.includes('unchanged sample')); assert.ok(originalPage.next_offset);
});

test('real tool work finishes directly; prefixes remain append-only except at pressure', async t => {
  const root = temp(t), registry = new ToolRegistry(), store = new SessionStore();
  let businessCalls = 0, rounds = 0;
  registry.register({ definition: { name: 'fixture_render', description: 'Offline only.', inputSchema: { type: 'object' } },
    manifest: { effect_kind: 'observation', operation: 'fixture', risk: 'low', owner: 'fixture', dispatch_scope: 'turn', mutating: false },
    decodeInput: x => x, execute: () => { businessCalls++; return { job: 'R-12', status: 'running', log }; } });
  const seen = [], host = new InMemoryRuntimeHost({ sessionStore: store, toolRegistry: registry, dataRoot: root,
    durableRecovery: false, durableSessions: false, durableCoordination: false, durableSubagentTasks: false,
    registerDefaultWorkspaceTools: false, provider: {
      countInputTokens: input => ({ source: 'provider', inputTokens:
        input.turnId === 'compact' && !entries(input.messages).length ? 13000 : 4000 }),
      async *stream(input) {
        seen.push(structuredClone(input)); assert.equal(maintenance(input), false);
        if (input.turnId === 'initial' && rounds++ === 0) yield* invoke(input, 'real-render', 'fixture_render', { reason: 'Prepare draft' });
        else yield* done(input);
      },
    } });
  t.after(() => shutdown(host));
  for (const id of ['initial', 'follow', 'compact', 'after']) {
    assert.equal((await host.runSessionTurn(request(id, { tools: registry.definitions(), permissionMode: 'all_free' }))).payload.status, 'completed');
    assert.equal(Boolean(store.snapshot(sessionId).turns[0].contextToolHandoff), ['compact', 'after'].includes(id));
  }
  assert.equal(businessCalls, 1); assert.equal(seen.length, 5, 'no final-display or summary round');
  assert.ok(seen.every(input => !input.tools.find(t => t.name === 'summary_for_user').inputSchema.properties.tool_summary));
  for (const id of ['follow', 'after']) assert.ok(host.events(sessionId, id).filter(e => e.kind === 'cache_chain_observed')
    .every(e => e.payload.prefixComparisonAvailable && !e.payload.frozenPrefixBreak && !e.payload.parametersChanged));
  assert.ok(host.events(sessionId, 'compact').some(e => e.kind === 'cache_chain_observed' && e.payload.frozenPrefixBreak));
});

for (const title of ['检查配置', { zh: '检查配置', en: 'Inspect config' }]) test(`keeps corrections, exact final prose and ${typeof title} action titles`, () => {
  const messages = projected([user('Use V-1'), call('one', 'read_file', { _display_title: title }),
    receipt('one', { version: 'V-1', log }), assistant('Intermediate commentary'), user('Correction: V-2; do not publish'),
    call('two', 'inspect'), receipt('two', { version: 'V-2' }), assistant('  Exact final.\n')]);
  assert.equal(entries(messages)[0].reason, '检查配置');
  assert.equal(messages[2].content, 'Correction: V-2; do not publish');
  assert.equal(messages.at(-1).content, '  Exact final.\n');
  assert.equal(messages.some(m => m.content === 'Intermediate commentary'), false);
  validateConversation(messages);
});

test('long runtime failure keeps intent separate from observed effects in both histories with one foreground request', async t => {
  const execution = { dispatch: 'started', effects: 'recorded', result: 'unknown', recovery: 'inspect_existing' };
  const reason = 'Check that the file can be saved without side effects';
  const details = { log, stage: 'write_journal', phase: 'after_commit', targetCommitted: true, execution };
  const messages = [user('Check it'), call('save', 'fixture_save', { reason }),
    receipt('save', { runtimeError: { kind: 'tool', code: 'journal_failed', message: 'Journal unavailable', details } }), assistant('Inspect the existing file.')];
  const store = new SessionStore(), original = structuredClone(seed(store, turn('old', messages)).messages);
  const seen = [], host = new InMemoryRuntimeHost({ sessionStore: store, registerDefaultWorkspaceTools: false,
    provider: { countInputTokens: count, async *stream(input) { seen.push(structuredClone(input)); yield* done(input); } } });
  t.after(() => shutdown(host));
  assert.equal((await host.runSessionTurn(request())).payload.status, 'completed');
  assert.equal(seen.length, 1); assert.equal(maintenance(seen[0]), false);
  const entry = entries(seen[0].messages)[0];
  assert.equal(entry.reason, reason);
  const [update] = projectAssistantReceipts(messages, 0, 'gen', 1);
  assert.equal(update.callId, 'save');
  const projected = JSON.parse(update.content);
  for (const receipt of [entry.receipt, projected]) {
    assert.ok(JSON.stringify(receipt).length < 2400);
    assert.equal(receipt.runtimeError.details.stage, 'write_journal');
    assert.equal(receipt.runtimeError.details.targetCommitted, true);
    assert.deepEqual(receipt.runtimeError.details.execution, execution);
  }
  const evidence = checkpointEvidence([], messages, 0, 4096).find(item => item.role === 'tool');
  assert.equal(JSON.parse(evidence.text).reason, reason);
  assert.equal(JSON.parse(evidence.text).failure.stage, 'write_journal');
  assert.deepEqual(JSON.parse(evidence.text).failure.execution, execution);
  assert.deepEqual(store.snapshot(sessionId).turns[0].messages, original);
});

test('keeps nested failures, denials, running jobs and nonzero terminal exits without treating dispatch as success', () => {
  const values = [
    { status: 'ok', results: [{ status: 'denied', reason: 'User refused publication' }, { status: 'running', taskId: 'job-4' }] },
    { content: [{ type: 'text', text: JSON.stringify({ isError: true, message: 'Missing permission' }) }], isError: false },
    { exitCode: 1, state: 'completed', stdout: log + 'Critical failure in the middle\n' + log, stderr: 'Build failed' },
    { isError: true, content: [{ type: 'text', text: log + 'Do not retry token-8' + log }] },
  ];
  for (const [index, value] of values.entries()) {
    const retained = entries(projected([user('Inspect only'), call('x', 'run_tools'), receipt('x', value), assistant(final)]))[0].receipt;
    if (index === 1) assert.equal(retained.content[0].text.encoded_json.isError, true);
    else assert.deepEqual(retained, value);
  }
});

test('retains every status in long result arrays and keeps unknown fields losslessly', () => {
  const results = Array.from({ length: 200 }, (_, index) => ({ id: `part-${index}`, status: index === 99 ? 'failed' : 'ok', output: 'small' }));
  const value = { results, opaqueFacts: log, log };
  const retained = entries(projected([user('Inspect'), call('x', 'batch'), receipt('x', value), assistant(final)]))[0].receipt;
  assert.deepEqual(retained.results, results); assert.equal(retained.opaqueFacts, log); assert.ok(retained.log.omitted_chars);
});

test('terminal text envelopes keep exit codes and stderr, and unknown plain output stays whole', () => {
  const diagnostic = 'Permission denied; partial output exists. ' + log;
  const text = JSON.stringify({ terminalSessionId: 'T-9', exitCode: 1, state: 'completed' }) + '\n\n[stdout]\n' + log + '\n\n[stderr]\n' + diagnostic;
  const retained = entries(projected([user('Test'), call('x', 'terminal'), receipt('x', text), assistant(final)]))[0].receipt;
  assert.equal(retained.metadata.exitCode, 1); assert.equal(retained.sections[0].value, log); assert.equal(retained.sections[1].value, diagnostic);
  const plain = 'Unknown receipt\n' + log;
  assert.equal(entries(projected([user('Test'), call('x', 'custom'), receipt('x', plain), assistant(final)]))[0].receipt, plain);
});

test('preserves whole parallel exchanges when a Skill or image must remain available', () => {
  const skill = '# Policy\nNever publish without approval.\n' + log;
  const messages = [user('Work'), { ...call('skill', 'read_file', { path: 'C:/fixture/SKILL.md' }),
    toolCalls: [...call('skill', 'read_file', { path: 'C:/fixture/SKILL.md' }).toolCalls, ...call('other', 'inspect').toolCalls] },
    receipt('other', { status: 'running' }), receipt('skill', { path: 'C:/fixture/SKILL.md', sha256: 'a'.repeat(64), content: skill }), assistant(final)];
  const value = projected(messages);
  assert.equal(value.filter(m => m.role === 'tool').length, 2); validateConversation(value);
  assert.equal(collectCheckpointSkillExcerpts(value)[0].text, skill);
  const image = { ...receipt('image', { path: '/reference.png' }), images: [{ url: 'data:image/png;base64,AA==' }] };
  assert.deepEqual(projected([user('Inspect'), call('image', 'view_image'), image, assistant(final)])[2], image);
  const instructions = receipt('rules', { path: 'C:/fixture/AGENTS.md', content: '# Rules\n' + log });
  assert.deepEqual(projected([user('Inspect'), call('rules', 'read_file', { path: 'C:/fixture/AGENTS.md' }), instructions, assistant(final)])[2], instructions);
});

for (const status of ['failed', 'stopped', 'awaiting_user_action']) test(`retains ${status} turns for model fallback`, () => {
  assert.equal(findRecordedToolHandoff({ ...turn(), status }), undefined);
});
test('rejects missing receipts, orphan results, late unanswered guidance and forged source digests', () => {
  for (const messages of [[user('x'), call('x', 'test'), assistant('not done')],
    [user('x'), receipt('x', '{}'), assistant('unknown')], [...facts(), user('Cancel the job')], [user('hi'), assistant('hello')]]) {
    assert.equal(findRecordedToolHandoff(turn('bad', messages)), undefined);
  }
  const value = turn(), handoff = findRecordedToolHandoff(value);
  value.messages[2].message.content = '{"status":"failed"}';
  assert.throws(() => validateToolHandoff(value, handoff), /unchanged/);
});

test('keeps an earlier checkpoint and never reintroduces covered tool exchanges', () => {
  const store = new SessionStore(); seed(store, turn('earlier', [user('Original request'), assistant('Old final')]));
  const messages = [user('Continue'), call('cp', 'checkpoint_context'), receipt('cp', 'No publication allowed.'), ...facts().slice(1)];
  const value = seed(store, turn('checkpoint', messages, 2, { projectionVersion: 'exchange_v1', inputMessageCount: 1,
    throughMessageId: 'checkpoint-2', exchangeMessageIds: ['checkpoint-1', 'checkpoint-2'], coveredTurnIds: ['earlier'] }));
  apply(store, value);
  const context = assembleContext({ session: store.snapshot(sessionId) }).messages;
  assert.ok(context.some(m => m.role === 'tool' && m.toolCallId === 'cp')); assert.equal(entries(context).length, 1);
  assert.equal(context.some(m => m.content === 'Old final'), false); validateConversation(context);
});

for (const kind of ['checkpoint', 'instructions', 'image', 'ordinary']) {
  test(`partial coverage survives recorded projection and restart without resurrecting ${kind} work`, () => {
    const journal = [], persistence = { load: () => structuredClone(journal), append: item => journal.push(structuredClone(item)) };
    const store = new SessionStore({ persistence });
    const name = kind === 'checkpoint' ? 'checkpoint_context' : kind === 'instructions' ? 'read_file' : kind === 'image' ? 'view_image' : 'inspect';
    const oldCall = call('covered-work', name, { path: 'C:/fixture/AGENTS.md', reason: 'Old intent' });
    // Reverse parallel receipt order: matching must use IDs, not array position.
    if (kind === 'instructions') oldCall.toolCalls.push(...call('covered-parallel', 'inspect').toolCalls);
    const oldReceipt = receipt('covered-work', { content: 'Superseded requirement: use the remote renderer.' });
    if (kind === 'image') oldReceipt.images = [{ url: 'data:image/png;base64,AA==' }];
    const messages = [user('Old request'),
      ...(kind === 'checkpoint' ? [call('earlier-work', 'inspect'), receipt('earlier-work', 'Inspected before checkpoint.')] : []), oldCall,
      ...(kind === 'instructions' ? [receipt('covered-parallel', { status: 'failed', error: 'Remote unavailable' })] : []),
      oldReceipt, assistant('Original final remains available.')];
    const boundary = messages.length - 2;
    const old = seed(store, turn('old', messages, 1, kind === 'checkpoint' ? {
      projectionVersion: 'exchange_v1', inputMessageCount: 1, throughMessageId: `old-${boundary}`,
      exchangeMessageIds: [`old-${boundary - 1}`, `old-${boundary}`], coveredTurnIds: [],
    } : undefined));
    const correction = 'User now requires local rendering only; remote access is not authorized. Verification is still pending.';
    seed(store, turn('later', [user('Use the local renderer.'), call('new-checkpoint', 'checkpoint_context'),
      receipt('new-checkpoint', correction), assistant('Continue verification.')], 2, {
      projectionVersion: 'exchange_v1', inputMessageCount: 1, throughMessageId: 'later-2',
      exchangeMessageIds: ['later-1', 'later-2'], coveredTurnIds: [],
      coveredMessageIds: old.messages.slice(0, boundary + 1).map(item => item.messageId),
    }));
    const before = assembleContext({ session: store.snapshot(sessionId) }).messages;
    apply(store, old);
    const after = assembleContext({ session: store.snapshot(sessionId) }).messages;
    validateConversation(after);
    assert.deepEqual(after, before, 'covered calls, receipts and synthesized records must all remain absent');
    assert.equal(after.some(m => m.content.includes('Superseded requirement')), false);
    assert.equal(after.filter(m => m.content === correction).length, 1);
    const replay = new SessionStore({ persistence });
    assert.deepEqual(assembleContext({ session: replay.snapshot(sessionId) }).messages, after);
    assert.deepEqual(replay.snapshot(sessionId).turns[0].messages, old.messages, 'canonical history is untouched');
  });
}

test('recorded projection retains canonical IDs and provider replay for native messages', () => {
  const store = new SessionStore();
  const native = { ...call('rules', 'read_file', { path: 'C:/fixture/AGENTS.md' }),
    providerReplay: { format: 'opaque', model: 'fixture', messageHash: 'a'.repeat(64), data: { signed: 'UNCHANGED' } } };
  const value = seed(store, turn('native', [user('Keep local.'), native, receipt('rules', 'Local only.'), assistant(final)]));
  apply(store, value);
  const context = assembleContextProjection({ session: store.snapshot(sessionId) });
  assert.deepEqual(context.turns[0].messageIds, value.messages.map(item => item.messageId));
  assert.deepEqual(context.context.messages[1], native, 'a retained native call must keep its provider-required replay');
  assert.deepEqual(assembleContext({ session: store.snapshot(sessionId),
    coveredMessageIds: value.messages.map(item => item.messageId) }).messages, []);
});

test('recorded projection cannot conceal incomplete parallel coverage behind a synthetic receipt', () => {
  const store = new SessionStore();
  const parallel = { ...call('a', 'inspect'), toolCalls: [...call('a', 'inspect').toolCalls, ...call('b', 'inspect').toolCalls] };
  const value = seed(store, turn('parallel', [user('Inspect'), parallel, receipt('b', 'B'), receipt('a', 'A'), assistant(final)]));
  apply(store, value);
  for (const coveredMessageIds of [['parallel-1'], ['parallel-2'], ['parallel-1', 'parallel-2']]) {
    assert.throws(() => assembleContext({ session: store.snapshot(sessionId), coveredMessageIds }),
      /pending|Tool result/, 'invalid coverage must fail before calls are condensed');
  }
});

test('fork rebases archive references and digest; durable replay and supersession retain original history', async t => {
  const root = temp(t), store = new SessionStore({ persistence: new FileSessionEventPersistence({ root }) });
  const value = seed(store, turn('old', [user('Inspect'), call('x', 'inspect'),
    receipt('x', { locator: 'tool-result://recorded/old/x', log }), assistant(final)]));
  apply(store, value); store.ensureSession('forked'); const fork = store.fork(sessionId, 'forked');
  assert.deepEqual(fork.turns[0].contextToolHandoff, findRecordedToolHandoff(fork.turns[0]));
  assert.equal(entries(assembleContext({ session: fork }).messages)[0].receipt.locator, 'tool-result://forked/old/x');
  const replay = new SessionStore({ persistence: new FileSessionEventPersistence({ root }) });
  assert.deepEqual(assembleContext({ session: replay.snapshot('forked') }).messages, assembleContext({ session: fork }).messages);
  const page = await replay.historyPage({ sessionId: 'forked', limit: 5 });
  assert.deepEqual(assembleContext({ session: page.snapshot }).messages, assembleContext({ session: fork }).messages);
  store.supersedeMessages({ sessionId, messageIds: value.messages.map(m => m.messageId), reason: 'Replaced' });
  assert.equal(assembleContext({ session: store.snapshot(sessionId) }).messages.length, 0);
});

test('unstructured oversized output falls back to model compaction without applying an ineffective projection', async t => {
  const store = new SessionStore(); seed(store, turn('old', [user('Inspect'), call('x', 'unknown'), receipt('x', log), assistant(final)]));
  let maintenanceCalls = 0, candidateCounts = 0;
  const host = new InMemoryRuntimeHost({ sessionStore: store, registerDefaultWorkspaceTools: false,
    provider: { countInputTokens(input) {
      if (blocks(input.messages).length) candidateCounts++;
      return count(input);
    }, async *stream(input) {
      if (maintenance(input)) yield* compact(input, `fallback-${++maintenanceCalls}`); else yield* done(input);
    } } });
  t.after(() => shutdown(host));
  assert.equal((await host.runSessionTurn(request())).payload.status, 'completed');
  assert.ok(maintenanceCalls); assert.equal(store.snapshot(sessionId).turns[0].contextToolHandoff, undefined);
  assert.equal(candidateCounts, 0, 'never submit an expanding opaque turn for provider measurement');
  assert.equal(host.events(sessionId, 'next').find(e => e.kind === 'context_compaction_completed').payload.method, 'checkpoint');
});

test('recovery after projection commit needs no summary request and never reruns business tools', async t => {
  const journal = [], store = new SessionStore({ persistence: { load: () => structuredClone(journal), append: e => journal.push(structuredClone(e)) } });
  seed(store); const checkpoints = new InMemoryRuntimeCheckpointStore(), events = new InMemoryRuntimeEventLog(); let saved;
  const append = events.append.bind(events);
  events.append = (identity, value) => {
    if (value.kind === 'context_compaction_completed' && value.payload.method === 'recorded_tool_handoff' && !saved) {
      saved = { journal: structuredClone(journal), events: structuredClone(events.replay(sessionId, 'next')), checkpoint: structuredClone(checkpoints.load(sessionId, 'next')) };
      throw new Error('Simulated crash');
    }
    return append(identity, value);
  };
  const first = new InMemoryRuntimeHost({ sessionStore: store, checkpointStore: checkpoints, eventLog: events,
    registerDefaultWorkspaceTools: false, provider: { countInputTokens: count, async *stream() { throw Error('Unexpected dispatch'); } } });
  t.after(() => shutdown(first)); await first.runSessionTurn(request()).catch(() => {}); assert.ok(saved?.checkpoint);
  const recovered = new InMemoryRuntimeCheckpointStore(); recovered.save(saved.checkpoint);
  let calls = 0;
  const host = new InMemoryRuntimeHost({ checkpointStore: recovered,
    sessionStore: new SessionStore({ persistence: { load: () => saved.journal, append: e => saved.journal.push(e) } }),
    eventLog: new InMemoryRuntimeEventLog({ persistence: { load: () => saved.events, append: e => saved.events.push(e) } }),
    registerDefaultWorkspaceTools: false, provider: { countInputTokens: count, async *stream(input) {
      calls++; assert.equal(maintenance(input), false); assert.equal(entries(input.messages).length, 1); yield* done(input);
    } } });
  t.after(() => shutdown(host)); assert.equal((await host.resumeModelTurn(sessionId, 'next')).payload.status, 'completed');
  assert.equal(calls, 1); assert.equal(host.events(sessionId, 'next').filter(e => e.kind === 'context_compaction_completed').length, 1);
});

for (const item of preparedCompactionCases) test(`offline ${item.id} corpus retains source constraints and result facts with no prepared summary`, () => {
  const store = new SessionStore();
  for (const [index, source] of item.turns.entries()) apply(store, seed(store, turn(source.id, [...source.messages, assistant(source.final)], index + 1)));
  const context = assembleContextProjection({ session: store.snapshot(sessionId) });
  validateConversation(context.context.messages);
  assert.ok(collectCheckpointSkillExcerpts(context.context.messages).length);
  assert.ok(JSON.stringify(context.context.messages).length < JSON.stringify(store.snapshot(sessionId).turns).length / 4);
  for (const source of item.turns) assert.ok(context.context.messages.some(m => m.content === source.final));
  if (item.id === 'video') {
    const data = entries(context.context.messages).at(-1).receipt;
    assert.equal(data.currentJob.status, 'running'); assert.equal(data.cue.startSeconds, 7.4); assert.equal(data.cue.gainDb, -18);
  }
});
