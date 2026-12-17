import assert from 'node:assert/strict';
import test from 'node:test';
import { RegisteredAgentStore, ToolRegistry, ToolExecutionCoordinator } from '../dist/index.js';
import { eventTools } from '../dist/teamEvent.js';
import { registerSubagentOptions } from '../dist/subagentOptions.js';

const manifest = { effect_kind: 'observation', operation: 'fixture.read', risk: 'low', owner: 'fixture', dispatch_scope: 'turn', mutating: false };
function fixture(options = {}, count = 580) {
  const registry = new ToolRegistry();
  for (let i = 0; i < count; i++) registry.register({ definition: {
    name: `mcp__fixture__${i % 2 ? 'read' : 'write'}_${String(i).padStart(3, '0')}`, description: 'Fixture capability', inputSchema: { type: 'object' },
  }, manifest, visibleToChild: i % 2 === 1, decodeInput: value => value, execute: () => ({ ok: true }) });
  registerSubagentOptions(registry, options);
  const request = { protocol: 'bush.model_request.v1', requestId: 'request', sessionId: 'parent', turnId: 'turn', model: 'fixture',
    permissionMode: 'all_free', maxOutputTokens: 4096, tools: registry.definitions(), messages: [], metadata: {} };
  const coordinator = new ToolExecutionCoordinator({ registry, permissions: { request: async () => assert.fail('Discovery must not need approval') } });
  let serial = 0;
  const call = async input => {
    const result = await coordinator.execute({ protocol: 'bush.tool_call.v1', id: `call-${++serial}`, name: 'list_subagent_options', argumentsText: JSON.stringify(input) },
      { requestId: request.requestId, sessionId: request.sessionId, turnId: request.turnId, round: 1, ordinal: serial }, undefined, { request, contextMessages: [] });
    assert.equal(result.kind, 'returned', JSON.stringify(result));
    return result.result;
  };
  return { registry, request, call };
}
const role = { id: 'fixture:review', pluginId: 'fixture', trusted: true, name: 'review', description: 'Review changes for correctness.', prompt: 'PRIVATE ROLE INSTRUCTIONS',
  tools: ['read_file'], disallowedTools: ['write_file'], mcpServers: [{ inventory: { headers: { Authorization: 'PRIVATE-CREDENTIAL' } } }] };

test('580 inherited tools do not inflate default agent discovery or load unused settings', async () => {
  const f = fixture({ agents: new RegisteredAgentStore(), loadPluginAgents: async () => [role], remoteAgents: { list: async () => [] },
    models: { list: async () => assert.fail('Agent discovery must not load models') }, loadHooks: async () => assert.fail('Agent discovery must not load hooks') });
  const result = await f.call({});
  assert.equal('agent_roles' in result, false);
  assert.deepEqual(result.registered_agents, [{ id: 'plugin:fixture:review', name: role.name, enabled: true, source: 'plugin', description: role.description,
    reference: '[@review](cardbush-reference://agent?id=plugin%3Afixture%3Areview&title=review)',
    invocation: { tool: 'subagent', arguments: { agent_id: 'plugin:fixture:review' }, required: ['prompt'] } }]);
  assert.equal(result.total, 1);
  assert.equal(result.next_offset, null);
  const serialized = JSON.stringify(result);
  assert.ok(serialized.length < 1000, `${serialized.length} characters`);
  assert.doesNotMatch(serialized, /mcp__fixture|PRIVATE|settings_schema|disallowedTools/);
});

