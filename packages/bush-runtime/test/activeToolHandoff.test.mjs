import test from 'node:test';
import assert from 'node:assert/strict';
import { CacheChainTracker, InMemoryRuntimeHost, InMemoryRuntimeCheckpointStore, InMemoryRuntimeEventLog,
  RuntimeRecoveryCoordinator, SessionStore, ToolExecutionStore, ToolRegistry, assembleContext } from '../dist/index.js';
import { activeToolHandoffPlans, projectActiveToolHandoff } from '../dist/activeToolHandoff.js';
import { findRecordedToolHandoff } from '../dist/recordedToolHandoff.js';
import { validateConversation } from '../dist/sessionStore.js';
import { contextCompactionTarget } from '../dist/contextCompactionScope.js';
import { collectCheckpointSkillContract } from '../dist/checkpointSkillEvidence.js';
import { orderedCheckpointTool } from './helpers/orderedCheckpoint.mjs';

const now = '2026-12-19T03:00:00.000Z';
const identity = { sessionId: 'loop', turnId: 'work', requestId: 'resume' };
const modelEvent = (request, sequence, kind, payload) => ({ protocol: 'bush.model_event.v1', requestId: request.requestId,
  createdAt: now, sequence, kind, ...payload });
const unpack = messages => messages.flatMap(m => m.content?.startsWith('<recorded_tool_exchange>') ?
  JSON.parse(m.content.split('\n')[1]).entries : []);
const pressure = (estimatedPromptTokens = 12500) => ({ estimatedPromptTokens, measurement: 'provider',
  usableInputTokens: 16000, reservedOutputTokens: 4000 });
function fixture() {
  const records = new Map(), facts = [];
  const add = message => facts.push({ messageId: 'message-' + facts.length, message, createdAt: now });
  function command(id) {
    const args = { command: 'inspect ' + id };
    const metadata = { state: 'exited', commandStarted: true, exitCode: 0 };
    const stdout = 'a'.repeat(3980) + 'private-middle-' + id + '\n\n[stderr]\n' + 'b'.repeat(4000);
    const modelText = JSON.stringify(metadata) + '\n\n[stdout]\n' + stdout + '\n\n[stderr]\n';
    const call = { id, name: 'terminal_exec', argumentsText: JSON.stringify({ ...args, _display_title: 'Check report' }) };
    records.set(id, { ...identity, protocol: 'bush.tool.execution_record.v2', round: 1, ordinal: records.size,
      recordedAt: now, toolCall: { ...call, protocol: 'bush.tool_call.v1', argumentsText: JSON.stringify(args) },
      outcome: 'returned', execution: { dispatch: 'returned', result: 'known', effects: 'possible', recovery: 'none',
        action: { kind: 'command', program: 'inspect' } },
      actionManifest: { protocol: 'bush.tool.action_manifest.v1', manifest_id: id, effect_kind: 'terminal',
        risk: 'medium', operation: 'terminal.execute', owner: 'runtime_workspace', dispatch_scope: 'resource', mutating: true },
      result: { ...metadata, stdout, stderr: '' }, modelText, workspaceChanges: [] });
    return call;
  }
  function commands(...ids) {
    add({ role: 'assistant', content: '', toolCalls: ids.map(command) });
    for (const id of ids) add({ role: 'tool', toolCallId: id, content: records.get(id).modelText });
  }
  commands('a', 'b');
  add({ role: 'assistant', content: '', toolCalls: [{ id: 'read', name: 'read_file',
    argumentsText: JSON.stringify({ path: '/reports/report-routing.md', start_line: 5, line_count: 22 }) }] });
  add({ role: 'tool', toolCallId: 'read', content: JSON.stringify({ path: '/reports/report-routing.md', sha256: 'a'.repeat(64),
    start_line: 5, content: Array.from({ length: 22 }, (_, i) => 'Route ' + i).join('\n') }) });
  commands('c'); commands('d'); commands('e'); commands('f');
  const options = { ...identity, facts, inputMessageCount: 1, pressure: pressure(), archiveAvailable: true,
    lookup: id => records.get(id) };
  const project = plan => projectActiveToolHandoff(identity.turnId, facts, plan);
  return { facts, records, commands, options, project };
}

