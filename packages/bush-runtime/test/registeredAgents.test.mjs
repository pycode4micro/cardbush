import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { AGENT_REGISTRY_COMMAND, TEAM_WORKFLOW_COMMAND } from '@cardbush/bush-protocol';
import { RegisteredAgentStore, registerSubagentTool, SubagentTaskStore, ToolRegistry, ToolExecutionCoordinator, InMemoryRuntimeHost, childAgentToolDenial } from '../dist/index.js';

async function temporary(t) {
  const root = await mkdtemp(join(tmpdir(), 'cardbush-registered-agents-'));
  t.after(async () => { assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep + 'cardbush-registered-agents-')); await rm(root, { recursive: true, force: true }); });
  return root;
}
const role = (id = 'warehouse') => ({ id, name: 'Warehouse', system_prompt: 'Work from verified inventory data. Report evidence.', allowed_tools: [] });

test('desktop and tool edits share revisions and recheck only the referenced live providers', async t => {
  const root = await temporary(t), registry = new ToolRegistry(), tasks = new SubagentTaskStore();
  let trusted = false, identity = 'changed', hookReads = 0, workerReads = 0;
  const host = new InMemoryRuntimeHost({ dataRoot: root, toolRegistry: registry, subagentTaskStore: tasks,
    provider: { id: 'fixture', async *stream() { assert.fail('Registration must not call a model'); } },
    loadPluginExtensions: async () => {
      hookReads++;
      return { agents: [], hooks: [{ id: 'audit', trusted }] };
    },
    remoteAgents: {
      list: async () => { workerReads++; return [{ id: 'worker', name: 'Worker', agentId: identity }]; },
      run: async () => assert.fail('Registration must not dispatch'),
    },
  });
  t.after(() => host.sendCommand({ kind: 'runtime.shutdown', payload: {} }));
  const desktop = payload => host.sendCommand({ kind: AGENT_REGISTRY_COMMAND, payload });
  const save = (definition, expected_revision) => desktop({ action: 'save', definition, expected_revision });
  const request = { requestId: 'r', sessionId: 'parent', turnId: 'turn', model: 'fixture', permissionMode: 'all_free',
    tools: registry.definitions(), messages: [], metadata: {} };
  const coordinator = new ToolExecutionCoordinator({ registry, permissions: { request: () => assert.fail('Unexpected approval') } });
  const edit = (agent, expected_revision) => coordinator.execute({
    protocol: 'bush.tool_call.v1', id: crypto.randomUUID(), name: 'subagent', argumentsText: JSON.stringify({ action: 'save', agent, expected_revision }),
  }, { requestId: 'r', sessionId: 'parent', turnId: 'turn', round: 1, ordinal: 0 }, undefined, { request, contextMessages: [] });
  let directoryReads = 0;
  const directory = async () => {
    const before = hookReads;
    const records = await desktop({ action: 'list' });
    assert.equal(hookReads, before + 1, 'combined directory uses a single plugin snapshot');
    directoryReads++;
    return records;
  };
  const rejectBoth = async (agent, message) => {
    const before = await directory();
    await assert.rejects(save(agent, 2), message);
    const result = await edit(agent, 2);
    assert.equal(result.kind, 'failed');
    assert.match(result.error.message, message);
    assert.deepEqual(result.execution, { dispatch: 'not_started', effects: 'none', result: 'known', recovery: 'correct_input' });
    assert.deepEqual(await directory(), before);
  };

  const first = await save(role(), 0);
  assert.equal(first.revision, 1);
  const updated = await edit({ ...role(), settings: { model_id: '  example  ' } }, 1);
  assert.equal(updated.result.revision, 2);
  assert.equal((await desktop({ action: 'get', agent_id: 'warehouse' })).definition.settings.model_id, 'example');
  await assert.rejects(save(role(), 1), /changed/);
  await rejectBoth({ ...role(), settings: { max_turns: 0 } }, /max_turns/);
  await rejectBoth(role('builtin.cardbush'), /managed by the host/);
  assert.deepEqual([hookReads - directoryReads, workerReads], [0, 0]);

  const local = { ...role(), hooks: ['audit'] };
  await rejectBoth(local, /unavailable or untrusted/);
  const worker = { id: 'warehouse', name: 'Worker', system_prompt: 'Check stock.', remote: { connection_id: 'worker', agent_id: 'original' } };
  await rejectBoth(worker, /service identity/);
  assert.deepEqual([hookReads - directoryReads, workerReads], [2, 2]);
  trusted = true;
  assert.equal((await edit(local, 2)).result.revision, 3);
  identity = 'original';
  assert.equal((await save(worker, 3)).revision, 4);
  assert.deepEqual([hookReads - directoryReads, workerReads], [3, 3]);
  assert.deepEqual(tasks.list('parent'), []);
});