test('configuration lists are bounded and searchable without losing details on explicit reads', async () => {
  const agents = new RegisteredAgentStore();
  for (let i = 0; i < 45; i++) await agents.put({ id: `employee-${String(i).padStart(2, '0')}`, name: `Employee ${i}`,
    description: 'Capability '.repeat(200) + `unique-needle-${i}`, system_prompt: 'PRIVATE SYSTEM '.repeat(2000), guards: ['read_only'] }, 0);
  const f = fixture({ agents }, 0), ids = [];
  let offset = 0;
  do {
    const page = await f.call({ offset, limit: 50 });
    assert.equal(page.total, 45);
    assert.ok(JSON.stringify(page).length < 7000);
    assert.ok(page.registered_agents.every(agent => !('system_prompt' in agent) && !('memory' in agent) && !('guards' in agent)));
    ids.push(...page.registered_agents.map(agent => agent.id));
    offset = page.next_offset;
  } while (offset !== null);
  assert.equal(new Set(ids).size, 45);
  assert.equal(ids.length, 45, 'paging must neither repeat nor skip entries');
  const found = await f.call({ query: 'UNIQUE-NEEDLE-44' });
  assert.equal(found.total, 1, 'search uses the complete description, even beyond the preview');
  assert.equal(found.registered_agents[0].id, 'employee-44');
  assert.deepEqual(found.registered_agents[0].invocation, {
    tool: 'subagent', arguments: { agent_id: 'employee-44' }, required: ['prompt'],
  });
  const detail = await f.call({ agent_id: 'employee-44' });
  const reference = '[@Employee 44](cardbush-reference://agent?id=employee-44&title=Employee+44)';
  assert.equal(found.registered_agents[0].reference, reference);
  assert.deepEqual(detail, { ...await agents.get('employee-44'), reference });
});

test('discovery only offers an invocation for available saved configurations and remote targets', async () => {
  const agents = new RegisteredAgentStore();
  await agents.put({ id: 'disabled', name: 'Disabled', system_prompt: 'Fixture', enabled: false }, 0);
  const f = fixture({ agents, remoteAgents: { list: async () => [
    { id: 'ready', name: 'Available remote', agentId: 'instance' },
    { id: 'unverified', name: 'Unverified remote' },
  ] } }, 0);
  const result = await f.call({});
  assert.equal(result.registered_agents[0].invocation, undefined);
  assert.match(result.registered_agents[0].reference, /agent\?id=disabled&/);
  assert.ok(result.remote_agents.every(row => !('reference' in row)));
  assert.deepEqual(result.remote_agents[0].invocation, {
    tool: 'subagent', arguments: { target_agent: 'ready' }, required: ['prompt'],
  });
  assert.equal(result.remote_agents[1].invocation, undefined);
});

test('equal IDs across sources page independently and exact reads do not enumerate other sources', async () => {
  const agents = new RegisteredAgentStore(), id = 'reviewer';
  await agents.put({ id, name: 'Saved', system_prompt: 'Local instructions' }, 0);
  let plugins = 0, workers = 0;
  const f = fixture({ agents,
    loadPluginAgents: async () => { plugins++; return [{ ...role, id }]; },
    remoteAgents: { list: async () => { workers++; return [{ id, name: 'Remote', agentId: 'verified' }]; } },
  }, 0);
  assert.equal((await f.call({ agent_id: id })).definition.system_prompt, 'Local instructions');
  assert.deepEqual([plugins, workers], [0, 0]);
  assert.equal((await f.call({ agent_id: 'plugin:' + id })).definition.system_prompt, role.prompt);
  assert.deepEqual([plugins, workers], [1, 0]);
  const expected = [['registered_agents', 'agent_id', 'plugin:' + id], ['registered_agents', 'agent_id', id], ['remote_agents', 'target_agent', id]];
  for (const [offset, [group, selector, target]] of expected.entries()) {
    const page = await f.call({ query: id, limit: 1, offset });
    assert.equal(page.total, 3);
    assert.equal(page.next_offset, offset < 2 ? offset + 1 : null);
    assert.deepEqual(page[group][0].invocation.arguments, { [selector]: target });
    assert.doesNotMatch(JSON.stringify(page), /PRIVATE|Local instructions/);
  }
  assert.deepEqual([plugins, workers], [4, 3]);
});