test('token deficit selects a complete range, keeps receipts and freezes the projected prefix across appends', () => {
  const { options, project, facts, commands } = fixture();
  const before = structuredClone(facts);
  const [small] = activeToolHandoffPlans(options);
  const [large] = activeToolHandoffPlans({ ...options, pressure: pressure(15500) });
  assert.ok(small.exchanges.length < large.exchanges.length);
  const projected = project(small);
  validateConversation(projected);
  assert.deepEqual(facts, before);
  const entries = unpack(projected);
  assert.deepEqual(entries.slice(0, 2).map(e => e.call_id), ['a', 'b']);
  assert.ok(entries.every(e => e.reason === 'Check report' && e.execution.effects === 'possible' &&
    e.arguments.command === 'inspect ' + e.call_id && e.receipt.locator.endsWith('/' + e.call_id)));
  assert.ok(projected.includes(facts[3].message) && projected.includes(facts[4].message));
  const root = [{ role: 'assistant', content: '', toolCalls: [{ name: 'read_file', id: 'root',
    argumentsText: JSON.stringify({ path: '/reports/SKILL.md' }) }] },
    { role: 'tool', toolCallId: 'root', content: JSON.stringify({ path: '/reports/SKILL.md', content: 'Check routing.' }) }];
  const evidence = collectCheckpointSkillContract([...root, ...projected]);
  assert.deepEqual(evidence, collectCheckpointSkillContract([...root, ...before.map(f => f.message)]));
  assert.deepEqual(evidence.supportingReads.map(r => [r.read, r.start, r.end, r.revision]), [['read', 5, 26, 'a'.repeat(64)]]);
  assert.deepEqual(project(large).slice(-2), facts.slice(-2).map(f => f.message));
  assert.doesNotMatch(projected[0].content, /private-middle/);
  assert.deepEqual(activeToolHandoffPlans({ ...options, archiveAvailable: false }), []);
  assert.deepEqual(activeToolHandoffPlans({ ...options, pressure: pressure(6000) }), []);
  commands('g', 'h');
  assert.deepEqual(project(structuredClone(small)).slice(0, projected.length), projected);
  assert.throws(() => project({ ...small, throughMessageId: 'wrong' }), /frozen boundary/);
  const bad = structuredClone(small);
  bad.exchanges[0].calls[1].callId = 'c';
  assert.throws(() => project(bad), /reference/);
});

test('unsafe or incomplete parallel exchanges stay entirely verbatim, without trusting titles or text markers', () => {
  for (const sabotage of [
    (r, f) => { f[0].message.toolCalls[0].argumentsText = r.toolCall.argumentsText; },
    (r, f) => { f[0].message.content = 'User-visible decision'; },
    (r, f) => { f[2].message.toolCallId = 'unrelated'; },
    (r, f) => { f[2].message.content += 'updated'; },
    r => { r.toolCall.argumentsText = '{}'; },
    r => { r.turnId = 'other'; },
    r => { r.sessionId = 'other'; },
    r => { r.actionManifest.owner = 'plugin'; },
    r => { r.execution.recovery = 'do_not_retry'; },
    r => { r.execution.result = 'unknown'; },
    r => { r.outcome = 'cancelled'; },
    r => { r.resultWithheld = true; },
    r => { r.resultError = { code: 'failed', details: { stage: 'upload' } }; },
    r => { r.result.stderr = 'failure\n\n[stderr]\n'; },
    r => { r.result.stdout = 'something else'; },
    r => { r.result.exitCode = 1; },
    r => { r.result.state = 'running'; },
    (r, f, records) => records.delete('b'),
  ]) {
    const { facts, options, project, records } = fixture();
    sabotage(records.get('b'), facts, records);
    const result = project(activeToolHandoffPlans(options).at(-1));
    assert.deepEqual(result.slice(0, 3), facts.slice(0, 3).map(f => f.message), String(sabotage));
  }
});

