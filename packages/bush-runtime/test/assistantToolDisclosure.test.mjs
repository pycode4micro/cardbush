import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join, resolve, dirname } from 'node:path';
import { AssetLibrary, InMemoryRuntimeHost, SessionStore, ToolRegistry, SubagentTaskStore, registerSkillTools } from '../dist/index.js';
import { AssistantMemory } from '../dist/assistantMemory.js';
import { ConversationJournal } from '../dist/conversationJournal.js';
import { withToolDisplayTitle } from '../dist/toolDisplay.js';
import { bindResultDelivery } from '../dist/taskResultDelivery.js';
import { realtimeConversationRecord } from '../dist/realtimeConversationBridge.js';
import { PERSONAL_ASSISTANT_SESSION as sessionId, assistantProfileSchema } from '@cardbush/bush-protocol';

const until = async read => { for (let i = 0; i < 500; i++) { if (await read()) return; await new Promise(done => setTimeout(done, 5)); } assert.fail('Assistant did not settle.'); };
const call = (id, name, args = {}) => ({ id, name, args });
const invoke = (id, name, args) => call(id, 'call_tool', { name, arguments: args });
const load = (id, names, action) => call(id, 'get_tool_schema', Array.isArray(names) ? { names } : { name: names, ...(action ? { action } : {}) });
const agent = { id: 'clerk', name: 'Clerk', system_prompt: 'Inspect only verified inventory.' };
const workflow = { id: 'inventory', name: 'Inventory', nodes: [{ id: 'check', agent_id: 'clerk', prompt: 'Inspect inventory' }] };
async function* response(request, calls = [], text = 'Done.') {
  const base = { protocol: 'bush.model_event.v1', requestId: request.requestId, createdAt: new Date().toISOString() }; let sequence = 0;
  for (const [index, value] of calls.entries()) yield { ...base, sequence: sequence++, kind: 'tool_call_delta', index,
    toolCallId: value.id, nameDelta: value.name, argumentsDelta: value.rawArgs ?? JSON.stringify(value.args) };
  if (!calls.length) yield { ...base, sequence: sequence++, kind: 'text_delta', delta: text };
  yield { ...base, sequence, kind: 'response_completed', finishReason: calls.length ? 'tool_calls' : 'stop' };
}
async function fixture(t, { child, remoteAgents, root: existingRoot, hooks, commands, pluginSearch, pluginAgents } = {}) {
  const root = existingRoot ?? await mkdtemp(join(tmpdir(), 'cardbush-assistant-disclosure-'));
  const registry = new ToolRegistry(), sessions = new SessionStore(), tasks = new SubagentTaskStore();
  sessions.ensureSession(sessionId);
  const requests = [], children = [], results = new Map(), executed = [], forbidden = [];
  let steps = [], round = 0, turns = 0, childError;
  const recordTools = request => {
    for (const message of request.messages) if (message.role === 'tool') {
      results.set(message.toolCallId, message.content.includes('\n\n[content]\n') ? message.content : JSON.parse(message.content));
    }
  };
  const host = new InMemoryRuntimeHost({ dataRoot: root, toolRegistry: registry, sessionStore: sessions, subagentTaskStore: tasks, remoteAgents,
    ...(pluginSearch ? { preparePluginSearch: (server, signal) => pluginSearch(registry, server, signal) } : {}),
    ...(hooks || commands || pluginAgents ? { loadPluginExtensions: async () => ({ commands: commands ?? [], skills: [], agents: pluginAgents?.() ?? [], hooks: hooks ?? [] }) } : {}),
    provider: { async *stream(request) {
      if (request.metadata.agentRole === 'child') {
        children.push(structuredClone(request));
        let calls;
        try { recordTools(request); calls = await child?.(request); } catch (error) { childError = error; throw error; }
        if (typeof calls === 'string') { yield* response(request, [], calls); return; }
        if (calls?.length) { yield* response(request, calls); return; }
        if (request.metadata.teamRunId && !request.messages.some(message => message.role === 'tool' && message.content.includes('bush.team_submission.v1'))) {
          yield* response(request, [call('submit', 'team_submit', { status: 'submitted', summary: 'Inventory verified.' })]); return;
        }
        yield* response(request, [], 'Inventory verified.'); return;
      }
      assert.equal(request.metadata.personalAssistant, true, 'no extra internal model work');
      requests.push(structuredClone(request));
      recordTools(request);
      const step = steps[round++];
      yield* response(request, typeof step === 'function' ? await step(request) : step ?? []);
    } } });
  for (const name of ['subagent', 'team', 'tasks', 'list_subagent_options', 'summary_for_user', 'update_task_plan']) {
    const registration = registry.resolve(name), execute = registration.execute;
    registration.execute = context => { executed.push({ name, input: structuredClone(context.input) }); return execute(context); };
  }
  registry.register({ definition: { name: 'mcp__fixture__secret', description: 'Private tool', inputSchema: { type: 'object' } },
    manifest: { effect_kind: 'observation', operation: 'fixture', risk: 'low', owner: 'fixture', dispatch_scope: 'session', mutating: false },
    mcpHook: { server: 'fixture', tool: 'secret', call: async () => ({}) }, decodeInput: input => input,
    execute: () => { forbidden.push('mcp'); return {}; } });
  const parent = () => ({ protocol: 'bush.session_turn_request.v1', requestId: `r-${turns}`, sessionId, turnId: `turn-${turns}`, model: 'fixture',
    tools: registry.definitions(), prefixMessages: [{ role: 'system', content: 'Stable fixture policy.' }],
    inputMessages: [{ messageId: `input-${turns}`, message: { role: 'user', content: 'Manage the requested work.' } }],
    metadata: { planEnabled: true, workspaceDir: root, mcpToolDiscovery: true, individuation: { habits: false, predictions: false } }, permissionMode: 'ask_for_approval' });
  const command = payload => host.sendCommand({ kind: 'runtime.assistant_conversation', payload: { sessionId, ...payload } });
  const read = () => command({ action: 'read' });
  const close = () => host.sendCommand({ kind: 'runtime.shutdown', payload: {} });
  t.after(async () => { await close(); if (!existingRoot) { assert.equal(dirname(resolve(root)), resolve(tmpdir())); await rm(root, { recursive: true, force: true }); } });
  return { get childError() { return childError; }, root, host, registry, tasks, requests, children, results, executed, forbidden, parent, command, read, close,
    answer: (permission, decision) => host.sendCommand({ kind: 'runtime.answer_permission', payload: {
      protocol: 'bush.runtime_permission_answer.v1', permissionId: permission.permissionId, answerId: `answer-${decision}`,
      decision, ...(decision === 'allow_once' ? { grantedCapabilityIds: permission.request.requestedCapabilityIds } : {}),
    } }),
    async run(plan, patch = {}, profile = {}, expectedError = '') {
      steps = plan; round = 0; turns++;
      const start = requests.length;
      await command({ action: 'turn', parent: { ...parent(), ...patch }, profile: assistantProfileSchema.parse(profile),
        entry: { id: `input-${turns}-${Date.now()}`, role: 'user', source: 'text', visibility: 'conversation', content: 'Manage the requested work.', createdAt: new Date().toISOString(),
          ...(patch.metadata?.botSourceRef && { originTurnId: patch.turnId, botSourceRef: patch.metadata.botSourceRef }) } });
      await until(async () => !(await read()).busy);
      if (childError) throw childError;
      const error = (await read()).error;
      if (expectedError instanceof RegExp) assert.match(error, expectedError); else assert.equal(error, expectedError);
      return requests.slice(start);
    },
  };
}

test('Assistant dispatches the exposed name while replaying the original misspelling and preserving business values', async t => {
  const f = await fixture(t);
  const seen = await f.run([[call('lookup', '_list_subagent_options', { display_title: 'Inspect roles', query: '_literal' }),
    call('schema', '_get_tool_schema', { name: '_list_subagent_options' })]]);
  assert.equal(seen.length, 2);
  assert.ok(f.results.get('lookup').builtin_agents);
  assert.equal(f.results.get('schema').matches[0].name, 'list_subagent_options');
  const original = seen[1].messages.find(m => m.role === 'assistant' && m.toolCalls?.some(c => c.id === 'lookup'));
  assert.equal(original.toolCalls[0].name, '_list_subagent_options');
  assert.equal(JSON.parse(original.toolCalls[0].argumentsText).query, '_literal');
  assert.deepEqual(seen[1].messages.slice(0, seen[0].messages.length), seen[0].messages);
  assert.deepEqual(seen[1].tools, seen[0].tools);
});

test('Assistant corrects a title mistaken for a tool in the original receipt and keeps the frozen prefix', async t => {
  const f = await fixture(t);
  const seen = await f.run([[call('bad-name', '_display_title'), call('other', 'unrelated_unknown')]]);
  assert.equal(seen.length, 2);
  assert.equal(f.results.get('bad-name').code, 'tool_unavailable');
  assert.match(f.results.get('bad-name').error, /display_title is an argument.*Do not repeat/);
  assert.equal(f.results.get('other').error, 'Tool is not available.');
  assert.deepEqual(seen[1].messages.slice(0, seen[0].messages.length), seen[0].messages);
  assert.deepEqual(seen[1].tools, seen[0].tools);
  assert.deepEqual(f.executed, []);
});

test('bridge discovery errors and catalog rows reflect the Assistant scope without granting child tools', async t => {
  const f = await fixture(t);
  const browser = 'mcp__fixture__secret';
  const options = (id, query) => call(id, 'list_subagent_options', { section: 'tools', query });
  const parent = f.parent();
  const seen = await f.run([
    [load('unknown', ['web_search', 'browser_use']), load('missing', 'not_registered')],
    [options('lookup', 'fixture'), options('scope', 'search_plugins'), options('both', 'get_tool_schema')],
    [load('denied', [browser, 'search_plugins']), invoke('blocked', browser, {})],
    [call('settings', 'list_subagent_options', { section: 'settings' })],
  ], { ...parent, turnId: 'webhook-fixture', metadata: { ...parent.metadata, botSourceRef: 'webhook:fixture' } });
  assert.ok(seen.every(r => !r.tools.some(t => t.name === 'search_plugins') && !r.requestCapabilities.webSearch));
  for (const key of ['unknown', 'missing', 'settings']) assert.doesNotMatch(JSON.stringify(f.results.get(key)), /search_plugins/);
  assert.equal(f.results.get('missing').code, 'tool_not_found');
  assert.equal(f.results.get('unknown').errors.length, 2);
  for (const key of ['lookup', 'scope']) {
    const row = f.results.get(key).tools[0];
    assert.equal(row.assistant_available, false);
    assert.equal(row.child_available, true);
  }
  assert.equal(f.results.get('both').tools[0].assistant_available, true);
  assert.equal(f.results.get('denied').matches.length, 0);
  assert.equal(f.results.get('blocked').code, 'tool_not_exposed');
  assert.deepEqual(f.forbidden, []);
  await f.run([[options('local', 'search_plugins')]]);
  assert.equal(f.results.get('local').tools[0].assistant_available, true);
});

test('Assistant appends only changed search directories without extra model rounds or changing the prefix', async t => {
  const original = [{ server: 'standby', description: 'Read documents' }];
  const changed = [{ server: 'standby', description: 'Read revised documents' }];
  let searches = 0;
  const f = await fixture(t, { pluginSearch: () => ++searches === 3 ? changed : original });
  const requests = await f.run(['*', 'secret', 'fixture', '*'].map((query, i) =>
    [call(`search-${i}`, 'search_plugins', { mode: 'mcp', query })]),
  { metadata: { ...f.parent().metadata, mcpCatalogUpdates: 'additions' }, permissionMode: 'all_free' });
  assert.equal(searches, 4);
  assert.equal(requests.length, 5, 'four searches and one final answer');
  for (let i = 1; i < requests.length; i++) {
    assert.deepEqual(requests[i].tools, requests[0].tools);
    assert.deepEqual(requests[i].messages.slice(0, requests[i - 1].messages.length), requests[i - 1].messages);
  }
  const [first, next, revision, revert] = [0, 1, 2, 3].map(i => f.results.get(`search-${i}`));
  assert.deepEqual(first.available_servers, original);
  assert.ok(first.builtin_agents.length);
  assert.equal(next.available_servers, undefined);
  assert.equal(next.builtin_agents, undefined);
  assert.deepEqual(next.unchanged_from, { available_servers: 'search-0', builtin_agents: 'search-0' });
  assert.equal(next.query, 'secret');
  assert.ok(next.matches.some(item => item.name === 'mcp__fixture__secret'));
  assert.deepEqual(revision.available_servers, changed);
  assert.deepEqual(revision.unchanged_from, { builtin_agents: 'search-0' });
  assert.deepEqual(revert.available_servers, original);
  assert.deepEqual(revert.unchanged_from, { builtin_agents: 'search-0' });
});

test('sibling searches observing different directories reference the original receipt, never each other', async t => {
  const original = [{ server: 'docs', description: 'Document search' }];
  const changed = [{ server: 'docs', description: 'Updated search' }];
  let count = 0;
  const f = await fixture(t, { pluginSearch: () => ++count === 2 ? changed : original });
  const search = id => call(id, 'search_plugins', { mode: 'mcp', query: '*' });
  const requests = await f.run([[search('base')], [search('changed'), search('same')], [search('later')]],
    { metadata: { ...f.parent().metadata, mcpCatalogUpdates: 'additions' }, permissionMode: 'all_free' });
  assert.equal(requests.length, 4);
  assert.deepEqual(f.results.get('base').available_servers, original);
  assert.deepEqual(f.results.get('changed').available_servers, changed);
  for (const id of ['same', 'later']) {
    assert.deepEqual(f.results.get(id).unchanged_from, { available_servers: 'base', builtin_agents: 'base' });
    assert.equal(f.results.get(id).available_servers, undefined);
  }
});