test('registered remote roles pin identity and revision without copying local tools or parent history', async t => {
  const root = await temporary(t), agents = new RegisteredAgentStore(join(root, 'roles')), tasks = new SubagentTaskStore(), registry = new ToolRegistry();
  const requests = []; let identity = 'instance';
  registerSubagentTool(registry, tasks, () => assert.fail('A remote role must not create a local child'), { agents, asyncDispatch: false,
    remoteAgents: { list: async () => [{ id: 'worker', name: 'Worker', agentId: identity }], run: async request => { requests.push(request); return { status: 'completed', finalResponse: 'reviewed', errorMessage: '', usage: {} }; } } });
  const parent = { requestId: 'r', sessionId: 'parent', turnId: 'turn', model: 'private-model', tools: registry.definitions(), metadata: {}, permissionMode: 'all_free' };
  const coordinator = new ToolExecutionCoordinator({ registry, permissions: { request: () => assert.fail('Unexpected approval') } });
  const invoke = input => coordinator.execute({ protocol: 'bush.tool_call.v1', id: crypto.randomUUID(), name: 'subagent', argumentsText: JSON.stringify(input) },
    { requestId: 'r', sessionId: 'parent', turnId: 'turn', round: 1, ordinal: 0 }, undefined, { request: parent, contextMessages: [{ role: 'system', content: 'PRIVATE HISTORY' }] });
  const role = { id: 'reviewer', name: 'Release reviewer', system_prompt: 'Review the release', remote: { connection_id: 'worker', agent_id: 'instance' } };
  const denied = await invoke({ action: 'save', expected_revision: 0, agent: { ...role, remote: { ...role.remote, connection_id: 'missing' } } });
  assert.equal(denied.kind, 'failed');
  assert.deepEqual(denied.execution, { dispatch: 'not_started', effects: 'none', result: 'known', recovery: 'correct_input' });
  assert.equal(await agents.get('reviewer'), undefined);
  assert.equal(tasks.list('parent').length, 0);
  assert.equal((await invoke({ action: 'save', expected_revision: 0, agent: { ...role, allowed_tools: ['terminal_exec'] } })).kind, 'failed');
  assert.equal((await invoke({ action: 'save', expected_revision: 0, agent: role })).kind, 'returned');
  const first = await invoke({ agent_id: 'reviewer', prompt: 'Review today' }); assert.equal(first.kind, 'returned', JSON.stringify(first));
  const original = tasks.list('parent')[0]; assert.equal(original.agentName, 'Release reviewer');
  assert.deepEqual(first.result.agentConfiguration, { id: 'reviewer', name: 'Release reviewer', revision: 1 });
  assert.deepEqual(original.agentConfiguration, first.result.agentConfiguration);
  assert.equal(requests[0].worker.revision, 1); assert.doesNotMatch(JSON.stringify(requests[0]), /PRIVATE HISTORY|private-model|terminal_exec/);
  await agents.put({ ...role, name: 'Updated reviewer', system_prompt: 'Changed instructions' }, 1);
  const continued = await invoke({ task_id: original.taskId, prompt: 'Continue' });
  assert.equal(continued.kind, 'returned');
  assert.deepEqual(continued.result.agentConfiguration, original.agentConfiguration);
  assert.equal(requests[1].worker.revision, 1); assert.equal(requests[1].sessionId, requests[0].sessionId);
  identity = 'different-instance';
  assert.equal((await invoke({ agent_id: 'reviewer', prompt: 'New task' })).kind, 'failed');
  assert.equal((await invoke({ task_id: original.taskId, prompt: 'Continue on the replaced worker' })).kind, 'failed');
  identity = 'instance'; await agents.put({ ...role, enabled: false }, 2);
  assert.equal((await invoke({ task_id: original.taskId, prompt: 'Continue disabled' })).kind, 'failed');
  assert.equal(requests.length, 2);
});