test('short receipts with long reasoning cannot cancel the only smaller archive projection', () => {
  const { records, facts, options, project, commands } = fixture();
  for (let i = 0; i < 65; ++i) commands('tiny-' + i);
  for (const fact of facts) {
    const message = fact.message;
    if (message.role === 'assistant') message.reasoningContent = 'r'.repeat(3000);
    if (message.role !== 'tool' || !records.has(message.toolCallId) || ['a', 'b'].includes(message.toolCallId)) continue;
    const record = records.get(message.toolCallId);
    record.modelText = message.content = record.modelText.replace(record.result.stdout, 'ok');
    record.result.stdout = 'ok';
  }
  commands('latest');
  const [candidate] = activeToolHandoffPlans({ ...options, pressure: pressure(120000) });
  const projected = project(candidate);
  assert.deepEqual(unpack(projected).map(item => item.call_id), ['a', 'b']);
  assert.ok(projected.includes(facts.at(-3).message));
  assert.deepEqual(projected.slice(-2), facts.slice(-2).map(f => f.message));
  validateConversation(projected);
  assert.deepEqual(activeToolHandoffPlans({ ...options, archiveAvailable: false }), []);
});

test('structured stdout and writes keep their exact data; unverified file receipts are never substituted', () => {
  const { records, facts, options, project } = fixture();
  const record = records.get('a');
  const stdout = JSON.stringify({ pending: 'p'.repeat(3000), retry: false });
  record.modelText = facts[1].message.content = record.modelText.replace(record.result.stdout, stdout);
  record.result.stdout = stdout;
  const write = records.get('c');
  const args = { path: 'new/report.md', content: 'Full report body' };
  const call = facts[5].message.toolCalls[0];
  call.name = write.toolCall.name = 'write_file';
  write.actionManifest.operation = 'filesystem.write';
  write.toolCall.argumentsText = JSON.stringify(args);
  call.argumentsText = JSON.stringify({ ...args, _display_title: 'Publish' });
  facts[5].message.reasoningContent = 'r'.repeat(2400);
  write.execution = { ...write.execution, effects: 'recorded', action: { kind: 'file', file: 'report.md' } };
  write.result = { path: args.path, status: 'added', sha256: 'b'.repeat(64) };
  delete write.modelText;
  facts[6].message.content = JSON.stringify(write.result);
  const result = unpack(project(activeToolHandoffPlans(options).at(-1)));
  assert.equal(result.find(e => e.call_id === 'a').receipt, facts[1].message.content);
  const entry = result.find(e => e.call_id === 'c');
  assert.deepEqual(entry.arguments, args);
  assert.deepEqual(entry.execution, write.execution);
  assert.deepEqual(JSON.parse(entry.receipt), write.result);
  facts[6].message.content = '{}';
  assert.ok(project(activeToolHandoffPlans(options).at(-1)).includes(facts[5].message));
});

