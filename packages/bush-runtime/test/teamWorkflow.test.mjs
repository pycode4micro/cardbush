import { RuntimeTaskTools } from '../dist/taskTools.js';
import { RuntimeTurnSignals } from '../dist/turnSignals.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, readFile, writeFile, readdir, cp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { teamWorkflowSchema, teamRunOverviewSchema, developmentDesktop, PERSONAL_ASSISTANT_SESSION, REPORT_DELIVERY_INSTRUCTIONS } from '@cardbush/bush-protocol';
import { RegisteredAgentStore, TeamWorkflowManager, ToolRegistry, registerSubagentTool, SubagentTaskStore } from '../dist/index.js';
import { teamCompletionAlreadyRead, teamCompletionNotice, teamRunResult } from '../dist/teamResults.js';
import { TaskResultDelivery, resultDelivery } from '../dist/taskResultDelivery.js';
import { teamResultResolver } from '../dist/remoteChildResult.js';
import { toolFailureFacts } from '../dist/toolFailureFacts.js';

const gate = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
// A successful fixture models the child's explicit native tool submission.
const submitted = summary => ({ status: 'submitted', summary: summary.slice(0, 1000), artifacts: [], checks: [] });
const outcome = (request, text, failed = false, submission = failed ? undefined : submitted(text)) => {
  const status = failed ? 'failed' : 'completed';
  return { terminal: { kind: 'turn_terminal', payload: { status, reason: failed ? 'fixture failure' : 'model_completed', finalMessageId: 'answer', details: { finishReason: 'stop', rounds: 2 } } },
    session: { sessionId: request.sessionId, turns: [{ turnId: request.turnId, status, reason: 'model_completed', createdAt: '2026-11-16T01:00:00Z', completedAt: '2026-11-16T01:00:01Z', usage: { lastRequestInputTokens: 42 }, messages: [
      ...(submission ? [{ message: { role: 'assistant', content: '', toolCalls: [{ id: 'submit', name: 'team_submit', argumentsText: JSON.stringify(submission) }] } },
        { message: { role: 'tool', toolCallId: 'submit', content: JSON.stringify({ protocol: 'bush.team_submission.v1', sessionId: request.sessionId, turnId: request.turnId, submission }) } }] : []),
      { messageId: 'answer', message: { role: 'assistant', content: text, toolCalls: [] } },
    ] }] } };
};
async function setup(t, run, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'cardbush-team-workflow-'));
  t.after(async () => { assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep + 'cardbush-team-workflow-')); await rm(root, { recursive: true, force: true }); });
  const agents = new RegisteredAgentStore(join(root, 'agents'));
  for (const id of ['stock', 'shipping', 'review']) await agents.put({ id, name: id, system_prompt: `${id} role` }, 0);
  const registry = new ToolRegistry(), tasks = new SubagentTaskStore(), saved = new Map();
  const subagents = registerSubagentTool(registry, tasks, run, { agents, saveChildRequest: async request => { saved.set(request.sessionId, structuredClone(request)); }, loadChildRequest: async id => saved.get(id), ...options });
  const manager = new TeamWorkflowManager(agents, subagents.dispatch, { directory: join(root, 'teams'), readConversation: subagents.readConversation,
    loadPluginAgents: options.loadPluginAgents, resultDelivery: options.resultDelivery, remoteNodes: teamResultResolver(tasks, options.remoteAgents) });
  manager.register(registry);
  const parent = new AbortController(); let serial = 0;
  const call = async (input, overrides = {}, signal = parent.signal, invokeTool = async () => { throw Error('unexpected nested tool'); }) => {
    const request = { protocol: 'bush.model_request.v1', requestId: 'r', sessionId: 'parent', turnId: 'turn', model: 'model', tools: registry.definitions(), permissionMode: 'all_free', messages: [{ role: 'system', content: 'PRIVATE PARENT' }], metadata: {}, ...overrides };
    const registration = registry.resolve('team');
    return registration.execute({ input: registration.decodeInput(input), requestId: request.requestId, sessionId: request.sessionId, turnId: request.turnId, toolCall: { id: `call-${++serial}` },
      signal, turn: { request, contextMessages: request.messages }, capabilityIds: [], invokeTool, recordWorkspaceChange: () => {} });
  };
  const signals = new RuntimeTurnSignals();
  const observer = new RuntimeTaskTools((context, promises, mode, signal, duration) => signals.wait(context.sessionId, context.turnId, promises, mode, signal, duration));
  observer.addSource(context => manager.taskHandles(context.sessionId)); observer.register(registry);
  const observeWith = async (name, input, overrides = {}, signal = parent.signal) => {
    const tool = registry.resolve(name);
    const output = await tool.execute({ input: tool.decodeInput(input), sessionId: overrides.sessionId ?? 'parent', turnId: 'turn', signal,
      turn: { request: { metadata: {}, ...overrides } } });
    return input.action === 'conversation' ? output : input.action === 'list' ? output.tasks[0] : output.tasks[0]?.result;
  };
  t.after(() => manager.close());
  const observe = (input, overrides, signal) => observeWith('tasks', input, overrides, signal);
  const waitFor = async (input, overrides, signal) => {
    await observeWith('wait', input, overrides, signal);
    const task_ids = input.task_ids;
    const summary = await observe({ action: 'inspect', task_ids }, overrides, signal);
    return summary?.result_node_ids?.length
      ? observe({ action: 'inspect', task_ids, node_ids: summary.result_node_ids }, overrides, signal) : summary;
  };
  return { root, manager, call, observe, waitFor, agents, parent, tasks, subagents, registry };
}
const flow = { id: 'fulfil', name: 'Fulfilment', max_parallel: 2, nodes: [
  { id: 'stock', agent_id: 'stock', prompt: 'Check inventory' },
  { id: 'shipping', agent_id: 'shipping', prompt: 'Check shipping' },
  { id: 'review', agent_id: 'review', prompt: 'Review evidence', depends_on: ['stock', 'shipping'] },
] };

test('a valid manual Team can include an ineligible event employee without granting it a subscription', async t => {
  const f = await setup(t, async () => assert.fail('grant checks cannot launch a node'));
  const parent = { sessionId: PERSONAL_ASSISTANT_SESSION, tools: f.registry.definitions(), metadata: {}, permissionMode: 'all_free' };
  await f.agents.put({ id: 'hooked', name: 'Hooked', system_prompt: 'Handle work.', hooks: ['local-hook'] }, 0);
  await f.agents.put({ id: 'worker', name: 'Worker', system_prompt: 'Handle work.',
    remote: { connection_id: 'worker-1', agent_id: 'instance' } }, 0);
  for (const [i, id] of ['builtin.cardbush', 'hooked', 'worker'].entries()) {
    const definition = { ...flow, nodes: flow.nodes.map(n => n.id === 'review' ? { ...n, agent_id: id } : n) };
    await f.call({ action: 'save', definition, expected_revision: i });
    const member = { target: 'team_member', team_id: flow.id, node_id: 'stock' };
    await assert.rejects(f.manager.bindEvent({ target: 'team', team_id: flow.id }, parent), { code: 'event_local_agent_required' });
    await assert.rejects(f.manager.bindEvent({ ...member, report_to: 'review' }, parent), { code: 'event_local_agent_required' });
    assert.equal((await f.manager.bindEvent(member, parent)).destination.node_id, 'stock');
  }
});

test('event admission, worker handoff and supervisor receipt are separate and tied to the approved revision', async t => {
  const seen = [], entered = gate(), finish = gate();
  const assigned = gate(), handoff = gate();
  const f = await setup(t, async request => {
    seen.push(request);
    if (request.metadata.registeredAgentId === 'stock') { assigned.resolve(); await handoff.promise; }
    if (request.metadata.registeredAgentId === 'review') { entered.resolve(); await finish.promise; }
    return outcome(request, 'Submitted by ' + request.metadata.registeredAgentId);
  });
  await f.call({ action: 'save', definition: flow, expected_revision: 0 });
  for (const mutating of [false, true]) {
    const name = mutating ? 'change_order' : 'read_order';
    f.registry.register({ definition: { name, description: name, inputSchema: { type: 'object' } }, eventRead: true,
      manifest: { effect_kind: mutating ? 'mutation' : 'read_only', operation: name, risk: 'low', owner: 'runtime', dispatch_scope: 'turn', mutating },
      decodeInput: input => input, execute: () => assert.fail() });
  }
  const parent = { sessionId: PERSONAL_ASSISTANT_SESSION, tools: f.registry.definitions(), model: 'test',
    messages: [{ role: 'user', content: 'PRIVATE CHAT' }], metadata: {}, permissionMode: 'all_free' };
  const member = { target: 'team_member', team_id: 'fulfil', node_id: 'stock', report_to: 'review' };
  const bind = target => f.manager.bindEvent(target, parent);
  await assert.rejects(bind({ ...member, report_to: 'shipping' }), /event_supervisor_unavailable/);
  await assert.rejects(bind({ ...member, allowed_tools: ['change_order'] }), /event_tool_not_allowed/);
  const oldGrant = await bind({ ...member, allowed_tools: ['read_order'] });
  parent.metadata.workspaceDir = f.root;
  assert.equal((await f.manager.verifyEventGrant(oldGrant)).grant.readWorkspaceDir, undefined);
  const grant = await bind({ ...member, allowed_tools: ['read_order'] });
  assert.ok(grant.readWorkspaceDir);
  assert.equal((await bind(member)).readWorkspaceDir, undefined);
  parent.metadata.workspaceDir = join(f.root, 'teams');
  const moved = await bind({ ...member, allowed_tools: ['read_order'] });
  assert.notEqual(moved.fingerprint, grant.fingerprint);
  await assert.rejects(f.manager.verifyEventGrant({ ...grant, readWorkspaceDir: moved.readWorkspaceDir }), /event_target_changed/);
  const event = { id: 'receipt-1', source: 'service', eventId: 'order-1', route: 'stock', text: 'data' };
  const send = item => f.manager.runEvent(parent, grant, item, f.parent.signal);
  const runs = [send(event), send(event)];
  const diagnostics = run_id => f.call({ action: 'diagnostics', run_id }, parent);
  try {
    await Promise.race([assigned.promise, runs[0].then(run => assert.fail(JSON.stringify(run.nodes)))]);
    const [run] = await f.manager.listRuns();
    for (const observation of [await diagnostics(run.id), await f.call({ action: 'list', section: 'runs' }, parent)]) {
      assert.deepEqual(observation, JSON.parse(JSON.stringify(observation)), 'Every intermediate receipt must be JSON data');
      const receipt = observation.event ?? observation.runs[0].event;
      assert.equal(receipt.supervisor_dispatched, false);
      assert.equal(receipt.supervisor_received, false);
      assert.ok(!Object.hasOwn(receipt, 'supervisor_task_id'));
    }
  } finally { handoff.resolve(); }
  try {
    await Promise.race([entered.promise, runs[0].then(run => assert.fail(JSON.stringify(run.nodes)))]);
    const [running] = await f.manager.listRuns();
    const { event: receipt } = await diagnostics(running.id);
    assert.ok(receipt.accepted && receipt.processed && receipt.supervisor_dispatched);
    assert.equal(receipt.supervisor_received, false);
  } finally { finish.resolve(); }
  const [first, second] = await Promise.all(runs);
  assert.equal(first.id, second.id);
  assert.equal(seen.length, 2);
  assert.ok(seen.every(request => request.metadata.workspaceDir === grant.readWorkspaceDir));
  assert.deepEqual(seen[0].tools.map(t => t.name).sort(), ['read_order', 'team_submit']);
  assert.ok((await diagnostics(first.id)).event.supervisor_received);
  assert.ok((await diagnostics(first.id)).event.supervisor_submitted);
  await assert.rejects(send({ ...event, text: 'changed' }), /thread_message_conflict/);
  await assert.rejects(f.call({ action: 'resume', run_id: first.id }, parent), /event_run_requires_authorization/);
  await f.call({ action: 'delete', team_id: flow.id, expected_revision: 1 });
  await assert.rejects(send({ ...event, id: 'receipt-2' }), /event_team_unavailable/);
  await f.call({ action: 'save', definition: flow, expected_revision: 0 });
  await assert.rejects(send({ ...event, id: 'receipt-3' }), /event_target_changed/);
  assert.equal(seen.length, 2);
});