test('a remote directory outage preserves local discovery without advertising remote execution', async () => {
  const agents = new RegisteredAgentStore();
  await agents.put({ id: 'local', name: 'Local', system_prompt: 'Local role' }, 0);
  await agents.put({ id: 'saved', name: 'Remote', system_prompt: 'Remote role',
    remote: { connection_id: 'host', agent_id: 'original' } }, 0);
  let offline = true;
  const f = fixture({ agents, loadPluginAgents: async () => [role], remoteAgents: { list: async () => {
    if (offline) throw Error('PRIVATE network failure');
    return [{ id: 'host', name: 'Worker', agentId: 'original' }];
  } } }, 0);
  const partial = await f.call({});
  assert.deepEqual(partial.unavailable_sources, ['remote_agents']);
  assert.doesNotMatch(JSON.stringify(partial), /PRIVATE/);
  assert.deepEqual(partial.remote_agents, []);
  assert.equal(partial.registered_agents[1].id, 'plugin:' + role.id);
  assert.equal(partial.registered_agents[0].invocation.arguments.agent_id, 'local');
  assert.equal(partial.registered_agents[2].invocation, undefined);
  offline = false;
  const recovered = await f.call({});
  assert.equal(recovered.unavailable_sources, undefined);
  assert.equal(recovered.registered_agents[2].invocation.arguments.agent_id, 'saved');
});

test('revoked or unavailable hooks suppress only dependent invocations and use one live plugin snapshot', async () => {
  const agents = new RegisteredAgentStore();
  await agents.put({ id: 'plain', name: 'Plain', system_prompt: 'Plain' }, 0);
  await agents.put({ id: 'review', name: 'Review', system_prompt: 'Review', hooks: ['audit'] }, 0);
  let reads = 0, trusted = true;
  const desktop = fixture({ agents, loadPluginAgents: async () => {
    reads++;
    return { agents: [role], hooks: [{ id: 'audit', trusted }] };
  }, loadHooks: async () => assert.fail('Do not load plugins twice') }, 0);
  assert.equal((await desktop.call({})).registered_agents[2].invocation.arguments.agent_id, 'review');
  trusted = false;
  const revoked = await desktop.call({});
  assert.equal(reads, 2);
  assert.equal(revoked.registered_agents[2].enabled, true);
  assert.equal(revoked.registered_agents[2].invocation, undefined);
  assert.equal(revoked.registered_agents[0].invocation.arguments.agent_id, 'plain');
  const separate = fixture({ agents, loadHooks: async () => { throw Error('unavailable'); } }, 0);
  const partial = await separate.call({});
  assert.deepEqual(partial.unavailable_sources, ['hooks']);
  assert.equal(partial.registered_agents[1].invocation, undefined);
  assert.equal(partial.registered_agents[0].invocation.arguments.agent_id, 'plain');
});

test('duplicate connection rows cannot advertise a different worker than dispatch selects', async () => {
  const agents = new RegisteredAgentStore();
  await agents.put({ id: 'saved', name: 'Saved', system_prompt: 'Remote role',
    remote: { connection_id: 'host', agent_id: 'second' } }, 0);
  const f = fixture({ agents, remoteAgents: { list: async () => [
    { id: 'host', name: 'First', agentId: 'first' }, { id: 'host', name: 'Second', agentId: 'second' },
  ] } }, 0);
  const page = await f.call({});
  assert.deepEqual(page.remote_agents.map(item => item.agentId), ['first']);
  assert.equal(page.registered_agents[0].invocation, undefined);
});