test('registration store failures after mutation are not labeled as preflight rejection', async t => {
  const root = await temporary(t), agents = new RegisteredAgentStore(join(root, 'roles'));
  const put = agents.put.bind(agents);
  agents.put = async (...args) => { await put(...args); throw Error('Receipt lost after writing'); };
  const f = fixture(agents, root);
  const result = await f.call('subagent', { action: 'save', expected_revision: 0, agent: role() });
  assert.equal(result.kind, 'failed');
  assert.equal(result.execution.dispatch, 'started');
  assert.equal(result.execution.effects, 'possible');
  assert.equal((await agents.get('warehouse')).definition.name, 'Warehouse');
});
const result = request => ({ terminal: { kind: 'turn_terminal', payload: { status: 'completed', finalMessageId: 'answer' } }, session: { turns: [{ turnId: request.turnId, usage: {}, messages: [{ messageId: 'answer', message: { role: 'assistant', content: 'Verified result' } }] }] } });
let serial = 0;
function fixture(agents, root, run = result, options = {}) {
  const registry = new ToolRegistry(), tasks = new SubagentTaskStore(), requests = [], saved = new Map();
  registerSubagentTool(registry, tasks, async request => { requests.push(structuredClone(request)); return run(request); }, {
    agents, saveChildRequest: async request => { saved.set(request.sessionId, structuredClone(request)); }, loadChildRequest: async id => saved.get(id),
    ...options,
  });
  const parent = { protocol: 'bush.model_request.v1', requestId: 'r', sessionId: 'parent', turnId: 'turn', model: 'model', tools: registry.definitions(), permissionMode: 'all_free',
    messages: [{ role: 'system', content: 'Parent-only instructions' }, { role: 'user', content: 'Private parent history' }], metadata: {} };
  const call = (name, input, request = parent) => new ToolExecutionCoordinator({ registry, permissions: { request: async () => { throw Error('unexpected approval'); } } }).execute(
    { protocol: 'bush.tool_call.v1', id: `call-${++serial}`, name, argumentsText: JSON.stringify(input) },
    { requestId: request.requestId, sessionId: request.sessionId, turnId: request.turnId, round: 1, ordinal: serial }, undefined, { request, contextMessages: request.messages });
  return { registry, tasks, requests, saved, parent, call };
}

const remoteRole = { id: 'warehouse', name: 'Remote', system_prompt: 'Review stock.', remote: { connection_id: 'worker', agent_id: 'instance' } };
const worker = { id: 'worker', agentId: 'instance', name: 'Worker' };

test('re-creation survives restarts without retaining deleted instructions or reviving stale edits and threads', async t => {
  const root = await temporary(t), directory = join(root, 'agents');
  const store = new RegisteredAgentStore(directory), f = fixture(store, root);
  const first = await store.put(role(), 0);
  const task = await f.call('subagent', { agent_id: 'warehouse', prompt: 'Check stock' });
  assert.equal(task.kind, 'returned');
  const edited = await store.put({ ...role(), name: 'Edited' }, first.revision);
  await store.remove('warehouse', edited.revision);
  const restarted = new RegisteredAgentStore(directory);
  assert.deepEqual(await restarted.list(), []);
  assert.equal(await restarted.get('warehouse'), undefined);
  for (const file of await readdir(directory)) {
    assert.doesNotMatch(await readFile(join(directory, file), 'utf8'), /warehouse|verified inventory|Edited/);
  }
  const fresh = await restarted.put({ ...role(), name: 'Replacement', guards: ['read_only'] }, 0);
  assert.ok(fresh.revision > edited.revision);
  const updated = await restarted.put({ ...fresh.definition, name: 'Replacement v2' }, fresh.revision);
  for (const action of ['save', 'delete']) {
    const stale = await f.call('subagent', { action, expected_revision: edited.revision,
      ...(action === 'save' ? { agent: role() } : { agent_id: 'warehouse' }) });
    assert.equal(stale.kind, 'failed');
  }
  assert.deepEqual(await new RegisteredAgentStore(directory).get('warehouse'), updated);
  for (const delivery of [undefined, 'queue']) {
    assert.equal((await f.call('subagent', { task_id: task.result.taskId, prompt: 'Continue', delivery })).kind, 'failed');
  }
  assert.equal(f.requests.length, 1);
  assert.equal((await f.call('subagent', { agent_id: 'warehouse', prompt: 'New task' })).kind, 'returned');
  assert.equal(f.requests[1].metadata.registeredAgentReadOnly, true);
  assert.notEqual(f.requests[0].sessionId, f.requests[1].sessionId);
});