function harness(t, { estimate = messages => Math.ceil(JSON.stringify(messages).length / 4), restore, readBack = false, prior = false } = {}) {
  const { facts, records } = fixture();
  const seen = [], candidates = [], executions = [];
  const toolRegistry = new ToolRegistry(), sessionStore = new SessionStore();
  const earlier = prior ? [{ role: 'user', content: 'Do not resubmit.' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'old', name: 'fixture_render', argumentsText: '{}' }] },
    { role: 'tool', toolCallId: 'old', content: JSON.stringify({ status: 'ok', job: 'A-12', log: 'routine '.repeat(4500) }) },
    { role: 'assistant', content: 'Draft only.', toolCalls: [] }] : [];
  if (prior) sessionStore.commitTurn(identity.sessionId, { turnId: 'earlier', turnSequence: 1, createdAt: now,
    completedAt: now, status: 'completed', reason: 'model_response_completed', usage: {},
    messages: earlier.map((message, messageIndex) => ({ messageId: 'old-' + messageIndex, turnId: 'earlier', turnSequence: 1,
      messageIndex, createdAt: now, message })) });
  if (restore?.historyApplied) {
    const session = sessionStore.snapshot(identity.sessionId);
    sessionStore.summarizeTurns({ sessionId: identity.sessionId, expectedRevision: session.revision,
      summaries: [{ turnId: 'earlier', toolHandoff: findRecordedToolHandoff(session.turns[0]) }] });
  }
  const eventLog = new InMemoryRuntimeEventLog(), checkpoints = new InMemoryRuntimeCheckpointStore();
  const toolExecutionStore = new ToolExecutionStore({ persistence: {
    load: () => restore ? [] : [...records.values()], append: record => executions.push(record.toolCall.name),
  } });
  const provider = {
    async countInputTokens({ messages }) {
      if (unpack(messages).length) candidates.push(messages);
      return { inputTokens: estimate(messages), source: 'provider' };
    },
    async *stream(request) {
      seen.push(structuredClone(request));
      if (request.messages.some(m => m.name === 'context_pressure')) {
        yield modelEvent(request, 0, 'tool_call_delta', { index: 0, toolCallId: 'summary', nameDelta: 'checkpoint_context',
          argumentsDelta: JSON.stringify({ summaries: ['Report checked. No permission to resubmit.'] }) });
        yield modelEvent(request, 1, 'response_completed', { finishReason: 'tool_calls' });
      } else if (readBack && seen.length === 1) {
        const { locator } = unpack(request.messages)[0].receipt;
        yield modelEvent(request, 0, 'tool_call_delta', { index: 0, toolCallId: 'archive', nameDelta: 'read_archived_tool_result',
          argumentsDelta: JSON.stringify({ locator, query: 'private-middle-a', context_chars: 30, _display_title: 'Verify output' }) });
        yield modelEvent(request, 1, 'response_completed', { finishReason: 'tool_calls' });
      } else {
        yield modelEvent(request, 0, 'text_delta', { delta: 'Done' });
        yield modelEvent(request, 1, 'response_completed', { finishReason: 'stop' });
      }
    },
  };
  const host = new InMemoryRuntimeHost({ provider, checkpointStore: checkpoints, eventLog, sessionStore, toolRegistry,
    toolExecutionStore, registerDefaultWorkspaceTools: false });
  t.after(() => host.sendCommand({ kind: 'runtime.shutdown', payload: {} }));
  const inputMessages = [{ messageId: 'user', createdAt: now, message: { role: 'user', content: 'Inspect only.' } }];
  const messages = [...earlier, ...[...inputMessages, ...facts].map(item => item.message)];
  const tools = [orderedCheckpointTool, toolRegistry.resolve('read_archived_tool_result').definition];
  const request = { protocol: 'bush.model_request.v1', ...identity, model: 'fixture', messages, tools,
    maxOutputTokens: 4000, metadata: { contextWindowTokens: 20000 } };
  eventLog.append(identity, { kind: 'turn_accepted', payload: { status: 'accepted' } });
  eventLog.append(identity, { kind: 'turn_started', payload: { status: 'running' } });
  const checkpoint = { request, messages, nextRound: 7, cacheChainState: new CacheChainTracker().snapshot(),
    sessionCommit: { turnSequence: prior ? 2 : 1, createdAt: now, initialMessageCount: earlier.length + 1, prefixMessages: [], inputMessages,
      generatedMessages: facts, usage: {} } };
  if (restore) {
    eventLog.append(identity, { kind: 'context_compaction_started', payload: restore.started });
    checkpoint.messages = restore.projected;
    checkpoint.sessionCommit.activeContextCheckpoint = restore.plan;
  }
  new RuntimeRecoveryCoordinator({ checkpoints, eventLog }).save(checkpoint);
  return { sessionStore, host, tools, messages, seen, candidates, executions,
    events: () => host.events(identity.sessionId, identity.turnId),
    async run() {
      const { payload } = await host.resumeModelTurn(identity.sessionId, identity.turnId);
      assert.equal(payload.status, 'completed', JSON.stringify(payload).slice(0, 450));
      return sessionStore.snapshot(identity.sessionId).turns.at(-1);
    } };
}