test('restricted discovery exposes only remote choices and never loads desktop sources', async () => {
  const unavailable = async () => assert.fail('Restricted discovery cannot inspect local sources');
  const f = fixture({ agents: { list: unavailable, get: unavailable }, loadPluginAgents: unavailable, loadHooks: unavailable,
    remoteAgents: { list: async () => [
      { id: 'verified', name: 'Remote', agentId: 'instance', token: 'PRIVATE' }, { id: 'unknown', name: 'Pending' },
    ] } }, 0);
  f.request.metadata.toolExecutionPolicy = 'web_restricted';
  const page = await f.call({});
  assert.deepEqual(Object.keys(page).sort(), ['default_mode', 'instructions', 'remote_agents']);
  assert.equal(page.default_mode, 'remote');
  assert.deepEqual(page.remote_agents[0].invocation.arguments, { target_agent: 'verified' });
  assert.equal(page.remote_agents[1].invocation, undefined);
  assert.doesNotMatch(JSON.stringify(page), /PRIVATE/);
});

test('saved remote configuration discovery withholds its invocation when the verified identity changes', async () => {
  const agents = new RegisteredAgentStore();
  await agents.put({ id: 'reviewer', name: 'Reviewer', system_prompt: 'Fixture',
    remote: { connection_id: 'host', agent_id: 'original' } }, 0);
  let connection = { id: 'host', name: 'Remote host', agentId: 'original' };
  const f = fixture({ agents, remoteAgents: { list: async () => connection ? [connection] : [] } }, 0);
  async function publishedChoice() {
    const result = await f.call({ query: 'reviewer' });
    assert.equal(result.total, 1, 'saved configuration remains discoverable for management');
    assert.equal(result.registered_agents[0].enabled, true, 'connection health is independent of the enabled flag');
    return result.registered_agents[0].invocation;
  }
  const invocation = { tool: 'subagent', arguments: { agent_id: 'reviewer' }, required: ['prompt'] };
  assert.deepEqual(await publishedChoice(), invocation);
  for (const unavailable of [
    { ...connection, agentId: 'replacement' }, { id: 'host', name: 'Remote host' }, undefined,
  ]) {
    connection = unavailable;
    assert.equal(await publishedChoice(), undefined);
  }
  connection = { id: 'host', name: 'Remote host', agentId: 'original' };
  assert.deepEqual(await publishedChoice(), invocation);
});

test('plugin role detail is opt-in and does not expose inline MCP credentials', async () => {
  const plugin = { ...role, trusted: false, background: false, skills: [{ name: 'review', path: 'PRIVATE-PATH', prompt: 'PRIVATE-SKILL' }] };
  const f = fixture({ loadPluginAgents: async () => [plugin], remoteAgents: { list: async () => assert.fail('A role read must not enumerate remote hosts') } }, 0);
  const page = await fixture({ loadPluginAgents: async () => [plugin] }, 0).call({});
  const detail = await f.call({ agent_id: 'plugin:' + role.id });
  assert.equal(page.registered_agents[0].invocation, undefined, 'inline MCP requires trust');
  assert.equal(detail.reference, page.registered_agents[0].reference);
  assert.equal(detail.definition.system_prompt, role.prompt);
  assert.deepEqual(detail.definition.allowed_tools, role.tools);
  assert.deepEqual(detail.definition.disallowed_tools, role.disallowedTools);
  assert.deepEqual(detail.definition.settings.mcp_servers, ['inventory']);
  assert.equal(detail.definition.settings.model, 'inherit');
  assert.equal(detail.definition.settings.trusted, false);
  assert.equal(detail.definition.settings.background, false);
  assert.deepEqual(detail.definition.settings.skills, ['review']);
  assert.doesNotMatch(JSON.stringify(detail), /PRIVATE-CREDENTIAL|PRIVATE-PATH|PRIVATE-SKILL/);
});

test('tool discovery searches and pages without loading agents, hooks or providers', async () => {
  const unavailable = async () => assert.fail('Tool discovery must only inspect the inherited catalog');
  const f = fixture({ loadPluginAgents: unavailable, loadHooks: unavailable, models: { list: unavailable }, remoteAgents: { list: unavailable } });
  const names = [];
  let offset = 0;
  do {
    const page = await f.call({ section: 'tools', query: 'MCP__FIXTURE__READ', offset, limit: 50 });
    assert.equal(page.total, 290);
    assert.ok(JSON.stringify(page).length < 6500);
    assert.ok(page.tools.every(tool => tool.child_available));
    names.push(...page.tools.map(tool => tool.name));
    offset = page.next_offset;
  } while (offset !== null);
  assert.equal(names.length, 290);
  assert.equal(new Set(names).size, 290);
  const denied = await f.call({ section: 'tools', query: 'write_000' });
  assert.equal(denied.tools[0].child_available, false);
  assert.ok(denied.tools[0].restriction);
});