test('a former remote thread cannot deliver to its old Worker after local re-registration', async t => {
  const root = await temporary(t), agents = new RegisteredAgentStore(), sent = [];
  const f = fixture(agents, root, result, { remoteAgents: { list: async () => [worker], run: async request => {
    sent.push(request);
    return { status: 'completed', finalResponse: 'done', errorMessage: '', usage: {} };
  } } });
  await agents.put(remoteRole, 0);
  const first = await f.call('subagent', { agent_id: 'warehouse', prompt: 'First' });
  assert.equal(first.kind, 'returned');
  await agents.remove('warehouse', 1);
  await agents.put({ ...role(), guards: ['read_only'] }, 0);
  const next = await f.call('subagent', { task_id: first.result.taskId, prompt: 'Should stay private' });
  assert.equal(next.kind, 'failed');
  assert.equal(sent.length, 1);
  assert.equal(f.tasks.list('parent').length, 1);
});

test('desktop cancellation during hook or Worker lookup prevents commit even when the provider ignores abort', { timeout: 10000 }, async t => {
  const dataRoot = await temporary(t);
  const provider = { id: 'fixture', async *stream() { assert.fail('Registration must not call a model'); } };
  for (const remote of [true, false]) {
    const entered = Promise.withResolvers(), resume = Promise.withResolvers();
    const hold = async () => { entered.resolve(); await resume.promise; };
    const host = new InMemoryRuntimeHost({ dataRoot, provider,
      loadPluginExtensions: async () => { await hold(); return { agents: [], hooks: [{ id: 'audit', trusted: true }] }; },
      remoteAgents: { list: async () => { await hold(); return [worker]; }, run: async () => assert.fail() } });
    try {
      const controller = new AbortController();
      const pending = host.sendCommand({ kind: AGENT_REGISTRY_COMMAND, payload: { action: 'save', expected_revision: 0,
        definition: remote ? remoteRole : { ...role(), hooks: ['audit'] } } }, controller.signal);
      await entered.promise;
      controller.abort();
      resume.resolve();
      await assert.rejects(pending, { name: 'AbortError' });
      assert.deepEqual(await host.sendCommand({ kind: AGENT_REGISTRY_COMMAND, payload: { action: 'list' } }), []);
    } finally { resume.resolve(); await host.sendCommand({ kind: 'runtime.shutdown', payload: {} }); }
  }
  const reopened = new InMemoryRuntimeHost({ dataRoot, provider });
  try { assert.deepEqual(await reopened.sendCommand({ kind: AGENT_REGISTRY_COMMAND, payload: { action: 'list' } }), []); }
  finally { await reopened.sendCommand({ kind: 'runtime.shutdown', payload: {} }); }
});

test('disable during Worker selection prevents admission and delivery', { timeout: 8000 }, async t => {
  const root = await temporary(t), agents = new RegisteredAgentStore();
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  let sent = 0;
  const f = fixture(agents, root, result, { remoteAgents: {
    list: async () => { entered.resolve(); await resume.promise; return [worker]; },
    run: async () => { sent++; throw Error('Disabled'); },
  } });
  await agents.put(remoteRole, 0);
  const pending = f.call('subagent', { agent_id: 'warehouse', prompt: 'Review' });
  await entered.promise;
  await agents.put({ ...remoteRole, enabled: false }, 1);
  resume.resolve();
  assert.equal((await pending).kind, 'failed');
  assert.equal(sent, 0);
  assert.deepEqual(f.tasks.list('parent'), []);
});