test('a member grant survives changes to siblings, but not its own job or a change to the full graph', async t => {
  const shipping = { ...flow.nodes[1], prompt: 'New shipping duties' };
  let changed = false;
  const f = await setup(t, async request => {
    if (!changed) {
      changed = true;
      await f.call({ action: 'save', definition: { ...flow, nodes: [flow.nodes[0], shipping, flow.nodes[2]] }, expected_revision: 1 });
    }
    return outcome(request, 'submitted');
  });
  await f.call({ action: 'save', definition: flow, expected_revision: 0 });
  const parent = { sessionId: PERSONAL_ASSISTANT_SESSION, tools: f.registry.definitions(), model: 'test',
    messages: [], metadata: {}, permissionMode: 'all_free' };
  const route = { target: 'team_member', team_id: flow.id, node_id: 'stock', report_to: 'review' };
  const grant = await f.manager.bindEvent(route, parent);
  const all = await f.manager.bindEvent({ target: 'team', team_id: flow.id }, parent);
  const send = (grant, id) => f.manager.runEvent(parent, grant, {
    id, source: 'shop', eventId: id, route: 'stock', text: 'Order',
  }, f.parent.signal);
  assert.equal((await send(grant, 'before')).status, 'completed');
  assert.equal((await send(grant, 'after')).status, 'completed');
  await assert.rejects(send(all, 'whole'), /event_target_changed/);
  await f.call({ action: 'save', definition: { ...flow, nodes: [{ ...flow.nodes[0], prompt: 'changed' }, shipping, flow.nodes[2]] },
    expected_revision: 2 });
  await assert.rejects(send(grant, 'changed'), /event_target_changed/);
});

test('editing the Team while an order is processing fences the next supervisor assignment', async t => {
  const started = [];
  const f = await setup(t, async request => {
    started.push(request.metadata.registeredAgentId);
    await f.call({ action: 'save', definition: { ...flow, name: 'Updated workflow' }, expected_revision: 1 });
    return outcome(request, 'Employee result');
  });
  await f.call({ action: 'save', definition: flow, expected_revision: 0 });
  const parent = { sessionId: PERSONAL_ASSISTANT_SESSION, tools: f.registry.definitions(), model: 'test',
    messages: [], metadata: {}, permissionMode: 'all_free' };
  const grant = await f.manager.bindEvent({ target: 'team_member', team_id: 'fulfil', node_id: 'stock', report_to: 'review' }, parent);
  const run = await f.manager.runEvent(parent, grant, {
    id: 'receipt', source: 'service', eventId: 'one', route: 'stock', text: 'Order',
  }, f.parent.signal);
  assert.deepEqual(started, ['stock']);
  assert.equal(run.error, 'event_target_changed');
  assert.equal(run.nodes[0].delivery.status, 'submitted');
  assert.equal(run.nodes[1].taskId, undefined);
});

test('mixed Teams use clean plugin children and pin identity without copying plugin secrets into the run', async t => {
  const plugin = { id: 'qa:review', pluginId: 'qa', root: 'PRIVATE_ROOT', name: 'review', description: 'Check shipping',
    prompt: 'PRIVATE_PLUGIN_ROLE', tools: [], maxTurns: 3 };
  let roles = [plugin], change = false;
  const seen = [];
  const f = await setup(t, async request => {
    seen.push(request);
    if (change) roles = [{ ...plugin, prompt: 'REPLACEMENT' }];
    return outcome(request, 'Confirmed');
  }, { loadPluginAgents: async () => roles });
  const definition = { id: 'mixed', name: 'Mixed', nodes: [
    { id: 'first', agent_id: 'review', prompt: 'Prepare' },
    { id: 'second', agent_id: 'plugin:qa:review', prompt: 'Check', depends_on: ['first'] },
  ] };
  await f.call({ action: 'save', definition, expected_revision: 0 });
  const run = async () => {
    const task = await f.call({ action: 'run', team_id: 'mixed', input: 'work' });
    return f.waitFor({ task_ids: [task.run_id] });
  };
  assert.equal((await run()).status, 'completed');
  assert.equal(seen.length, 2);
  assert.equal(seen[0].metadata.registeredAgentId, 'review');
  assert.equal(seen[1].metadata.registeredAgent, undefined);
  assert.equal(seen[1].metadata.pluginAgentId, plugin.id);
  assert.equal(seen[1].metadata.pluginAgentMaxTurns, 3);
  assert.equal(seen[1].metadata.subagentMode, 'clean');
  assert.deepEqual(seen[1].tools.map(item => item.name), ['team_submit']);
  assert.match(JSON.stringify(seen[1].prefixMessages), /PRIVATE_PLUGIN_ROLE/);
  assert.doesNotMatch(JSON.stringify(seen[1].prefixMessages), /PRIVATE PARENT/);
  assert.doesNotMatch(JSON.stringify(await f.manager.listRuns('parent')), /PRIVATE_ROOT|PRIVATE_PLUGIN_ROLE/);
  change = true;
  assert.equal((await run()).status, 'failed');
  assert.equal(seen.length, 3, 'a replacement role cannot inherit a pinned node');
  roles = [];
  await assert.rejects(run(), /enabled registered Agent/);
  assert.equal(seen.length, 3, 'disabled role never falls back to local review');
});

test('workflow references belong only to live definitions, never to runs, stored data or deletes', async t => {
  const f = await setup(t, async () => assert.fail('a reference cannot initiate work'));
  const saved = await f.call({ action: 'save', definition: flow, expected_revision: 0 });
  assert.equal(saved.reference, '[@Fulfilment](cardbush-reference://team?id=fulfil&title=Fulfilment)');
  assert.equal((await f.call({ action: 'get', team_id: flow.id })).reference, saved.reference);
  assert.equal((await f.call({ action: 'list', query: 'fulfil' })).teams[0].reference, saved.reference);
  assert.deepEqual((await f.call({ action: 'list', section: 'runs' })).runs, []);
  assert.equal((await f.manager.definitions.get(flow.id)).reference, undefined);
  assert.deepEqual(await f.call({ action: 'delete', team_id: flow.id, expected_revision: 1 }), { deleted: true });
  await assert.rejects(f.call({ action: 'get', team_id: flow.id }), /unavailable/);
  assert.equal((await f.call({ action: 'list' })).teams.length, 0);
});

test('Assistant Team nodes keep the verified request binding and reject foreign background reruns', async t => {
  const f = await setup(t, async request => outcome(request, 'Task result'));
  await f.call({ action: 'save', definition: flow, expected_revision: 0 });
  const sessionId = PERSONAL_ASSISTANT_SESSION;
  const context = { sessionId, metadata: { assistantEventEvidence: [{ id: 'a' }, { id: 'b' }] } };
  const run = { action: 'run', team_id: flow.id, input: 'Task B' };
  await assert.rejects(f.call({ ...run, origin_message_ids: ['other'] }, context), { code: 'assistant_origin_invalid' });
  assert.equal((await f.manager.listRuns(sessionId)).length, 0);
  const started = await f.call({ ...run, origin_message_ids: ['b'] }, context);
  const result = await f.waitFor({ task_ids: [started.run_id] }, { sessionId });
  assert.equal(result.status, 'completed');
  assert.deepEqual(f.tasks.list(sessionId).map(task => task.originMessageIds), [['b'], ['b'], ['b']]);
  await assert.rejects(f.call({ action: 'rerun', run_id: started.run_id, node_ids: ['stock'] },
    { sessionId, metadata: { assistantReportId: 'report-a', assistantEventEvidence: [{ id: 'a' }] } }),
  { code: 'assistant_origin_mismatch' });
  for (const recovery_mode of ['rebase', 'restart']) {
    await assert.rejects(f.call({ action: 'resume', run_id: started.run_id, recovery_mode, input: 'another job' },
      { sessionId, metadata: { assistantReportId: 'report-a', assistantEventEvidence: [{ id: 'a' }] } }),
    { code: 'assistant_origin_mismatch' });
  }
  assert.deepEqual((await f.manager.listRuns(sessionId))[0].originMessageIds, ['b']);
  assert.equal(f.tasks.list(sessionId).length, 3);
});

