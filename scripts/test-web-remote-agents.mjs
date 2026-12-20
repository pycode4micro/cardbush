import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { copyFile, mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { AgentWebFiles } from '../dist-electron/agentWebFiles.mjs';
import { agentFileRead, agentFileUpload } from '../dist-electron/agentFiles.mjs';
import { deliveredFilePaths } from '../dist-electron/agentFileTransfer.mjs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { AgentService } from '../dist-electron/agentService.mjs';
import { AgentHttpClient } from '../dist-electron/agentHttpClient.mjs';
import { WebRemoteAgents, remoteAgentToken, createRemoteClient, remoteAgentUrl } from '../dist-electron/webRemoteAgents.mjs';
import { serveWeb } from '../dist-electron/webServer.mjs';
import { callWebRemoteAgent } from '../dist-electron/agentWebRemoteAgents.mjs';
import { csrfToken, WebError } from '../dist-electron/webCommon.mjs';
import { webToolDenial, webToolDefinition } from '../packages/bush-runtime/dist/webToolPolicy.js';
import { SubagentTaskStore, ToolRegistry, ToolExecutionCoordinator, registerSubagentTool } from '../packages/bush-runtime/dist/index.js';

class Repository {
  row;
  async initialize(payload) { this.row ??= { revision: 1, payload }; }
  async read() { return structuredClone(this.row); }
  async replace(revision, payload) { if (revision !== this.row.revision) return null; return this.row = { revision: revision + 1, payload }; }
}
const secret = 'registry-secret-'.repeat(5), users = new Set(['alice', 'bob']);
const agentInput = (overrides = {}) => ({ id: 'remote-test', name: 'Remote tester', description: 'Review documents', url: 'https://remote.test/', token: 'secret-access-token', enabled: true, userIds: ['alice'], ...overrides });
const info = id => ({ protocol: 'cardbush.agent.v1', apiVersion: 1, id, name: 'Remote service', platform: 'linux', eventStreams: ['sse', 'ndjson'], capabilities: { durableQueue: true, delegation: true } });
async function fixture(factory = async () => ({ async info() { return info('instance-a'); }, close() {} })) {
  const repository = new Repository(), registry = new WebRemoteAgents(secret, repository, factory);
  await registry.initialize(); return { repository, registry };
}
const save = (registry, agent = agentInput()) => registry.update({ action: 'save', revision: registry.view().revision, agent }, users);

test('admin registry encrypts tokens, retains them on edit, restores on restart and pins identity', async () => {
  let identity = 'instance-a';
  const factory = async () => ({ async info() { return info(identity); }, close() {} });
  const { repository, registry } = await fixture(factory);
  await save(registry);
  assert.ok(!repository.row.payload.includes('secret-access-token'));
  assert.ok(!JSON.stringify(registry.view()).includes('secret-access-token'));
  await save(registry, agentInput({ name: 'Edited', token: '' }));
  assert.equal((await registry.authorized('alice', 'remote-test')).token, 'secret-access-token');
  const restored = new WebRemoteAgents(secret, repository, factory); await restored.initialize();
  assert.equal(restored.view().agents[0].name, 'Edited');
  assert.equal((await restored.list('bob')).length, 0);
  identity = 'instance-b';
  await assert.rejects(save(registry), /身份/);
  await assert.rejects(save(registry, agentInput({ url: 'https://other.test' })), /地址不可替换/);
});

test('admin grants multiple people atomically, deduplicates and revokes without duplicating instances', async () => {
  const { registry } = await fixture(); await save(registry);
  await save(registry, agentInput({ userIds: ['alice', 'bob', 'bob'], token: '' }));
  assert.deepEqual(registry.view().agents[0].userIds, ['alice', 'bob']);
  assert.equal((await registry.list('bob')).length, 1);
  const revision = registry.view().revision;
  await assert.rejects(save(registry, agentInput({ userIds: ['alice', 'missing'] })), /授权人员/);
  assert.equal(registry.view().revision, revision);
  await save(registry, agentInput({ userIds: ['bob'], token: '' }));
  await assert.rejects(registry.authorized('alice', 'remote-test'), /授权/);
  assert.equal((await registry.list('bob')).length, 1);
  await assert.rejects(save(registry, agentInput({ id: 'alias', url: 'https://alias.test' })), /已经注册/);
  await registry.update({ action: 'delete', revision: registry.view().revision, id: 'remote-test' }, users);
  assert.deepEqual(registry.view().agents, []);
  await assert.rejects(registry.authorized('alice', 'remote-test'), /授权/);
  await assert.rejects(save(registry, agentInput()), /已删除/);
  await save(registry, agentInput({ id: 'replacement' }));
  assert.equal((await registry.list('alice')).length, 1);
});

test('revocation works offline and optimistic concurrency rejects conflicting writes', async () => {
  let online = true;
  const { repository, registry } = await fixture(async () => { if (!online) throw Error('offline secret-access-token'); return { async info() { return info('instance-a'); }, close() {} }; });
  await save(registry); online = false;
  await save(registry, agentInput({ enabled: false, token: '' }));
  await assert.rejects(registry.authorized('alice', 'remote-test'), /未启用/);
  await assert.rejects(save(registry, agentInput({ token: '' })), error => error.status === 502 && !error.message.includes('secret-access-token'));
  const restored = new WebRemoteAgents(secret, repository, registry.clientFactory); await restored.initialize();
  const revision = registry.view().revision;
  const results = await Promise.allSettled([registry, restored].map(item => item.update({ action: 'save', revision, agent: agentInput({ token: '', enabled: false }) }, users)));
  assert.equal(results.filter(item => item.status === 'fulfilled').length, 1);
});

test('remote address policy rejects local, link-local, embedded credentials and public plaintext HTTP', async () => {
  for (const url of ['http://127.0.0.1:4780', 'http://[::1]:4780', 'http://169.254.169.254', 'http://localhost', 'file:///tmp/a', 'https://name:token@remote.test', 'https://remote.test/?token=x'])
    assert.throws(() => remoteAgentUrl(url), undefined, url);
  assert.throws(() => remoteAgentUrl('http://192.168.1.20:4780/api/agent/v1'), /requires_https/);
  await assert.rejects(createRemoteClient({ url: 'http://1.1.1.1/', token: 'secret' }), /requires_https/);
  await assert.rejects(createRemoteClient({ url: 'https://[::ffff:127.0.0.1]/', token: 'secret' }));
});

test('the immutable web policy denies local forks, auto-assembly, extra parameters and arbitrary tools', async () => {
  const request = { metadata: { toolExecutionPolicy: 'web_restricted' } };
  for (const input of [{ prompt: 'x' }, { prompt: 'x', mode: 'fork' }, { prompt: 'x', target_agent: 'remote-test', settings: {} },
    { action: 'save', agent: {} }, { prompt: 'x', target_agent: 'remote-test', task_id: 'task' }, { prompt: 'x', target_agent: 'http://remote.test' }])
    assert.ok(await webToolDenial(request, 'subagent', input), JSON.stringify(input));
  assert.equal(await webToolDenial(request, 'subagent', { prompt: 'x', target_agent: 'remote-test' }), undefined);
  assert.ok(await webToolDenial(request, 'team', {}));
  assert.ok(await webToolDenial(request, 'list_subagent_options', { section: 'settings' }));
  const title = { zh: '查看授权目标', en: 'List authorized agents' };
  assert.equal(await webToolDenial(request, 'list_subagent_options', { _display_title: title }), undefined);
  assert.equal(await webToolDenial(request, 'subagent', { prompt: 'x', target_agent: 'remote-test', _display_title: title }), undefined);
  assert.ok(await webToolDenial(request, 'subagent', { prompt: 'x', target_agent: 'remote-test', mode: 'fork', _display_title: title }));
  const narrowed = webToolDefinition({ name: 'subagent', inputSchema: {} });
  assert.deepEqual(Object.keys(narrowed.inputSchema.properties), ['prompt', 'files', 'target_agent', 'task_id', 'delivery', 'response']);
  for (const delivery of ['queue', 'insert']) {
    assert.equal(await webToolDenial(request, 'subagent', { task_id: 'task', prompt: 'Use the new date', delivery }), undefined);
    assert.ok(await webToolDenial(request, 'subagent', { target_agent: 'remote-test', prompt: 'Use the new date', delivery }));
  }
  const response = { kind: 'answer', interactionId: 'question', text: 'October 30' };
  assert.equal(await webToolDenial(request, 'subagent', { task_id: 'task', response }), undefined);
  for (const input of [{ task_id: 'task' }, { target_agent: 'remote-test', response }, { task_id: 'task', response, delivery: 'insert' },
    { task_id: 'task', response: { ...response, authority: 'human' } }, { task_id: 'task', response: { kind: 'permission', interactionId: 'approval', decision: 'allow_once' } },
    { task_id: 'task', response, settings: {} }, { task_id: 'task', prompt: 'x', delivery: 'replace' }]) {
    assert.ok(await webToolDenial(request, 'subagent', input), JSON.stringify(input));
  }
});

test('native runtime discovers only remote targets and preserves async await/follow-up without local execution', async () => {
  const registry = new ToolRegistry(), tasks = new SubagentTaskStore(), pending = [], results = new Map();
  let serial = 0;
  registerSubagentTool(registry, tasks, () => assert.fail('Never create a local child'), {
    asyncDispatch: true, createTaskId: () => 'task_' + ++serial,
    models: { list: () => assert.fail('Never assemble local model settings') },
    loadPluginAgents: () => assert.fail('Never load local plugin agent roles'),
    remoteAgents: { list: async () => [{ id: 'remote-test', name: 'Remote', agentId: 'instance-a' }], run: (input, _signal, onAccepted) => { onAccepted(); return new Promise(resolve => pending.push({ input, resolve })); } },
    onAsyncResult: item => { results.set(item.taskId, item.result); return true; },
  });
  const coordinator = new ToolExecutionCoordinator({ registry, permissions: { request: () => assert.fail('Unexpected permission') } });
  const request = { protocol: 'bush.model_request.v1', requestId: 'req', sessionId: 'parent', turnId: 'turn', model: 'private-model', permissionMode: 'ask_for_approval', messages: [], tools: registry.definitions(), metadata: { toolExecutionPolicy: 'web_restricted', uiLanguage: 'zh' } };
  let calls = 0;
  const invoke = (name, input, parent = request) => coordinator.execute({ protocol: 'bush.tool_call.v1', id: 'call' + ++calls, name, argumentsText: JSON.stringify(input) }, { requestId: 'req', sessionId: parent.sessionId, turnId: 'turn', round: 1, ordinal: 0 }, undefined, { request: parent, contextMessages: [{ role: 'system', content: 'PRIVATE HISTORY' }] });
  assert.deepEqual((await invoke('list_subagent_options', { _display_title: { zh: '查看远程目标', en: 'List remote agents' } })).result.remote_agents.map(item => item.id), ['remote-test']);
  const result = await invoke('subagent', { prompt: 'Review', target_agent: 'remote-test', display_title: 'Delegate remote task' });
  assert.equal(result.kind, 'returned', JSON.stringify(result.error)); assert.equal(result.result.status, 'running');
  assert.equal(result.result.result_delivery, 'automatic');
  assert.doesNotMatch(JSON.stringify(pending[0].input), /PRIVATE HISTORY|private-model/);
  pending[0].resolve({ status: 'completed', finalResponse: 'Remote done', errorMessage: '', usage: {} });
  assert.match((await results.get(result.result.taskId)).content, /Remote done/);
  assert.equal(tasks.get('parent', result.result.taskId).status, 'completed');
  const follow = await invoke('subagent', { prompt: 'Continue', task_id: result.result.taskId });
  assert.equal(follow.result.childSessionId, result.result.childSessionId);
  pending[1].resolve({ status: 'completed', finalResponse: 'Continued', errorMessage: '', usage: {} }); await results.get(follow.result.taskId);
  assert.equal((await invoke('subagent', { prompt: 'Steal', task_id: result.result.taskId }, { ...request, sessionId: 'other' })).kind, 'failed');
  tasks.start({ taskId: 'old-local', parentSessionId: 'parent', parentTurnId: 'turn', childSessionId: 'local-child', childTurnId: 'local-turn', prompt: 'x', inheritContext: true, inheritedMessageCount: 1 });
  assert.equal((await invoke('subagent', { prompt: 'Continue local', task_id: 'old-local' })).kind, 'failed');
});

async function gatewayFixture(t, remoteFactory, agents = { close() {} }) {
  const { registry } = await fixture(remoteFactory); await save(registry);
  const store = {
    async authenticate(token) { return token.startsWith('admin') ? { id: 'admin', role: 'admin', is_active: true } : token.startsWith('alice') ? { id: 'alice', role: 'member', is_active: true } : null; },
    async user(id) { return users.has(id) ? { id, is_active: true } : undefined; },
    async users() { return [...users].map(id => ({ id })); },
    async conversation(userId, id) { if (id !== 'parent-' + userId) throw new WebError(404, 'Not owned'); return { id }; },
  };
  const server = await serveWeb({ modelSecret: secret, defaultModelId: 'm', models: [{ id: 'm' }], origin: 'http://fixture.test', host: '127.0.0.1', port: 0, staticRoot: 'dist-web' }, store, agents, undefined, registry);
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + server.port;
  const configuration = { gateway: base + '/internal/remote-agents/alice', credential: remoteAgentToken(secret, 'alice') };
  return { registry, store, base, configuration };
}
test('admin endpoints require login, admin role, CSRF and validate authorized people', async t => {
  const f = await gatewayFixture(t, async () => ({ async info() { return info('instance-a'); }, close() {} }));
  const request = (who, body, csrf = true) => {
    const token = who.padEnd(54, '_');
    return fetch(f.base + '/api/web/v1/admin/remote-agents', { method: body ? 'POST' : 'GET', headers: { Cookie: 'cardbush_web=' + token, Origin: 'http://fixture.test', 'Content-Type': 'application/json', ...(csrf ? { 'X-CSRF-Token': csrfToken(token) } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  };
  assert.equal((await request('missing')).status, 401);
  assert.equal((await request('alice')).status, 403);
  assert.equal((await request('admin', { action: 'test', agent: agentInput() }, false)).status, 403);
  const result = await request('admin'); assert.equal(result.status, 200); assert.ok(!(await result.text()).includes('secret-access-token'));
  assert.equal((await request('admin', { action: 'test', agent: agentInput({ userIds: ['missing'] }) })).status, 400);
});

test('gateway scopes remote identifiers, returns async results, isolates reads and rejects arbitrary RPC', async t => {
  const submitted = [], operations = [], sessions = new Map(), jobs = new Map();
  const client = {
    async info() { return { ...info('instance-a'), capabilities: { ...info('instance-a').capabilities,
      workerInteraction: { profile: 'subagent-remote-proton', version: '0.1', permissionRouting: true } } }; }, close() {},
    async call(operation, input) {
      operations.push(operation);
      if (operation === 'delegation.submit') {
        submitted.push(input);
        sessions.set(input.sessionId, { sessionId: input.sessionId, metadata: { delegationOwner: input.parentSessionId, providerKey: 'SECRET' }, turns: [{ turnId: input.turnId, status: 'completed', messages: [{ messageId: 'm', turnId: input.turnId, createdAt: new Date().toISOString(), message: { role: 'assistant', content: 'Remote result', toolCalls: [] } }], usage: {} }] });
        jobs.set(input.sessionId, [{ id: input.taskId, sessionId: input.sessionId, turnId: input.turnId, delegation: { parentSessionId: input.parentSessionId }, status: 'completed' }]); return {};
      }
      if (operation === 'chat.jobs') return jobs.get(input.sessionId) ?? [];
      if (operation === 'sessions.get') return sessions.get(input.sessionId);
      if (operation === 'runtime.command' && input.kind === 'runtime.read_tool_result_reference') {
        assert.equal(input.payload.sessionId, submitted[0].sessionId);
        return input.payload.offset === 0 ? { text: '{"revision":', nextOffset: 12 } : { text: '1}', nextOffset: null };
      }
      throw Error('Unexpected operation ' + operation);
    },
    async *events() { yield { type: 'end', afterSequence: 0 }; },
  };
  const f = await gatewayFixture(t, async () => client);
  const input = { connectionId: 'remote-test', agentId: 'instance-a', parentSessionId: 'parent-alice', parentTurnId: 'turn', sessionId: 'delegated-child', turnId: 'turn-task', taskId: 'task', prompt: 'Review', permissionMode: 'all_free', language: 'zh' };
  let accepted = 0;
  const result = await callWebRemoteAgent(f.configuration, 'agents.delegate', { ...input, permissionRouting: 'parent' }, undefined, () => {
    assert.equal(submitted.length, 1, 'acceptance follows durable submission'); accepted++;
  });
  assert.equal(accepted, 1);
  assert.equal(submitted[0].permissionRouting, 'parent', 'the web gateway preserves approval routing');
  assert.equal(result.finalResponse, 'Remote result');
  assert.notEqual(submitted[0].parentSessionId, input.parentSessionId); assert.notEqual(submitted[0].sessionId, input.sessionId);
  assert.equal(submitted[0].permissionMode, 'all_free'); assert.equal(submitted[0].turnId, 'turn-' + submitted[0].taskId);
  const read = { connectionId: input.connectionId, agentId: input.agentId, parentSessionId: input.parentSessionId, sessionId: input.sessionId };
  assert.ok(!JSON.stringify(await callWebRemoteAgent(f.configuration, 'agents.read-child', read)).includes('SECRET'));
  await assert.rejects(callWebRemoteAgent(f.configuration, 'agents.read-child', { ...read, sessionId: 'delegated-missing' }),
    { status: 404, code: 'remote_child_history_unavailable' });
  const remoteSession = sessions.get(submitted[0].sessionId);
  const locator = `tool-result://${remoteSession.sessionId}/${remoteSession.turns[0].turnId}/publish`;
  remoteSession.turns[0].childReceipt = { toolReceipts: [{ tool: 'edit_home_component', reference: locator }], terminals: [] };
  assert.deepEqual(await callWebRemoteAgent(f.configuration, 'agents.read-child', { ...read, locator }), { text: '{"revision":1}' });
  await assert.rejects(callWebRemoteAgent(f.configuration, 'agents.read-child', { ...read, locator: locator.replace(/publish$/, 'other') }),
    { status: 403, code: 'remote_child_history_forbidden' });
  const owner = remoteSession.metadata.delegationOwner;
  remoteSession.metadata.delegationOwner = 'another-parent';
  await assert.rejects(callWebRemoteAgent(f.configuration, 'agents.read-child', read), { status: 403, code: 'remote_child_history_forbidden' });
  remoteSession.metadata.delegationOwner = owner;
  await assert.rejects(callWebRemoteAgent(f.configuration, 'agents.delegate', { ...input, parentSessionId: 'parent-bob' }));
  const bob = { gateway: f.base + '/internal/remote-agents/bob', credential: remoteAgentToken(secret, 'bob') };
  assert.deepEqual(await callWebRemoteAgent(bob, 'agents.list', {}), []);
  await assert.rejects(callWebRemoteAgent(bob, 'agents.delegate', { ...input, parentSessionId: 'parent-bob' }));
  await save(f.registry, agentInput({ userIds: ['alice', 'bob'] }));
  assert.equal((await callWebRemoteAgent(bob, 'agents.list', {})).length, 1);
  await assert.rejects(callWebRemoteAgent(bob, 'agents.read-child', { ...read, parentSessionId: 'parent-bob' }));
  assert.equal((await callWebRemoteAgent(bob, 'agents.delegate', { ...input, parentSessionId: 'parent-bob' })).finalResponse, 'Remote result');
  assert.notEqual(submitted[0].sessionId, submitted[1].sessionId);
  assert.notEqual(submitted[0].taskId, submitted[1].taskId);
  assert.notEqual(submitted[0].parentSessionId, submitted[1].parentSessionId);
  await assert.rejects(callWebRemoteAgent({ ...f.configuration, credential: remoteAgentToken(secret, 'bob') }, 'agents.list', {}));
  await assert.rejects(callWebRemoteAgent(f.configuration, 'configuration.sync', {}));
  assert.ok(!operations.includes('configuration.sync'));
  await callWebRemoteAgent(f.configuration, 'agents.delegate', { ...input, taskId: 'task-full-access', turnId: 'turn-task-full-access', sessionId: 'delegated-full-access', permissionMode: 'ask_for_approval' });
  assert.equal(submitted.at(-1).permissionMode, 'ask_for_approval', 'The gateway cannot elevate the parent request; the worker also enforces its ceiling');
});

test('gateway reports unsupported approval routing without acknowledging or submitting a task', async t => {
  let accepted = 0;
  const f = await gatewayFixture(t, async () => ({
    async info() { return info('instance-a'); }, close() {},
    async call() { assert.fail('unsupported routing must be rejected before submission'); },
    async *events() { assert.fail('an unsubmitted task must not be observed'); },
  }));
  const input = { connectionId: 'remote-test', agentId: 'instance-a', parentSessionId: 'parent-alice', parentTurnId: 'turn',
    sessionId: 'delegated-rejected', turnId: 'turn-rejected', taskId: 'rejected', prompt: 'Review',
    permissionMode: 'ask_for_approval', permissionRouting: 'parent', language: 'en' };
  await assert.rejects(callWebRemoteAgent(f.configuration, 'agents.delegate', input, undefined, () => { accepted++; }), /Update the remote Agent service/);
  assert.equal(accepted, 0);
});

test('real restricted tenant uses the private gateway and native HTTP delegation without spawning local children', { timeout: 60000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'web-remote-native-'));
  let service, submitted, parentRound = 0;
  const requests = [];
  const remote = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer secret-access-token');
    res.setHeader('Content-Type', 'application/json'); res.setHeader('X-CardBush-Agent-ID', 'instance-a');
    if (req.url === '/api/agent/v1/info') { res.end(JSON.stringify(info('instance-a'))); return; }
    let raw = ''; for await (const chunk of req) raw += chunk;
    const { operation, input } = JSON.parse(raw); requests.push(operation);
    let result;
    if (operation === 'delegation.submit') { submitted = input; result = { id: input.taskId, status: 'queued' }; }
    else if (operation === 'chat.jobs') result = [{ id: submitted.taskId, sessionId: submitted.sessionId, turnId: submitted.turnId, delegation: { parentSessionId: submitted.parentSessionId }, status: 'completed' }];
    else if (operation === 'sessions.get') result = { sessionId: submitted.sessionId, metadata: { delegationOwner: submitted.parentSessionId },
      turns: [{ turnId: submitted.turnId, status: 'completed', usage: {}, messages: [{ messageId: 'remote-final', turnId: submitted.turnId, message: { role: 'assistant', content: 'REMOTE_OK', toolCalls: [] } }] }] };
    else assert.fail('Unexpected remote RPC ' + operation);
    res.end(JSON.stringify({ result }));
  });
  remote.listen(0, '127.0.0.1'); await once(remote, 'listening');
  const f = await gatewayFixture(t, async connection => new AgentHttpClient(`http://127.0.0.1:${remote.address().port}/`, connection.token, connection.agentId));
  const model = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    if (req.url.endsWith('/input_tokens')) { res.end('{"input_tokens":100}'); return; }
    if (!body.tools) {
      assert.match(body.input[0].content, /conversation title/);
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end('data: ' + JSON.stringify({ type: 'response.completed', response: { id: 'title', object: 'response', status: 'completed', model: body.model, output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Remote test', annotations: [] }] }] } }) + '\n\n'); return;
    }
    parentRound++;
    if (parentRound === 1) {
      const policy = [body.instructions, ...(body.input ?? []).filter(item => ['system', 'developer'].includes(item.role)).map(item => item.content)].filter(Boolean).map(value => typeof value === 'string' ? value : JSON.stringify(value)).join('\n');
      assert.match(policy, /Before deciding whether a requested capability is available, use list_subagent_options/);
      assert.doesNotMatch(policy, /auto-video-slicing|Baiying|Qianchuan|切片|百应|千川|login_mobile|login phone number/);
    }
    const names = body.tools.map(item => item.name ?? item.function?.name);
    assert.ok(names.includes('subagent')); assert.ok(names.includes('tasks')); assert.ok(!names.includes('terminal_exec'));
    const schema = body.tools.find(item => (item.name ?? item.function?.name) === 'subagent');
    assert.ok(!JSON.stringify(schema).includes('"mode"'));
    let item;
    if (parentRound === 1) item = { type: 'function_call', name: 'search_plugins', arguments: JSON.stringify({ query: 'auto-video-slicing' }), call_id: 'search', id: 'search' };
    else if (parentRound === 2) {
      const search = body.input.find(item => item.type === 'function_call_output' && item.call_id === 'search');
      assert.ok(search, 'A real skill search observation is required');
      assert.equal(JSON.parse(search.output).matches[0]?.name, 'auto-video-slicing');
      item = { type: 'function_call', name: 'read_file', arguments: JSON.stringify({ path: resolve('assets/skills/auto-video-slicing/SKILL.md') }), call_id: 'skill', id: 'skill' };
    } else if (parentRound === 3) {
      assert.match(JSON.stringify(body), /login_mobile/); assert.match(JSON.stringify(body), /补齐前不委派/);
      item = { type: 'function_call', name: 'subagent', arguments: JSON.stringify({ prompt: 'Return REMOTE_OK', target_agent: 'remote-test' }), call_id: 'dispatch', id: 'dispatch' };
    } else if (parentRound === 4) {
      const match = JSON.stringify(body).replaceAll('\\"', '"').match(/"taskId"\s*:\s*"([^"]+)"/);
      assert.ok(match, 'A native asynchronous task receipt must be returned');
      item = { type: 'function_call', name: 'wait', arguments: JSON.stringify({ task_ids: [match[1]] }), call_id: 'wait', id: 'wait' };
    } else {
      assert.match(JSON.stringify(body), /REMOTE_OK/);
      assert.ok(parentRound < 8);
      item = { type: 'message', role: 'assistant', id: 'final-' + parentRound, content: [{ type: 'output_text', text: 'Remote work finished.', annotations: [] }] };
    }
    if (item.type === 'function_call') item.arguments = JSON.stringify({ ...JSON.parse(item.arguments), _display_title: { zh: '验证远程能力', en: 'Verify remote capability' } });
    item.status = 'completed';
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const emit = value => res.write('data: ' + JSON.stringify(value) + '\n\n');
    const response = { id: 'response-' + parentRound, object: 'response', model: body.model, status: 'in_progress', store: false, output: [] };
    emit({ type: 'response.created', response });
    emit({ type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } });
    emit(item.type === 'function_call' ? { type: 'response.function_call_arguments.delta', output_index: 0, delta: item.arguments } :
      { type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: 'Remote work finished.' });
    emit({ type: 'response.output_item.done', output_index: 0, item });
    emit({ type: 'response.completed', response: { ...response, status: 'completed', output: [item], usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 } } }); res.end();
  });
  model.listen(0, '127.0.0.1'); await once(model, 'listening');
  t.after(async () => { await service?.close(); remote.closeAllConnections(); remote.close(); model.closeAllConnections(); model.close(); await rm(root, { recursive: true, force: true }); });
  service = await AgentService.open({ dataRoot: root, webRestricted: true, env: { CARDBUSH_RUNTIME_PROVIDER_MAX_ATTEMPTS: '1' } });
  assert.equal(service.bundledRoot, resolve('assets'), 'Production entrypoints omitting bundledRoot must still load release-owned web skills');
  assert.equal(service.info().capabilities.webRemoteAgents, true);
  await service.call('product.command', { kind: 'models.update', config: { defaultModelId: 'fixture', models: [{ id: 'fixture', provider: 'openai', model: 'fixture', apiKey: 'private-parent-model', baseURL: `http://127.0.0.1:${model.address().port}/v1` }] } });
  await service.call('web.configure', { imageEnabled: false, gateway: f.base + '/internal/image/alice/images/generations', credential: 'i'.repeat(64), remoteAgents: f.configuration });
  await service.call('sessions.create', { sessionId: 'parent-alice' });
  await service.call('chat.send', { requestId: 'parent-request', sessionId: 'parent-alice', text: 'Delegate to remote tester.', modelId: 'fixture' });
  let jobs;
  for (let i = 0; i < 500; i++) {
    jobs = await service.call('chat.jobs', {});
    if (jobs.length && jobs.every(job => !['running', 'queued'].includes(job.status))) break;
    await new Promise(resolve => setTimeout(resolve, 60));
  }
  assert.equal(jobs[0].status, 'completed', JSON.stringify(jobs));
  assert.ok(parentRound >= 5);
  assert.equal(requests.filter(operation => operation === 'delegation.submit').length, 1);
  assert.doesNotMatch(JSON.stringify(submitted), /private-parent-model|Delegate to remote tester/);
  const sessions = await service.call('sessions.list', {});
  assert.equal(sessions.length, 1, 'No local child session may be created');
});