test('desktop and tool discovery share plugin identity, without exposing or persisting a second registration', async t => {
  const dataRoot = await temporary(t), registry = new ToolRegistry(), agents = [];
  const host = new InMemoryRuntimeHost({ dataRoot, toolRegistry: registry,
    loadPluginExtensions: async () => ({ agents, hooks: [] }),
    provider: { async *stream() { assert.fail('Discovery must not call a model'); } } });
  t.after(() => host.sendCommand({ kind: 'runtime.shutdown', payload: {} }));
  const command = payload => host.sendCommand({ kind: AGENT_REGISTRY_COMMAND, payload });
  const list = () => command({ action: 'list' });
  const agent_id = 'plugin:qa:warehouse';
  await command({ action: 'save', definition: role(), expected_revision: 0 });
  const original = await list();
  agents.push({ id: 'qa:warehouse', pluginId: 'qa', name: 'warehouse', description: 'Plugin', prompt: 'PRIVATE_PROMPT',
    root: 'PRIVATE_ROOT', tools: ['Read'], mcpServers: [{ test: { token: 'PRIVATE_TOKEN' } }], trusted: true });
  const records = await list();
  assert.equal(records.length, 2);
  assert.equal(records[1].definition.id, agent_id);
  assert.doesNotMatch(JSON.stringify(records[1]), /PRIVATE/);
  const detail = await command({ action: 'get', agent_id });
  assert.equal(detail.definition.system_prompt, 'PRIVATE_PROMPT');
  assert.doesNotMatch(JSON.stringify(detail), /PRIVATE_ROOT|PRIVATE_TOKEN/);
  await assert.rejects(command({ action: 'save', definition: role(agent_id), expected_revision: 0 }));
  await assert.rejects(command({ action: 'delete', agent_id, expected_revision: 1 }), /managed by their plugin/);
  agents.push({ ...agents[0], prompt: 'replacement' });
  await assert.rejects(command({ action: 'get', agent_id }), /ambiguous/);
  assert.deepEqual(await list(), original, 'ambiguous IDs are not advertised');
  agents.length = 0;
  assert.deepEqual(await list(), original);
  await assert.rejects(command({ action: 'get', agent_id }), /not installed/);
});

test('plugin identity cannot be confused with a saved Agent, a stale thread or a privileged preset', async t => {
  const agents = new RegisteredAgentStore(), root = await temporary(t);
  await agents.put(role(), 0);
  const profile = { id: 'qa:warehouse', pluginId: 'qa', name: 'CardBush', root, description: 'Review', prompt: 'Plugin instructions', tools: [] };
  let roles = [profile];
  const f = fixture(agents, root, result, { loadPluginAgents: async () => roles });
  const agent_id = 'plugin:qa:warehouse', prompt = 'Verify';
  for (const tool of ['subagent', 'list_subagent_options']) {
    assert.equal('agent_type' in f.registry.resolve(tool).definition.inputSchema.properties, false);
    assert.equal((await f.call(tool, { agent_type: profile.id, ...(tool === 'subagent' && { prompt }) })).kind, 'failed');
  }
  const input = { agent_id, prompt };
  for (const extra of [{ mode: 'fork' }, { system_prompt: 'override' }, { allowed_tools: ['write_file'] }, { target_agent: 'other' }])
    assert.equal((await f.call('subagent', { ...input, ...extra })).kind, 'failed');
  assert.equal((await f.call('subagent', input, { ...f.parent, metadata: { toolExecutionPolicy: 'web_restricted' } })).kind, 'failed');
  assert.equal(f.requests.length, 0);
  const first = await f.call('subagent', input);
  assert.equal(first.kind, 'returned', JSON.stringify(first));
  const task_id = first.result.taskId;
  assert.equal(first.result.agentProfileId, agent_id);
  assert.equal(f.requests[0].metadata.registeredAgentId, undefined);
  assert.equal(f.requests[0].metadata.pluginAgentId, profile.id);
  assert.doesNotMatch(JSON.stringify(f.requests[0].prefixMessages), /Private parent history|Parent-only/);
  assert.deepEqual(f.requests[0].tools, []);
  assert.equal((await f.call('subagent', { task_id, prompt })).kind, 'returned');
  assert.deepEqual(f.requests[1].prefixMessages, f.requests[0].prefixMessages);
  roles = [{ ...profile, tools: ['Read'] }];
  assert.equal((await f.call('subagent', { task_id, prompt })).kind, 'failed');
  roles = [];
  for (const args of [input, { task_id, prompt }, { task_id, prompt, recovery_mode: 'restart' }])
    assert.equal((await f.call('subagent', args)).kind, 'failed');
  assert.equal(f.requests.length, 2);
  assert.equal((await f.call('subagent', { agent_id: 'warehouse', prompt })).kind, 'returned');
  assert.equal(f.requests[2].metadata.registeredAgentId, 'warehouse');
});