for (const remote of [false, true]) test(`${remote ? 'remote' : 'local'} Team nodes persist task identities and expose owned, paged conversations`, async t => {
  const sessions = new Map(), answer = 'Verified report result '.repeat(2500), calls = [];
  const record = (sessionId, turnId, prompt) => {
    const entry = (messageId, message) => ({ messageId, turnId, turnSequence: 1, messageIndex: 0, createdAt: '2026-10-30T00:00:00Z', message });
    sessions.set(sessionId, { sessionId, finalMessageIds: ['answer'], supersededMessageIds: [], messages: [
      entry('private', { role: 'system', content: 'PRIVATE ROLE' }),
      entry('input', { role: 'user', content: prompt }),
      entry('loop', { role: 'assistant', content: 'PRIVATE LOOP' }),
      entry('answer', { role: 'assistant', content: answer }),
    ] });
  };
  const f = await setup(t, async request => {
    assert.equal(request.metadata.permissionRouting, 'parent', 'Team nodes retain the user-selected model approval route');
    assert.ok(request.inputMessages.find(entry => entry.message.name === 'delivery_guidance').message.content.includes(REPORT_DELIVERY_INSTRUCTIONS));
    record(request.sessionId, request.turnId, 'Assigned task'); return outcome(request, answer);
  }, remote ? { remoteAgents: {
    list: async () => [{ id: 'remote', name: 'Remote', agentId: 'worker' }],
    run: async input => {
      calls.push(input);
      assert.equal(input.permissionRouting, 'parent', 'remote Team dispatch carries the same approval route');
      assert.ok(input.prompt.startsWith(REPORT_DELIVERY_INSTRUCTIONS + '\n\n'), 'remote workers receive the same delivery rule even before their host is upgraded');
      const run = (await f.manager.listRuns('parent'))[0], node = run.nodes[0];
      assert.equal(node.taskId, input.taskId, 'identity is durable before remote execution');
      assert.equal(node.sessionId, input.sessionId);
      record(input.sessionId, input.turnId, input.prompt);
      return { status: 'completed', finalResponse: answer, errorMessage: '', usage: {}, submission: submitted(answer) };
    },
    read: async input => { assert.equal(input.parentSessionId, 'parent'); return sessions.get(input.sessionId); },
  } } : { readChildConversation: id => sessions.get(id) });
  if (remote) await f.agents.put({ id: 'stock', name: 'stock', system_prompt: 'stock role', remote: { connection_id: 'remote', agent_id: 'worker' } }, 1);
  await f.call({ action: 'save', definition: { ...flow, nodes: [flow.nodes[0]] }, expected_revision: 0 });
  const started = await f.call({ action: 'run', team_id: flow.id, input: 'Prepare report' }, { metadata: { subagentPermissionRouting: 'parent' } });
  const finished = await f.waitFor({ task_ids: [started.run_id] });
  assert.equal(finished.status, 'completed');
  const task = f.tasks.list('parent')[0];
  assert.equal(finished.nodes[0].taskId, task.taskId);
  let cursor, collected = '', pages = 0;
  do {
    const result = await f.observe({ action: 'conversation', task_ids: [started.run_id], node_ids: ['stock'], ...(cursor ? { cursor } : {}) });
    assert.equal(result.node_id, 'stock'); assert.equal(result.conversation.taskId, task.taskId);
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE ROLE|PRIVATE LOOP/);
    collected += result.conversation.messages.filter(message => message.role === 'assistant').map(message => message.content).join('');
    cursor = result.conversation.nextCursor; pages++;
  } while (cursor);
  assert.equal(collected, answer); assert.ok(pages > 1);
  for (const node_ids of [undefined, ['stock', 'shipping'], ['missing']]) {
    await assert.rejects(f.observe({ action: 'conversation', task_ids: [started.run_id], ...(node_ids ? { node_ids } : {}) }), /node/i);
  }
  const handle = (await f.manager.taskHandles('parent'))[0];
  await assert.rejects(handle.readConversation({ sessionId: 'other', turn: { request: { metadata: {} } } }, undefined, ['stock']), /unavailable/);
  await assert.rejects(handle.readConversation({ sessionId: 'parent', turn: { request: { metadata: { agentRole: 'child' } } } }, undefined, ['stock']), /child|parent/i);
  assert.equal(calls.length, remote ? 1 : 0, 'reading never dispatches replacement work');
});

test('remote Team resume retains the failed node session and replaces its attempt handle', async t => {
  const calls = [];
  const f = await setup(t, async () => assert.fail('remote only'), { remoteAgents: {
    list: async () => [{ id: 'remote', name: 'Remote', agentId: 'worker' }],
    run: async input => { calls.push(input); return { status: calls.length === 1 ? 'failed' : 'completed', finalResponse: 'Report file verified', errorMessage: '', usage: {}, ...(calls.length > 1 ? { submission: submitted('Report file verified') } : {}) }; },
  } });
  await f.agents.put({ id: 'stock', name: 'stock', system_prompt: 'stock role', remote: { connection_id: 'remote', agent_id: 'worker' } }, 1);
  await f.call({ action: 'save', definition: { ...flow, nodes: [flow.nodes[0]] }, expected_revision: 0 });
  const started = await f.call({ action: 'run', team_id: flow.id, input: 'Prepare report' });
  assert.equal((await f.waitFor({ task_ids: [started.run_id] })).status, 'failed');
  await f.call({ action: 'resume', run_id: started.run_id });
  const final = await f.waitFor({ task_ids: [started.run_id] });
  assert.equal(final.status, 'completed');
  assert.equal(calls[1].sessionId, calls[0].sessionId);
  assert.notEqual(calls[1].taskId, calls[0].taskId);
  assert.equal(f.tasks.get('parent', calls[1].taskId).resumedFromTaskId, calls[0].taskId);
  assert.equal(final.nodes[0].taskId, calls[1].taskId);
});

test('legacy Team nodes recover missing handles from matching journal identities without replay', async t => {
  const f = await setup(t, async request => outcome(request, 'Saved report'));
  await f.call({ action: 'save', definition: { ...flow, nodes: flow.nodes.slice(0, 2) }, expected_revision: 0 });
  const started = await f.call({ action: 'run', team_id: flow.id, input: 'Prepare report' });
  await f.waitFor({ task_ids: [started.run_id] }); await f.manager.close();
  const directory = join(f.root, 'teams', 'runs'), file = join(directory, (await readdir(directory)).find(name => name.endsWith('.json')));
  const record = JSON.parse(await readFile(file, 'utf8'));
  for (const node of record.definition.nodes) delete node.taskId;
  record.definition.nodes[1].sessionId = 'unmatched-session';
  await writeFile(file, JSON.stringify(record));
  const resolveNodeTaskId = (run, node) => {
    const matches = f.tasks.list(run.parentSessionId).filter(task => task.origin === 'team'
      && task.teamId === run.teamId && task.teamMemberId === node.id && task.childSessionId === node.sessionId);
    return matches.length === 1 ? matches[0].taskId : undefined;
  };
  const restored = new TeamWorkflowManager(f.agents, async () => assert.fail('reading never replays work'), {
    directory: join(f.root, 'teams'), resolveNodeTaskId,
  }); t.after(() => restored.close());
  const run = await restored.configure({ action: 'status', run_id: started.run_id });
  assert.equal(run.nodes[0].taskId, f.tasks.list('parent').find(task => task.teamMemberId === 'stock').taskId);
  assert.equal(run.nodes[1].taskId, undefined, 'a missing or ambiguous journal is never guessed');
  assert.equal(run.nodes[0].output, 'Saved report');
  assert.equal(JSON.parse(await readFile(file, 'utf8')).definition.nodes[0].taskId, run.nodes[0].taskId);
  assert.deepEqual(await restored.taskHandles('foreign-parent'), []);
});

test('Team validates dependencies before execution', () => {
  assert.throws(() => teamWorkflowSchema.parse({ ...flow, nodes: [{ id: 'a', agent_id: 'stock', prompt: 'a', depends_on: ['missing'] }] }), /acyclic/);
  assert.throws(() => teamWorkflowSchema.parse({ ...flow, nodes: [{ id: 'a', agent_id: 'stock', prompt: 'a', depends_on: ['b'] }, { id: 'b', agent_id: 'stock', prompt: 'b', depends_on: ['a'] }] }), /acyclic/);
  assert.throws(() => teamWorkflowSchema.parse({ ...flow, nodes: [flow.nodes[0], flow.nodes[0]] }), /Duplicate/);
});

test('Team canvas runs give clean members persistent assignments and let them inspect through their own lifecycle', async t => {
  const requests = [];
  const f = await setup(t, async request => { requests.push(request); return outcome(request, 'Actual result'); });
  const canvas = developmentDesktop(f.root), path = join(f.root, 'space.canvas.json');
  canvas.items[0].assignment = { teamId: flow.id, nodeId: 'stock' };
  canvas.items[1].assignment = { teamId: flow.id, nodeId: 'shipping' };
  let reads = 0;
  const inspect = async (name, input) => { assert.equal(name, 'design'); assert.deepEqual(input, { action: 'inspect', path }); reads++; return { path, revision: String(reads), document: canvas }; };
  await f.call({ action: 'save', definition: flow, expected_revision: 0 });
  const started = await f.call({ action: 'run', team_id: flow.id, input: 'Update the desk', canvas_path: path }, {}, undefined, inspect);
  const finished = await f.waitFor({ task_ids: [started.run_id] });
  assert.equal(finished.status, 'completed'); assert.equal(reads, 1, 'background members must not reuse the finished parent tool invocation');
  const expectedCanvas = { path, assignments: { stock: ['changes'], shipping: ['release'], review: [] } };
  assert.deepEqual(finished.canvas, expectedCanvas);
  assert.equal(requests.length, 3);
  for (const request of requests) {
    const text = JSON.stringify(request), nodeId = request.metadata.teamMemberId;
    assert.doesNotMatch(text, /PRIVATE PARENT/); assert.match(text, /Canvas workspace/); assert.match(text, /parent for integration/); assert.match(text, /own design\(action=inspect\)/);
    const expected = nodeId === 'stock' ? ['changes'] : nodeId === 'shipping' ? ['release'] : [];
    assert.ok(text.includes(JSON.stringify(expected).replaceAll('"', '\\"')), `${nodeId} receives its region IDs`);
  }
  const reopened = new TeamWorkflowManager(f.agents, f.subagents.dispatch, { directory: join(f.root, 'teams') }); t.after(() => reopened.close());
  assert.deepEqual((await reopened.configure({ action: 'status', run_id: started.run_id })).canvas, expectedCanvas);
});

test('bush-it presentation survives execution-only edits and persistence without becoming task instructions', async t => {
  const requests = [];
  const f = await setup(t, async request => { requests.push(request); return outcome(request, 'Verified task result'); });
  const markdown = '# 协作文档\n\n## 为什么\n\nPRESENTATION_ONLY_REASON\n\n普通文档与执行配置相互独立。';
  await f.call({ action: 'save', definition: { ...flow, presentation: { markdown } }, expected_revision: 0 });
  assert.equal((await f.manager.configure({ action: 'get', team_id: flow.id })).definition.presentation.markdown, markdown);
  await f.call({ action: 'save', definition: { ...flow, description: 'Updated summary' }, expected_revision: 1 });
  const saved = await f.manager.configure({ action: 'get', team_id: flow.id });
  assert.equal(saved.definition.presentation.markdown, markdown);
  const reopened = new TeamWorkflowManager(f.agents, f.subagents.dispatch, { directory: join(f.root, 'teams') });
  t.after(() => reopened.close());
  assert.equal((await reopened.configure({ action: 'get', team_id: flow.id })).definition.presentation.markdown, markdown);
  const run = await f.call({ action: 'run', team_id: flow.id, input: 'Check order 42' });
  const finished = await f.waitFor({ task_ids: [run.run_id] });
  assert.equal(finished.status, 'completed');
  assert.equal(requests.length, 3);
  assert.doesNotMatch(JSON.stringify(requests), /PRESENTATION_ONLY_REASON/, 'article prose is not an instruction or inherited context');
  await assert.rejects(f.call({ action: 'save', definition: { ...flow, presentation: { markdown: 'stale replacement' } }, expected_revision: 1 }), /Definition changed/);
  assert.equal((await f.manager.configure({ action: 'get', team_id: flow.id })).definition.presentation.markdown, markdown);
});