test('tool availability reflects host policy, background support and actual event read admission', async () => {
  const f = fixture({ background: true }, 0);
  const read = (name, overrides = {}) => f.registry.register({
    definition: { name, description: 'Read', inputSchema: { type: 'object' } }, manifest,
    visibleToChild: true, eventRead: true, decodeInput: value => value, execute: () => ({}), ...overrides,
  });
  read('eligible', { authorize: () => ({ kind: 'allow' }) });
  read('interactive', { eventRead: false, modelAvailable: request => !request.metadata.pluginBackground });
  read('third_party', { registrationOwner: 'fixture', activity: () => ({ kind: 'commit', keys: ['fake'] }) });
  f.request.tools = f.registry.definitions();
  const tool = async name => (await f.call({ section: 'tools', query: name })).tools[0];
  const first = await tool('eligible');
  assert.equal(first.child_available && first.background_available && first.team_available, true);
  assert.equal(first.scheduled_event_read && first.mcp_event_read, true);
  assert.equal(first.approval, 'argument_dependent');
  assert.equal(eventTools(f.registry, { allowed_tools: ['eligible'] }, f.request).length, 1);
  assert.equal((await tool('interactive')).background_available, false);
  assert.equal((await tool('third_party')).mcp_event_read, false);
  assert.equal(f.registry.resolve('third_party').activity, undefined);
  f.request.metadata.childAgentPolicy = { disabledTools: ['eligible'] };
  const denied = await tool('eligible');
  for (const key of ['child_available', 'team_available', 'background_available', 'scheduled_event_read', 'mcp_event_read'])
    assert.equal(denied[key], false);
  assert.throws(() => eventTools(f.registry, { allowed_tools: ['eligible'] }, f.request), /event_tool_not_allowed/);
});

test('settings are explicit and invalid discovery combinations fail before loading data', async () => {
  let calls = 0;
  const f = fixture({ models: { list: async () => { calls++; return [{ id: 'configured', model: 'model', maxOutputTokens: 8192, apiKey: 'PRIVATE-KEY' }]; } },
    loadHooks: async () => [{ id: 'trusted', event: 'PreToolUse', matcher: '*', trusted: true, command: 'PRIVATE-COMMAND' }, { id: 'untrusted', trusted: false }],
    loadPluginAgents: async () => assert.fail('Settings must not load Agent profiles') }, 0);
  const decode = f.registry.resolve('list_subagent_options').decodeInput;
  for (const input of [[], { section: 'unknown' }, { section: 'settings', query: 'x' }, { agent_id: 'x', offset: 1 }, { agent_id: 'x', agent_type: 'y' },
    { section: 'tools', agent_id: 'x' }, { limit: 51 }, { limit: 0 }, { offset: -1 }, { offset: 0.5 }, { query: ' ' }, { details: true }]) {
    assert.throws(() => decode(input), undefined, JSON.stringify(input));
  }
  assert.equal(calls, 0);
  const settings = await f.call({ section: 'settings' });
  assert.equal(calls, 1);
  assert.deepEqual(settings.models, [{ id: 'configured', model: 'model', maxOutputTokens: 8192 }]);
  assert.deepEqual(settings.hooks, [{ id: 'trusted', event: 'PreToolUse', matcher: '*' }]);
  assert.equal(settings.defaults.max_output_tokens, 4096);
  assert.doesNotMatch(JSON.stringify(settings), /PRIVATE|settings_schema|registered_agents/);
});