for (const plugin of [false, true]) test(`${plugin ? 'plugin' : 'saved Agent'} disable blocks new guidance and queued execution while the original child finishes`, { timeout: 8000 }, async t => {
  const root = await temporary(t), agents = new RegisteredAgentStore();
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  let guided = 0, inherited = 0, responses = 0;
  const roles = [{ id: 'qa:warehouse', pluginId: 'qa', name: 'warehouse', root, description: 'Review', prompt: 'Review only' }];
  const f = fixture(agents, root, async request => { entered.resolve(); await resume.promise; return result(request); },
    { asyncDispatch: true, loadPluginAgents: async () => roles, inheritBrowserScope: async () => { inherited++; },
      localControl: async () => { responses++; return { accepted: true }; },
      guideChild: async () => { guided++; return { accepted: true }; } });
  await agents.put(role(), 0);
  const first = await f.call('subagent', { agent_id: plugin ? 'plugin:qa:warehouse' : 'warehouse', prompt: 'Check' });
  await entered.promise;
  const follow = delivery => f.call('subagent', { task_id: first.result.taskId, delivery, prompt: 'More work' });
  const queued = await follow('queue');
  assert.equal(queued.kind, 'returned');
  const answer = interactionId => f.call('subagent', { task_id: first.result.taskId, response: { kind: 'answer', interactionId, text: 'Yes' } });
  assert.equal((await answer('active')).kind, 'returned');
  assert.equal(responses, 1);
  const priorGrants = inherited;
  if (plugin) roles.length = 0;
  else await agents.put({ ...role(), enabled: false }, 1);
  try {
    assert.equal((await follow('insert')).kind, 'failed');
    assert.equal((await follow('queue')).kind, 'failed');
    assert.equal((await answer('disabled')).kind, 'failed');
    assert.equal(responses, 1);
    assert.equal(guided, 0);
    assert.equal(inherited, priorGrants);
  } finally { resume.resolve(); }
  for (const receipt of [first, queued]) await f.tasks.waitForCompletion('parent', receipt.result.taskId, AbortSignal.timeout(3000));
  assert.equal(f.tasks.get('parent', first.result.taskId).status, 'completed');
  assert.equal(f.tasks.get('parent', queued.result.taskId).status, 'failed');
  assert.equal(f.requests.length, 1);
});

test('registered clean identities persist, reject stale edits and stay separate from fork snapshots', async t => {
  const root = await temporary(t), agents = new RegisteredAgentStore(join(root, 'roles')), f = fixture(agents, root);
  const saved = await f.call('subagent', { action: 'save', expected_revision: 0, agent: role() });
  assert.equal(saved.kind, 'returned'); assert.equal(saved.result.revision, 1);
  assert.equal(saved.result.reference, '[@Warehouse](cardbush-reference://agent?id=warehouse&title=Warehouse)');
  const restored = new RegisteredAgentStore(join(root, 'roles'));
  assert.equal((await restored.get('warehouse')).definition.system_prompt, role().system_prompt);
  await assert.rejects(restored.put(role(), 0), /changed/);
  const options = await f.call('list_subagent_options', {});
  assert.equal(options.result.registered_agents[0].id, 'warehouse');
  assert.equal(options.result.registered_agents[0].reference, saved.result.reference);
  const clean = await f.call('subagent', { agent_id: 'warehouse', prompt: 'Check SKU 10' });
  assert.equal(clean.kind, 'returned', JSON.stringify(clean));
  assert.equal(clean.result.mode, 'clean');
  assert.equal(clean.result.agentName, 'Warehouse');
  assert.equal(clean.result.agentProfileId, 'registered:warehouse');
  assert.deepEqual(clean.result.agentConfiguration, { id: 'warehouse', name: 'Warehouse', revision: 1 });
  assert.equal(f.tasks.get('parent', clean.result.taskId).agentName, 'Warehouse');
  const first = f.requests[0];
  assert.deepEqual(first.prefixMessages.filter(message => message.role === 'system'), [{ role: 'system', content: role().system_prompt }]);
  assert.ok(!first.prefixMessages.some(message => message.name === 'outcome_verification'));
  assert.doesNotMatch(JSON.stringify(first.prefixMessages), /Parent-only instructions|Private parent history/);
  assert.equal(first.metadata.registeredAgent.definition.id, 'warehouse');
  assert.equal(first.metadata.individuation.habits, false);
  assert.deepEqual(first.tools, []);
  await agents.put({ ...role(), system_prompt: 'Updated role' }, 1);
  const followup = await f.call('subagent', { task_id: clean.result.taskId, prompt: 'Continue checking this SKU' });
  assert.equal(followup.kind, 'returned', JSON.stringify(followup));
  assert.equal(f.requests[1].sessionId, first.sessionId);
  assert.deepEqual(f.requests[1].prefixMessages, first.prefixMessages, 'running conversations pin the original role revision');
  const next = await f.call('subagent', { mode: 'clean', agent_id: 'warehouse', prompt: 'A different order' });
  assert.equal(next.kind, 'returned'); assert.notEqual(f.requests[2].sessionId, first.sessionId);
  assert.equal(f.requests[2].prefixMessages[0].content, 'Updated role');
  const fork = await f.call('subagent', { prompt: 'Investigate independently' });
  assert.equal(fork.result.mode, 'fork');
  f.parent.messages.push({ role: 'user', content: 'Later parent message' });
  assert.ok(f.requests[3].prefixMessages.some(message => message.content === 'Parent-only instructions'));
  assert.ok(f.requests[3].prefixMessages.some(message => message.content === 'Private parent history'));
  assert.equal((await f.call('subagent', { mode: 'fork', agent_id: 'warehouse', prompt: 'mix modes' })).kind, 'failed');
});