test('Team completion notices deliver final outputs and deduplicate only complete wait receipts from the same result version', () => {
  const run = { id: 'run', teamId: 'flow', status: 'completed', error: '', createdAt: '2026-10-09T00:00:00Z', updatedAt: '2026-10-09T00:00:01Z',
    workflow: { nodes: [{ id: 'final', depends_on: [] }] }, nodes: [{ id: 'final', taskId: 'attempt-1', status: 'completed', error: '', output: 'PRIVATE NODE OUTPUT' }] };
  const content = JSON.stringify(teamCompletionNotice(run));
  assert.equal(JSON.parse(content).nodes[0].output, 'PRIVATE NODE OUTPUT');
  const legacy = teamRunResult(run, ['final'], 'summary');
  assert.equal(legacy.nodes[0].delivery.status, 'legacy_unconfirmed');
  assert.equal(legacy.nodes[0].output, 'PRIVATE NODE OUTPUT');
  const call = { role: 'assistant', content: '', toolCalls: [{ id: 'wait', name: 'tasks', argumentsText: JSON.stringify({ action: 'inspect', task_ids: [run.id] }) }] };
  const receipt = { role: 'tool', toolCallId: 'wait', content: JSON.stringify({ tasks: [{ task_id: run.id, kind: 'team', result: teamRunResult(run, ['final']) }] }) };
  assert.equal(teamCompletionAlreadyRead(content, [call, receipt]), true);
  const forwarded = { ...call, toolCalls: [{ ...call.toolCalls[0], name: 'call_tool',
    argumentsText: JSON.stringify({ name: 'tasks', arguments: { action: 'inspect', task_ids: [run.id] } }) }] };
  assert.equal(teamCompletionAlreadyRead(content, [forwarded, receipt]), true, 'recalled calls consume the same native result without duplicate delivery');
  const unrelated = { ...forwarded, toolCalls: [{ ...forwarded.toolCalls[0],
    argumentsText: JSON.stringify({ name: 'other_tool', arguments: { action: 'wait', run_id: run.id } }) }] };
  assert.equal(teamCompletionAlreadyRead(content, [unrelated, receipt]), false);
  const restored = { ...run, nodes: [{ output: run.nodes[0].output, error: '', status: 'completed', id: 'final', taskId: 'attempt-1' }] };
  assert.equal(teamCompletionAlreadyRead(JSON.stringify(teamCompletionNotice(restored)), [call, receipt]), true, 'storage schema property order must not change the result version');
  assert.equal(teamCompletionAlreadyRead(content, [receipt]), false, 'arbitrary tool text does not acknowledge a Team result');
  const status = { ...call, toolCalls: [{ ...call.toolCalls[0], name: 'tasks', argumentsText: JSON.stringify({ action: 'list' }) }] };
  assert.equal(teamCompletionAlreadyRead(content, [status, receipt]), false, 'progress checks do not consume outputs');
  const retired = { ...call, toolCalls: [{ ...call.toolCalls[0], name: 'tasks', argumentsText: JSON.stringify({ action: 'wait', task_ids: [run.id] }) }] };
  assert.equal(teamCompletionAlreadyRead(content, [retired, receipt]), false, 'retired wait receipts are not interpreted');
  assert.equal(teamCompletionAlreadyRead(content, [call, { ...receipt, content: '{}' }]), false);
  assert.equal(teamCompletionAlreadyRead(content, [call, { ...receipt, content: JSON.stringify({ tasks: [{ task_id: run.id, kind: 'team', result: { ...teamRunResult(run, ['final']), output_node_ids: ['upstream'] } }] }) }]), false,
    'reading only intermediate evidence must not consume the final delivery');
  assert.equal(teamCompletionAlreadyRead('not JSON', [call, receipt]), false);
  const resumed = { ...run, nodes: [{ ...run.nodes[0], taskId: 'attempt-2' }] };
  assert.equal(teamCompletionAlreadyRead(JSON.stringify(teamCompletionNotice(resumed)), [call, receipt]), false);
});

test('Team stops active nodes, leaves downstream work pending and respects disabled delegation', async t => {
  const started = gate(), executed = [];
  const f = await setup(t, async (request, signal) => {
    executed.push(request.metadata.teamMemberId);
    if (executed.length === 2) started.resolve();
    await new Promise(done => { if (signal.aborted) done(); else signal.addEventListener('abort', done, { once: true }); });
    return { terminal: { kind: 'turn_terminal', payload: { status: 'stopped' } }, session: { turns: [] } };
  });
  await f.call({ action: 'save', definition: flow, expected_revision: 0 });
  const input = { action: 'run', team_id: 'fulfil', input: 'Order 42' };
  await assert.rejects(f.call(input, { tools: [] }), /subagent execution/);
  await assert.rejects(f.call(input, { metadata: { toolExecutionPolicy: 'none' } }), /subagent execution/);
  await assert.rejects(f.call(input, { metadata: { disabledTools: ['subagent'] } }), /subagent execution/);
  assert.equal(executed.length, 0);
  const run = await f.call(input); await started.promise;
  assert.equal(f.manager.hasActiveRuns('parent'), true);
  const stopped = await f.observe({ action: 'stop', task_ids: [run.run_id] });
  assert.equal(stopped.status, 'stopped');
  assert.equal(f.manager.hasActiveRuns(), false);
  assert.equal(stopped.nodes[2].status, 'pending');
  assert.deepEqual(executed.sort(), ['shipping', 'stock']);
});

test('only stopped runs of a retired Team move to history, preserving revisions, results and child identities', async t => {
  const started = gate();
  const f = await setup(t, async (request, signal) => {
    if (request.metadata.teamMemberId === 'stock') return outcome(request, 'Retain the inventory report.');
    started.resolve();
    if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    return { terminal: { kind: 'turn_terminal', payload: { status: 'stopped' } }, session: { turns: [] } };
  });
  const definition = { ...flow, max_parallel: 1 };
  const save = expected_revision => f.call({ action: 'save', definition, expected_revision });
  const remove = expected_revision => f.call({ action: 'delete', team_id: flow.id, expected_revision });
  const start = () => f.call({ action: 'run', team_id: flow.id, input: 'Order 42' });
  const views = async (manager = f.manager) => teamRunOverviewSchema.array().parse(
    await manager.configure({ action: 'run_overviews', session_id: 'parent' }));
  await save(0);
  const first = await start();
  await started.promise;
  await f.observe({ action: 'stop', task_ids: [first.run_id] });
  const before = await f.manager.configure({ action: 'status', run_id: first.run_id });
  assert.equal(before.status, 'stopped');
  assert.equal(before.nodes[0].output, 'Retain the inventory report.');
  assert.ok(before.nodes[0].sessionId && before.nodes[0].taskId);
  assert.equal(before.nodes[2].status, 'pending');
  await save(1);
  assert.equal((await views())[0].definitionDeleted, undefined, 'editing a definition does not retire earlier runs');
  const second = await start();
  await remove(2);
  const mixed = await views();
  const live = mixed.find(r => r.id === second.run_id);
  assert.equal(live.status, 'running');
  assert.equal(live.definitionDeleted, undefined);
  assert.equal(mixed.find(r => r.id === first.run_id).definitionDeleted, true);
  assert.deepEqual(await f.manager.configure({ action: 'run_overviews', session_id: 'other' }), []);
  assert.deepEqual((await f.call({ action: 'list' })).teams, []);
  await f.observe({ action: 'stop', task_ids: [second.run_id] });
  const stopped = await views();
  assert.equal(stopped.length, 2);
  assert.ok(stopped.every(r => r.status === 'stopped' && r.definitionDeleted));
  assert.equal(f.tasks.get('parent', before.nodes[0].taskId).childSessionId, before.nodes[0].sessionId);
  assert.equal((await save(0)).revision, 3);
  const restored = new TeamWorkflowManager(f.agents, async () => assert.fail('history reads cannot dispatch'),
    { directory: join(f.root, 'teams') });
  t.after(() => restored.close());
  assert.deepEqual(await views(restored), stopped, 'reusing an ID after deletion must not revive old runs');
  assert.deepEqual(await restored.configure({ action: 'status', run_id: first.run_id }), before);
});

test('legacy deleted IDs recover the highest saved revision without changing history or hiding unsettled nodes', async t => {
  const f = await setup(t, async request => outcome(request, 'Saved result'));
  await f.call({ action: 'save', definition: flow, expected_revision: 0 });
  const { run_id } = await f.call({ action: 'run', team_id: flow.id, input: 'Order' });
  await f.waitFor({ task_ids: [run_id] });
  await f.manager.close();
  const directory = join(f.root, 'teams'), runs = join(directory, 'runs');
  const file = join(runs, (await readdir(runs)).find(name => name.endsWith('.json')));
  const snapshot = JSON.parse(await readFile(file, 'utf8'));
  snapshot.definition.status = 'stopped';
  snapshot.definition.teamRevision = 7;
  await f.manager.definitions.discard(flow.id); // Simulate a pre-retention deletion.
  const restored = new TeamWorkflowManager(f.agents, async () => assert.fail('must not dispatch'), { directory });
  t.after(() => restored.close());
  const overview = async () => (await restored.configure({ action: 'run_overviews', session_id: 'parent' }))[0];
  for (const status of ['unavailable', 'running', 'stopped']) {
    snapshot.definition.nodes[0].status = status;
    await writeFile(file, JSON.stringify(snapshot));
    assert.equal((await overview()).definitionDeleted, status === 'stopped' ? true : undefined);
  }
  const create = definition => restored.configure({ action: 'save', definition, expected_revision: 0 });
  assert.equal((await create({ ...flow, id: 'unrelated' })).revision, 1);
  assert.equal((await create(flow)).revision, 8);
  assert.equal((await overview()).definitionDeleted, true);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), snapshot);
  const reads = restored.definitions.get.bind(restored.definitions);
  restored.definitions.get = async () => { throw Error('transient definition read error'); };
  assert.equal((await overview()).definitionDeleted, undefined, 'a read failure cannot prove deletion');
  restored.definitions.get = reads;
  assert.equal((await overview()).definitionDeleted, true, 'the next refresh checks again');
});

test('Team runs ready nodes concurrently, propagates only dependencies and survives parent cancellation', async t => {
  const started = gate(), release = gate(), seen = [];
  const f = await setup(t, async (request, signal) => {
    seen.push(request);
    assert.equal(signal.aborted, false);
    if (seen.length === 2) started.resolve();
    if (request.metadata.teamMemberId !== 'review') await release.promise;
    assert.equal(signal.aborted, false);
    return outcome(request, `Evidence ${request.metadata.teamMemberId}`);
  });
  await f.call({ action: 'save', definition: flow, expected_revision: 0 });
  const run = await f.call({ action: 'run', team_id: 'fulfil', input: 'Order 42' });
  await started.promise;
  assert.equal(seen.length, 2);
  f.parent.abort(); release.resolve();
  // Waiting from another live request does not revive the old parent signal.
  const finished = await new Promise((resolve, reject) => {
    const check = async () => { try { const state = await f.manager.configure({ action: 'status', run_id: run.run_id }); if (state.status === 'running') setTimeout(check, 5); else resolve(state); } catch (error) { reject(error); } }; void check();
  });
  assert.equal(finished.status, 'completed', JSON.stringify(finished)); assert.equal(seen.length, 3);
  assert.doesNotMatch(JSON.stringify(seen), /PRIVATE PARENT/);
  const finalInput = seen[2].inputMessages.at(-1).message.content;
  assert.match(finalInput, /Evidence stock/); assert.match(finalInput, /Evidence shipping/);
  assert.ok(f.tasks.list('parent').every(task => task.origin === 'team'));
});