test('history and loop pass only together, preserving the frozen receipts with a single model dispatch', async t => {
  const h = harness(t, { prior: true, estimate: messages => {
    const history = !messages.some(m => m.toolCallId === 'old');
    const active = unpack(messages).some(entry => entry?.call_id === 'a');
    return active && history ? 5000 : 15000;
  } });
  const turn = await h.run();
  assert.equal(h.seen.length, 1);
  assert.equal(turn.contextCheckpoint?.projectionVersion, 'local_tools_v1');
  const snapshot = h.sessionStore.snapshot(identity.sessionId);
  assert.ok(snapshot.turns[0].contextToolHandoff);
  assert.deepEqual(snapshot.turns.flatMap(t => t.messages.map(m => m.message)).slice(0, -1), h.messages);
  assert.deepEqual(assembleContext({ session: snapshot, prefix: [] }).messages.slice(0, -1), h.seen[0].messages);
  const completed = h.events().filter(e => e.kind === 'context_compaction_completed');
  assert.equal(completed.length, 1);
  assert.equal(completed[0].payload.summarizedTurnCount, 1);
  assert.equal(completed[0].payload.activeTurnCheckpointed, true);
  assert.deepEqual(h.executions, []);

  const started = h.events().find(e => e.kind === 'context_compaction_started').payload;
  assert.deepEqual(started.preparedTurnIds, ['earlier']);
  for (const historyApplied of [false, true]) {
    const resumed = harness(t, { prior: true, estimate: () => 5000, restore: {
      started, projected: h.messages, plan: turn.contextCheckpoint, historyApplied,
    } });
    const recovered = await resumed.run();
    assert.equal(resumed.seen.length, 1);
    assert.deepEqual(resumed.seen[0].messages, historyApplied ? h.seen[0].messages : h.messages);
    assert.equal(Boolean(recovered.contextCheckpoint), historyApplied);
    assert.equal(resumed.events().filter(e => e.kind === 'context_compaction_completed').length, Number(historyApplied));
    assert.equal(resumed.events().filter(e => e.kind === 'context_compaction_cancelled').length, Number(!historyApplied));
  }
});

test('host admits the complete request once, recovers after the freeze and preserves the next cache chain', async t => {
  const h = harness(t);
  const turn = await h.run();
  assert.equal(h.seen.length, 1);
  assert.deepEqual(h.executions, []);
  const projected = h.seen[0].messages, plan = turn.contextCheckpoint;
  assert.equal(plan?.projectionVersion, 'local_tools_v1');
  assert.deepEqual(turn.messages.slice(0, -1).map(f => f.message), h.messages);
  const completed = h.events().filter(e => e.kind === 'context_compaction_completed');
  assert.equal(completed.length, 1);
  const { method, inputTokensBefore, inputTokensAfter } = completed[0].payload;
  assert.equal(method, 'active_tool_handoff');
  assert.ok(inputTokensBefore > inputTokensAfter && inputTokensAfter <= contextCompactionTarget(pressure()));
  const restored = harness(t, { restore: { plan, projected, started: h.events().find(e => e.kind === 'context_compaction_started').payload } });
  await restored.run();
  assert.equal(restored.seen.length, 1);
  assert.deepEqual(restored.seen[0].messages, projected);
  assert.equal(restored.events().filter(e => e.kind === 'context_compaction_completed').length, 1);
  assert.equal(restored.events().filter(e => e.kind === 'context_compaction_cancelled').length, 0);
  assert.deepEqual(assembleContext({ session: h.sessionStore.snapshot('loop') }).messages.slice(0, -1), projected);
  const result = await h.host.runSessionTurn({ protocol: 'bush.session_turn_request.v1', sessionId: 'loop', turnId: 'follow',
    requestId: 'follow', model: 'fixture', tools: h.tools, maxOutputTokens: 4000, metadata: { contextWindowTokens: 20000 },
    inputMessages: [{ messageId: 'follow-up', message: { role: 'user', content: 'Follow up.' } }] });
  assert.equal(result.payload.status, 'completed');
  assert.equal(h.seen.length, 2);
  assert.deepEqual(h.seen[1].messages.slice(0, projected.length), projected);
  const trace = h.host.events('loop', 'follow').find(e => e.kind === 'cache_chain_observed').payload;
  assert.ok(trace.prefixComparisonAvailable && !trace.frozenPrefixBreak && !trace.parametersChanged);
  h.sessionStore.ensureSession('fork');
  const fork = h.sessionStore.fork('loop', 'fork');
  assert.ok(unpack(assembleContext({ session: fork }).messages)[0].receipt.locator.startsWith('tool-result://fork/'));
});