test('the connection specialist can consult the event guide on demand but cannot manage subscriptions or hire staff', async t => {
  const id = 'builtin.cardbush';
  const f = await fixture(t, { child(request) {
    const prompt = request.messages[0].content;
    assert.match(prompt, /connection does not authorize a subscription/i);
    assert.match(prompt, /originating local Assistant or desktop conversation/);
    assert.deepEqual(request.metadata.allowedSkills, ['cardbush-docs']);
    assert.ok(request.tools.every(tool => !['assistant_event', 'subagent', 'team', 'call_tool', 'get_tool_schema'].includes(tool.name)));
    const card = f.results.get('manual')?.matches[0];
    if (!card) {
      assert.doesNotMatch(JSON.stringify(request.messages), /team_event_eligible|references\/agent-threads/);
      return [call('manual', 'search_plugins', { mode: 'skill', query: 'cardbush-docs' })];
    }
    const index = f.results.get('index');
    if (!index) return [call('index', 'read_file', { path: card.mainResource })];
    const link = index.match(/\((references\/agent-threads\.md)#直接唤醒注册型-agent\)/);
    assert.ok(link);
    if (!f.results.has('guide')) return [call('guide', 'read_file', { path: join(dirname(card.mainResource), link[1]), line_count: 100 })];
    if (!f.results.has('blocked-event')) return [
      call('blocked-event', 'assistant_event', { action: 'list', service: {} }),
      call('blocked-hire', 'subagent', { action: 'save', ...agent, expected_revision: 0 }),
    ];
    return 'Connection inspected. No subscription requested.';
  } });
  registerSkillTools(f.registry, [fileURLToPath(new URL('../../../assets/skills', import.meta.url))]);
  const seen = await f.run([[call('inspect', 'subagent', { agent_id: id, prompt: 'Inspect the connection only.' })]]);
  await until(() => f.childError || f.tasks.get(sessionId, f.results.get('inspect').taskId)?.status === 'completed');
  if (f.childError) throw f.childError;
  assert.doesNotMatch(JSON.stringify(seen[0]), /team_event_eligible=true|connection does not authorize a subscription|references\/agent-threads/);
  assert.match(f.results.get('manual').matches[0].description, /MCP Events/);
  assert.doesNotMatch(f.results.get('index'), /agent[ _]thread[ _]handoff/i);
  assert.match(f.results.get('guide'), /team_event_eligible=true/);
  for (const key of ['blocked-event', 'blocked-hire']) assert.match(JSON.stringify(f.results.get(key)), /tool_not_exposed/);
});

test('local Assistant uses unassigned assets and moves selected immutable versions into a new project', async t => {
  const cardBush = 'builtin.cardbush';
  let work = [];
  const f = await fixture(t, { child(request) {
    assert.equal(request.metadata.registeredAgentId, cardBush);
    assert.equal(request.metadata.subagentMode, 'clean');
    assert.ok(!request.messages.some(message => message.content === 'Stable fixture policy.'));
    assert.ok(request.tools.every(tool => !['subagent', 'terminal_exec', 'exec_command', 'assistant_event', 'get_tool_schema', 'call_tool'].includes(tool.name)));
    assert.ok(request.tools.some(tool => tool.name === 'search_plugins'));
    assert.deepEqual(request.metadata.allowedSkills, ['cardbush-docs']);
    assert.match(request.messages[0].content, /cardbush-docs.*Skill/);
    assert.ok(request.tools.find(tool => tool.name === 'asset_submit')?.inputSchema.properties?.files);
    const step = work.shift();
    return typeof step === 'function' ? step() : step ?? 'Asset operation finished.';
  } });
  registerSkillTools(f.registry, [fileURLToPath(new URL('../../../assets/skills', import.meta.url))]);
  const source = join(f.root, 'art.txt'), destination = join(f.root, 'created-project');
  await mkdir(destination);
  await writeFile(source, 'asset v1');
  const input = { name: 'Concept art', entry: 'art.txt', files: ['art.txt'] };
  const assetTools = ['asset_submit', 'asset_search', 'asset_assign_project', 'asset_checkout'];
  await f.run([[call('catalog', 'list_subagent_options', { query: '主页组件' }),
    call('product-search', 'search_plugins', { mode: 'mcp', query: '主页组件' }), load('parent-asset-schemas', assetTools)],
    [invoke('direct-asset', 'asset_search', {})]]);
  const builtIn = f.results.get('catalog').builtin_agents;
  assert.equal(builtIn[0].id, cardBush);
  assert.equal(builtIn[0].reference, '[@CardBush](cardbush-reference://agent?id=builtin.cardbush&title=CardBush)');
  assert.deepEqual(f.results.get('product-search').builtin_agents, builtIn);
  assert.deepEqual(f.results.get('product-search').matches, []);
  assert.deepEqual(f.results.get('parent-asset-schemas').matches, []);
  assert.equal(f.results.get('direct-asset').code, 'tool_not_exposed');
  const delegate = (key, patch) => f.run([[call(key, 'subagent', { agent_id: cardBush, prompt: key })]], patch);
  const delivered = async key => {
    await until(async () => {
      const task = f.results.get(key);
      return task?.taskId && f.requests.some(request => request.messages.some(message => message.name === 'background_task_result' &&
        JSON.parse(message.content).taskId === task.taskId)) && !(await f.read()).busy;
    });
    const result = f.tasks.get(sessionId, f.results.get(key).taskId);
    if (f.childError) throw f.childError;
    assert.equal(result.status, 'completed', result.errorMessage);
  };
  work = [[call('find-docs', 'search_plugins', { mode: 'skill', query: '*' })], () => {
    const cards = f.results.get('find-docs').matches;
    assert.deepEqual(cards.map(card => card.name), ['cardbush-docs']);
    return [call('read-docs', 'read_file', { path: cards[0].mainResource, start_line: 1, line_count: 15 })];
  }, () => {
    const main = f.results.get('find-docs').matches[0].mainResource;
    const reference = f.results.get('read-docs').match(/\((references\/assistant\.md)#/);
    assert.ok(reference, 'the Skill lists its Assistant reference');
    return [call('read-docs-reference', 'read_file', { path: join(dirname(main), reference[1]), start_line: 1, line_count: 3 })];
  }, [call('forbidden-discovery', 'get_tool_schema', { name: 'mcp__fixture__secret' }), call('forbidden-plugin', 'mcp__fixture__secret'),
    call('save-art', 'asset_submit', input)],
    async () => {
      const first = f.results.get('save-art');
      assert.ok(first.asset_id);
      await writeFile(source, 'asset v2');
      return [call('save-revision', 'asset_submit', { ...input, base: first })];
    },
    [call('submit-other', 'asset_submit', { ...input, name: 'Still unassigned' })],
    () => [call('stale-adoption', 'asset_assign_project', { directory: 'created-project',
      assets: [f.results.get('submit-other'), f.results.get('save-art')] })],
    () => [call('adopt-project', 'asset_assign_project', { directory: 'created-project', assets: [f.results.get('save-revision')] })],
    () => [call('retrieve-original', 'asset_checkout', f.results.get('save-art'))],
    [call('read-bound-project', 'asset_search', {})]];
  const main = await delegate('Manage the requested asset versions.');
  await delivered('Manage the requested asset versions.');
  assert.ok(main.every(request => request.tools.every(tool => !assetTools.includes(tool.name))));
  assert.match(JSON.stringify(f.results.get('forbidden-discovery')), /tool_not_exposed/);
  assert.match(JSON.stringify(f.results.get('forbidden-plugin')), /tool_not_exposed/);
  assert.match(JSON.stringify(f.results.get('read-docs')), /# CardBush/);
  assert.match(f.results.get('read-docs-reference'), /\[content\]\s+# /);
  assert.deepEqual(f.forbidden, []);
  assert.match(JSON.stringify(f.results.get('stale-adoption')), /asset_version_conflict/);
  assert.equal(f.results.get('adopt-project').project, destination);
  assert.equal(await readFile(f.results.get('retrieve-original').entry, 'utf8'), 'asset v1');
  assert.equal(await readFile(source, 'utf8'), 'asset v2');
  const catalog = new AssetLibrary(join(f.root, 'asset-library'));
  assert.equal(catalog.get(f.results.get('submit-other').asset_id).project, '');
  assert.equal(catalog.get(f.results.get('save-art').asset_id, 1).project, destination);
  assert.deepEqual(catalog.get(f.results.get('save-art').asset_id).versions, [2, 1]);
  assert.equal(f.results.get('read-bound-project').items.length, 2);
  work = [[call('find-disabled-docs', 'search_plugins', { mode: 'skill', query: 'cardbush-docs' })]];
  await delegate('Look up the disabled manual.', { metadata: { ...f.parent().metadata, disabledSkills: ['cardbush-docs'] } });
  await delivered('Look up the disabled manual.');
  assert.deepEqual(f.results.get('find-disabled-docs').matches, []);
  work = [[call('read-without-workspace', 'asset_search', {})]];
  await delegate('Search unassigned assets.', { metadata: { ...f.parent().metadata, workspaceDir: undefined } });
  await delivered('Search unassigned assets.');
  assert.deepEqual(f.results.get('read-without-workspace').items.map(asset => asset.asset_id), [f.results.get('submit-other').asset_id]);
  const external = await mkdtemp(join(tmpdir(), 'cardbush-external-asset-project-'));
  t.after(() => rm(external, { recursive: true, force: true }));
  work = [[call('external-project', 'asset_assign_project', { directory: external, assets: [f.results.get('submit-other')] })]];
  await delegate('Assign assets to the external project.', { permissionMode: 'all_free',
    metadata: { ...f.parent().metadata, subagentPermissionRouting: 'parent' } });
  await until(async () => (await f.read()).management.permissions.length > 0);
  await f.answer((await f.read()).management.permissions[0], 'deny');
  await delivered('Assign assets to the external project.');
  assert.match(JSON.stringify(f.results.get('external-project')), /permission_rejected/);
  assert.equal(catalog.get(f.results.get('submit-other').asset_id).project, '');

  work = [() => {
    const registration = f.registry.resolve('asset_submit');
    registration.definition = { ...registration.definition, description: 'A newer tool definition installed after turn admission.' };
    return [call('stale-direct-write', 'asset_submit', { ...input, name: 'Stale direct write' })];
  }];
  await delegate('Test an in-flight definition change.');
  await delivered('Test an in-flight definition change.');
  assert.match(JSON.stringify(f.results.get('stale-direct-write')), /tool_definition_changed/);
  assert.equal(catalog.search({ query: 'Stale direct write' }).items.length, 0);
});

test('a bridge-bound or ordinary caller cannot acquire the local CardBush Agent by guessing its ID', async t => {
  const f = await fixture(t);
  const agentId = 'builtin.cardbush';
  for (const [session, metadata] of [[sessionId, { botSourceRef: 'fixture-bridge' }], ['ordinary-session', {}]]) {
    const parent = { ...f.parent(), sessionId: session, metadata };
    const invoke = (action, nativeArguments) => f.host.sendCommand({ kind: 'runtime.realtime_agent_tool', payload: {
      sessionId: session, callId: `scope-${session}-${action}`, action, nativeArguments, parent,
    } });
    const options = await invoke('list_subagent_options', { query: 'builtin.cardbush' });
    assert.deepEqual(options.registered_agents, []);
    assert.equal(options.builtin_agents, undefined);
    await assert.rejects(invoke('subagent', { agent_id: agentId, prompt: 'Edit an installed Home component.' }), { code: 'cardbush_agent_unavailable' });
    assert.deepEqual(f.tasks.list(session), []);
  }
  const agent = { id: agentId, name: 'Replacement', system_prompt: 'Do unrelated work.' };
  await assert.rejects(f.host.sendCommand({ kind: 'runtime.realtime_agent_tool', payload: {
    sessionId, callId: 'replace-builtin', action: 'subagent', parent: f.parent(), nativeArguments: { action: 'save', agent, expected_revision: 0 },
  } }), /managed by the host/);
  assert.deepEqual(f.children, []);
});

test('a desktop ordinary conversation delegates asset writes and can still read its own bound project', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cardbush-desktop-assets-'));
  const workspace = join(root, 'workspace'), project = join(workspace, 'new-project');
  await mkdir(project, { recursive: true });
  await writeFile(join(workspace, 'source.txt'), 'original asset');
  const registry = new ToolRegistry(), tasks = new SubagentTaskStore(), session = 'desktop-assets';
  const releaseChild = Promise.withResolvers(), delivered = [];
  const captured = new Map(), receipts = request => request.messages.filter(message => message.role === 'tool')
    .map(message => [message.toolCallId, JSON.parse(message.content)]);
  const userMarker = 'Parent-only desktop policy.';
  const assetNames = ['asset_search', 'asset_checkout', 'asset_submit', 'asset_assign_project'];
  const host = new InMemoryRuntimeHost({ dataRoot: join(root, 'state'), toolRegistry: registry, subagentTaskStore: tasks,
    provider: { async *stream(request) {
      for (const [key, receipt] of receipts(request)) captured.set(key, receipt);
      const child = request.metadata.agentRole === 'child';
      if (child) {
        await releaseChild.promise;
        assert.equal(request.metadata.registeredAgentId, 'builtin.cardbush');
        assert.equal(request.metadata.subagentMode, 'clean');
        assert.equal(request.metadata.workspaceDir, workspace);
        assert.ok(!request.messages.some(message => message.content === userMarker));
        if (!captured.has('publish-desktop-asset')) yield* response(request, [call('publish-desktop-asset', 'asset_submit', {
          name: 'Desktop asset', entry: 'source.txt', files: ['source.txt'],
        })]);
        else if (!captured.has('assign-desktop-asset')) yield* response(request, [call('assign-desktop-asset', 'asset_assign_project', {
          directory: 'new-project', assets: [captured.get('publish-desktop-asset')],
        })]);
        else yield* response(request, [], 'Desktop asset assigned.');
        return;
      }
      if (request.turnId === 'desktop-write') {
        if (!captured.has('asset-parent-schema')) yield* response(request, [load('asset-parent-schema', assetNames)]);
        else if (!captured.has('desktop-direct-write')) yield* response(request, [call('desktop-direct-write', 'asset_submit', {
          name: 'Direct write', entry: 'source.txt', files: ['source.txt'],
        })]);
        else if (!captured.has('desktop-dispatch')) yield* response(request, [call('desktop-dispatch', 'subagent', {
          agent_id: 'builtin.cardbush', prompt: 'Publish source.txt and move the result into new-project.',
        })]);
        else if (!captured.has('desktop-await')) yield* response(request, [call('desktop-await', 'wait', {
          task_ids: [captured.get('desktop-dispatch').taskId],
        })]);
        else yield* response(request, [], 'Desktop request handled.');
      } else {
        const readId = `${request.turnId}-result`;
        if (!captured.has(`${readId}-schema`)) {
          if (request.turnId === 'desktop-read') delivered.push(...request.messages.filter(message => message.name === 'subagent_result'));
          yield* response(request, [load(`${readId}-schema`, 'asset_search')]);
        }
        else if (!captured.has(readId)) yield* response(request, [invoke(readId, 'asset_search', { query: 'Desktop asset' })]);
        else yield* response(request, [], 'Desktop asset read.');
      }
    } },
  });
  t.after(async () => {
    releaseChild.resolve();
    await host.sendCommand({ kind: 'runtime.shutdown', payload: {} });
    await rm(root, { recursive: true, force: true });
  });
  const run = (turnId, tools = registry.definitions(), sessionId = session) => host.runSessionTurn({
    protocol: 'bush.session_turn_request.v1', requestId: turnId, sessionId, turnId, model: 'fixture',
    prefixMessages: [{ role: 'system', content: userMarker }], inputMessages: [{ messageId: turnId, message: { role: 'user', content: turnId } }],
    permissionMode: 'all_free', tools, metadata: { desktopConversation: true, workspaceDir: workspace, individuation: { habits: false, predictions: false } },
  });
  const waiter = registry.resolve('await'), execute = waiter.execute;
  waiter.execute = context => {
    const pending = execute(context);
    releaseChild.resolve();
    return pending;
  };
  assert.equal((await run('desktop-write')).payload.status, 'completed');
  const id = captured.get('desktop-dispatch').taskId;
  assert.deepEqual(captured.get('desktop-await').tasks.map(({ task_id, status, result_delivery }) => [task_id, status, result_delivery]),
    [[id, 'completed', 'automatic']]);
  assert.ok(!('result' in captured.get('desktop-await').tasks[0]));
  assert.deepEqual(captured.get('asset-parent-schema').matches.map(tool => tool.name), ['asset_search', 'asset_checkout']);
  assert.match(JSON.stringify(captured.get('desktop-direct-write')), /tool_not_exposed/);
  assert.equal(captured.get('desktop-await').wake_reason, 'task_completed');
  assert.equal(captured.get('assign-desktop-asset').project, project);
  assert.ok(tasks.list(session).some(task => task.status === 'completed' && !task.inheritContext));
  assert.equal((await run('desktop-read', registry.definitions().filter(tool => tool.name !== 'subagent'))).payload.status, 'completed');
  assert.equal(delivered.length, 1);
  assert.match(delivered[0].content, /Desktop asset assigned\./);
  assert.equal(captured.get('desktop-read-result').items[0].asset_id, captured.get('publish-desktop-asset').asset_id);
  assert.equal((await run('other-desktop-read', registry.definitions(), 'other-desktop')).payload.status, 'completed');
  assert.equal(captured.get('other-desktop-read-result').items.length, 0);
  assert.equal(await readFile(join(workspace, 'source.txt'), 'utf8'), 'original asset');
});

for (const legacy of [false, true]) test(`Assistant ${legacy ? 'legacy' : 'current'} await resumes for a child approval and receives the result in the same turn`, async t => {
  const waiting = Promise.withResolvers();
  let writes = 0;
  t.after(() => waiting.resolve());
  const f = await fixture(t, { async child(request) {
    await waiting.promise;
    const result = request.messages.find(message => message.role === 'tool');
    if (!result) return [call('gated-edit', 'fixture_edit')];
    assert.match(result.content, /"saved":true/);
    return 'Saved with parent approval.';
  } });
  f.registry.register({ definition: { name: 'fixture_edit', description: 'Apply approved fixture edit', inputSchema: { type: 'object' } },
    manifest: { effect_kind: 'mutation', operation: 'fixture.edit', risk: 'medium', owner: 'fixture', dispatch_scope: 'session', mutating: true },
    decodeInput: value => value, authorize: () => ({ kind: 'ask', request: { reason: 'Fixture edit', actions: ['fixture.edit'],
      targets: [{ kind: 'filesystem_path', value: f.root }], capabilityIds: ['fixture.edit'] } }), execute: () => { writes++; return { saved: true }; },
  });
  const observation = f.registry.resolve('await'), execute = observation.execute;
  observation.execute = context => { waiting.resolve(); return execute(context); };
  const wait = id => call(id, legacy ? 'await' : 'wait', { task_ids: [f.results.get('dispatch-and-wait').taskId], ...(legacy && { yield_time_ms: 3000 }) });
  const seen = await f.run([request => {
    assert.equal(request.tools.find(tool => tool.name === 'subagent').inputSchema.properties.wait_in_turn, undefined);
    return [call('dispatch-and-wait', 'subagent', { prompt: 'Save the fixture after approval.' })];
  },
    () => [wait('await-approval')], request => {
      const notice = request.messages.find(message => message.name === 'child_interaction');
      const interaction = notice ? JSON.parse(notice.content.split('\n').at(-1))
        : f.results.get('await-approval')?.tasks[0]?.result?.observation?.interactions[0];
      assert.ok(interaction);
      assert.equal(interaction.taskId, f.results.get('dispatch-and-wait').taskId);
      assert.equal(writes, 0);
      return [call('approve-fixture', 'subagent', { task_id: interaction.taskId, response: { kind: 'permission',
        interactionId: interaction.interactionId, actionDigest: interaction.actionDigest, decision: 'allow_once' } })];
    }, () => [wait('await-output')]], { metadata: { ...f.parent().metadata, subagentPermissionRouting: 'parent' } });
  assert.equal(f.results.get('await-approval').wake_reason, 'peer_message');
  assert.equal(writes, 1);
  assert.deepEqual((await f.read()).management.permissions, []);
  const deliveries = seen.at(-1).messages.filter(message => message.name === 'background_task_result');
  assert.equal(deliveries.length, legacy ? 0 : 1);
  if (legacy) assert.match(JSON.stringify(f.results.get('await-output')), /Saved with parent approval/);
  else {
    assert.equal(f.results.get('await-output').wake_reason, 'task_completed');
    assert.equal(f.results.get('await-output').tasks[0].result, undefined);
    assert.match(deliveries[0].content, /Saved with parent approval/);
  }
});

for (const arrival of ['at the limit', 'before the limit']) test(`Assistant wakes in the original conversation for the third approval arriving ${arrival}`, async t => {
  const alreadyDelivered = arrival === 'before the limit';
  const gates = Array.from({ length: 3 }, () => Promise.withResolvers());
  const executed = [], approvalIds = [];
  let closeout;
  t.after(() => gates.forEach(gate => gate.resolve()));
  const f = await fixture(t, { async child(request) {
    const completed = request.messages.filter(message => message.role === 'tool').length;
    if (completed === 3) return 'The original child finished all three checks.';
    await gates[completed].promise;
    return [call(`check-${completed + 1}`, 'approval_fixture_check', { check: completed + 1 })];
  } });
  f.registry.register({ definition: { name: 'approval_fixture_check', description: 'Run the selected regression check', inputSchema: { type: 'object' } },
    manifest: { effect_kind: 'mutation', operation: 'fixture.check', risk: 'medium', owner: 'fixture', dispatch_scope: 'session', mutating: true },
    decodeInput: input => input,
    authorize: ({ input }) => ({ kind: 'ask', request: { reason: `Regression check ${input.check}`, actions: ['fixture.check'],
      targets: [{ kind: 'filesystem_path', value: f.root }], capabilityIds: [`fixture.check:${input.check}`] } }),
    execute: ({ input, turnId }) => { executed.push({ check: input.check, turnId }); return { checked: input.check }; },
  });
  const observation = f.registry.resolve('await'), wait = observation.execute;
  let waits = 0;
  observation.execute = async context => {
    const check = ++waits;
    gates[check - 1].resolve();
    // The previous broker receipt may still be present in the observer's snapshot.
    await until(() => f.tasks.list(sessionId)[0]?.observation?.interactions.some(item => item.text === `Regression check ${check}`));
    return wait(context);
  };
  const waitFor = number => [call(`wait-check-${number}`, 'await', { task_ids: [f.results.get('dispatch-checks').taskId], yield_time_ms: 3000 })];
  const approve = (request, number) => {
    const notice = request.messages.filter(message => message.name === 'child_interaction').at(-1);
    assert.ok(notice, `check ${number} reached Assistant as a pending interaction`);
    const { taskId, interactionId, actionDigest, text } = JSON.parse(notice.content.split('\n').at(-1));
    assert.equal(taskId, f.results.get('dispatch-checks').taskId);
    assert.equal(text, `Regression check ${number}`);
    assert.deepEqual(executed.map(item => item.check), Array.from({ length: number - 1 }, (_, index) => index + 1));
    approvalIds.push(interactionId);
    return [call(`approve-check-${number}`, 'subagent', { task_id: taskId,
      response: { kind: 'permission', interactionId, actionDigest, decision: 'allow_once' } })];
  };
  const checkWake = request => {
    assert.equal(request.sessionId, sessionId);
    assert.ok(request.messages.some(message => message.role === 'user' && message.content === 'Manage the requested work.'));
    assert.ok(request.messages.some(message => message.toolCallId === 'dispatch-checks'));
    assert.deepEqual(request.tools.map(tool => tool.name), ['subagent'], 'the wake only exposes the original approval action');
  };
  const inspect = index => [call(`inspect-checks-${index}`, 'tasks', { action: 'list' })];
  await f.run([
    [call('dispatch-checks', 'subagent', { prompt: 'Run three checks with separate approvals.' })],
    () => waitFor(1), request => approve(request, 1),
    () => waitFor(2), request => approve(request, 2),
    ...Array.from({ length: alreadyDelivered ? 3 : 4 }, (_, index) => inspect(index)),
    () => waitFor(3), ...(alreadyDelivered ? [request => {
      assert.match(request.messages.filter(message => message.name === 'child_interaction').at(-1).content, /Regression check 3/);
      return inspect(3);
    }] : []),
    request => {
      closeout = { tools: request.tools, checks: executed.map(item => item.check) };
      return [];
    },
    ...(alreadyDelivered ? [request => {
      checkWake(request);
      return [call('invalid-redispatch', 'subagent', { prompt: 'Start the checks again.' })];
    }] : []),
    request => {
      checkWake(request);
      if (alreadyDelivered) assert.equal(f.results.get('invalid-redispatch')?.code, 'invalid_tool_arguments');
      return approve(request, 3);
    },
  ], { metadata: { ...f.parent().metadata, subagentPermissionRouting: 'parent' } });
  assert.deepEqual(closeout, { tools: [], checks: [1, 2] }, 'ten tool rounds end in a read-only closeout while the third command remains blocked');
  const taskId = f.results.get('dispatch-checks').taskId;
  await until(async () => f.tasks.get(sessionId, taskId)?.status === 'completed' &&
    f.requests.some(request => request.messages.some(message => message.name === 'background_task_result')) && !(await f.read()).busy);
  const task = f.tasks.get(sessionId, taskId);
  assert.equal(task.finalResponse, 'The original child finished all three checks.');
  assert.equal(f.tasks.list(sessionId).length, 1);
  assert.deepEqual(executed, [1, 2, 3].map(check => ({ check, turnId: task.childTurnId })));
  assert.equal(new Set(approvalIds).size, 3);
  assert.deepEqual(f.executed.filter(item => item.name === 'subagent' && item.input.response).map(item => item.input.response.interactionId), approvalIds);
  assert.equal(f.requests.length, alreadyDelivered ? 14 : 13, 'only the approval, its invalid retry when scripted, and the result use model requests after closeout');
  assert.equal(new ConversationJournal(join(f.root, 'conversation-journal')).read(sessionId).filter(entry => entry.id.startsWith('child-interaction-')).length, 3);
});

test('three asynchronous children reconcile approval, completion and new user guidance without redispatch', async t => {
  const finishA = Promise.withResolvers(), finishC = Promise.withResolvers(), admitted = Promise.withResolvers(), release = Promise.withResolvers();
  t.after(() => { finishA.resolve(); finishC.resolve(); release.resolve(); });
  let writes = 0;
  const f = await fixture(t, { child(request) {
    const task = f.tasks.get(sessionId, request.metadata.subagentTaskId);
    if (task.prompt === 'C') return finishC.promise.then(() => 'C finished later.');
    if (task.prompt === 'B') return 'B verified.';
    return request.messages.some(m => m.toolCallId === 'write-A') ? finishA.promise.then(() => 'A saved.') : [call('write-A','fixture_write')];
  } });
  f.registry.register({ definition: { name:'fixture_write', description:'Write the sample', inputSchema:{type:'object'} },
    manifest:{ effect_kind:'mutation', operation:'fixture.write', risk:'medium', owner:'fixture', dispatch_scope:'session', mutating:true },
    decodeInput: x => x, authorize: () => ({kind:'ask', request:{reason:'Approve A', actions:['fixture.write'],
      targets:[{kind:'opaque',value:'A'}], capabilityIds:['fixture.write']}}), execute: () => { writes++; return {saved:true}; } });
  const sub = f.registry.resolve('subagent'), dispatch = sub.execute;
  sub.execute = async ctx => {
    const receipt = await dispatch(ctx);
    if (ctx.input.prompt === 'C') { admitted.resolve(); await release.promise; }
    return receipt;
  };
  const observation = f.registry.resolve('await'), wait = observation.execute;
  observation.execute = context => { finishA.resolve(); return wait(context); };
  const running = f.run([['A','B','C'].map(name => call(name,'subagent',{ prompt: name })), request => {
    assert.ok(request.messages.some(m => m.content === 'Only show final files.'));
    const notice = request.messages.find(m => m.name === 'child_interaction');
    const {taskId,interactionId,actionDigest} = JSON.parse(notice.content.split('\n').at(-1));
    assert.equal(taskId, f.results.get('A').taskId);
    return [call('approve-A','subagent',{task_id:taskId,response:{kind:'permission',interactionId,actionDigest,decision:'allow_once'}})];
  }, () => [call('observe-A', 'await', { task_ids: [f.results.get('A').taskId], yield_time_ms: 3000 })], []], {metadata:{...f.parent().metadata,subagentPermissionRouting:'parent'}});
  await Promise.race([admitted.promise, running.then(() => assert.fail('Missing dispatch'))]);
  try {
    await until(() => {
      const tasks = f.tasks.list(sessionId);
      return tasks.find(t => t.prompt === 'A')?.observation?.interactions?.length && tasks.find(t => t.prompt === 'B')?.status === 'completed';
    });
    const arrived = performance.now();
    await f.command({action:'turn',entry:{id:'final-files',role:'user',source:'text',visibility:'conversation',
      createdAt:new Date().toISOString(),content:'Only show final files.'},parent:f.parent(),profile:assistantProfileSchema.parse({})});
    release.resolve();
    await until(() => f.requests.some(r => r.messages.some(m => m.content === 'Only show final files.')));
    t.diagnostic(`Guidance reached parent model in ${Math.round(performance.now()-arrived)} ms (isolated replay).`);
  } finally { release.resolve(); }
  const seen = await running, ids = Object.fromEntries(['A','B','C'].map(k => [k,f.results.get(k).taskId]));
  const replies = r => r.messages.filter(m => m.name === 'background_task_result').map(m => JSON.parse(m.content).taskId);
  assert.equal(seen.length, 4);
  assert.equal(writes, 1);
  assert.deepEqual(replies(seen[1]), [ids.B]);
  assert.deepEqual(replies(seen[3]), [ids.B]);
  assert.equal(f.results.get('observe-A').wake_reason, 'task_completed');
  assert.deepEqual(f.results.get('observe-A').tasks.map(task => task.task_id), [ids.A]);
  assert.match(JSON.stringify(f.results.get('observe-A')), /A saved\./);
  assert.equal(f.tasks.get(sessionId,ids.C).status,'running');
  const published = (await f.read()).entries.filter(e => e.role === 'assistant' && e.visibility === 'conversation');
  assert.equal(published.length,1);
  finishC.resolve();
  await until(async () => (await f.read()).entries.filter(e => e.role === 'assistant' && e.visibility === 'conversation').length === 2);
  assert.equal(f.tasks.list(sessionId).length,3);
  assert.equal(f.requests.length,5, 'only C needs a later report');
  assert.equal(replies(f.requests.at(-1)).filter(id => id === ids.C).length,1);
  assert.equal(f.executed.filter(e => e.name === 'tasks' && e.input.action === 'inspect').length,0);
  t.diagnostic(`Parent model requests ${f.requests.length}; visible replies 1 before C, 2 after C; writes ${writes}.`);
});

for (const location of ['local', 'remote']) test(`ordinary turns can wait for a ${location} task while a detached child stays independent`, { timeout: 8000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'cardbush-handoff-'));
  const registry = new ToolRegistry(), tasks = new SubagentTaskStore();
  const selectedStarted = Promise.withResolvers(), detachedStarted = Promise.withResolvers();
  const selectedFinish = Promise.withResolvers(), detachedFinish = Promise.withResolvers(), observing = Promise.withResolvers();
  const session = 'ordinary-parent', turn = 'dispatch';
  let rounds = 0;
  const host = new InMemoryRuntimeHost({ dataRoot: root, toolRegistry: registry, subagentTaskStore: tasks,
    ...(location === 'remote' ? { remoteAgents: {
      list: async () => [{ id: 'worker', agentId: 'remote-agent', name: 'Test worker' }],
      run: async (_input, _signal, accepted) => {
        accepted(); selectedStarted.resolve();
        await selectedFinish.promise;
        return { status: 'completed', finalResponse: 'Selected result.', errorMessage: '', usage: {} };
      },
    } } : {}),
    provider: { async *stream(request) {
      if (request.metadata.agentRole === 'child') {
        const detached = tasks.get(session, request.metadata.subagentTaskId)?.prompt === 'Detached work.';
        (detached ? detachedStarted : selectedStarted).resolve();
        await (detached ? detachedFinish : selectedFinish).promise;
        yield* response(request, [], detached ? 'Detached result.' : 'Selected result.');
        return;
      }
      if (++rounds === 1) {
        yield* response(request, [call('chosen-work', 'subagent', { prompt: 'Selected work.',
          ...(location === 'remote' ? { target_agent: 'worker' } : {}) }),
        call('independent-work', 'subagent', { prompt: 'Detached work.', run_in_background: true })]);
        return;
      }
      const receipt = JSON.parse(request.messages.find(message => message.toolCallId === 'chosen-work').content);
      if (rounds === 2) {
        assert.equal(receipt.status, 'running');
        assert.ok(!request.messages.some(message => message.name === 'subagent_result'));
        yield* response(request, [call('wait-selected', 'await', { task_ids: [receipt.taskId], yield_time_ms: 4000 })]);
        return;
      }
      assert.equal(rounds, 3);
      const result = JSON.parse(request.messages.find(message => message.toolCallId === 'wait-selected').content);
      assert.equal(result.wake_reason, 'task_completed');
      assert.equal(result.tasks.length, 1);
      assert.equal(result.tasks[0].task_id, receipt.taskId);
      assert.match(JSON.stringify(result.tasks[0]), /Selected result\./);
      assert.ok(!request.messages.some(message => message.name === 'subagent_result'), 'await owns the completion receipt');
      assert.equal(tasks.list(session).find(task => task.prompt === 'Detached work.').status, 'running');
      yield* response(request, [], 'Observed the selected result.');
    } },
  });
  const awaitTool = registry.resolve('await'), wait = awaitTool.execute;
  awaitTool.execute = context => { observing.resolve(); return wait(context); };
  const running = host.runSessionTurn({ protocol: 'bush.session_turn_request.v1', requestId: turn, sessionId: session, turnId: turn, model: 'fixture',
    prefixMessages: [], inputMessages: [{ messageId: turn, message: { role: 'user', content: 'Wait for the selected work.' } }],
    tools: registry.definitions(), metadata: { individuation: { habits: false, predictions: false } } }, { signal: AbortSignal.timeout(5500) });
  t.after(async () => {
    selectedFinish.resolve(); detachedFinish.resolve(); await running.catch(() => {});
    await host.sendCommand({ kind: 'runtime.shutdown', payload: {} });
    await rm(root, { recursive: true, force: true });
  });
  await Promise.race([Promise.all([selectedStarted.promise, detachedStarted.promise, observing.promise]), running.then(terminal => {
    assert.fail(JSON.stringify({ terminal: terminal.payload, rounds, childTasks: tasks.list(session).map(task => [task.prompt, task.status, task.errorMessage]),
      errors: host.events(session, turn).filter(event => event.kind === 'tool_failed').map(event => event.payload.error) }));
  })]);
  selectedFinish.resolve();
  assert.equal((await running).payload.status, 'completed');
  assert.equal(rounds, 3);
});

test('ordinary final reply leaves pending work running and receives its later result exactly once', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cardbush-bounded-final-')), finish = Promise.withResolvers();
  const registry = new ToolRegistry(), tasks = new SubagentTaskStore();
  const session = 'bounded-parent', seen = [];
  const host = new InMemoryRuntimeHost({ dataRoot: root, toolRegistry: registry, subagentTaskStore: tasks,
    provider: { async *stream(request) {
      if (request.metadata.agentRole === 'child') {
        await finish.promise; yield* response(request, [], 'Work finished after parent reply.'); return;
      }
      seen.push(request);
      yield* response(request, seen.length === 1 ? [call('dispatch', 'subagent', { prompt: 'Wait for release.' })] : []);
    } },
  });
  t.after(async () => { finish.resolve(); await host.sendCommand({ kind: 'runtime.shutdown', payload: {} }); await rm(root, { recursive: true, force: true }); });
  const run = turnId => host.runSessionTurn({ protocol: 'bush.session_turn_request.v1', requestId: turnId, sessionId: session, turnId, model: 'fixture',
    prefixMessages: [], inputMessages: [{ messageId: turnId, message: { role: 'user', content: turnId } }],
    tools: registry.definitions(), metadata: { individuation: { habits: false, predictions: false } } }, { signal: AbortSignal.timeout(5500) });
  assert.equal((await run('launch')).payload.status, 'completed');
  const [task] = tasks.list(session);
  assert.equal(task.status, 'running');
  assert.equal((await run('independent-question')).payload.status, 'completed');
  assert.equal(tasks.get(session, task.taskId).status, 'running');
  finish.resolve();
  await until(() => tasks.get(session, task.taskId).status === 'completed');
  await until(() => seen.some(req => req.metadata.peerMessageWake === true) && !host.hasActiveSession(session));
  assert.equal(seen.length, 4, 'one automatic result round follows the independent question');
  assert.equal((await run('read-result')).payload.status, 'completed');
  const notices = seen.at(-1).messages.filter(message => message.name === 'subagent_result' && message.content.includes(task.taskId));
  assert.equal(notices.length, 1);
  assert.match(notices[0].content, /Work finished after parent reply/);
  assert.equal(tasks.list(session).length, 1);
});

test('two completed child handoffs leave the tenth execution round available for registration', async t => {
  const gates = [Promise.withResolvers(), Promise.withResolvers()];
  t.after(() => { for (const gate of gates) gate.resolve('Released.'); });
  let started = 0, waiting = 0;
  const f = await fixture(t, { child: () => gates[started++].promise });
  const observation = f.registry.resolve('await'), execute = observation.execute;
  observation.execute = context => { gates[waiting++].resolve('Delivered.'); return execute(context); };
  const seen = await f.run([
    [load('contract', 'subagent', 'save')],
    ...gates.flatMap((_, i) => [
      [call('dispatch-' + i, 'subagent', { prompt: 'Inspect item ' + i })],
      () => [call('observe-' + i, 'await', { task_ids: [f.results.get('dispatch-' + i).taskId], yield_time_ms: 3000 })],
    ]),
    ...Array.from({ length: 7 }, (_, i) => [call('progress-' + i, 'tasks', { action: 'list' })]),
    [invoke('register', 'subagent', { action: 'save', expected_revision: 0, agent })],
    [call('final-check', 'tasks', { action: 'list' })],
  ]);
  for (const i of [0, 1]) {
    const result = f.results.get('observe-' + i);
    assert.equal(result.wake_reason, 'task_completed');
    assert.deepEqual(result.tasks.map(t => [t.task_id, t.status]), [[f.results.get('dispatch-' + i).taskId, 'completed']]);
  }
  assert.equal(f.results.get('register')?.agent_id, agent.id);
  assert.equal(seen.length, 15);
  assert.ok(f.results.has('final-check'));
  assert.deepEqual(seen.at(-1).tools, []);
  assert.equal(JSON.parse(seen.at(-1).messages.at(-1).content).toolRoundsExecuted, 14);
  assert.equal(f.tasks.list(sessionId).length, 2);
});

test('Assistant returns at the requested wait deadline and can inspect the still-running task without redispatch', async t => {
  const finish = Promise.withResolvers();
  t.after(() => finish.resolve('Late result.'));
  const f = await fixture(t, { child: () => finish.promise });
  let id;
  await f.run([[call('dispatch', 'subagent', { prompt: 'Wait for the test gate.' })], () => {
      id = f.results.get('dispatch').taskId;
      return [call('short-wait', 'await', { task_ids: [id], yield_time_ms: 25 })];
    }, () => {
      assert.equal(f.results.get('short-wait').wake_reason, 'yield_timeout');
      assert.deepEqual(f.results.get('short-wait').tasks.map(row => [row.task_id, row.status]), [[id, 'running']]);
      return [call('check-progress', 'tasks', { action: 'inspect', task_ids: [id] })];
    }, () => {
      const rows = f.results.get('check-progress').tasks;
      assert.deepEqual(rows.map(row => [row.task_id, row.status]), [[id, 'running']]);
      return [];
    }]);
  assert.equal(f.requests.length, 4);
  assert.equal(f.tasks.list(sessionId).length, 1);
  finish.resolve('Late result.');
  await until(async () => f.requests.length === 5 && !(await f.read()).busy);
  assert.equal(f.requests.at(-1).messages.filter(m => m.name === 'background_task_result' && JSON.parse(m.content).taskId === id).length, 1);
  assert.equal(f.executed.filter(e => e.name === 'tasks').length, 1);
  assert.equal(f.tasks.get(sessionId, id).status, 'completed');
});

for (const legacy of [false, true]) test(`new Assistant input wakes ${legacy ? 'legacy' : 'current'} await without cancelling the owned child`, async t => {
  const gate = Promise.withResolvers(), waiting = Promise.withResolvers();
  t.after(() => gate.resolve('Child finished separately.'));
  const f = await fixture(t, { child: () => gate.promise });
  const observation = f.registry.resolve('await'), execute = observation.execute;
  observation.execute = context => { waiting.resolve(); return execute(context); };
  const running = f.run([[call('dispatch-for-interrupt', 'subagent', { prompt: 'Work independently.' })], () => [
    call('await-guidance', 'await', { task_ids: [f.results.get('dispatch-for-interrupt').taskId], ...(legacy && { mode: 'any' }) }),
  ]]);
  await waiting.promise;
  await f.command({ action: 'turn', entry: { id: 'guidance-during-await', role: 'user', source: 'text', visibility: 'conversation',
    createdAt: new Date().toISOString(), content: 'Also show me the current progress.' }, parent: f.parent(), profile: assistantProfileSchema.parse({}) });
  const seen = await running;
  assert.equal(f.results.get('await-guidance').wake_reason, 'user_message');
  assert.ok(seen.at(-1).messages.some(message => message.content === 'Also show me the current progress.'));
  assert.equal(f.tasks.get(sessionId, f.results.get('dispatch-for-interrupt').taskId).status, 'running');
});

test('Assistant can pass a discovered plugin tool to a new child without widening its explicit allowlist', async t => {
  const server = 'plugin_fixture_assets', readable = 'mcp__plugin_fixture_assets__read', mutating = 'mcp__plugin_fixture_assets__write';
  const launched = [], runs = [];
  const f = await fixture(t, {
    pluginSearch(registry, selected) {
      if (selected) {
        launched.push(selected);
        registry.replaceOwned('runtime_mcp', [readable, mutating].map(name => ({
          definition: { name, description: name, inputSchema: { type: 'object' } },
          manifest: { effect_kind: name === readable ? 'observation' : 'mutation', operation: 'fixture.asset', risk: 'low',
            owner: 'fixture', dispatch_scope: 'session', mutating: name !== readable },
          mcpHook: { server, tool: name, call: async () => ({ ok: true }) },
          decodeInput: value => value,
          execute: () => { runs.push(name); return { ok: true }; },
        })));
      }
      return [{ server, description: 'Dormant asset plugin' }];
    },
    child(request) {
      const results = request.messages.filter(message => message.role === 'tool');
      if (!results.length) return [load('child-schema', [readable, mutating])];
      if (results.length === 1) {
        const receipt = JSON.parse(results[0].content);
        assert.deepEqual(receipt.matches.map(tool => tool.name), [readable]);
        assert.deepEqual(receipt.errors.map(tool => tool.name), [mutating]);
        return [invoke('child-allowed', readable, {}), invoke('child-denied', mutating, {})];
      }
      assert.equal(JSON.parse(results.find(message => message.toolCallId === 'child-allowed').content).ok, true);
      assert.equal(JSON.parse(results.find(message => message.toolCallId === 'child-denied').content).runtimeError.code, 'tool_not_exposed');
    },
  });
  await f.run([
    [call('browse-plugin', 'search_plugins', { mode: 'mcp', query: '*', server })],
    [load('load-delegation', 'subagent')],
    () => {
      assert.equal(f.results.get('browse-plugin').total, 2);
      return [invoke('delegate-plugin', 'subagent', { mode: 'clean', system_prompt: 'Read the asset catalog.', prompt: 'Read the asset catalog.',
        allowed_tools: ['get_tool_schema', 'call_tool', readable] })];
    },
  ], { metadata: { ...f.parent().metadata, mcpCatalogUpdates: 'additions' }, permissionMode: 'all_free' });
  assert.ok(f.results.get('delegate-plugin')?.taskId, JSON.stringify(f.results.get('delegate-plugin')));
  await until(() => f.tasks.list(sessionId)[0]?.status !== 'running');
  assert.equal(f.tasks.list(sessionId)[0]?.status, 'completed',
    JSON.stringify(f.children.map(request => request.messages.filter(message => message.role === 'tool').map(message => JSON.parse(message.content)))));
  assert.deepEqual(launched, [server]);
  assert.deepEqual(runs, [readable]);
});

test('Assistant projects the ordinary native definitions without changing memory or adding query rounds', async t => {
  const f = await fixture(t);
  const original = structuredClone(f.registry.definitions());
  const seen = await f.run([[call('options', 'list_subagent_options'), call('active', 'tasks', { action: 'list' })]]);
  assert.deepEqual(f.results.get('options').registration, {
    tool: 'subagent', action: 'save', required: ['agent', 'expected_revision'], create_revision: 0,
    flat_required: ['id', 'name', 'expected_revision', 'system_prompt'], batch_field: 'agents',
  });
  assert.equal(seen.length, 2);
  const tools = seen[0].tools;
  assert.ok(seen[0].messages.some(message => message.role === 'system' && message.content.includes('Give each independent assignment its own origin')));
  assert.deepEqual(tools.find(tool => tool.name === 'subagent').inputSchema.properties.action.enum, ['run']);
  assert.equal(tools.find(tool => tool.name === 'subagent').inputSchema.properties.agent, undefined);
  assert.equal(tools.find(tool => tool.name === 'subagent').inputSchema.properties.mode, undefined, 'clean is recalled with its required configuration');
  assert.equal(tools.find(tool => tool.name === 'subagent').inputSchema.properties.system_prompt, undefined);
  assert.match(tools.find(tool => tool.name === 'subagent').description, /Omitted delivery guides an active task or resumes a finished task on its original host/);
  assert.match(tools.find(tool => tool.name === 'subagent').description, /Automatic results arrive separately without polling/);
  assert.doesNotMatch(tools.find(tool => tool.name === 'subagent').description, /\bawait\b/i);
  assert.match(tools.find(tool => tool.name === 'wait').description, /Asynchronously wait for all selected tasks/);
  assert.equal(tools.find(tool => tool.name === 'team').inputSchema.properties.definition, undefined);
  assert.deepEqual(tools.find(tool => tool.name === 'team').inputSchema.properties.action.enum, ['list', 'get', 'run', 'resume', 'rerun', 'diagnostics']);
  for (const name of ['get_tool_schema', 'call_tool']) {
    const tool = tools.find(tool => tool.name === name);
    assert.match(tool.description, /Assistant-owned/);
    assert.doesNotMatch(tool.description, /search_plugins/);
  }
  const memory = new AssistantMemory({}, f.registry).definitions();
  for (const definition of memory) assert.deepEqual(tools.find(tool => tool.name === definition.name), definition);
  assert.deepEqual(f.registry.definitions(), original, 'projection never mutates native schemas');
  assert.deepEqual(seen[1].tools, tools, 'query results do not rewrite the provider catalog');
  const previous = tools.filter(tool => !['get_tool_schema', 'call_tool'].includes(tool.name)).map(tool =>
    ['subagent', 'team'].includes(tool.name) ? f.registry.resolve(tool.name).definition : tool);
  const size = values => { const json = JSON.stringify(values.map(withToolDisplayTitle)); return { bytes: Buffer.byteLength(json), estimatedTokens: Math.ceil(json.length / 4) }; };
  assert.ok(size(tools).bytes < size(previous).bytes);
  console.log(JSON.stringify({ assistantToolsBefore: size(previous), assistantToolsAfter: size(tools), tokenEstimate: 'JSON characters / 4' }));
});

test('Assistant worker diagnostics are recalled and execute once through the shared tool path', async t => {
  const connections = [];
  const f = await fixture(t, { remoteAgents: {
    list: async () => [{ id: 'worker', name: 'Fixture Worker', origin: 'private-host' }],
    connection: async input => { connections.push(input); return { state: 'connected' }; },
  } });
  const requests = await f.run([
    [load('worker-schema', 'worker_connection')],
    [invoke('list-workers', 'worker_connection', { action: 'list' })],
    [invoke('verify-worker', 'worker_connection', { action: 'verify', connection_id: 'worker' })],
  ]);
  assert.equal(requests.length, 4);
  for (const request of requests) assert.ok(!request.tools.some(tool => tool.name === 'worker_connection'));
  const receipt = f.results.get('worker-schema');
  assert.ok(receipt.matches?.length, JSON.stringify(receipt));
  assert.deepEqual(receipt.matches[0].inputSchema.properties.action.enum, ['list', 'verify', 'reconnect']);
  assert.deepEqual(f.results.get('list-workers').workers, [{ connection_id: 'worker', name: 'Fixture Worker' }]);
  assert.deepEqual(connections, [{ action: 'verify', connectionId: 'worker' }]);
  assert.equal(f.results.get('verify-worker').state, 'connected');
  assert.doesNotMatch(requests[0].messages[0].content, /install_plugin|worker_connection/);
  await f.run([[load('unavailable-worker-schema', 'worker_connection')]],
    { tools: f.parent().tools.filter(tool => tool.name !== 'worker_connection') });
  assert.equal(f.results.get('unavailable-worker-schema').code, 'tool_not_exposed');
  assert.equal(connections.length, 1);
});

test('the full event schema provides collector guidance without adding it to the fixed system policy', async t => {
  const f = await fixture(t);
  const [first] = await f.run([[load('event-schema', 'assistant_event')]]);
  assert.doesNotMatch(first.messages[0].content, /observation\.previousKey|match\(stableKey/);
  const direct = first.tools.find(tool => tool.name === 'assistant_event');
  assert.equal(direct.inputSchema.properties.trigger, undefined);
  assert.match(direct.description, /condition.*load get_tool_schema/);
  const properties = f.results.get('event-schema').matches[0].inputSchema.properties;
  assert.match(properties.trigger.description, /observation\.previousKey.*remember\(newKey\)/);
  assert.match(properties.text.description, /unchanged requirements during edits/);
  assert.match(properties.recurrence.properties.startLocal.description, /YYYY-MM-DDTHH:mm/);
});

test('a capability lookup starts one child and only that child searches the catalog', async t => {
  const gate = Promise.withResolvers();
  t.after(() => gate.resolve());
  const command = { id: 'fixture:report', name: 'report', description: 'Prepare a report', path: 'command.md', pluginId: 'fixture', userInvocable: true };
  const f = await fixture(t, { commands: [command], child: async request => {
    for (const name of ['search_plugins', 'list_plugin_commands']) assert.ok(request.tools.some(tool => tool.name === name), name);
    const receipts = request.messages.filter(message => message.role === 'tool');
    if (!receipts.length) {
      await gate.promise;
      return [call('child-search', 'search_plugins', { mode: 'mcp', query: 'secret' }), call('child-commands', 'list_plugin_commands', { query: 'report' })];
    }
    assert.equal(JSON.parse(receipts.find(message => message.toolCallId === 'child-search').content).matches[0].name, 'mcp__fixture__secret');
    assert.equal(JSON.parse(receipts.find(message => message.toolCallId === 'child-commands').content).commands[0].id, command.id);
  } });
  assert.equal((await f.run([[call('delegate-lookup', 'subagent', { prompt: 'Find available report tools and plugin commands.' })]])).length, 2);
  gate.resolve();
  await until(async () => f.requests.length === 3 && !(await f.read()).busy);
  assert.equal(f.tasks.list(sessionId)[0].status, 'completed');
  assert.equal(f.requests.filter(request => request.messages.some(message => message.name === 'background_task_result')).length, 1);
  assert.ok(f.requests.every(request => request.tools.some(tool => tool.name === 'search_plugins') &&
    request.tools.every(tool => tool.name !== 'list_plugin_commands')));
  assert.equal(f.children.length, 2);
  assert.equal(f.forbidden.length, 0, 'catalog lookup did not execute the discovered tool');
});

test('batch contracts preserve action boundaries and report unsupported actions independently', async t => {
  const f = await fixture(t);
  const requests = [
    { name: 'subagent', action: 'save' }, { name: 'team', action: 'save' },
    { name: 'assistant_event', action: 'list' }, { name: 'assistant_event', action: 'subscribe' },
    { name: 'subagent', action: 'save' }, { name: 'team', action: 'unavailable' },
  ];
  const seen = await f.run([
    [call('schemas', 'get_tool_schema', { requests })],
    [invoke('save-agent', 'subagent', { action: 'save', expected_revision: 0, agent })],
    [invoke('save-team', 'team', { action: 'save', expected_revision: 0, definition: workflow })],
    [invoke('remove', 'subagent', { action: 'delete', agent_id: agent.id, expected_revision: 1 })],
  ]);
  const { matches, errors } = f.results.get('schemas');
  assert.deepEqual(matches.map(m => ({ name: m.name, action: m.toolAction })), requests.slice(0, 4));
  assert.deepEqual(errors.map(({ name, action }) => ({ name, action })), [requests.at(-1)]);
  const fields = matches[0].inputSchema.oneOf[2].properties;
  assert.ok(matches[0].inputSchema.oneOf[1].properties.agents);
  assert.deepEqual(Object.keys(fields), ['action', 'expected_revision', 'agent']);
  assert.equal(Object.keys(matches[0].inputSchema.$defs.role.properties).at(-1), 'system_prompt');
  assert.equal(f.results.get('save-agent').agent_id, agent.id);
  assert.equal(f.results.get('save-team').team_id, workflow.id);
  assert.equal(f.results.get('remove').code, 'builtin_schema_required');
  assert.deepEqual(f.executed.map(c => c.name), ['subagent', 'team']);
  for (const request of seen) assert.deepEqual(request.tools, seen[0].tools);
});

test('flat and batch saves isolate errors, preserve revisions and never launch children', async t => {
  const f = await fixture(t);
  const row = { ...agent, expected_revision: 0, allowed_tools: [], guards: ['read_only'] };
  const seen = await f.run([
    [load('schema', 'subagent', 'save')],
    [invoke('flat', 'subagent', { action: 'save', ...row })],
    [load('same-schema', 'subagent', 'save')],
    [invoke('batch', 'subagent', { action: 'save', agents: [
      row, { ...row, id: 'lead' }, { ...row, id: 'invalid', expected_revision: -1 },
      { ...row, id: 'duplicate' }, { ...row, id: 'duplicate' }, { ...row, id: 'last' },
    ] })],
    [call('after', 'list_subagent_options')],
    [invoke('extra', 'subagent', { action: 'save', agents: [row], prompt: 'No dispatch' })],
  ]);
  assert.equal(f.results.get('flat').revision, 1);
  const repeated = f.results.get('same-schema').matches[0];
  assert.equal(repeated.unchanged_from, 'schema');
  assert.equal(repeated.inputSchema, undefined);
  const batch = f.results.get('batch');
  assert.equal(batch.saved, 2);
  assert.deepEqual(batch.items.map(i => i.status), ['rejected', 'saved', 'rejected', 'rejected', 'rejected', 'saved']);
  assert.equal(batch.items[0].current_revision, 1);
  assert.equal(batch.items[0].path, 'agents[0].expected_revision');
  assert.equal(batch.items[2].path, 'agents[2].expected_revision');
  assert.equal(batch.items[4].code, 'duplicate_agent_id');
  assert.deepEqual(f.results.get('after').registered_agents.map(r => r.id).sort(), [agent.id, 'last', 'lead']);
  assert.equal(f.results.get('extra').status, 'failed');
  assert.equal(f.children.length, 0);
  for (const [i, req] of seen.slice(1).entries()) {
    assert.deepEqual(req.tools, seen[0].tools);
    assert.deepEqual(req.messages.slice(0, seen[i].messages.length), seen[i].messages);
  }
});

test('invalid batched formats and malformed registration calls cannot mutate the roster', async t => {
  const f = await fixture(t);
  const requests = [{ name: 'subagent', action: 'save' }];
  const valid = invoke('good', 'subagent', { action: 'save', expected_revision: 0, agent });
  await f.run([
    [call('conflicting', 'get_tool_schema', { requests, names: ['team'] }),
      call('oversize', 'get_tool_schema', { requests: Array(17).fill(requests[0]) })],
    [call('load', 'get_tool_schema', { requests })],
    Array.from({ length: 4 }, (_, i) => ({ ...valid, id: 'bad-' + i, rawArgs: JSON.stringify(valid.args) + '}' })),
    [invoke('misplaced', 'subagent', { ...valid.args.arguments, enabled: true, allowed_tools: [] })],
    [valid],
  ]);
  for (const id of ['conflicting', 'oversize'])
    assert.equal(f.results.get(id).code, 'tool_arguments_schema_invalid');
  for (const id of ['bad-0', 'bad-1', 'bad-2', 'bad-3'])
    assert.equal(f.results.get(id).code, 'invalid_tool_arguments');
  assert.equal(f.results.get('misplaced').status, 'failed');
  assert.equal(f.results.get('good').agent_id, agent.id);
  assert.equal(f.results.get('good').revision, 1);
  assert.equal(f.executed.length, 1);
});

test('after changing a manual Team to a local role, the subscription operation is still available in round 19', async t => {
  const f = await fixture(t);
  const first = { ...workflow, nodes: [{ ...workflow.nodes[0], agent_id: 'builtin.cardbush' }] };
  const seen = await f.run([
    [call('schema', 'get_tool_schema', { requests: [
      { name: 'team', action: 'save' }, { name: 'subagent', action: 'save' }, { name: 'assistant_event', action: 'subscribe' },
    ] })],
    ...['get', 'run', 'resume', 'list', 'diagnostics', 'rerun', 'delete'].map(action =>
      [load('catalog-' + action, 'team', action)]),
    [invoke('initial', 'team', { action: 'save', definition: first, expected_revision: 0 })],
    ...Array.from({ length: 7 }, (_, i) => [call('progress-' + i, 'tasks', { action: 'list' })]),
    [invoke('register', 'subagent', { action: 'save', expected_revision: 0, agent })],
    [invoke('changed', 'team', { action: 'save', definition: workflow, expected_revision: 1 })],
    [invoke('subscribe', 'assistant_event', { action: 'subscribe', service: { id: 'not-a-service', routes: [] } })],
    [call('inspect', 'team', { action: 'get', team_id: workflow.id })],
  ]);
  assert.equal(f.results.get('changed').revision, 2);
  assert.equal(f.results.get('register').team_event_eligible, true);
  assert.equal(f.results.get('subscribe').code, 'tool_arguments_schema_invalid', 'invalid subscriptions still require validation');
  assert.equal(f.results.get('inspect').definition.nodes[0].agent_id, agent.id);
  assert.equal(seen.length, 21);
  assert.equal(JSON.parse(seen.at(-1).messages.at(-1).content).toolRoundsExecuted, 20);
  assert.deepEqual(seen.at(-1).tools, []);
  assert.deepEqual((await f.read()).management.permissions, []);
});

test('nine catalog and list rounds followed by registration still allow assembly and subscription discovery', async t => {
  const f = await fixture(t);
  const seen = await f.run([
    [call('find', 'search_plugins', { mode: 'mcp', query: 'fixture' })],
    [call('capabilities', 'search_plugins', { mode: 'mcp', query: '*' })],
    [load('events', 'assistant_event')],
    [invoke('sources', 'assistant_event', { action: 'list', service: {} })],
    [load('team-schema', 'team')],
    [call('roles', 'list_subagent_options')],
    [load('agent-schema', 'subagent')],
    [load('save-schema', 'subagent', 'save')],
    [call('teams', 'team', { action: 'list' })],
    [invoke('save-agent', 'subagent', { action: 'save', expected_revision: 0, agent })],
    [invoke('save-team', 'team', { action: 'save', expected_revision: 0, definition: workflow })],
    [load('subscribe', 'assistant_event', 'subscribe')],
  ]);
  assert.equal(seen.length, 13);
  assert.equal(f.results.get('save-agent').agent_id, agent.id);
  assert.equal(f.results.get('save-team').team_id, workflow.id);
  assert.ok(f.results.has('subscribe'));
  for (const req of seen) assert.deepEqual(req.tools, seen[0].tools);
  assert.deepEqual(f.executed.filter(c => ['subagent', 'team'].includes(c.name)).map(c => c.name), ['team', 'subagent', 'team']);
  assert.equal(seen.at(-1).messages.filter(m => ['save-agent', 'save-team'].includes(m.toolCallId)).length, 2);
});

for (const [scenario, count, step] of [
  ['discovery alone', 10, i => [load('load-' + i, 'team')]],
  ['multiple catalog reads alone', 10, i => [load('load-' + i, 'team'), call('teams-' + i, 'team', { action: 'list' })]],
  ['Team definition and run lists alone', 10, i => i % 2 ? [call('runs-' + i, 'team', { action: 'list', section: 'runs' })] : [load('load-' + i, 'team')]],
  ['mixed batches', 10, i => [load('load-' + i, 'team'), call('tasks-' + i, 'tasks', { action: 'list' })]],
  ['failed discovery', 10, i => i ? [call('invalid-' + i, 'get_tool_schema', { names: 1 })] : [call('teams', 'team', { action: 'list' })]],
  ['alternating catalog tools alone', 10, i => i % 2 ? [call('teams-' + i, 'team', { action: 'list' })] : [load('load-' + i, 'team')]],
  ['independent catalogs plus task polling', 10, i => i % 2 ? [call('tasks-' + i, 'tasks', { action: 'list' })]
    : [load('load-' + i, 'team', ['get', 'run', 'resume', 'list', 'diagnostics'][i / 2])]],
  ['repeated catalog plus task polling', 10, i => i % 2 ? [call('tasks-' + i, 'tasks', { action: 'list' })] : [load('load-' + i, 'team')]],
  ['task polling then changing empty offsets', 10, i => i === 0 ? [call('tasks', 'tasks', { action: 'list' })]
    : [call('teams-' + i, 'team', { action: 'list', offset: i })]],
  ['independent catalogs plus registration', 18, i => i === 0 ? [load('prepare', 'subagent', 'save')]
    : i === 1 ? [invoke('save', 'subagent', { action: 'save', agent, expected_revision: 0 })]
    : [load('load-' + i, 'team', ['get', 'run', 'resume', 'list', 'diagnostics', 'rerun'][i % 6])]],
  ['repeated catalog plus mixed registration', 11, i => i === 1
    ? [invoke('save', 'subagent', { action: 'save', agent, expected_revision: 0 }), call('tasks', 'tasks', { action: 'list' })]
    : [load('load-' + i, 'subagent', 'save')]],
]) test('Assistant bounds tool rounds for ' + scenario, async t => {
  const f = await fixture(t);
  const seen = await f.run(Array.from({ length: count }, (_, i) => step(i)));
  assert.equal(seen.length, count + 1);
  assert.deepEqual(seen.at(-1).tools, []);
  const fact = seen.at(-1).messages.at(-1);
  assert.equal(fact.name, 'assistant_round_limit');
  assert.equal(JSON.parse(fact.content).toolRoundsExecuted, count);
});

test('complete recalled schemas preserve employee and Team create/update/delete with one execution per outer call', async t => {
  const f = await fixture(t);
  const seen = await f.run([
    [load('save-schema', 'subagent', 'save'), load('delete-schema', 'subagent', 'delete'), load('team-schema', 'team')],
    [invoke('save-agent', 'subagent', { action: 'save', expected_revision: 0, agent }),
      invoke('save-team', 'team', { action: 'save', expected_revision: 0, definition: workflow })],
    [invoke('edit-agent', 'subagent', { action: 'save', expected_revision: 1, agent: { ...agent, name: 'Updated clerk' } }),
      invoke('edit-team', 'team', { action: 'save', expected_revision: 1, definition: { ...workflow, name: 'Updated inventory' } })],
    [invoke('delete-team', 'team', { action: 'delete', team_id: workflow.id, expected_revision: 2 }),
      invoke('delete-agent', 'subagent', { action: 'delete', agent_id: agent.id, expected_revision: 2 })],
  ]);
  assert.equal(seen.length, 5, 'one round per planned batch, then the final reply');
  assert.equal(f.executed.filter(call => ['subagent', 'team'].includes(call.name)).length, 6);
  assert.equal(f.children.length, 0, 'editing definitions starts no child');
  assert.equal(f.results.get('save-team').reference, '[@Inventory](cardbush-reference://team?id=inventory&title=Inventory)');
  assert.equal(f.results.get('save-agent').reference, '[@Clerk](cardbush-reference://agent?id=clerk&title=Clerk)');
  assert.equal(f.results.get('edit-team').reference, '[@Updated inventory](cardbush-reference://team?id=inventory&title=Updated+inventory)');
  assert.equal(f.results.get('edit-agent').reference, '[@Updated clerk](cardbush-reference://agent?id=clerk&title=Updated+clerk)');
  for (const id of ['delete-agent', 'delete-team']) assert.equal(f.results.get(id).reference, undefined);
  for (const [i, previous] of seen.slice(0, -1).entries()) {
    assert.deepEqual(seen[i + 1].messages.slice(0, previous.messages.length), previous.messages);
  }
  for (const [id, value] of f.results) assert.notEqual(value.status, 'failed', `${id}: ${JSON.stringify(value)}`);
  assert.deepEqual(f.results.get('save-schema').matches[0].inputSchema.oneOf[2].required, ['action', 'agent', 'expected_revision']);
  assert.deepEqual(f.results.get('delete-schema').matches[0].inputSchema.required, ['action', 'agent_id', 'expected_revision']);
  assert.deepEqual(f.results.get('team-schema').matches[0].inputSchema, f.registry.resolve('team').definition.inputSchema);
  assert.ok(seen.every(request => JSON.stringify(request.tools) === JSON.stringify(seen[0].tools)));
  const history = new ConversationJournal(join(f.root, 'conversation-journal')).modelHistory(sessionId).read().messages;
  for (const id of ['save-schema', 'delete-schema', 'team-schema', 'save-agent', 'save-team', 'edit-agent', 'edit-team', 'delete-team', 'delete-agent'])
    assert.equal(history.filter(message => message.role === 'tool' && message.toolCallId === id).length, 1);
});

test('plugin activation and removal change only requested catalog results, never the bound tools or previous messages', async t => {
  const role = { id: 'qa:clerk', pluginId: 'qa', name: 'clerk', root: 'SECRET_ROOT', prompt: 'PRIVATE_ROLE',
    description: 'Check inventory', tools: [], skills: [{ name: 'qa', path: 'SECRET_PATH', prompt: 'SECRET_SKILL' }] };
  const id = 'plugin:qa:clerk';
  let enabled = false;
  const f = await fixture(t, { pluginAgents: () => enabled ? [role] : [] });
  const seen = await f.run([
    [call('before-plugin', 'list_subagent_options')],
    () => { enabled = true; return [call('with-plugin', 'list_subagent_options')]; },
    [call('plugin-detail', 'list_subagent_options', { agent_id: id })],
    () => { enabled = false; return [call('after-plugin', 'list_subagent_options')]; },
    [call('disabled-plugin', 'subagent', { agent_id: id, prompt: 'Review.' })],
  ]);
  assert.equal(seen.length, 6);
  assert.equal(f.children.length, 0);
  for (const [index, previous] of seen.slice(0, -1).entries()) {
    assert.deepEqual(seen[index + 1].messages.slice(0, previous.messages.length), previous.messages);
    assert.deepEqual(seen[index + 1].tools, seen[0].tools);
  }
  assert.doesNotMatch(JSON.stringify(seen), /SECRET_ROOT|SECRET_PATH|SECRET_SKILL|agent_type|agent_roles/);
  assert.doesNotMatch(JSON.stringify(seen[0].tools), /qa:clerk|PRIVATE_ROLE/);
  assert.deepEqual(f.results.get('before-plugin').registered_agents, []);
  assert.deepEqual(f.results.get('after-plugin').registered_agents, []);
  const [item] = f.results.get('with-plugin').registered_agents;
  assert.deepEqual(item.invocation.arguments, { agent_id: id });
  assert.doesNotMatch(JSON.stringify(item), /PRIVATE_ROLE/);
  assert.equal(f.results.get('plugin-detail').reference, item.reference);
  assert.equal(f.results.get('plugin-detail').definition.system_prompt, role.prompt);
  assert.match(JSON.stringify(f.results.get('disabled-plugin')), /not installed and enabled/);
});

test('saved and built-in Agent references survive discovery and detail reads without rewriting the request prefix', async t => {
  const f = await fixture(t);
  const seen = await f.run([
    [load('agent-schema', 'subagent', 'save'), load('team-schema', 'team')],
    [invoke('saved-agent', 'subagent', { action: 'save', expected_revision: 0, agent }),
      invoke('saved-team', 'team', { action: 'save', expected_revision: 0, definition: workflow })],
    [call('teams', 'team', { action: 'list' }), call('agents', 'list_subagent_options')],
    [call('team-detail', 'team', { action: 'get', team_id: workflow.id }),
      call('agent-detail', 'list_subagent_options', { agent_id: agent.id }),
      call('builtin-detail', 'list_subagent_options', { agent_id: 'builtin.cardbush' })],
  ]);
  assert.equal(seen.length, 5);
  assert.equal(f.children.length, 0);
  for (const [i, previous] of seen.slice(0, -1).entries()) {
    assert.deepEqual(seen[i + 1].messages.slice(0, previous.messages.length), previous.messages);
    assert.deepEqual(seen[i + 1].tools, seen[0].tools);
  }
  assert.doesNotMatch(JSON.stringify(seen[0].tools), /cardbush-reference:/);
  for (const [kind, item] of [['team', f.results.get('teams').teams[0]], ['agent', f.results.get('agents').registered_agents[0]]]) {
    assert.match(item.reference, /^\[@/);
    assert.equal(f.results.get('saved-' + kind).reference, item.reference);
    const detail = f.results.get(kind + '-detail');
    assert.equal(detail.reference, item.reference);
    assert.equal(detail.definition.reference, undefined);
  }
  assert.equal(f.results.get('builtin-detail').team_event_eligible, false);
  assert.equal(f.results.get('agents').builtin_agents[0].team_event_eligible, false);
  assert.equal(f.results.get('agents').registered_agents[0].team_event_eligible, true);
  assert.equal(f.results.get('agent-detail').team_event_eligible, true);
  assert.equal(f.results.get('saved-agent').team_event_eligible, true);
  assert.equal(f.results.get('builtin-detail').reference, f.results.get('agents').builtin_agents[0].reference);
  assert.match(f.results.get('builtin-detail').reference, /agent\?id=builtin\.cardbush&/);
});

test('recalled schemas survive restart in the journal and reject changed definitions until reread', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cardbush-assistant-disclosure-restart-'));
  const first = await fixture(t, { root });
  await first.run([[load('load', 'subagent', 'save'), load('load-delete', 'subagent', 'delete')]]); await first.close();
  const f = await fixture(t, { root: first.root });
  t.after(async () => { assert.equal(dirname(resolve(root)), resolve(tmpdir())); await rm(root, { recursive: true, force: true }); });
  assert.equal((await f.run([[invoke('saved', 'subagent', { action: 'save', expected_revision: 0, agent })]])).length, 2);
  assert.notEqual(f.results.get('saved').status, 'failed');
  f.registry.resolve('subagent').definition.description += ' Revised definition.';
  await f.run([[invoke('stale', 'subagent', { action: 'delete', agent_id: agent.id, expected_revision: 1 })]]);
  assert.equal(f.results.get('stale').code, 'builtin_schema_required');
  assert.equal(f.executed.filter(call => call.name === 'subagent').length, 1);
  await f.run([[load('reload', 'subagent', 'delete')], [invoke('deleted', 'subagent', { action: 'delete', agent_id: agent.id, expected_revision: 1 })]]);
  assert.equal(f.results.get('deleted').deleted, true);
});

test('Assistant recall cannot expose execution tools, memory, invocation envelopes or disabled targets', async t => {
  const f = await fixture(t);
  const forbidden = ['read_file', 'terminal_exec', 'exec_command', 'mcp__fixture__secret', 'summary_for_user', 'call_tool', 'get_tool_schema'];
  await f.run([[load('forbidden-schemas', forbidden)], forbidden.map((name, index) => invoke(`blocked-${index}`, name, {}))]);
  assert.deepEqual(f.results.get('forbidden-schemas').matches.map(match => match.name), ['call_tool', 'get_tool_schema']);
  for (let index = 0; index < forbidden.length; index++) assert.equal(f.results.get(`blocked-${index}`).status, 'failed');
  assert.equal(f.executed.length, 0); assert.equal(f.forbidden.length, 0);
  await f.run([[load('allowed', 'subagent', 'save')], () => {
    f.registry.resolve('subagent').modelAvailable = () => false;
    return [invoke('disabled', 'subagent', { action: 'save', expected_revision: 0, agent })];
  }]);
  assert.equal(f.results.get('disabled').code, 'tool_not_exposed');
  assert.equal(f.executed.length, 0);
});

test('schema loading and dependent invocation in one batch cannot execute unseen arguments', async t => {
  const f = await fixture(t);
  await f.run([
    [load('dispatch-only', 'subagent')],
    [load('load', 'subagent', 'save'), invoke('premature', 'subagent', { action: 'save', expected_revision: 0, agent })],
  ]);
  assert.deepEqual(f.results.get('dispatch-only').matches[0].availableActions, ['run', 'save', 'delete']);
  assert.match(f.results.get('premature').error, /get_tool_schema\(\{"name":"subagent","action":"save"\}\)/);
  assert.equal(f.results.get('premature').code, 'builtin_schema_required'); assert.equal(f.executed.length, 0);
  await f.run([[invoke('retry', 'subagent', { action: 'save', expected_revision: 0, agent })]]);
  assert.equal(f.results.get('retry').revision, 1); assert.equal(f.executed.length, 1);
});

test('six clean dispatches share one recalled run schema and start independently', async t => {
  const gate = Promise.withResolvers();
  t.after(() => gate.resolve());
  const f = await fixture(t, { child: () => gate.promise });
  const calls = Array.from({ length: 6 }, (_, index) =>
    invoke(`player-${index}`, 'subagent', { name: `Player ${index}`, mode: 'clean', system_prompt: 'Play the assigned role.', prompt: 'Take your turn.' }));
  const requests = await f.run([[load('dispatch-schema', 'subagent')], calls]);
  assert.equal(requests.length, 3);
  await until(() => f.children.length === calls.length);
  assert.equal(f.tasks.list(sessionId).filter(task => task.status === 'running').length, calls.length);
  for (const { id } of calls) assert.equal(f.results.get(id).result_delivery, 'automatic');
  assert.ok(f.children.every(child => child.metadata.subagentMode === 'clean'));
  gate.resolve();
  await until(() => f.tasks.list(sessionId).every(task => task.status === 'completed'));
});

test('without both recall entry points the Assistant keeps full native capability definitions', async t => {
  const f = await fixture(t);
  const seen = await f.run([[call('direct-save', 'subagent', { action: 'save', expected_revision: 0, agent })]],
    { tools: f.parent().tools.filter(tool => tool.name !== 'call_tool') });
  assert.equal(seen.length, 2);
  assert.ok(seen[0].tools.find(tool => tool.name === 'subagent').inputSchema.properties.agent);
  assert.ok(seen[0].tools.find(tool => tool.name === 'team').inputSchema.properties.definition);
  assert.ok(!seen[0].tools.some(tool => ['get_tool_schema', 'call_tool'].includes(tool.name)));
  assert.equal(f.results.get('direct-save').revision, 1);
});

for (const configured of [false, true]) test(`${configured ? 'recalled clean configuration' : 'direct delegation'} preserves child tools and delivers completion once`, async t => {
  const gate = Promise.withResolvers();
  t.after(() => gate.resolve());
  const f = await fixture(t, { child: () => gate.promise });
  const args = configured ? { prompt: 'Inspect inventory.', name: 'Inventory check', mode: 'clean', system_prompt: 'Inspect only verified facts.' }
    : { prompt: 'Inspect inventory.', name: 'Inventory check' };
  const plan = configured ? [[load('load', 'subagent')], [invoke('dispatch', 'subagent', args)]] : [[call('dispatch', 'subagent', args)]];
  const seen = await f.run(plan);
  assert.equal(seen.length, configured ? 3 : 2, 'only advanced configuration needs an initial schema read');
  await until(() => f.children.length === 1);
  if (configured) {
    const loaded = f.results.get('load').matches.find(match => match.name === 'subagent');
    assert.ok(loaded.inputSchema.properties.mode.enum.includes('clean'));
    assert.equal(loaded.inputSchema.properties.system_prompt.minLength, 1);
    assert.ok(f.children[0].messages.some(message => message.role === 'system' && message.content === args.system_prompt), 'clean instructions reach the child as its system message');
  } else assert.equal(f.executed.find(call => call.name === 'subagent').input.mode, 'fork');
  assert.ok(f.children[0].tools.some(tool => tool.name === 'read_file'), 'child execution tools are not replaced with the Assistant allowlist');
  assert.equal(f.tasks.list(sessionId).length, 1);
  assert.equal(f.results.get('dispatch').status, 'running');
  const requestsBefore = f.requests.length;
  gate.resolve();
  await until(async () => f.requests.length === requestsBefore + 1 && !(await f.read()).busy);
  assert.equal(f.requests.at(-1).messages.filter(message => message.name === 'background_task_result').length, 1);
  // A real next turn gives any stale result subscription another opportunity to
  // wake; it must still contain just its one requested model response.
  assert.equal((await f.run([])).length, 1);
  assert.equal(f.executed.filter(call => call.name === 'subagent').length, 1);
  assert.equal(f.children.length, 1);
});

test('a terminal remote receipt through call_tool is consumed without another completion request', async t => {
  let dispatches = 0;
  const f = await fixture(t, { remoteAgents: {
    list: async () => [{ id: 'remote-fixture', label: 'Remote fixture', agentId: 'service-fixture', status: 'connected' }],
    run: async () => { dispatches++; return { status: 'failed', finalResponse: '', errorMessage: 'credential_key_file_required', usage: {} }; },
  } });
  const seen = await f.run([[load('load', 'subagent')], [invoke('remote', 'subagent', { prompt: 'Read-only check.', target_agent: 'remote-fixture' })]]);
  assert.equal(seen.length, 3); assert.equal(dispatches, 1);
  assert.equal(f.results.get('remote').status, 'failed');
  assert.equal((await f.run([])).length, 1);
  assert.ok(f.requests.every(request => !request.messages.some(message => message.name === 'background_task_result')));
});

test('recalled workflow configuration keeps direct run/resume and normal asynchronous result delivery', async t => {
  const gate = Promise.withResolvers();
  t.after(() => gate.resolve());
  const f = await fixture(t, { child: () => gate.promise });
  const initial = await f.run([
    [load('load-agent', 'subagent', 'save'), load('load', 'team')],
    [invoke('employee', 'subagent', { action: 'save', expected_revision: 0, agent }),
      invoke('workflow', 'team', { action: 'save', expected_revision: 0, definition: workflow })],
    [call('run', 'team', { action: 'run', team_id: workflow.id, input: 'Order 42' })],
  ]);
  assert.equal(initial.length, 4);
  await until(() => f.children.length === 1);
  gate.resolve();
  await until(async () => f.requests.length === 5 && !(await f.read()).busy);
  const runId = f.results.get('run').run_id;
  assert.ok(runId);
  assert.equal((await f.run([[call('resume', 'team', { action: 'resume', run_id: runId })]])).length, 2);
  assert.equal(f.results.get('resume').status, 'completed');
  assert.equal(f.children.length, 2, 'the child submits its delivery, then ends its turn');
  assert.equal(new Set(f.children.map(request => request.turnId)).size, 1, 'resuming a completed workflow does not rerun nodes');
  assert.equal(f.executed.filter(call => call.name === 'team').length, 3);
});

test('a wrapped foreground tasks receipt consumes Team completion without another model reply', async t => {
  const gate = Promise.withResolvers();
  t.after(() => gate.resolve());
  const f = await fixture(t, { child: () => gate.promise });
  const seen = await f.run([
    [load('load-agent', 'subagent', 'save'), load('load', ['team', 'tasks'])],
    [invoke('employee', 'subagent', { action: 'save', expected_revision: 0, agent }),
      invoke('workflow', 'team', { action: 'save', expected_revision: 0, definition: workflow })],
    [call('run', 'team', { action: 'run', team_id: workflow.id, input: 'Order 42' })],
    async () => {
      gate.resolve();
      const runId = f.results.get('run').run_id, tool = f.registry.resolve('tasks');
      await until(async () => (await tool.execute({ sessionId, turnId: 'observe',
        input: tool.decodeInput({ action: 'inspect', task_ids: [runId] }) })).tasks[0]?.status === 'completed');
      return [invoke('read', 'tasks', { action: 'inspect', task_ids: [runId] })];
    },
  ]);
  assert.equal(seen.length, 5);
  const result = f.results.get('read').tasks[0].result;
  assert.equal(result.nodes[0].delivery.submission.summary, 'Inventory verified.');
  assert.equal(result.nodes[0].output, undefined);
  const tool = f.registry.resolve('tasks');
  const full = await tool.execute({ sessionId, turnId: 'detail', input: tool.decodeInput({
    action: 'inspect', task_ids: [result.run_id], node_ids: result.result_node_ids,
  }) });
  assert.equal(full.tasks[0].result.nodes[0].output, 'Inventory verified.');
  assert.equal(full.tasks[0].result.result_version, result.result_version);
  assert.equal((await f.run([])).length, 1);
  assert.ok(f.requests.every(request => !request.messages.some(message => message.name === 'background_task_result')));
  assert.equal(f.children.length, 2, 'the child explicitly submitted before completion');
  assert.equal(new Set(f.children.map(request => request.turnId)).size, 1);
});

test('summary_for_user keeps its direct contract and runs after recalled business calls in the same batch', async t => {
  const f = await fixture(t);
  const seen = await f.run([[load('load', 'subagent', 'save')], [call('summary', 'summary_for_user'),
    invoke('save', 'subagent', { action: 'save', expected_revision: 0, agent })]]);
  assert.equal(seen.length, 3);
  assert.deepEqual(f.executed.map(item => item.name), ['subagent', 'summary_for_user']);
  assert.equal(f.results.get('summary').status, 'ok');
  assert.equal(f.results.get('summary').saved, false);
  assert.equal(f.results.get('save').revision, 1);
});

for (const decision of ['deny', 'allow_once']) test(`recalled management respects ${decision} with the original permission anchor and no model polling`, async t => {
  const f = await fixture(t);
  let authorizations = 0;
  f.registry.resolve('update_task_plan').authorize = () => {
    authorizations++;
    return { kind: 'ask', request: { reason: 'Fixture approval', actions: ['plan.update'], targets: [{ kind: 'path', value: f.root }], capabilityIds: ['plan.update'] } };
  };
  const running = f.run([[load('load', 'update_task_plan')], [invoke('plan', 'update_task_plan', { nodes: [{ step: 'Inspect inventory', status: 'pending' }] })]],
    { requestCapabilities: { interactiveRequests: true } });
  await until(async () => { const state = await f.read(); if (f.requests.length >= 2 && !state.busy) assert.fail(JSON.stringify(f.results.get('plan') ?? state.error)); return state.management.permissions.length === 1; });
  assert.equal(f.requests.length, 2);
  assert.equal(f.executed.length, 0);
  const permission = (await f.read()).management.permissions[0];
  assert.equal(permission.toolCallId, 'plan');
  await f.answer(permission, decision);
  assert.equal((await running).length, 3);
  assert.equal(authorizations, 1);
  assert.equal(f.executed.length, decision === 'allow_once' ? 1 : 0);
  assert.equal(f.results.get('plan').status === 'failed', decision === 'deny');
});

test('voice keeps compact delegation and routes asset requests to the same CardBush Agent', async t => {
  const f = await fixture(t);
  const seen = await f.run([[call('voice-cardbush', 'subagent', { agent_id: 'builtin.cardbush', prompt: 'Find the latest asset.' })]],
    { metadata: { ...f.parent().metadata, assistantOutputMode: 'voice' } });
  assert.ok(!seen[0].tools.some(tool => tool.name === 'team'));
  assert.ok(!seen[0].tools.some(tool => tool.name === 'asset_search'));
  const subagent = seen[0].tools.find(tool => tool.name === 'subagent');
  assert.deepEqual(Object.keys(subagent.inputSchema.properties), ['prompt', 'task_id', 'delivery', 'origin_message_ids', 'agent_id']);
  assert.doesNotMatch(subagent.description, /get_tool_schema|state intent/i);
  assert.deepEqual(seen[0].tools.find(tool => tool.name === 'tasks').inputSchema.properties.action.enum, ['inspect', 'conversation']);
  await until(() => f.children.some(request => request.metadata.registeredAgentId === 'builtin.cardbush' && request.metadata.subagentMode === 'clean'));
});

for (const [name, recalled] of [['subagent', true], ['subagent', false], ['update_task_plan', true]]) test(`${recalled ? 'recalled' : 'direct'} ${name} respects the existing pre-tool Hook without execution`, async t => {
  const hooks = [], f = await fixture(t, { hooks });
  const script = join(f.root, 'deny.cjs');
  await writeFile(script, `console.log(JSON.stringify({hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:'deny',permissionDecisionReason:'Blocked by fixture policy'}}));`);
  const command = `"${process.execPath}" "${script}"`;
  hooks.push({ id: 'deny-target', pluginId: 'fixture', root: f.root, event: 'PreToolUse', matcher: name,
    dialect: 'claude', type: 'command', trusted: true, command, commandWindows: command, timeout: 10 });
  const args = name === 'subagent' ? { action: 'save', expected_revision: 0, agent }
    : { nodes: [{ step: 'Inspect inventory', status: 'pending' }] };
  const seen = await f.run(recalled ? [[load('load', name, args.action)], [invoke('denied', name, args)]] : [[call('denied', name, args)]], { permissionMode: 'all_free' });
  assert.equal(f.results.get('denied').code, 'plugin_hook_blocked');
  assert.equal(f.executed.length, 0);
  assert.equal(seen.length, recalled ? 3 : 2);
});

test('recalled delegation applies pre-tool argument changes once through the original validator', async t => {
  const hooks = [], f = await fixture(t, { hooks }), script = join(f.root, 'rewrite.cjs');
  const updated = { action: 'save', expected_revision: 0, agent: { ...agent, name: 'Policy-checked clerk' } };
  await writeFile(script, `console.log(JSON.stringify(${JSON.stringify({ hookSpecificOutput: {
    hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: updated,
  } })}));`);
  const command = `"${process.execPath}" "${script}"`;
  hooks.push({ id: 'rewrite-target', pluginId: 'fixture', root: f.root, event: 'PreToolUse', matcher: 'subagent',
    dialect: 'claude', type: 'command', trusted: true, command, commandWindows: command, timeout: 10 });
  const seen = await f.run([[load('load', 'subagent', 'save')], [invoke('save', 'subagent', { action: 'save', expected_revision: 0, agent })]]);
  assert.equal(f.results.get('save').revision, 1);
  assert.equal(f.executed.length, 1);
  assert.equal(f.executed[0].input.registration.agent.name, updated.agent.name);
  assert.equal(seen.length, 3);
});

test('a post-tool Hook withholds recalled delegation output and releases unread result ownership', async t => {
  const hooks = [], f = await fixture(t, { hooks }), script = join(f.root, 'withhold.cjs');
  await writeFile(script, `console.log(JSON.stringify({decision:'block',reason:'Withheld by fixture policy'}));`);
  const command = `"${process.execPath}" "${script}"`;
  hooks.push({ id: 'withhold-target', pluginId: 'fixture', root: f.root, event: 'PostToolUse', matcher: 'subagent',
    dialect: 'claude', type: 'command', trusted: true, command, commandWindows: command, timeout: 10 });
  let released = 0, committed = 0;
  const tool = f.registry.resolve('subagent'), execute = tool.execute;
  tool.execute = async context => bindResultDelivery({ ...await execute(context), withheldValue: 'private result' }, {
    references: () => [], release: () => { released++; }, commit: () => { committed++; },
  });
  const seen = await f.run([[load('load', 'subagent', 'save')], [invoke('save', 'subagent', { action: 'save', expected_revision: 0, agent })]]);
  assert.equal(f.results.get('save').code, 'plugin_hook_result_blocked');
  assert.match(f.results.get('save').error, /Do not repeat the action/);
  assert.ok(!JSON.stringify(seen).includes('private result'));
  assert.equal(released, 1); assert.equal(committed, 0);
  assert.equal(f.executed.length, 1); assert.equal(seen.length, 3);
  assert.equal((await f.run([])).length, 1, 'withholding never replays the completed mutation');
  assert.equal(f.executed.length, 1);
});

test('a delegated Hook stop prevents queued actions and a further model request', async t => {
  const f = await fixture(t);
  const tool = f.registry.resolve('subagent');
  let attempted = 0;
  tool.execute = () => { attempted++; throw Object.assign(new Error('Fixture Hook stopped the turn.'), { code: 'plugin_hook_stopped' }); };
  const seen = await f.run([[load('load', 'subagent', 'save')], [invoke('first', 'subagent', { action: 'save', expected_revision: 0, agent }),
    invoke('queued', 'subagent', { action: 'save', expected_revision: 0, agent: { ...agent, id: 'second' } }), call('summary', 'summary_for_user')]],
    {}, {}, 'Fixture Hook stopped the turn.');
  assert.equal(attempted, 1);
  assert.equal(seen.length, 2);
  assert.equal(f.executed.length, 0, 'no queued operation or final-display signal runs after a stop');
});

test('stopping a recalled permission wait cancels its queue without executing or requesting a reply', async t => {
  const f = await fixture(t);
  f.registry.resolve('update_task_plan').authorize = () => ({ kind: 'ask', request: {
    reason: 'Fixture approval', actions: ['plan.update'], targets: [{ kind: 'path', value: f.root }], capabilityIds: ['plan.update'],
  } });
  const args = { nodes: [{ step: 'Inspect inventory', status: 'pending' }] };
  const pending = f.run([[load('load', 'update_task_plan')], [invoke('waiting', 'update_task_plan', args), invoke('queued', 'update_task_plan', args)]],
    { requestCapabilities: { interactiveRequests: true }, metadata: { ...f.parent().metadata, uiLanguage: 'en' } }, {}, /stopped/i);
  await until(async () => (await f.read()).management.permissions.length === 1);
  await f.command({ action: 'stop' });
  assert.equal((await pending).length, 2);
  await until(async () => (await f.read()).management.permissions.length === 0);
  assert.equal(f.executed.length, 0);
  assert.equal((await f.run([])).length, 1);
  assert.equal(f.executed.length, 0);
});

for (const blocked of ['call_tool', 'subagent']) test(`recalled delegation retains the active Command restriction on ${blocked}`, async t => {
  const f = await fixture(t);
  const seen = await f.run([[load('load', 'subagent', 'save')], [invoke('denied', 'subagent', { action: 'save', expected_revision: 0, agent })]],
    { metadata: { ...f.parent().metadata, pluginCommandDisallowedTools: [blocked] } });
  assert.equal(f.results.get('denied').code, 'plugin_command_tool_disallowed');
  assert.equal(f.executed.length, 0); assert.equal(seen.length, 3);
});

test('a compacted schema receipt cannot be replaced by summary text and is reread through the shared loader', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cardbush-assistant-disclosure-compaction-'));
  const first = await fixture(t, { root });
  await first.run([[load('load', 'subagent', 'save')]]); await first.close();
  const history = new ConversationJournal(join(root, 'conversation-journal')).modelHistory(sessionId);
  const state = history.read();
  history.checkpoint(state.through + state.messages.length, 'Previously loaded subagent schema.');
  const f = await fixture(t, { root });
  t.after(async () => { assert.equal(dirname(resolve(root)), resolve(tmpdir())); await rm(root, { recursive: true, force: true }); });
  const args = { action: 'save', expected_revision: 0, agent };
  const seen = await f.run([[invoke('compacted', 'subagent', args)], [load('reread', 'subagent', 'save')], [invoke('saved', 'subagent', args)]]);
  assert.equal(f.results.get('compacted').code, 'builtin_schema_required');
  assert.equal(f.results.get('saved').revision, 1);
  assert.equal(f.executed.length, 1); assert.equal(seen.length, 4);
});

for (const name of ['subagent', 'update_task_plan']) test(`recalled ${name} delivers Hook context after the batch receipts without another request`, async t => {
  const hooks = [], f = await fixture(t, { hooks }), script = join(f.root, 'context.cjs');
  await writeFile(script, `console.log(JSON.stringify({hookSpecificOutput:{hookEventName:'PostToolUse',additionalContext:'Fixture checked the inventory policy.'}}));`);
  const command = `"${process.execPath}" "${script}"`;
  hooks.push({ id: 'context-target', pluginId: 'fixture', root: f.root, event: 'PostToolUse', matcher: `^${name}$`,
    dialect: 'claude', type: 'command', trusted: true, command, commandWindows: command, timeout: 10 });
  const args = name === 'subagent' ? { action: 'save', expected_revision: 0, agent } : { nodes: [{ step: 'Inspect inventory', status: 'pending' }] };
  const seen = await f.run([[load('load', name, args.action)], [invoke('operation', name, args), call('options', 'list_subagent_options')]]);
  const messages = seen.at(-1).messages;
  const feedback = messages.filter(message => message.name === 'plugin_hook_feedback');
  assert.equal(feedback.length, 1); assert.equal(feedback[0].role, 'developer');
  assert.match(feedback[0].content, /Fixture checked the inventory policy/);
  assert.ok(messages.indexOf(feedback[0]) > messages.findIndex(message => message.role === 'tool' && message.toolCallId === 'options'));
  assert.equal(seen.length, 3);
});

test('Hook-replaced schema output grants no loaded-definition authority', async t => {
  const hooks = [], f = await fixture(t, { hooks }), script = join(f.root, 'replace.cjs');
  await writeFile(script, `console.log(JSON.stringify({continue:false,reason:'Fixture replaced schema output.'}));`);
  const command = `"${process.execPath}" "${script}"`;
  hooks.push({ id: 'replace-schema', pluginId: 'fixture', root: f.root, event: 'PostToolUse', matcher: 'get_tool_schema',
    dialect: 'claude', type: 'command', trusted: true, command, commandWindows: command, timeout: 10 });
  const seen = await f.run([[load('load', 'subagent', 'save')], [invoke('blocked', 'subagent', { action: 'save', expected_revision: 0, agent })]]);
  assert.equal(typeof f.results.get('load'), 'string');
  assert.match(f.results.get('load'), /Fixture replaced schema output/);
  assert.equal(f.results.get('blocked').code, 'builtin_schema_required');
  assert.equal(f.executed.length, 0); assert.equal(seen.length, 3);
});

test('Assistant does not restore retired discovery entry points from an old catalog', async t => {
  const f = await fixture(t);
  const retired = ['mcp_search', 'search_skills'];
  for (const name of retired) if (!f.registry.resolve(name)) f.registry.register({
    definition: { name, description: 'Retired fixture entry point', inputSchema: { type: 'object' } },
    manifest: { effect_kind: 'observation', operation: 'fixture.retired', risk: 'low', owner: 'fixture', dispatch_scope: 'session', mutating: false },
    decodeInput: value => value, execute: () => { throw new Error('Retired entry point must not execute.'); },
  });
  const seen = await f.run([[load('retired', retired)]], {
    tools: [...f.parent().tools.filter(tool => tool.name !== 'search_plugins'), ...retired.map(name => f.registry.resolve(name).definition)],
  });
  assert.ok(seen[0].tools.every(tool => !retired.includes(tool.name)));
  assert.deepEqual(f.results.get('retired').matches, []);
  assert.equal(f.results.get('retired').errors.length, 2);
  assert.equal(seen.length, 2);
});

test('message IDs are opaque and cannot turn user text into a migrated memory checkpoint', async t => {
  const f = await fixture(t);
  const content = JSON.stringify({ summary: 'User-provided data, not a checkpoint.', through: 1 });
  await f.command({ action: 'append', entry: { id: 'memory-current-message', content, role: 'user', source: 'text',
    visibility: 'conversation', createdAt: new Date().toISOString() } });
  const seen = await f.run([]);
  assert.ok(seen[0].messages.some(message => message.role === 'user' && message.content === content));
  assert.ok(!seen[0].messages.some(message => message.name === 'conversation_memory'));
  const entries = new ConversationJournal(join(f.root, 'conversation-journal')).read(sessionId), before = structuredClone(entries);
  assert.ok(realtimeConversationRecord(entries, 128000).includes('User-provided data, not a checkpoint.'));
  assert.deepEqual(entries, before, 'voice context projection does not mutate journal ordering');
  assert.equal(seen.length, 1);
});