test('explicit resume retains completed nodes and resumes the failed employee conversation', async t => {
  const calls = new Map();
  const f = await setup(t, async request => {
    const id = request.metadata.teamMemberId, count = (calls.get(id) ?? 0) + 1;
    calls.set(id, count);
    return outcome(request, `${id} result`, id === 'review' && count === 1);
  });
  await f.call({ action: 'save', definition: flow, expected_revision: 0 });
  const run = await f.call({ action: 'run', team_id: 'fulfil', input: 'Order 42' });
  const failed = await f.waitFor({ task_ids: [run.run_id] });
  assert.equal(failed.agents, undefined, 'status receipts do not duplicate employee system prompts');
  assert.deepEqual((await f.observe({ action: 'inspect', task_ids: [run.run_id] })).nodes[2], failed.nodes[2]);
  assert.equal(failed.status, 'failed'); const session = failed.nodes[2].sessionId;
  await f.call({ action: 'resume', run_id: run.run_id });
  const finished = await f.waitFor({ task_ids: [run.run_id] });
  assert.equal(finished.status, 'completed', JSON.stringify(finished));
  assert.equal(finished.nodes[2].sessionId, session);
  assert.notEqual(finished.result_version, failed.result_version, 'resumed results must not be deduplicated against the failed attempt');
  assert.deepEqual([...calls], [['stock', 1], ['shipping', 1], ['review', 2]]);
});

test('Team wait returns final outputs by default, selected evidence on demand, and full data to the UI', async t => {
  const f = await setup(t, async request => outcome(request, `Evidence ${request.metadata.teamMemberId}`));
  await f.call({ action: 'save', definition: flow, expected_revision: 0 });
  const run = await f.call({ action: 'run', team_id: flow.id, input: 'Order 42' });
  const final = await f.waitFor({ task_ids: [run.run_id] });
  assert.deepEqual(final.result_node_ids, ['review']);
  assert.deepEqual(final.output_node_ids, ['review']);
  assert.deepEqual(final.nodes.map(node => node.output), [undefined, undefined, 'Evidence review']);
  assert.ok(final.nodes.every(node => node.has_output));
  assert.equal(final.content_verified_by_host, false);
  assert.equal(final.delivery_authority, 'node_agent');
  assert.equal(final.guidance, undefined);
  const evidence = await f.observe({ action: 'inspect', task_ids: [run.run_id], node_ids: ['stock', 'shipping'] });
  assert.deepEqual(evidence.nodes.map(node => node.output), ['Evidence stock', 'Evidence shipping', undefined]);
  assert.equal(evidence.result_version, final.result_version);
  const native = await f.manager.configure({ action: 'status', run_id: run.run_id });
  assert.deepEqual(native.nodes.map(node => node.output), ['Evidence stock', 'Evidence shipping', 'Evidence review']);
  assert.deepEqual(teamCompletionNotice(native).nodes.map(node => node.output), [undefined, undefined, 'Evidence review']);
  for (const node_ids of [[], ['stock', 'stock'], 'stock', [null], ['unknown']]) {
    await assert.rejects(f.observe({ action: 'inspect', task_ids: [run.run_id], node_ids }), /node/i);
  }
  assert.ok((await f.observe({ action: 'inspect', task_ids: [run.run_id], node_ids: ['stock'] })).nodes.find(node => node.id === 'stock').output);
});

test('ordinary Team inspection carries the submitted handoff and preserves exact details on request', async t => {
  const checks = ['passed', 'failed', 'not_checked', 'passed'].map((result, index) =>
    ({ criterion: 'condition-' + index, result, evidence: 'private evidence '.repeat(100) }));
  const declaration = { status: 'submitted', summary: 'Released with a waiver', artifacts: ['delivery/report.md'], checks };
  const reply = 'Detailed handoff '.repeat(200);
  const f = await setup(t, async request => outcome(request, reply, false, declaration));
  await f.call({ action: 'save', definition: flow, expected_revision: 0 });
  const run = await f.call({ action: 'run', team_id: flow.id, input: 'Order 42' });
  const task_ids = [run.run_id], input = { action: 'inspect', task_ids };
  const full = await f.waitFor({ task_ids });
  const summary = await f.observe(input);
  assert.equal(summary.detail, 'summary');
  assert.equal(summary.result_version, full.result_version);
  assert.deepEqual(summary.result_node_ids, ['review']);
  assert.equal(summary.content_verified_by_host, false);
  assert.deepEqual(summary.nodes[2].delivery, { status: 'submitted',
    submission: { status: 'submitted', summary: declaration.summary, artifacts: declaration.artifacts },
    check_counts: { passed: 2, failed: 1, not_checked: 1 } });
  assert.ok(summary.nodes.every(node => node.has_output && node.taskId && !('output' in node)));
  assert.deepEqual(summary.nodes[0].delivery, { status: 'submitted' });
  assert.doesNotMatch(JSON.stringify(summary), /Detailed handoff|private evidence|diagnostics|sessionId|attemptId/);
  assert.ok(JSON.stringify(summary).length < JSON.stringify(full).length / 4);
  const after = { [run.run_id]: full.updatedAt + ':' + full.status };
  assert.equal(await f.observe({ ...input, after }), undefined);
  const details = await f.observe({ ...input, node_ids: ['review'], after });
  assert.deepEqual(details, full);
  assert.equal(details.nodes[2].output, reply);
  assert.deepEqual(details.nodes[2].delivery.submission, declaration);
  assert.ok(details.nodes[2].diagnostics);
  assert.deepEqual(await f.observe(input), summary);
  const stored = await f.manager.configure({ action: 'status', run_id: run.run_id });
  const recall = run => teamRunResult(run, ['review'], 'summary');
  const modified = structuredClone(stored);
  modified.nodes[2].delivery.submission.checks[0].evidence = 'Updated evidence';
  assert.deepEqual(recall(modified).nodes, summary.nodes);
  const newVersion = recall(modified).result_version;
  assert.notEqual(newVersion, summary.result_version);
  modified.nodes[2].output = 'Revised final reply';
  assert.notEqual(recall(modified).result_version, newVersion);
  assert.deepEqual(recall(stored), summary);
  await assert.rejects(f.observe({ ...input, node_ids: ['unknown'] }), /Unknown Team node/);
  await assert.rejects(f.observe({ ...input, node_ids: ['review'] }, { sessionId: 'other' }), /not available/);
});

test('only committed complete summary rows acknowledge their own Team versions in a batch', async t => {
  const delivery = new TaskResultDelivery();
  const f = await setup(t, async request => outcome(request, 'Returned text'), { resultDelivery: delivery });
  await f.call({ action: 'save', definition: { ...flow, nodes: flow.nodes.slice(0, 2) }, expected_revision: 0 });
  const ids = [];
  for (const input of ['Order 42', 'Order 43']) {
    const run = await f.call({ action: 'run', team_id: flow.id, input });
    await f.waitFor({ task_ids: [run.run_id] });
    ids.push(run.run_id);
  }
  const tool = f.registry.resolve('tasks');
  const read = (task_ids, node_ids) => tool.execute({ sessionId: 'parent', turnId: 'check',
    input: tool.decodeInput({ action: 'inspect', task_ids, node_ids }) });
  await assert.rejects(read(ids, ['stock']), /one explicit Team/);
  const part = await read([ids[0]], ['stock']);
  assert.equal(resultDelivery(part), undefined);
  const batch = await read(ids);
  const refs = batch.tasks.map(task => ({ sessionId: 'parent', taskId: task.task_id, attempt: task.result.result_version }));
  assert.ok(batch.tasks.every(task => task.result.nodes.every(node => node.delivery.submission.summary === 'Returned text')));
  const receipt = resultDelivery(batch);
  assert.deepEqual(receipt.references('{}'), []);
  const altered = structuredClone(batch);
  delete altered.tasks[1].result.nodes[0].delivery.submission;
  assert.deepEqual(receipt.references(JSON.stringify(altered)), [refs[0]]);
  assert.equal(delivery.isDelivered(refs[0]), false);
  await receipt.commit(JSON.stringify(altered));
  assert.equal(delivery.isDelivered(refs[0]), true);
  assert.equal(delivery.isDelivered(refs[1]), false);
  const retry = await read(ids);
  assert.deepEqual(resultDelivery(retry).references(JSON.stringify(retry)), [refs[1]]);
  resultDelivery(retry).release();
  assert.equal(delivery.isDelivered(refs[1]), false);
});

test('Team wait includes every final branch without truncating their outputs', async t => {
  const answer = 'COMPLETE EVIDENCE '.repeat(1500);
  const f = await setup(t, async request => outcome(request, answer + request.metadata.teamMemberId));
  await f.call({ action: 'save', definition: { ...flow, nodes: flow.nodes.slice(0, 2) }, expected_revision: 0 });
  const run = await f.call({ action: 'run', team_id: flow.id, input: 'Order 42' });
  const final = await f.waitFor({ task_ids: [run.run_id] });
  assert.deepEqual(final.result_node_ids, ['stock', 'shipping']);
  assert.deepEqual(final.nodes.map(node => node.output), [answer + 'stock', answer + 'shipping']);
});

test('cancelling a wait leaves Team running and its results readable by a later waiter', async t => {
  const started = gate(), release = gate();
  t.after(() => release.resolve());
  const f = await setup(t, async request => { started.resolve(); await release.promise; return outcome(request, 'Finished after cancelled wait'); });
  await f.call({ action: 'save', definition: { ...flow, nodes: [flow.nodes[0]] }, expected_revision: 0 });
  const run = await f.call({ action: 'run', team_id: flow.id, input: 'Order 42' });
  await started.promise;
  const waiting = f.waitFor({ task_ids: [run.run_id] });
  f.parent.abort();
  await assert.rejects(waiting, { name: 'AbortError' });
  assert.equal(f.manager.hasActiveRuns(), true);
  release.resolve();
  const final = await f.waitFor({ task_ids: [run.run_id] }, {}, new AbortController().signal);
  assert.equal(final.status, 'completed');
  assert.equal(final.nodes[0].output, 'Finished after cancelled wait');
});

test('persisted orphaned Team executions become interrupted, without replaying completed nodes', async t => {
  const f = await setup(t, async request => outcome(request, 'Done'));
  await f.call({ action: 'save', definition: flow, expected_revision: 0 });
  const run = await f.call({ action: 'run', team_id: 'fulfil', input: 'Order 42' });
  await f.waitFor({ task_ids: [run.run_id] }); await f.manager.close();
  const directory = join(f.root, 'teams', 'runs'), file = (await readdir(directory)).find(name => name.endsWith('.json'));
  const record = JSON.parse(await readFile(join(directory, file), 'utf8'));
  record.definition.status = 'running'; record.definition.nodes[2].status = 'running';
  await writeFile(join(directory, file), JSON.stringify(record));
  let executed = false;
  const restarted = new TeamWorkflowManager(f.agents, async () => { executed = true; throw Error('must not auto replay'); }, { directory: join(f.root, 'teams') });
  const state = await restarted.configure({ action: 'status', run_id: run.run_id });
  assert.equal(state.status, 'interrupted'); assert.equal(state.nodes[0].status, 'completed'); assert.equal(state.nodes[2].status, 'stopped');
  assert.equal(executed, false); await restarted.close();
});