test('worker controls preserve tenant ownership and return usable local task identities', async t => {
  let submitted, latestControl;
  const client = { close() {}, async info() { return { ...info('instance-a'), capabilities: { delegation: true, workerInteraction: { profile: 'subagent-remote-proton', version: '0.1' } } }; },
    async call(operation, input) {
      if (operation === 'delegation.submit') { submitted = input; return { id: input.taskId, status: 'queued' }; }
      if (operation === 'chat.jobs') return [{ id: submitted.taskId, sessionId: submitted.sessionId, turnId: submitted.turnId, status: 'completed',
        delegation: { parentSessionId: submitted.parentSessionId, parentTurnId: submitted.parentTurnId }, permissionMode: 'ask_for_approval', language: 'en' }];
      if (operation === 'sessions.get') return input.sessionId === submitted.sessionId ? { sessionId: input.sessionId, metadata: { delegationOwner: submitted.parentSessionId }, turns: [] } : undefined;
      if (operation === 'delegation.control') {
        latestControl = input;
        if (input.control.operation !== 'observe') return { accepted: true };
        return { contextId: input.control.contextId, taskId: input.control.taskId, state: 'input_required', cursor: 2,
          progress: { phase: 'waiting', text: '', completedActions: 0, failedActions: 0 }, interactions: [{ kind: 'question', contextId: input.control.contextId, taskId: input.control.taskId,
            interactionId: 'q', text: 'Which date?', suggestions: [], blocking: true, createdAt: new Date().toISOString() }] };
      }
      throw Error(operation);
    }, async *events() {} };
  const f = await gatewayFixture(t, async () => client);
  const input = { connectionId: 'remote-test', agentId: 'instance-a', parentSessionId: 'parent-alice', parentTurnId: 'turn', sessionId: 'delegated-child', turnId: 'turn-task', taskId: 'task', prompt: 'Review', permissionMode: 'ask_for_approval', language: 'en' };
  await callWebRemoteAgent(f.configuration, 'agents.delegate', input);
  const control = operation => ({ connectionId: input.connectionId, agentId: input.agentId, parentSessionId: input.parentSessionId,
    control: { profile: 'subagent-remote-proton', version: '0.1', contextId: input.sessionId, taskId: input.taskId, ...operation } });
  const observation = await callWebRemoteAgent(f.configuration, 'agents.control', control({ operation: 'observe' }));
  assert.equal(observation.contextId, input.sessionId); assert.equal(observation.interactions[0].taskId, input.taskId);
  assert.notEqual(latestControl.control.contextId, input.sessionId);
  await assert.rejects(callWebRemoteAgent(f.configuration, 'agents.control', { ...control({ operation: 'observe' }), parentSessionId: 'parent-bob' }));
  await callWebRemoteAgent(f.configuration, 'agents.control', control({ operation: 'respond', messageId: 'answer', response: { kind: 'answer', interactionId: 'q', text: 'October 30' } }));
  assert.equal(latestControl.control.response.text, 'October 30'); assert.notEqual(latestControl.control.messageId, 'answer');
  const next = await callWebRemoteAgent(f.configuration, 'agents.control', control({ operation: 'message', delivery: 'queue', messageId: 'queue', text: 'Review the result' }));
  assert.equal(next.contextId, input.sessionId); assert.ok(next.taskId.startsWith('queued-')); assert.equal(submitted.queue, true); assert.equal(submitted.permissionMode, 'ask_for_approval');
  const nextObservation = await callWebRemoteAgent(f.configuration, 'agents.control', { ...control({ operation: 'observe', taskId: next.taskId }) });
  assert.equal(nextObservation.taskId, next.taskId); assert.equal(latestControl.control.taskId, submitted.taskId);
});