test('whole-request recount may expand the range or reject every candidate before any rewrite', async t => {
  const expanded = harness(t, { estimate: messages => unpack(messages).length >= 5 ? 8000 : 12500 });
  const turn = await expanded.run();
  assert.equal(expanded.seen.length, 1);
  assert.equal(unpack(expanded.seen[0].messages).length, 5);
  assert.ok(unpack(expanded.candidates[0]).length < 5);
  assert.equal(turn.contextCheckpoint.projectionVersion, 'local_tools_v1');
  const fallback = harness(t, { estimate: messages => {
    if (messages.some(m => m.name === 'context_pressure' || m.toolCallId === 'summary')) return 5000;
    return unpack(messages).length ? 14000 : 12500;
  } });
  const saved = await fallback.run();
  assert.equal(fallback.candidates.length, 2);
  assert.ok(fallback.seen[0].messages.some(m => m.name === 'context_pressure'));
  assert.equal(unpack(fallback.seen[0].messages).length, 0);
  assert.equal(saved.contextCheckpoint.projectionVersion, 'exchange_v1');
  assert.ok(fallback.events().filter(e => e.kind === 'context_compaction_started').every(e => e.payload.method === 'checkpoint'));
});

test('same loop can read the omitted middle without replaying commands or breaking the frozen prefix', async t => {
  const h = harness(t, { readBack: true });
  await h.run();
  assert.deepEqual(h.executions, ['read_archived_tool_result']);
  assert.equal(h.seen.length, 2);
  const [first, second] = h.seen;
  assert.deepEqual(second.messages.slice(0, first.messages.length), first.messages);
  assert.match(second.messages.find(m => m.toolCallId === 'archive').content, /private-middle-a/);
  const trace = h.events().filter(e => e.kind === 'cache_chain_observed').at(-1).payload;
  assert.ok(trace.prefixComparisonAvailable && !trace.frozenPrefixBreak && !trace.parametersChanged);
});

test('renewed pressure in the same loop uses the normal semantic checkpoint without sliding the local selection', async t => {
  const h = harness(t, { readBack: true, estimate: messages => {
    if (messages.some(m => m.name === 'context_pressure' || m.toolCallId === 'summary')) return 5000;
    return unpack(messages).length && !messages.some(m => m.toolCallId === 'archive') ? 8000 : 12500;
  } });
  const turn = await h.run();
  assert.deepEqual(h.events().filter(e => e.kind === 'context_compaction_completed').map(e => e.payload.method),
    ['active_tool_handoff', 'checkpoint']);
  assert.equal(turn.contextCheckpoint.projectionVersion, 'exchange_v1');
  assert.equal(h.seen.length, 3);
  assert.deepEqual(unpack(h.seen[1].messages), unpack(h.seen[0].messages));
  assert.equal(unpack(h.seen[2].messages).length, 0);
});

test('exec_command still requires the exact terminal execution receipt and preserves wire spelling', () => {
  const { facts, options, project, records } = fixture();
  for (const { message } of facts) for (const call of message.toolCalls ?? []) {
    if (call.name === 'terminal_exec') call.name = 'exec_command';
  }
  const before = structuredClone(facts);
  const [plan] = activeToolHandoffPlans(options);
  const entries = unpack(project(plan));
  assert.equal(entries[0].tool, 'exec_command');
  assert.equal(entries[0].arguments.command, 'inspect a');
  assert.equal(records.get('a').toolCall.name, 'terminal_exec');
  assert.deepEqual(facts, before);
  records.get('a').toolCall.name = 'other';
  for (const next of activeToolHandoffPlans(options)) assert.ok(!unpack(project(next)).some(row => row.call_id === 'a'));
});