test('overlapping dispatches pin the originally admitted configuration and isolate competing continuations', { timeout: 8000 }, async t => {
  const root = await temporary(t);
  const agents = new RegisteredAgentStore(join(root, 'roles'));
  const oldBatchStarted = Promise.withResolvers(), newBatchStarted = Promise.withResolvers();
  const releaseOld = Promise.withResolvers(), releaseNew = Promise.withResolvers(), releaseContinuation = Promise.withResolvers();
  const duplicatedResume = Promise.withResolvers();
  const oldCount = 8, newCount = 4;
  const f = fixture(agents, root, async request => {
    if (f.requests.length <= oldCount) {
      if (f.requests.length === oldCount) oldBatchStarted.resolve();
      await releaseOld.promise;
    } else if (f.requests.length <= oldCount + newCount) {
      if (f.requests.length === oldCount + newCount) newBatchStarted.resolve();
      await releaseNew.promise;
    } else {
      if (f.requests.length > oldCount + newCount + 1) duplicatedResume.resolve();
      await releaseContinuation.promise;
    }
    return result(request);
  });
  const pending = [];
  t.after(async () => {
    releaseOld.resolve(); releaseNew.resolve(); releaseContinuation.resolve();
    await Promise.allSettled(pending);
  });
  const start = (input, request) => {
    const operation = f.call('subagent', input, request);
    pending.push(operation);
    return operation;
  };
  const dispatch = (count, label) => Array.from({ length: count }, (_, i) =>
    start({ agent_id: 'warehouse', prompt: `${label} assignment ${i}` }));

  await agents.put(role(), 0);
  const oldBatch = dispatch(oldCount, 'Old');
  await Promise.race([oldBatchStarted.promise, ...oldBatch]);
  assert.equal(f.requests.length, oldCount);
  assert.ok(f.tasks.list('parent').every(task => task.status === 'running'));
  await agents.put({ ...role(), name: 'Inventory v2', system_prompt: 'Updated role' }, 1);

  const newBatch = dispatch(newCount, 'New');
  await Promise.race([newBatchStarted.promise, ...newBatch]);
  assert.equal(f.requests.length, oldCount + newCount);
  assert.equal(new Set(f.requests.map(request => request.sessionId)).size, oldCount + newCount);

  releaseNew.resolve();
  const newer = await Promise.all(newBatch);
  assert.equal(f.tasks.list('parent').filter(task => task.status === 'running').length, oldCount);
  releaseOld.resolve();
  const older = await Promise.all(oldBatch);
  for (const [batch, revision, name, systemPrompt] of [
    [older, 1, 'Warehouse', role().system_prompt], [newer, 2, 'Inventory v2', 'Updated role'],
  ]) {
    for (const receipt of batch) {
      assert.equal(receipt.kind, 'returned', JSON.stringify(receipt));
      const task = f.tasks.get('parent', receipt.result.taskId);
      assert.deepEqual(receipt.result.agentConfiguration, { id: 'warehouse', name, revision });
      assert.deepEqual(task.agentConfiguration, receipt.result.agentConfiguration);
      assert.equal(f.saved.get(task.childSessionId).prefixMessages[0].content, systemPrompt);
    }
  }

  const original = f.tasks.get('parent', older[0].result.taskId);
  const foreign = await start({ task_id: original.taskId, prompt: 'Other owner' }, { ...f.parent, sessionId: 'other' });
  assert.equal(foreign.kind, 'failed');
  assert.equal(f.tasks.list('other').length, 0);

  const pair = ['First follow-up', 'Competing follow-up'].map(prompt => start({ task_id: original.taskId, prompt }));
  const firstReceipt = await Promise.race([...pair, duplicatedResume.promise]);
  assert.equal(firstReceipt?.kind, 'failed', 'only one contender can reach the running child');
  releaseContinuation.resolve();
  const completions = (await Promise.all(pair)).filter(receipt => receipt.kind === 'returned');
  assert.equal(completions.length, 1);
  assert.equal(f.requests.length, oldCount + newCount + 1);
  const continuation = f.tasks.get('parent', completions[0].result.taskId);
  assert.equal(continuation.childSessionId, original.childSessionId);
  assert.deepEqual(continuation.agentConfiguration, original.agentConfiguration);
  assert.equal(f.saved.get(original.childSessionId).prefixMessages[0].content, role().system_prompt);

  await agents.put({ ...role(), enabled: false }, 2);
  assert.equal((await start({ task_id: original.taskId, delivery: 'queue', prompt: 'Disabled configuration' })).kind, 'failed');
  assert.equal((await start({ agent_id: 'warehouse', prompt: 'Disabled configuration' })).kind, 'failed');
  assert.equal(f.tasks.list('parent').length, oldCount + newCount + 1);
});