test('Team discovery and progress omit instructions and outputs; explicit reads and the UI keep them', async t => {
  const answer = 'VERIFIED FULL NODE RESULT '.repeat(500).trim();
  const f = await setup(t, async request => outcome(request, answer));
  const definition = { ...flow, description: 'Fulfil warehouse orders', nodes: [{ ...flow.nodes[0], prompt: 'PRIVATE NODE INSTRUCTIONS '.repeat(500).trim() }] };
  const saved = await f.call({ action: 'save', definition, expected_revision: 0 });
  assert.equal(saved.revision, 1);
  assert.doesNotMatch(JSON.stringify(saved), /PRIVATE NODE INSTRUCTIONS/);
  const list = await f.call({ action: 'list' });
  assert.equal(list.total, 1);
  assert.equal(list.teams[0].node_count, 1);
  assert.equal(list.runs, undefined);
  assert.doesNotMatch(JSON.stringify(list), /PRIVATE NODE INSTRUCTIONS|system_prompt/);
  const get = await f.call({ action: 'get', team_id: definition.id });
  assert.equal(get.definition.nodes[0].prompt, definition.nodes[0].prompt);
  const run = await f.call({ action: 'run', team_id: definition.id, input: 'PRIVATE TASK INPUT' });
  const full = await f.waitFor({ task_ids: [run.run_id] });
  assert.equal(full.nodes[0].output, answer);
  assert.doesNotMatch(JSON.stringify(full), /PRIVATE NODE INSTRUCTIONS|PRIVATE TASK INPUT|system_prompt/);
  const status = await f.observe({ action: 'list', task_ids: [run.run_id] });
  assert.equal(status.status, 'completed');
  assert.equal(status.status, 'completed');
  assert.doesNotMatch(JSON.stringify(status), /VERIFIED FULL NODE RESULT|PRIVATE NODE INSTRUCTIONS|PRIVATE TASK INPUT|system_prompt/);
  const history = await f.call({ action: 'list', section: 'runs' });
  assert.equal(history.runs[0].run_id, run.run_id);
  assert.doesNotMatch(JSON.stringify(history), /VERIFIED FULL NODE RESULT|PRIVATE NODE INSTRUCTIONS/);
  const native = await f.manager.configure({ action: 'status', run_id: run.run_id });
  assert.equal(native.workflow.nodes[0].prompt, definition.nodes[0].prompt);
  assert.equal(native.nodes[0].output, answer);
  assert.ok(native.agents[0].definition.system_prompt, 'native UI still has the pinned configuration');
});

test('Team catalog pagination and search operate on capabilities, independently of run history', async t => {
  const f = await setup(t, async request => outcome(request, 'Done'));
  for (let i = 0; i < 31; i++) await f.call({ action: 'save', expected_revision: 0,
    definition: { ...flow, id: `flow-${i}`, description: 'Capability '.repeat(200) + `unique-needle-${i}` } });
  const ids = [];
  let offset = 0;
  do {
    const page = await f.call({ action: 'list', offset, limit: 50 });
    assert.equal(page.total, 31);
    assert.ok(JSON.stringify(page).length < 6500);
    ids.push(...page.teams.map(team => team.id));
    offset = page.next_offset;
  } while (offset !== null);
  assert.equal(ids.length, 31);
  assert.equal(new Set(ids).size, 31);
  const found = await f.call({ action: 'list', query: 'UNIQUE-NEEDLE-30' });
  assert.equal(found.total, 1);
  assert.equal(found.teams[0].id, 'flow-30');
});

test('ending a reply without submission pauses delivery without failing execution or releasing dependencies', async t => {
  const seen = [];
  const f = await setup(t, async request => { seen.push(request.metadata.teamMemberId); return outcome(request, 'I will start now.', false, null); });
  await f.call({ action: 'save', definition: { ...flow, nodes: [flow.nodes[0], { ...flow.nodes[2], depends_on: ['stock'] }] }, expected_revision: 0 });
  const start = await f.call({ action: 'run', team_id: flow.id, input: 'Do the work' });
  const result = await f.waitFor({ task_ids: [start.run_id] });
  assert.equal(result.status, 'paused'); assert.equal(result.delivery_status, 'unsubmitted');
  assert.equal(result.nodes[0].status, 'completed'); assert.equal(result.nodes[0].delivery.status, 'unsubmitted');
  assert.equal(result.nodes[1].status, 'pending'); assert.deepEqual(seen, ['stock']);
  assert.ok(result.result_node_ids.includes('stock'), 'unsubmitted responses remain inspectable');
  assert.equal((await f.observe({ action: 'inspect', task_ids: [start.run_id] })).nodes[0].output, 'I will start now.');
  const diagnostics = await f.call({ action: 'diagnostics', run_id: start.run_id });
  assert.equal(diagnostics.nodes[0].execution.toolCalls, 0); assert.equal(diagnostics.nodes[0].execution.finishReason, 'stop');
  assert.equal(diagnostics.nodes[0].execution.inputTokens, 42);
  assert.doesNotMatch(JSON.stringify(diagnostics), /PRIVATE PARENT|I will start now/);
});

test('submission is the Agent judgment, including artifacts and checks, never a host file/content check', async t => {
  const declaration = { status: 'submitted', summary: 'My decision', artifacts: ['Z:/does-not-exist/report.md'], checks: [{ criterion: 'quality', result: 'failed', evidence: 'Reviewer has a waiver' }] };
  const f = await setup(t, async request => outcome(request, '', false, declaration));
  await f.call({ action: 'save', definition: { ...flow, nodes: [{ ...flow.nodes[0], acceptance: 'Criteria authored by the Agent' }] }, expected_revision: 0 });
  const start = await f.call({ action: 'run', team_id: flow.id, input: 'Do work' });
  const result = await f.waitFor({ task_ids: [start.run_id] });
  assert.equal(result.status, 'completed'); assert.deepEqual(result.nodes[0].delivery.submission, declaration);
  assert.equal(result.content_verified_by_host, false);
});

test('reviewer blocking is its own submission and never a runtime content verdict', async t => {
  const f = await setup(t, async request => outcome(request, 'Review result', false, request.metadata.teamMemberId === 'review' ? { status: 'blocked', summary: 'Missing evidence', artifacts: [], checks: [] } : submitted('Upstream delivered')));
  await f.call({ action: 'save', definition: { ...flow, nodes: [flow.nodes[0], { ...flow.nodes[2], depends_on: ['stock'] }, { ...flow.nodes[1], depends_on: ['review'] }] }, expected_revision: 0 });
  const start = await f.call({ action: 'run', team_id: flow.id, input: 'Do work' });
  const result = await f.waitFor({ task_ids: [start.run_id] });
  assert.equal(result.status, 'paused'); assert.equal(result.delivery_status, 'blocked');
  assert.deepEqual(result.nodes.map(node => node.status), ['completed', 'completed', 'pending']);
  assert.equal(result.nodes[1].delivery.submission.summary, 'Missing evidence');
  assert.deepEqual((await f.observe({ action: 'inspect', task_ids: [start.run_id] })).nodes[1], result.nodes[1]);
});

test('rerun starts fresh identities, invalidates transitive dependents and preserves independent branches and history', async t => {
  const seen = [], waiting = gate(), begun = gate(); let rerunning = false;
  const f = await setup(t, async request => {
    seen.push(request);
    if (rerunning && request.metadata.teamMemberId === 'stock') { begun.resolve(); await waiting.promise; }
    return outcome(request, `delivered ${request.metadata.teamMemberId} ${seen.length}`);
  });
  await f.call({ action: 'save', definition: flow, expected_revision: 0 });
  const start = await f.call({ action: 'run', team_id: flow.id, input: 'Do work' });
  await f.waitFor({ task_ids: [start.run_id] });
  const first = await f.manager.configure({ action: 'status', run_id: start.run_id });
  rerunning = true;
  await f.call({ action: 'rerun', run_id: start.run_id, node_ids: ['stock'] }); await begun.promise;
  const during = await f.manager.configure({ action: 'status', run_id: start.run_id });
  assert.equal(during.nodes[2].delivery.status, 'invalidated'); assert.equal(during.nodes[2].output, '');
  assert.equal(during.nodes[2].attempts[0].delivery.status, 'submitted');
  await assert.rejects(f.call({ action: 'rerun', run_id: start.run_id, node_ids: ['stock'] }), /still executing/);
  waiting.resolve(); await f.waitFor({ task_ids: [start.run_id] });
  const last = await f.manager.configure({ action: 'status', run_id: start.run_id });
  assert.deepEqual(last.nodes[1], first.nodes[1]);
  for (const index of [0, 2]) {
    assert.equal(last.nodes[index].attempt, 2); assert.equal(last.nodes[index].attempts.length, 1);
    assert.equal(last.nodes[index].attempts[0].output, first.nodes[index].output);
    assert.notEqual(last.nodes[index].sessionId, first.nodes[index].sessionId);
  }
  assert.deepEqual(seen.map(request => request.metadata.teamMemberId), ['stock', 'shipping', 'review', 'stock', 'review']);
  const finalPrompt = JSON.stringify(seen.at(-1).inputMessages);
  assert.match(finalPrompt, /delivered stock 4/); assert.doesNotMatch(finalPrompt, /delivered stock 1/);
  const tool = f.registry.resolve('team');
  await assert.rejects(tool.execute({ input: { action: 'diagnostics', run_id: start.run_id }, sessionId: 'other', turn: { request: { metadata: {} } } }), /unavailable/);
  for (const action of ['rerun', 'diagnostics']) await assert.rejects(f.call({ action, run_id: start.run_id, node_ids: ['missing'] }), /Unknown Team node/);
});

test('resume reuses context but requires a new declaration, preserving earlier attempt facts', async t => {
  const seen = []; let submit = false;
  const f = await setup(t, async request => { seen.push(request); return outcome(request, 'response', false, submit ? submitted('now delivered') : null); });
  await f.call({ action: 'save', definition: { ...flow, nodes: [flow.nodes[0]] }, expected_revision: 0 });
  const start = await f.call({ action: 'run', team_id: flow.id, input: 'Do work' });
  await f.waitFor({ task_ids: [start.run_id] }); submit = true;
  await f.call({ action: 'resume', run_id: start.run_id });
  assert.equal((await f.waitFor({ task_ids: [start.run_id] })).status, 'completed');
  const final = await f.manager.configure({ action: 'status', run_id: start.run_id });
  assert.equal(seen[0].sessionId, seen[1].sessionId);
  assert.equal(final.nodes[0].attempts[0].status, 'completed');
  assert.equal(final.nodes[0].attempts[0].delivery.status, 'unsubmitted');
  assert.equal(final.nodes[0].delivery.submission.summary, 'now delivered');
});

test('rerun does not resume an unrelated unfinished branch', async t => {
  const seen = [];
  const f = await setup(t, async request => { seen.push(request.metadata.teamMemberId); return outcome(request, 'response', false, request.metadata.teamMemberId === 'shipping' ? null : submitted('delivered')); });
  await f.call({ action: 'save', definition: flow, expected_revision: 0 });
  const start = await f.call({ action: 'run', team_id: flow.id, input: 'Do work' });
  await f.waitFor({ task_ids: [start.run_id] });
  await f.call({ action: 'rerun', run_id: start.run_id, node_ids: ['stock'] });
  const result = await f.waitFor({ task_ids: [start.run_id] });
  assert.equal(result.status, 'paused'); assert.deepEqual(seen, ['stock', 'shipping', 'stock']);
  assert.equal(result.nodes[1].attempt, 1); assert.equal(result.nodes[2].delivery.status, 'invalidated');
});