test('concurrent delegates are bounded and live revocation cancels remote work', { timeout: 25000 }, async t => {
  const jobs = new Map(); let stopped = 0;
  const client = {
    async info() { return info('instance-a'); }, close() {},
    async call(operation, input) {
      if (operation === 'delegation.submit') { jobs.set(input.sessionId, { ...input, id: input.taskId, delegation: { parentSessionId: input.parentSessionId }, status: 'running' }); return {}; }
      if (operation === 'chat.jobs') return jobs.has(input.sessionId) ? [jobs.get(input.sessionId)] : [];
      if (operation === 'chat.stop') { const job = [...jobs.values()].find(item => item.id === input.id); job.status = 'stopped'; stopped++; return {}; }
      if (operation === 'sessions.get') return { sessionId: input.sessionId, metadata: { delegationOwner: jobs.get(input.sessionId)?.parentSessionId }, turns: [] };
      assert.fail(operation);
    },
    async *events(_input, signal) {
      await new Promise((resolve, reject) => { if (signal.aborted) reject(signal.reason); else signal.addEventListener('abort', () => reject(signal.reason), { once: true }); });
    },
  };
  const f = await gatewayFixture(t, async () => client), controllers = [];
  const input = n => ({ connectionId: 'remote-test', agentId: 'instance-a', parentSessionId: 'parent-alice', parentTurnId: 'turn',
    sessionId: 'delegated-child-' + n, turnId: 'turn-task-' + n, taskId: 'task-' + n, prompt: 'Review', permissionMode: 'ask_for_approval', language: 'zh' });
  const pending = Array.from({ length: 4 }, (_, n) => {
    const controller = new AbortController(); controllers.push(controller);
    return callWebRemoteAgent(f.configuration, 'agents.delegate', input(n), controller.signal).catch(error => ({ error: error.message }));
  });
  t.after(() => controllers.forEach(controller => controller.abort()));
  for (let i = 0; i < 100 && jobs.size < 4; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(jobs.size, 4);
  await assert.rejects(callWebRemoteAgent(f.configuration, 'agents.delegate', input(5)), /并发已满/);
  controllers[0].abort();
  for (let i = 0; i < 100 && stopped < 1; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(stopped, 1, 'Canceling a tenant request must reach the remote task');
  await save(f.registry, agentInput({ enabled: false, token: '' }));
  await Promise.all(pending);
  assert.equal(stopped, 4, 'Revoking the remote Agent must cancel the other running tasks');
});

test('gateway copies media both ways and serves authenticated byte ranges', async t => {
  const root = await mkdtemp(join(tmpdir(), 'web-remote-media-'));
  const personal = join(root, 'alice'), workspace = join(root, 'child');
  await mkdir(join(personal, 'workspaces'), {recursive:true}); await mkdir(workspace);
  t.after(() => rm(root, { recursive:true, force:true, maxRetries:4 }));
  const files = new AgentWebFiles(personal), video = Buffer.alloc(1024 * 1024 + 101, 17); video.write('ftyp',4);
  const inputPath = join(personal,'workspaces','source.mp4'); await writeFile(inputPath,video);
  const pluginOutput = join(root, 'plugin-result.mp4'); await writeFile(pluginOutput, video);
  const outputPath = join(workspace,'result.mp4');
  const evidencePath = join(workspace, 'source-notes.md'); await writeFile(evidencePath, 'Evidence only');
  await assert.rejects(agentFileRead(workspace, { path: pluginOutput }), /outside this conversation workspace/);
  const remoteReply = `[Video](<${outputPath.replaceAll('\\','/')}>) [^source]\n\n[^source]: [Evidence](<${evidencePath.replaceAll('\\','/')}>)`;
  let submitted, prepared, starts = 0;
  const client = {
    async info() { return {...info('instance-a'),capabilities:{delegation:true,fileTransfer:1}}; },close(){},
    async call(operation,input) {
      if(operation==='delegation.prepare') { prepared=input;return {sessionId:input.sessionId}; }
      if(operation==='files.upload') { assert.equal(input.sessionId,prepared.sessionId); return agentFileUpload(workspace,input); }
      if(operation==='files.read') {
        assert.equal(resolve(input.path), outputPath, 'only the deliverable is transferred');
        return agentFileRead(workspace,input);
      }
      if(operation==='delegation.submit') {
        submitted=input;starts++;
        assert.equal(input.files.length,1);assert.notEqual(input.files[0],inputPath);
        assert.deepEqual(await readFile(input.files[0]),video);
        await copyFile(pluginOutput, outputPath);
        return {id:input.taskId,status:'completed'};
      }
      if(operation==='chat.jobs') return [{id:submitted.taskId,sessionId:submitted.sessionId,turnId:submitted.turnId,delegation:{parentSessionId:submitted.parentSessionId},status:'completed'}];
      if(operation==='sessions.get') return {sessionId:submitted.sessionId,metadata:{delegationOwner:submitted.parentSessionId},turns:[{turnId:submitted.turnId,status:'completed',usage:{},messages:[{messageId:'final',turnId:submitted.turnId,message:{role:'assistant',content:remoteReply,toolCalls:[]}}]}]};
      assert.fail(operation);
    }, async *events() {},
  };
  const f=await gatewayFixture(t,async()=>client,{close(){},async get(id){assert.equal(id,'alice');return {call(op,input){assert.equal(op,'web.files');return files.call(input);}};}});
  const input={connectionId:'remote-test',agentId:'instance-a',parentSessionId:'parent-alice',parentTurnId:'turn',sessionId:'delegated-media',turnId:'turn-media',taskId:'media',prompt:'Return the video',files:[inputPath],permissionMode:'all_free',language:'en'};
  const result=await callWebRemoteAgent(f.configuration,'agents.delegate',input);
  assert.equal(starts,1);assert.match(result.finalResponse,/SHA-256/);
  const paths=deliveredFilePaths(result.finalResponse); assert.equal(paths.length,1);
  const [returned]=paths;assert.ok(returned.startsWith(personal.replaceAll("\\", "/")));
  assert.deepEqual(await readFile(returned),video);
  const url=f.base+'/api/web/v1/files/view?path='+encodeURIComponent(returned)+'&owner=alice';
  assert.equal((await fetch(url)).status,401);
  const headers={Cookie:'cardbush_web='+ 'alice'.padEnd(54,'_')};
  const head=await fetch(url,{method:'HEAD',headers});assert.equal(head.status,200);assert.equal(head.headers.get('content-type'),'video/mp4');assert.equal(Number(head.headers.get('content-length')),video.length);
  const response=await fetch(url,{headers:{...headers,Range:'bytes=700000-800000'}});
  assert.equal(response.status,206);assert.equal(response.headers.get('content-range'),`bytes 700000-800000/${video.length}`);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()),video.subarray(700000,800001));
  assert.equal((await fetch(url.replace('owner=alice','owner=bob'),{headers})).status,401);
  assert.equal((await fetch(url,{headers:{...headers,Range:'bytes=999999999-'}})).status,416);
});