test('read-only employee guard is enforced at tool admission, including hidden mutation attempts', async t => {
  const root = await temporary(t), agents = new RegisteredAgentStore(), f = fixture(agents, root);
  await agents.put({ ...role(), guards: ['read_only'] }, 0);
  await f.call('subagent', { agent_id: 'warehouse', prompt: 'Inspect stock' });
  const request = f.requests[0];
  assert.equal(childAgentToolDenial(request, { definition: { name: 'write_file' }, manifest: { mutating: true } }).code, 'registered_agent_read_only');
  assert.equal(childAgentToolDenial(request, { definition: { name: 'terminal_exec' }, manifest: { mutating: true } }).code, 'registered_agent_read_only');
  assert.equal((await f.call('subagent', { action: 'save', expected_revision: 0, agent: { ...role('hooks'), hooks: ['unknown:hook'] } })).kind, 'failed');
});

test('native host exposes Team and employee management without installing a plugin', async t => {
  const root = await temporary(t);
  const host = new InMemoryRuntimeHost({ dataRoot: root, provider: { id: 'fixture', async *stream() { throw Error('No model required'); } } });
  assert.ok(host.capabilities().features.includes('native_team_workflows'));
  assert.ok(host.capabilities().features.includes('registered_clean_agents'));
  await host.sendCommand({ kind: AGENT_REGISTRY_COMMAND, payload: { action: 'save', definition: role(), expected_revision: 0 } });
  const employee = await host.sendCommand({ kind: AGENT_REGISTRY_COMMAND, payload: { action: 'get', agent_id: 'warehouse' } });
  assert.equal(employee.definition.name, 'Warehouse');
  await assert.rejects(host.sendCommand({ kind: AGENT_REGISTRY_COMMAND, payload: { action: 'get', agent_id: 'missing' } }), /unavailable/);
  await host.sendCommand({ kind: TEAM_WORKFLOW_COMMAND, payload: { action: 'save', definition: { id: 'stock', name: 'Stock', nodes: [{ id: 'check', agent_id: 'warehouse', prompt: 'Check stock' }] }, expected_revision: 0 } });
  const result = await host.sendCommand({ kind: TEAM_WORKFLOW_COMMAND, payload: { action: 'list' } });
  assert.equal(result.teams[0].definition.nodes[0].agent_id, 'warehouse');
  const remove = () => host.sendCommand({ kind: AGENT_REGISTRY_COMMAND, payload: { action: 'delete', agent_id: 'warehouse', expected_revision: 1 } });
  await assert.rejects(remove(), /used by a saved team|被已保存的团队/);
  await host.sendCommand({ kind: 'runtime.collect_cache', payload: {} });
  assert.equal((await host.sendCommand({ kind: AGENT_REGISTRY_COMMAND, payload: { action: 'list' } })).length, 1);
  await host.sendCommand({ kind: TEAM_WORKFLOW_COMMAND, payload: { action: 'delete', team_id: 'stock', expected_revision: 1 } });
  await remove();
  assert.deepEqual(await host.sendCommand({ kind: AGENT_REGISTRY_COMMAND, payload: { action: 'list' } }), []);
  await host.sendCommand({ kind: 'runtime.shutdown', payload: {} });
});