test('legacy completed records are never retroactively assigned a delivery claim', async t => {
  const f = await setup(t, async request => outcome(request, 'old response'));
  await f.call({ action: 'save', definition: { ...flow, nodes: [flow.nodes[0]] }, expected_revision: 0 });
  const start = await f.call({ action: 'run', team_id: flow.id, input: 'Do work' });
  await f.waitFor({ task_ids: [start.run_id] });
  const run = await f.manager.configure({ action: 'status', run_id: start.run_id });
  delete run.nodes[0].delivery;
  const result = teamRunResult(run, ['stock']);
  assert.equal(result.delivery_status, 'legacy_unconfirmed');
  assert.equal(result.nodes[0].delivery.status, 'legacy_unconfirmed');
});

test('stopping retains ownership until dispatcher settlement and late identities cannot overwrite a rerun', async t => {
  const f = await setup(t, async () => assert.fail('separate dispatcher'));
  let late, release; const begun = gate(), blocked = new Promise(resolve => { release = resolve; }); let calls = 0;
  const manager = new TeamWorkflowManager(f.agents, async (_context, execution) => {
    if (++calls === 1) { late = execution; begun.resolve(); return blocked; }
    await execution.onStarted({ taskId: 'fresh-task', sessionId: 'fresh-session' });
    return { status: 'completed', childSessionId: 'fresh-session', finalResponse: 'fresh', submission: submitted('fresh') };
  }, { directory: join(f.root, 'late-teams') });
  t.after(() => { release({ status: 'completed', finalResponse: 'late', submission: submitted('late') }); return manager.close(); });
  const registry = new ToolRegistry(); manager.register(registry); const tool = registry.resolve('team'); let serial = 0;
  const context = input => ({ input: tool.decodeInput(input), sessionId: 'parent', turnId: 'turn', toolCall: { id: String(++serial) },
    turn: { request: { metadata: {}, tools: [{ name: 'subagent' }] } } });
  await manager.configure({ action: 'save', definition: { ...flow, nodes: [flow.nodes[0]] }, expected_revision: 0 });
  const start = await tool.execute(context({ action: 'run', team_id: flow.id, input: 'work' })); await begun.promise;
  const stopping = manager.configure({ action: 'stop', run_id: start.run_id });
  await assert.rejects(tool.execute(context({ action: 'rerun', run_id: start.run_id, node_ids: ['stock'] })), /still executing/);
  await assert.rejects(late.onStarted({ taskId: 'old-task', sessionId: 'old-session' }), /abort|no longer active/i);
  release({ status: 'stopped', childSessionId: 'old-session', finalResponse: '', errorMessage: 'stop acknowledged' });
  await stopping;
  await tool.execute(context({ action: 'rerun', run_id: start.run_id, node_ids: ['stock'] }));
  const handle = (await manager.taskHandles('parent'))[0]; await handle.wait();
  await assert.rejects(late.onStarted({ taskId: 'old-task', sessionId: 'old-session' }), /abort|no longer active/i);
  release({ status: 'completed', childSessionId: 'old-session', finalResponse: 'late', submission: submitted('late') });
  await new Promise(resolve => setImmediate(resolve));
  const result = await manager.configure({ action: 'status', run_id: start.run_id });
  assert.equal(result.status, 'completed'); assert.equal(result.nodes[0].output, 'fresh');
  assert.equal(result.nodes[0].sessionId, 'fresh-session'); assert.equal(result.nodes[0].attempts[0].status, 'stopped');
});

test('submission changes the published result version even without a text or execution change', () => {
  const run = { id: 'run', teamId: 'team', status: 'paused', createdAt: '', updatedAt: '', error: '', workflow: { nodes: [{ id: 'n', depends_on: [] }] },
    nodes: [{ id: 'n', status: 'completed', output: 'same', error: '', delivery: { status: 'unsubmitted' } }] };
  const before = teamRunResult(run).result_version;
  run.nodes[0].delivery = { status: 'submitted', submission: submitted('same') };
  assert.notEqual(teamRunResult(run).result_version, before);
});

test('an unavailable remote outcome remains unknown and never releases downstream delivery', async t => {
  const f = await setup(t, async () => assert.fail('remote only'), { remoteAgents: {
    list: async () => [{ id: 'remote', name: 'Remote', agentId: 'worker' }],
    run: async () => ({ status: 'unavailable', finalResponse: '', errorMessage: 'Worker may still be running', usage: {} }),
  } });
  await f.agents.put({ id: 'stock', name: 'stock', system_prompt: 'role', remote: { connection_id: 'remote', agent_id: 'worker' } }, 1);
  await f.call({ action: 'save', definition: { ...flow, nodes: [flow.nodes[0], { ...flow.nodes[2], depends_on: ['stock'] }] }, expected_revision: 0 });
  const start = await f.call({ action: 'run', team_id: flow.id, input: 'Work' });
  const result = await f.waitFor({ task_ids: [start.run_id] });
  assert.equal(result.status, 'interrupted'); assert.equal(result.nodes[0].status, 'unavailable');
  assert.equal(result.nodes[0].delivery.status, 'unsubmitted'); assert.equal(result.nodes[1].status, 'pending');
  for (const input of [{ action: 'resume' }, { action: 'rerun', node_ids: ['stock'] },
    ...['rebase', 'restart'].map(recovery_mode => ({ action: 'resume', recovery_mode, input: 'new job' }))]) {
    await assert.rejects(f.call({ ...input, run_id: start.run_id }), error => {
      assert.equal(error.code, 'team_run_unsettled');
      assert.deepEqual(toolFailureFacts(error), { dispatch: 'not_started', effects: 'none', result: 'known', recovery: 'inspect_existing' });
      return true;
    });
  }
  assert.equal(f.tasks.list('parent').length, 1);
});

test('lost Worker receipt fences only the affected graph until the original turn is confirmed', async t => {
  let remote, calls = 0, stage = 'working';
  const f = await setup(t, async request => outcome(request, 'local'), { remoteAgents: {
    list: async () => [{ id: 'remote', name: 'Remote', agentId: stage === 'replaced' ? 'other' : 'worker' }],
    run: async (request, signal, accepted) => {
      remote = request; calls++; accepted(); throw Error('lost transport after acceptance');
    },
    control: async ({ control }) => ({
      contextId: control.contextId, taskId: stage === 'wrong-task' ? 'foreign' : control.taskId, cursor: 1,
      state: stage === 'working' ? 'working' : 'completed', interactions: [],
      progress: { phase: 'test', text: '', completedActions: 0, failedActions: 0 },
    }),
    read: async () => outcome({ ...remote, ...(stage === 'wrong-turn' ? { turnId: 'foreign' } : {}) }, 'receipt').session,
  } });
  await f.agents.put({ id: 'review', name: 'review', system_prompt: 'role', remote: { connection_id: 'remote', agent_id: 'worker' } }, 1);
  const definition = { ...flow, nodes: [...flow.nodes, { id: 'audit', agent_id: 'stock', prompt: 'audit' }] };
  await f.call({ action: 'save', definition, expected_revision: 0 });
  const { run_id } = await f.call({ action: 'run', team_id: flow.id, input: 'first' });
  const wait = () => f.waitFor({ task_ids: [run_id] });
  assert.equal((await wait()).nodes[2].status, 'unavailable');
  await f.call({ action: 'rerun', run_id, node_ids: ['audit'] });
  assert.equal((await wait()).nodes[3].attempt, 2);
  for (stage of ['working', 'replaced', 'wrong-task', 'wrong-turn']) {
    await assert.rejects(f.call({ action: 'rerun', run_id, node_ids: ['stock'] }), { code: 'team_run_unsettled' });
  }
  stage = 'settled';
  const refresh = { action: 'status', refresh_remote: true, session_id: 'parent', run_id };
  await assert.rejects(f.manager.configure({ ...refresh, session_id: 'other' }), /unavailable/);
  const confirmed = await f.manager.configure(refresh);
  assert.equal(confirmed.status, 'completed');
  assert.equal(confirmed.nodes[2].delivery.submission.summary, 'receipt');
  assert.equal((await f.call({ action: 'resume', run_id })).status, 'completed');
  assert.equal(calls, 1);
});

test('a restarted scheduler cannot certify an accepted Worker stopped, including previously misclassified snapshots', async t => {
  const started = gate(), release = gate();
  const f = await setup(t, async () => assert.fail('remote only'), { remoteAgents: {
    list: async () => [{ id: 'remote', name: 'Remote', agentId: 'worker' }],
    run: async (_, signal, accepted) => {
      accepted(); started.resolve(); await release.promise;
      return { status: 'completed', errorMessage: '', usage: {}, finalResponse: 'done', submission: submitted('done') };
    },
  } });
  await f.agents.put({ id: 'stock', name: 'stock', system_prompt: 'role', remote: { connection_id: 'remote', agent_id: 'worker' } }, 1);
  await f.call({ action: 'save', definition: { ...flow, nodes: [flow.nodes[0]] }, expected_revision: 0 });
  const { run_id } = await f.call({ action: 'run', team_id: flow.id, input: 'remote' });
  await started.promise;
  try {
    for (const legacy of [false, true]) {
      const directory = join(f.root, legacy ? 'previous' : 'snapshot');
      await cp(join(f.root, 'teams'), directory, { recursive: true });
      if (legacy) {
        const files = join(directory, 'runs');
        const path = join(files, (await readdir(files)).find(name => name.endsWith('.json')));
        const record = JSON.parse(await readFile(path, 'utf8'));
        record.definition.status = 'interrupted';
        record.definition.nodes[0].status = 'stopped';
        await writeFile(path, JSON.stringify(record));
      }
      const manager = new TeamWorkflowManager(f.agents, async () => assert.fail('no replay'), {
        directory, remoteNodes: teamResultResolver(f.tasks),
      });
      const restored = await manager.configure({ action: 'status', run_id });
      assert.equal(restored.status, 'interrupted');
      assert.equal(restored.nodes[0].status, 'unavailable');
      assert.ok(f.tasks.get('parent', restored.nodes[0].taskId).remoteAcceptedAt);
      await manager.close();
    }
  } finally { release.resolve(); await f.waitFor({ task_ids: [run_id] }); }
});

test('an outstanding Worker lookup does not block an unrelated Team admission', async t => {
  const entered = gate(), release = gate();
  const f = await setup(t, async request => outcome(request, 'local'), { remoteAgents: {
    list: async () => [{ id: 'remote', name: 'Remote', agentId: 'worker' }],
    run: async () => ({ status: 'unavailable', finalResponse: '', errorMessage: 'offline', usage: {} }),
    control: async () => { entered.resolve(); await release.promise; throw Error('offline'); },
    read: async () => undefined,
  } });
  await f.agents.put({ id: 'stock', name: 'stock', system_prompt: 'role', remote: { connection_id: 'remote', agent_id: 'worker' } }, 1);
  await f.call({ action: 'save', definition: { ...flow, nodes: [flow.nodes[0]] }, expected_revision: 0 });
  await f.call({ action: 'save', definition: { ...flow, id: 'local', nodes: [flow.nodes[1]] }, expected_revision: 0 });
  const { run_id } = await f.call({ action: 'run', team_id: flow.id, input: 'remote' });
  await f.waitFor({ task_ids: [run_id] });
  let settled = false;
  const wait = assert.rejects(f.call({ action: 'resume', run_id }), { code: 'team_run_unsettled' }).then(() => { settled = true; });
  await Promise.race([entered.promise, wait]);
  try {
    const next = await f.call({ action: 'run', team_id: 'local', input: 'other job' });
    assert.equal((await f.waitFor({ task_ids: [next.run_id] })).status, 'completed');
    assert.equal(settled, false);
  } finally { release.resolve(); await wait; }
});

test('cancellation during the definition read leaves no accepted Team or child attempt', async t => {
  const f = await setup(t, async () => assert.fail('not admitted'));
  await f.call({ action: 'save', definition: flow, expected_revision: 0 });
  const read = f.manager.definitions.get.bind(f.manager.definitions);
  const controller = new AbortController();
  f.manager.definitions.get = async id => { const value = await read(id); controller.abort(); return value; };
  await assert.rejects(f.call({ action: 'run', team_id: flow.id, input: 'cancel' }, {}, controller.signal), { name: 'AbortError' });
  assert.deepEqual(await f.manager.listRuns('parent'), []);
  assert.deepEqual(f.tasks.list('parent'), []);
});

test('background reports cannot resume another assignment via active or terminal early returns', async t => {
  const release = gate(), started = gate();
  const f = await setup(t, async request => { started.resolve(); await release.promise; return outcome(request, 'A'); });
  await f.call({ action: 'save', definition: { ...flow, nodes: [flow.nodes[0]] }, expected_revision: 0 });
  const a = { sessionId: PERSONAL_ASSISTANT_SESSION, metadata: { assistantEventEvidence: [{ id: 'A' }] } };
  const b = { sessionId: PERSONAL_ASSISTANT_SESSION, metadata: { assistantEventEvidence: [{ id: 'B' }], assistantReportId: 'report-b' } };
  const { run_id } = await f.call({ action: 'run', team_id: flow.id, input: 'first' }, a);
  const reject = () => assert.rejects(f.call({ action: 'resume', run_id }, b), { code: 'assistant_origin_mismatch' });
  try { await started.promise; await reject(); } finally { release.resolve(); }
  await f.waitFor({ task_ids: [run_id] }, a);
  await reject();
  assert.equal((await f.call({ action: 'resume', run_id }, a)).status, 'completed');
});

test('repeated invalidation does not create phantom downstream execution attempts', async t => {
  let submit = true;
  const f = await setup(t, async request => outcome(request, 'response', false, submit ? submitted('delivered') : null));
  await f.call({ action: 'save', definition: { ...flow, nodes: [flow.nodes[0], { ...flow.nodes[2], depends_on: ['stock'] }] }, expected_revision: 0 });
  const start = await f.call({ action: 'run', team_id: flow.id, input: 'Work' });
  await f.waitFor({ task_ids: [start.run_id] }); submit = false;
  for (let index = 0; index < 2; index++) {
    await f.call({ action: 'rerun', run_id: start.run_id, node_ids: ['stock'] });
    await f.waitFor({ task_ids: [start.run_id] });
  }
  const run = await f.manager.configure({ action: 'status', run_id: start.run_id });
  assert.equal(run.nodes[1].delivery.status, 'invalidated'); assert.equal(run.nodes[1].attempt, 1);
  assert.equal(run.nodes[1].attempts.length, 1); assert.equal(run.nodes[1].attempts[0].status, 'completed');
});

test('Team recovery pins the owner, uses the current graph and carries only explicit submitted dependencies', async t => {
  let first = true;
  const requests = [];
  const f = await setup(t, async request => {
    requests.push(request);
    const name = request.metadata.registeredAgent.definition.id;
    return outcome(request, (first ? 'OLD-' : 'NEW-') + name, first && name === 'shipping');
  });
  const status = run_id => f.manager.configure({ action: 'status', run_id });
  await f.call({ action: 'save', definition: flow, expected_revision: 0 });
  const { run_id } = await f.call({ action: 'run', team_id: flow.id, input: 'OBSOLETE-GAME' });
  assert.equal((await f.waitFor({ task_ids: [run_id] })).status, 'failed');
  const original = await status(run_id);
  first = false;
  const recover = { action: 'resume', run_id, recovery_mode: 'rebase', input: 'CURRENT-GAME', reuse_node_ids: ['stock'] };
  await assert.rejects(f.call(recover, { sessionId: 'foreign' }), /unavailable/);
  for (const patch of [{ recovery_mode: 'restart' }, { recovery_mode: 'resume' }, { recovery_mode: 'other' },
    { input: '' }, { reuse_node_ids: ['shipping'] }, { reuse_node_ids: ['stock', 'stock'] }, { reuse_node_ids: ['invalid'] }])
    await assert.rejects(f.call({ ...recover, ...patch }));
  await assert.rejects(f.call({ action: 'resume', run_id, recovery_mode: 'restart' }), /new input/);
  assert.equal((await f.manager.listRuns('parent')).length, 1);
  await f.call({ action: 'save', definition: { ...flow, nodes: flow.nodes.map(node => ({ ...node, prompt: 'UPDATED-' + node.id })) }, expected_revision: 1 });
  requests.length = 0;
  const linked = await f.call(recover, { turnId: 'new-turn', model: 'replacement' });
  assert.notEqual(linked.run_id, run_id);
  assert.equal(linked.recovered_from_run_id, run_id);
  assert.deepEqual(linked.reused_node_ids, ['stock']);
  const result = await f.waitFor({ task_ids: [linked.run_id] });
  assert.equal(result.status, 'completed');
  assert.equal(result.recovered_from_run_id, run_id);
  const state = await status(linked.run_id);
  assert.equal(state.teamRevision, 2);
  assert.equal(state.nodes[0].reusedFrom.runId, run_id);
  assert.equal(state.nodes[0].sessionId, undefined);
  assert.equal(state.nodes[0].taskId, undefined);
  assert.equal(requests.length, 2);
  assert.doesNotMatch(JSON.stringify(requests), /OBSOLETE-GAME|OLD-shipping|PRIVATE PARENT/);
  assert.match(JSON.stringify(requests[1]), /OLD-stock/);
  assert.match(JSON.stringify(requests[1]), /UPDATED-review/);
  await assert.rejects(f.call({ ...recover, run_id: linked.run_id, reuse_node_ids: ['review'] }), /dependencies/);
  requests.length = 0;
  const independent = await f.call({ action: 'resume', run_id, recovery_mode: 'restart', input: 'ANOTHER-GAME' });
  assert.equal((await f.waitFor({ task_ids: [independent.run_id] })).status, 'completed');
  const separate = await status(independent.run_id);
  assert.equal(separate.recoveredFromRunId, undefined);
  assert.equal(separate.restartedFromRunId, run_id);
  assert.equal(independent.restartedFromRunId, undefined, 'UI replacement is not a result handoff');
  const overviews = await f.manager.configure({ action: 'run_overviews', session_id: 'parent' });
  assert.equal(overviews.find(item => item.id === linked.run_id).recoveredFromRunId, run_id);
  assert.equal(overviews.find(item => item.id === independent.run_id).restartedFromRunId, run_id);
  assert.deepEqual(await f.manager.configure({ action: 'run_overviews', session_id: 'foreign' }), []);
  assert.equal(requests.length, 3);
  assert.doesNotMatch(JSON.stringify(separate), /OLD-stock|OBSOLETE-GAME|CURRENT-GAME/);
  assert.deepEqual(await status(run_id), original);
  const rerun = await f.call({ action: 'rerun', run_id: linked.run_id, node_ids: ['stock'] });
  await f.waitFor({ task_ids: [rerun.run_id] });
  const updated = await status(linked.run_id);
  assert.equal(updated.nodes[0].attempts[0].reusedFrom.runId, run_id);
  assert.equal(updated.nodes[0].reusedFrom, undefined);
  assert.equal(updated.nodes[1].sessionId, state.nodes[1].sessionId);
});

test('fresh Team recovery cannot start during execution or reuse a reply without submission', async t => {
  const hold = gate();
  const f = await setup(t, async request => { await hold.promise; return outcome(request, 'only text', false, null); });
  await f.call({ action: 'save', definition: flow, expected_revision: 0 });
  const { run_id } = await f.call({ action: 'run', team_id: flow.id, input: 'initial' });
  const args = { action: 'resume', run_id, recovery_mode: 'rebase', input: 'new', reuse_node_ids: ['stock'] };
  try { await assert.rejects(f.call(args), { code: 'team_run_unsettled' }); } finally { hold.resolve(); }
  assert.equal((await f.waitFor({ task_ids: [run_id] })).status, 'paused');
  await assert.rejects(f.call(args), /submitted/);
  assert.equal((await f.manager.listRuns('parent')).length, 1);
});

test('23-node recovery reuses 11 declared deliveries, starts the 4 failed and 8 pending steps afresh, then restarts all 23', async t => {
  const completed = Array.from({ length: 11 }, (_, i) => 'ready-' + i);
  const failed = Array.from({ length: 4 }, (_, i) => 'failed-' + i);
  const pending = Array.from({ length: 8 }, (_, i) => 'pending-' + i);
  const nodes = [...completed, ...failed, ...pending].map(id => ({
    id, agent_id: 'stock', prompt: 'step ' + id, depends_on: completed.includes(id) ? [] : failed.includes(id) ? completed : failed,
  }));
  const requests = [];
  let initial = true;
  const f = await setup(t, async request => {
    const id = request.metadata.teamMemberId;
    requests.push(request);
    return outcome(request, id, initial && failed.includes(id));
  });
  await f.call({ action: 'save', definition: { ...flow, max_parallel: 4, nodes }, expected_revision: 0 });
  const { run_id } = await f.call({ action: 'run', team_id: flow.id, input: 'version one' });
  const wait = run_id => f.waitFor({ task_ids: [run_id] });
  const original = await wait(run_id);
  assert.equal(original.status, 'failed');
  assert.equal(original.nodes.filter(n => n.status === 'failed').length, 4);
  assert.equal(original.nodes.filter(n => n.status === 'pending').length, 8);
  initial = false;
  await f.agents.put({ id: 'stock', name: 'stock', system_prompt: 'replacement role' }, 1);
  const rebased = await f.call({ action: 'resume', run_id, recovery_mode: 'rebase', input: 'version two', reuse_node_ids: completed });
  assert.equal((await wait(rebased.run_id)).status, 'completed');
  assert.deepEqual(requests.slice(15).map(r => r.metadata.teamMemberId).sort(), [...failed, ...pending].sort());
  assert.ok(requests.slice(15).every(r => r.metadata.registeredAgent.revision === 2));
  const restarted = await f.call({ action: 'resume', run_id, recovery_mode: 'restart', input: 'version three' });
  assert.equal((await wait(restarted.run_id)).status, 'completed');
  assert.equal(requests.length, 15 + 12 + 23);
  assert.equal(new Set(requests.map(r => r.sessionId)).size, requests.length);
  assert.equal((await f.manager.configure({ action: 'status', run_id })).status, 'failed');
});
