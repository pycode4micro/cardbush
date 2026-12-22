import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { AgentExecutionRegistry, RuntimeEnvironment, InMemoryRuntimeHost, SessionStore, ToolRegistry } from '../dist/index.js';
import { activePluginRuntime, discoverCommandShells, pluginRuntimeExecutable } from '@cardbush/platform';
import { ConversationJournal } from '../dist/conversationJournal.js';
import { AssistantConversation } from '../dist/assistantConversation.js';
import { registerTerminalEnvironment } from '../dist/environmentResources.js';
import { assistantProfileSchema, PERSONAL_ASSISTANT_SESSION, runtimeEnvironmentSnapshotSchema } from '@cardbush/bush-protocol';

const request = (sessionId, metadata = {}) => ({ protocol: 'bush.session_turn_request.v1', sessionId,
  turnId: `turn-${sessionId}`, requestId: `request-${sessionId}`, model: 'fixture', permissionMode: 'all_free',
  requestCapabilities: { interactiveRequests: false }, sessionMetadata: {},
  prefixMessages: [{ role: 'system', content: 'Stable instructions' }],
  inputMessages: [{ messageId: `input-${sessionId}`, message: { role: 'user', content: 'Private user request' } }],
  tools: [], metadata: { environmentContext: true, ...metadata } });
const until = async condition => { for (let i = 0; i < 300; i++) { if (await condition()) return; await new Promise(r => setTimeout(r, 10)); } assert.fail('condition timed out'); };
async function* answer(req) {
  const base = { protocol: 'bush.model_event.v1', requestId: req.requestId, createdAt: new Date().toISOString() };
  yield { ...base, sequence: 0, kind: 'text_delta', delta: 'Done' };
  yield { ...base, sequence: 1, kind: 'response_completed', finishReason: 'stop' };
}
const terminal = (sessionId, turnId, status = 'completed') => ({ kind: 'turn_terminal', sessionId, turnId, payload: { status } });

test('every execution adapter is registered; scheduling policy does not exclude presence', () => {
  const agents = new AgentExecutionRegistry();
  for (const [id, metadata] of Object.entries({ root: {}, assistant: { personalAssistant: true },
    child: { agentRole: 'child', parentSessionId: 'root' }, reader: { agentRole: 'child', parentSessionId: 'root', registeredAgentReadOnly: true },
    team: { delegationOwner: 'root', registeredAgentReadOnly: true }, automation: { automationRunId: 'a' },
    hook: { pluginHookEvaluation: true }, internal: { runtimeTask: 'internal' } })) {
    agents.begin(request(id, { projectDir: '/project', ...metadata }), 'running');
  }
  assert.equal(agents.list().length, 8);
  assert.deepEqual(agents.list().filter(f => f.canWake).map(f => f.agentId), ['root']);
  assert.equal(agents.get('reader').readOnly, true);
  assert.equal(agents.get('team').canDelegate, false);
  assert.equal(agents.get('assistant').canDelegate, true);
  assert.doesNotMatch(JSON.stringify(agents.list()), /Private user request|Stable instructions|inputMessages/);
  const copy = agents.list(); copy[0].status = 'failed'; assert.equal(agents.get('root').status, 'running');
});

test('lifecycle waits, terminal events, stale leases and bounded retention share one registry', () => {
  const agents = new AgentExecutionRegistry(() => 'fixed', 2);
  const a = request('a'); agents.begin(a);
  agents.observe({ kind: 'turn_started', sessionId: 'a', turnId: a.turnId });
  agents.observe({ kind: 'permission_requested', sessionId: 'a', turnId: a.turnId });
  assert.equal(agents.get('a').status, 'waiting');
  agents.observe({ kind: 'permission_answered', sessionId: 'a', turnId: a.turnId });
  assert.equal(agents.get('a').status, 'running');
  agents.observe(terminal('a', a.turnId));
  agents.begin({ ...a, turnId: 'new' }, 'running');
  agents.observe(terminal('a', a.turnId, 'stopped'));
  assert.equal(agents.get('a').executionId, 'new'); assert.equal(agents.get('a').status, 'running');
  assert.equal(agents.get('a', a.turnId).status, 'completed');
  for (let i = 0; i < 9; i++) { const r = request(`done-${i}`); agents.begin(r); agents.observe(terminal(r.sessionId, r.turnId)); }
  assert.equal(agents.list().length, 3); assert.equal(agents.get('a').status, 'running');
  agents.forget('a'); assert.equal(agents.get('a'), undefined);
});

test('environment scopes agents to the project or family and emits only changed sections', async () => {
  const registry = new AgentExecutionRegistry(), env = new RuntimeEnvironment(registry), root = request('root', { projectDir: '/p', workspaceDir: '/p/worktree' });
  registry.begin(root, 'running');
  registry.begin(request('same', { projectDir: '/p/./', workspaceDir: '/p/other' }), 'running');
  registry.begin(request('child', { parentSessionId: 'root', projectDir: '/elsewhere' }), 'running');
  registry.begin(request('foreign', { projectDir: '/secret', password: 'secret' }), 'running');
  registry.begin(request('blank'), 'running');
  let online = true; const remove = env.register('bridge', () => ({ online }));
  const first = await env.message(root, []), snapshot = JSON.parse(first.content);
  runtimeEnvironmentSnapshotSchema.parse(snapshot);
  assert.equal(first.role, 'user'); assert.equal(first.visibility, 'internal');
  assert.equal(snapshot.sections.agents.self.agentId, 'root');
  assert.deepEqual(snapshot.sections.agents.items.map(f => f.agentId), ['same', 'child']);
  assert.deepEqual((await env.snapshot(root)).sections.agents.items.map(f => f.agentId), ['root', 'same', 'child']);
  assert.doesNotMatch(first.content, /secret|Private user request|password/);
  assert.equal(snapshot.sections.capabilities.interactiveRequests, false);
  assert.equal(await env.message(root, [first]), undefined);
  online = false;
  const second = await env.message(root, [first]);
  assert.deepEqual(JSON.parse(second.content).sections, { bridge: { online: false } });
  assert.equal(JSON.parse(second.content).kind, 'update');
  assert.ok(snapshot.observation);
  assert.equal(Object.hasOwn(JSON.parse(second.content), 'observation'), false);
  assert.equal(await env.message(root, [first, second]), undefined);
  assert.equal(JSON.parse((await env.message(root, [])).content).kind, 'snapshot', 'compaction without facts gets a fresh snapshot');
  assert.equal(JSON.parse((await env.message(root, [second])).content).kind, 'snapshot', 'an orphaned update is not a full baseline');
  remove();
  assert.deepEqual(JSON.parse((await env.message(root, [first, second])).content).sections, { bridge: null }, 'removed sources invalidate old observations');
  env.close(); assert.equal(registry.get('root').status, 'running', 'closing observation does not own agent lifetime');
});

test('a child reuses visible environment instructions but keeps its own facts and restores only what compaction removed', async () => {
  const env = new RuntimeEnvironment();
  const parent = request('parent');
  const child = request('child', { agentRole: 'child', parentSessionId: parent.sessionId });
  const inherited = await env.message(parent, []);
  const guide = JSON.parse(inherited.content).observation;
  env.register('local', ({ request }) => request.sessionId);
  const own = await env.message(child, [inherited]);
  const snapshot = JSON.parse(own.content);
  assert.equal(snapshot.kind, 'snapshot');
  assert.equal(snapshot.sections.local, child.sessionId);
  assert.equal(snapshot.observation, undefined);
  assert.equal(await env.message(child, [inherited, own]), undefined);

  // The parent's guide was compacted; the child's facts are still visible.
  const restored = await env.message(child, [own]);
  const restoredFact = JSON.parse(restored.content);
  assert.equal(restoredFact.kind, 'update');
  assert.equal(restoredFact.observation, guide);
  assert.deepEqual(restoredFact.sections, {});
  assert.equal(await env.message(child, [own, restored]), undefined);

  // Conversely, a surviving update with the guide is not a complete snapshot.
  const rebuilt = await env.message(child, [restored]);
  assert.equal(JSON.parse(rebuilt.content).kind, 'snapshot');
  assert.deepEqual(JSON.parse(rebuilt.content).sections, snapshot.sections);
  assert.equal(JSON.parse(rebuilt.content).observation, undefined);
  assert.equal(await env.message(child, [restored, rebuilt]), undefined);
});

test('successive child turns append changed facts after the same cached prefix', async t => {
  const seen = [];
  let revision = 1;
  const host = new InMemoryRuntimeHost({ registerDefaultWorkspaceTools: false,
    environmentSources: { document: () => ({ revision }) },
    provider: { async *stream(req) { seen.push(structuredClone(req)); yield* answer(req); } } });
  t.after(() => host.sendCommand({ kind: 'runtime.shutdown', payload: {} }));
  const child = request('worker', { agentRole: 'child', parentSessionId: 'parent' });
  const run = () => host.runSessionTurn({ ...child, turnId: 'turn-' + revision, requestId: 'request-' + revision,
    inputMessages: [{ messageId: 'input-' + revision, message: { role: 'user', content: 'Read revision ' + revision } }] });
  assert.equal((await run()).payload.status, 'completed');
  revision++;
  assert.equal((await run()).payload.status, 'completed');
  assert.equal(seen.length, 2);
  assert.deepEqual(seen[1].messages.slice(0, seen[0].messages.length), seen[0].messages);
  const observations = seen[1].messages.filter(m => m.name === 'runtime_environment');
  assert.ok(observations.every(m => m.role === 'user' && m.visibility === 'internal'));
  const facts = observations.map(m => JSON.parse(m.content));
  assert.deepEqual(facts.map(f => [f.kind, Boolean(f.observation), f.sections.document.revision]),
    [['snapshot', true, 1], ['update', false, 2]]);
});

test('local terminal choices are delivered in the first request only to a turn with terminal execution', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cardbush-terminal-environment-'));
  const requests = [], registry = new ToolRegistry();
  const host = new InMemoryRuntimeHost({ dataRoot: root, toolRegistry: registry,
    provider: { async *stream(req) { requests.push(req); yield* answer(req); } } });
  t.after(async () => { await host.sendCommand({ kind: 'runtime.shutdown', payload: {} }); await rm(root, { recursive: true, force: true }); });
  const terminal = registry.resolve('terminal_exec').definition;
  const run = (sessionId, metadata, tools) => host.runSessionTurn({ ...request(sessionId, metadata), tools });
  await run('local-shells', { workspaceDir: root }, [terminal]);
  await run('terminal-disabled', { workspaceDir: root }, []);
  await run('local-child', { workspaceDir: root, agentRole: 'child', parentSessionId: 'local-shells' }, [terminal]);
  assert.equal(requests.length, 3);
  const section = observed => JSON.parse(observed.messages.find(m => m.name === 'runtime_environment').content).sections.terminal;
  const { managedRuntimes, ...shells } = section(requests[0]);
  assert.deepEqual(shells, discoverCommandShells());
  for (const kind of ['node', 'python']) assert.equal(managedRuntimes[kind]?.executable, activePluginRuntime(kind)?.executable);
  assert.ok(section(requests[0]).availableShells.every(shell =>
    requests[0].tools.find(tool => tool.name === 'exec_command').inputSchema.properties.shell.enum.includes(shell)));
  assert.equal(section(requests[1]), null);
  assert.deepEqual(section(requests[2]), section(requests[0]));
});

test('terminal observations resolve only selected managed interpreters and refresh their version without probing a shell', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cardbush-managed-terminal-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const install = async (kind, version) => {
    const executable = pluginRuntimeExecutable(kind, version, root);
    await mkdir(dirname(executable), { recursive: true });
    await writeFile(executable, '');
    await writeFile(join(root, kind, 'active'), version);
    return { version, executable, readRoot: join(root, kind, version) };
  };
  const node = await install('node', '24.22.3');
  const npmCli = join(node.readRoot, ...(process.platform === 'win32' ? [] : ['lib']), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  await mkdir(dirname(npmCli), { recursive: true });
  await writeFile(npmCli, '');
  const expectedNode = { ...node, npmCli,
    ...(process.platform === 'win32' ? { npmSandboxArgs: ['--preserve-symlinks', '--preserve-symlinks-main', npmCli] } : {}) };
  const env = new RuntimeEnvironment();
  registerTerminalEnvironment(env, root);
  const local = { ...request('managed-terminal'), tools: [{ name: 'terminal_exec' }] };
  const first = await env.message(local, []);
  const observed = JSON.parse(first.content);
  assert.deepEqual(observed.sections.terminal.managedRuntimes, { node: expectedNode });
  assert.match(observed.observation, /terminal\.managedRuntimes/);
  assert.equal(await env.message(local, [first]), undefined);
  const python = await install('python', '3.12.16');
  const next = JSON.parse((await env.message(local, [first])).content);
  assert.equal(next.kind, 'update');
  assert.deepEqual(Object.keys(next.sections), ['terminal']);
  assert.deepEqual(next.sections.terminal.managedRuntimes, { node: expectedNode, python });
  const disabled = await env.snapshot({ ...local, metadata: { ...local.metadata, toolExecutionPolicy: 'none' } });
  assert.equal(disabled.sections.terminal, null);
  const remote = await env.snapshot({ ...local, metadata: { ...local.metadata, workspaceDir: 'ssh://worker/work' } });
  assert.equal(remote.sections.terminal, null);
});

test('model environment presents two modes while legacy user-root authority stays available to the host', async () => {
  const registry = new AgentExecutionRegistry(), env = new RuntimeEnvironment(registry);
  const root = { ...request('legacy', { projectDir: '/shared' }), permissionMode: 'user_free' };
  registry.begin(root, 'running');
  registry.begin(request('peer', { projectDir: '/shared' }), 'running');
  const model = JSON.parse((await env.message(root, [])).content);
  assert.equal(model.sections.capabilities.permissionMode, 'ask_for_approval');
  assert.equal(model.sections.agents.self.permissionMode, 'ask_for_approval');
  assert.deepEqual(model.sections.agents.items.map(agent => agent.permissionMode), ['all_free']);
  assert.equal((await env.snapshot(root)).sections.capabilities.permissionMode, 'user_free');
  env.close();
});

test('model reports self once, retains concurrent executions and appends every transition after a legacy snapshot', async () => {
  const req = request('root', { projectDir: '/project', workspaceDir: '/project/work' }), registry = new AgentExecutionRegistry();
  registry.begin(req, 'running');
  const self = registry.get('root', req.turnId);
  const voice = { ...self, executionId: 'realtime_voice:call' };
  const env = new RuntimeEnvironment({ get: () => ({ ...self }), related: () => [{ ...self }, { ...voice }] });
  const legacy = await env.snapshot(req);
  const first = { role: 'user', visibility: 'internal', name: 'runtime_environment', content: JSON.stringify(legacy) };
  const history = [first], original = structuredClone(first);
  for (const status of ['running', 'waiting', 'running']) {
    self.status = status;
    const message = await env.message(req, history), update = JSON.parse(message.content);
    assert.equal(update.kind, 'update');
    assert.deepEqual(Object.keys(update.sections), ['agents']);
    assert.deepEqual(update.sections.agents, { self, items: [voice], total: 1 });
    assert.equal(Boolean(update.observation), history.length === 1);
    history.push(message);
    assert.equal(await env.message(req, history), undefined);
  }
  voice.status = 'completed';
  const finished = JSON.parse((await env.message(req, history)).content);
  assert.deepEqual(finished.sections.agents, { self, items: [], total: 0, historicalCount: 1 });
  assert.deepEqual(history[0], original);
  assert.equal((await env.snapshot(req)).sections.agents.items.length, 2);
  const restored = JSON.parse((await env.message(req, history.slice(-1))).content);
  assert.equal(restored.kind, 'snapshot');
  assert.deepEqual(restored.sections.agents, finished.sections.agents);
});

test('source failures cannot fail a turn, while cancellation remains cancellation', async () => {
  const env = new RuntimeEnvironment(), req = request('a');
  env.register('broken', () => { throw Error('credential must not leak'); });
  env.register('invalid', () => ({ value: 1n }));
  assert.deepEqual((await env.snapshot(req)).sections.broken, { status: 'unavailable' });
  assert.deepEqual((await env.snapshot(req)).sections.invalid, { status: 'unavailable' });
  assert.throws(() => env.register('agents', () => []), /already owned/);
  const abort = new AbortController(); abort.abort(Error('cancelled'));
  await assert.rejects(env.snapshot(req, abort.signal), /cancelled/);
});

test('a hung source is bounded and cannot block cancellation or other environment sections', async () => {
  const env = new RuntimeEnvironment(undefined, 20), req = request('a');
  env.register('hung', () => new Promise(() => {}));
  env.register('healthy', () => ({ ready: true }));
  env.register('huge', () => 'x'.repeat(70000));
  const snapshot = await env.snapshot(req);
  assert.deepEqual(snapshot.sections.hung, { status: 'unavailable' });
  assert.deepEqual(snapshot.sections.healthy, { ready: true });
  assert.equal(snapshot.sections.huge.reason, 'snapshot_too_large');
  const abort = new AbortController(), pending = env.snapshot(req, abort.signal); abort.abort(Error('cancel immediately'));
  await assert.rejects(pending, /cancel immediately/);
});

test('plugin sources are namespaced, revoked atomically, and cannot return stale snapshots', async () => {
  const env = new RuntimeEnvironment(), req = request('a'), gate = Promise.withResolvers();
  const sources = new Map([['connection', () => gate.promise]]);
  env.replaceOwned('plugin', sources, true);
  const pending = env.snapshot(req);
  env.setOwnerEnabled('plugin', false); env.setOwnerEnabled('plugin', true);
  gate.resolve({ online: true });
  assert.equal((await pending).sections.plugins, undefined, 'old generation is not published after re-enable');
  assert.equal((await env.snapshot(req)).sections.plugins.plugin.connection.online, true);
  const first = await env.message(req, []);
  env.removeOwned('plugin');
  assert.deepEqual(JSON.parse((await env.message(req, [first])).content).sections, { plugins: null });
});

test('completed history cannot displace live agents from the bounded environment view', async () => {
  const registry = new AgentExecutionRegistry(), env = new RuntimeEnvironment(registry), metadata = { projectDir: '/shared' };
  for (let i = 0; i < 80; i++) {
    const req = request(`old-${i}`, metadata); registry.begin(req); registry.observe(terminal(req.sessionId, req.turnId));
  }
  const self = request('self', metadata); registry.begin(self, 'running');
  registry.begin(request('live-peer', metadata), 'running');
  const agents = (await env.snapshot(self)).sections.agents;
  assert.equal(agents.total, 82); assert.equal(agents.items.length, 64);
  assert.deepEqual(agents.items.slice(0, 2).map(fact => fact.agentId), ['self', 'live-peer']);
  const model = JSON.parse((await env.message(self, [])).content).sections.agents;
  assert.equal(model.self.agentId, 'self');
  assert.deepEqual(model.items.map(fact => fact.agentId), ['live-peer']);
  assert.equal(model.total, 1); assert.equal(model.historicalCount, 80);
});

test('model overview isolates remote observations while full inspector history remains available', async () => {
  const self = { agentId: 'root', executionId: 'current', status: 'running', transport: 'local', role: 'root',
    readOnly: false, canDelegate: true, canWake: true, startedAt: '2026-11-15T00:00:00Z', updatedAt: '2026-11-15T00:00:00Z' };
  const old = { ...self, agentId: 'old-remote', executionId: 'four-days-ago', status: 'failed', transport: 'remote',
    observationStatus: 'last_known', updatedAt: '2026-11-11T00:00:00Z' };
  const remote = { ...old, agentId: 'pending-remote', status: 'running' };
  const unavailable = { ...remote, agentId: 'offline-remote', status: 'unavailable', observationStatus: 'unavailable' };
  const facts = [self, { ...self, executionId: 'old-voice-call', status: 'stopped' }, old, remote, unavailable];
  const env = new RuntimeEnvironment({ get: () => self, related: () => structuredClone(facts) });
  const req = request('root');
  const message = await env.message(req, []), agents = runtimeEnvironmentSnapshotSchema.parse(JSON.parse(message.content)).sections.agents;
  assert.deepEqual(agents.self, self);
  assert.deepEqual(agents.items, []);
  assert.equal(agents.total, 0);
  assert.deepEqual(agents.lastKnown.map(fact => fact.agentId), ['pending-remote', 'offline-remote']);
  assert.equal(agents.historicalCount, 2); assert.equal(agents.lastKnown[0].updatedAt, old.updatedAt);
  assert.ok(!message.content.includes('old-remote'));
  assert.ok(!message.content.includes('old-voice-call'));
  assert.equal((await env.snapshot(req)).sections.agents.items.length, 5);
  assert.equal(await env.message(req, [message]), undefined);
  remote.status = 'completed'; unavailable.status = 'failed';
  const update = JSON.parse((await env.message(req, [message])).content).sections.agents;
  assert.equal(update.lastKnown, undefined); assert.equal(update.historicalCount, 4);
});

test('host, extensions, parent and read-only child read the same facts without altering the prefix', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cardbush-environment-test-'));
  const gates = new Map(), requests = [], sessions = new SessionStore(); let extensionApi;
  const host = new InMemoryRuntimeHost({ dataRoot: root, sessionStore: sessions, registerDefaultWorkspaceTools: false,
    extensions: [{ enabled: true, create: api => { extensionApi = api; return { id: 'fixture', features: [], commands: {} }; } }],
    provider: { async *stream(req) { requests.push(structuredClone(req)); const gate = Promise.withResolvers(); gates.set(req.sessionId, gate); await gate.promise; yield* answer(req); } } });
  t.after(async () => { for (const gate of gates.values()) gate.resolve(); await host.sendCommand({ kind: 'runtime.shutdown', payload: {} }); await rm(root, { recursive: true, force: true }); });
  const parent = host.runSessionTurn(request('root', { projectDir: root }));
  await until(() => gates.has('root'));
  const reader = host.runSessionTurn(request('reader', { projectDir: root, parentSessionId: 'root', agentRole: 'child', registeredAgentReadOnly: true }));
  await until(() => gates.has('reader'));
  const snapshot = await host.sendCommand({ kind: 'runtime.get_environment', payload: { sessionId: 'root' } });
  assert.equal(snapshot.sections.agents.items.length, 2);
  assert.deepEqual(snapshot, { ...(await extensionApi.environment.read('root')), effectiveAt: snapshot.effectiveAt });
  assert.deepEqual(extensionApi.conversations.list().map(f => f.agentId), ['root', 'reader']);
  const readerRequest = requests.find(r => r.sessionId === 'reader');
  const observation = JSON.parse(readerRequest.messages.find(m => m.name === 'runtime_environment').content);
  assert.equal(observation.sections.agents.self.readOnly, true);
  assert.equal(observation.sections.agents.self.canDelegate, false);
  assert.equal(readerRequest.messages[0].content, 'Stable instructions');
  gates.get('reader').resolve(); assert.equal((await reader).payload.status, 'completed');
  assert.equal((await host.readEnvironment('root')).sections.agents.items.find(f => f.agentId === 'reader').status, 'completed');
  gates.get('root').resolve(); assert.equal((await parent).payload.status, 'completed');
  assert.equal((await host.readEnvironment('root')).sections.agents.self.status, 'completed');
  await assert.rejects(host.runSessionTurn(request('root', { projectDir: root })), /already terminal/);
  assert.equal((await host.readEnvironment('root')).sections.agents.self.status, 'completed', 'rejected duplicates do not rewrite completed facts');
  assert.ok(sessions.snapshot('root').turns[0].messages.some(entry => entry.message.name === 'runtime_environment'), 'observation survives replay');
});

test('a live parent protects delegated children until its workflow settles', async t => {
  const gates = new Map(), sessions = new SessionStore();
  const host = new InMemoryRuntimeHost({ sessionStore: sessions, registerDefaultWorkspaceTools: false,
    provider: { async *stream(req) { const gate = Promise.withResolvers(); gates.set(req.sessionId, gate); await gate.promise; yield* answer(req); } } });
  const jobs = [];
  t.after(async () => { for (const gate of gates.values()) gate.resolve(); await Promise.allSettled(jobs); await host.sendCommand({ kind: 'runtime.shutdown', payload: {} }); });
  sessions.ensureSession('delegated', { parentSessionId: 'root', agentRole: 'child' });
  for (const [id, meta] of [['root', {}], ['sibling', { parentSessionId: 'root', agentRole: 'child' }]]) {
    jobs.push(host.runSessionTurn(request(id, meta)));
    await until(() => gates.has(id));
  }
  const remove = sessionId => host.sendCommand({ kind: 'runtime.delete_session', payload: { sessionId } });
  await assert.rejects(remove('delegated'), /Wait for this conversation/, 'normal delegated children retain the parent guard');
  const facts = (await host.readEnvironment('root')).sections.agents.items;
  for (const id of ['root', 'sibling']) {
    assert.equal(facts.find(f => f.agentId === id)?.status, 'running');
    assert.equal(host.hasActiveSession(id), true);
    gates.get(id).resolve();
  }
  for (const pending of jobs) assert.equal((await pending).payload.status, 'completed');
  assert.equal((await remove('sibling')).deleted, true);
  assert.equal(sessions.snapshot('sibling'), undefined);
  assert.equal((await host.readEnvironment('root')).sections.agents.items.some(f => f.agentId === 'sibling'), false);
});

test('Assistant registers its own parent execution and refreshes environment in the shared journal', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cardbush-assistant-environment-')), registry = new AgentExecutionRegistry(), env = new RuntimeEnvironment(registry), gate = Promise.withResolvers();
  const seen = []; const assistant = new AssistantConversation(new ConversationJournal(root), {
    environment: env, agents: registry, exists: () => true, tasks: () => [], checkpoint: () => ({}), delegate: async () => ({}),
    provider: { async *stream(req) { seen.push(req); await gate.promise; yield* answer(req); } } });
  t.after(async () => { gate.resolve(); assistant.close(); await rm(root, { recursive: true, force: true }); });
  const id = PERSONAL_ASSISTANT_SESSION;
  assistant.command({ action: 'turn', sessionId: id, parent: request(id), profile: assistantProfileSchema.parse({}),
    entry: { id: 'input', role: 'user', source: 'text', visibility: 'conversation', content: 'Hello', createdAt: new Date().toISOString() } });
  await until(() => seen.length);
  assert.equal(registry.get(id).status, 'running'); assert.equal(registry.get(id).canWake, false);
  assert.equal(JSON.parse(seen[0].messages.find(m => m.name === 'runtime_environment').content).sections.agents.self.agentId, id);
  gate.resolve(); await until(() => !assistant.command({ action: 'read', sessionId: id }).busy);
  assert.equal(registry.get(id).status, 'completed');
  assistant.forget(id); assert.equal(registry.get(id), undefined);
});

test('plugin state and tool ownership commit together; instructions use the separate notice channel', async t => {
  const sessions = new SessionStore(), seen = [];
  const host = new InMemoryRuntimeHost({ sessionStore: sessions, registerDefaultWorkspaceTools: false,
    provider: { async *stream(req) { seen.push(req); yield* answer(req); } } });
  t.after(() => host.sendCommand({ kind: 'runtime.shutdown', payload: {} }));
  let calls = 0;
  const create = api => {
    api.environment.register('connection', () => ({ online: true }));
    api.tools.register({ definition: { name: 'fixture_action', description: 'Perform action', inputSchema: { type: 'object', properties: {} } },
      manifest: { effect_kind: 'observation', operation: 'fixture', risk: 'low', owner: 'fixture', dispatch_scope: 'parent_session', mutating: false },
      decodeInput: input => input, execute: () => { calls++; return {}; } });
    return { id: 'fixture', features: [], commands: {}, conversationContext: async () => [{ role: 'user', content: 'Fixture collaboration notice' }] };
  };
  host.installExtension(create);
  sessions.ensureSession('root', {});
  assert.equal((await host.readEnvironment('root')).sections.plugins, undefined);
  host.setExtensionEnabled('fixture', true);
  assert.equal((await host.readEnvironment('root')).sections.plugins.fixture.connection.online, true);
  assert.equal(calls, 0, 'environment reads never execute a tool');
  await host.runSessionTurn(request('root'));
  assert.ok(seen[0].messages.some(m => m.name === 'agent_peer_context' && m.content.includes('Fixture collaboration notice')));
  assert.doesNotMatch(seen[0].messages.find(m => m.name === 'runtime_environment').content, /Fixture collaboration notice|botRouting/);
  assert.throws(() => host.installExtension(api => { api.environment.register('orphan', () => true); return { id: 'bad', features: [], commands: { 'runtime.get_environment': () => null } }; }), /conflicts/);
  assert.equal((await host.readEnvironment('root')).sections.plugins.bad, undefined);
  host.removeExtension('fixture');
  assert.equal((await host.readEnvironment('root')).sections.plugins, undefined);
});

test('voice lifetime and text turn are independent leases in the same environment', async t => {
  const gate = Promise.withResolvers(), sessions = new SessionStore();
  const host = new InMemoryRuntimeHost({ sessionStore: sessions, registerDefaultWorkspaceTools: false,
    provider: { async *stream(req) { await gate.promise; yield* answer(req); } } });
  t.after(async () => { gate.resolve(); await host.sendCommand({ kind: 'runtime.shutdown', payload: {} }); });
  const text = host.runSessionTurn(request('root'));
  await until(() => host.hasActiveSession('root'));
  const observe = (executionId, status) => host.sendCommand({ kind: 'runtime.observe_agent', payload: { sessionId: 'root', executionId, status, channel: 'realtime_voice' } });
  await observe('call-a', 'running');
  let facts = (await host.readEnvironment('root')).sections.agents.items;
  assert.equal(facts.filter(f => f.status === 'running').length, 2);
  await observe('call-a', 'stopped'); await observe('call-b', 'running'); await observe('call-a', 'waiting');
  facts = (await host.readEnvironment('root')).sections.agents.items;
  assert.equal(facts.find(f => f.executionId === 'turn-root').status, 'running');
  assert.equal(facts.find(f => f.executionId === 'realtime_voice:call-b').status, 'running');
  assert.ok(!facts.some(f => f.executionId === 'realtime_voice:call-a' && f.status === 'waiting'));
  gate.resolve(); await text;
  assert.equal((await host.readEnvironment('root')).sections.agents.items.find(f => f.executionId === 'realtime_voice:call-b').status, 'running');
  await observe('call-b', 'stopped');
});

test('sandbox observation uses execution policy including all_free and required mode', async t => {
  const sessions = new SessionStore(); let mode = 'auto';
  const host = new InMemoryRuntimeHost({ sessionStore: sessions, registerDefaultWorkspaceTools: false,
    loadCommandSandbox: async () => ({ mode, network: 'disabled', readableRoots: [], writableRoots: [] }), provider: { stream: answer } });
  t.after(() => host.sendCommand({ kind: 'runtime.shutdown', payload: {} }));
  await host.runSessionTurn(request('root', { workspaceDir: process.cwd() }));
  assert.deepEqual((await host.readEnvironment('root')).sections.sandbox, { mode: 'auto', active: false, network: 'host', readableRoots: [], writableRoots: [] });
  mode = 'required';
  assert.equal((await host.readEnvironment('root')).sections.sandbox.network, 'disabled');
  assert.deepEqual((await host.readEnvironment('root')).sections.sandbox.writableRoots, [process.cwd()]);
});


test('remote projection uses the existing task ledger, scopes identity by host and excludes task content', async () => {
  const { remoteAgentFacts } = await import('../dist/environmentResources.js');
  const base = { childSessionId: 'remote-child', childTurnId: 't', parentSessionId: 'root', status: 'running',
    createdAt: '2026-11-06T00:00:00Z', updatedAt: '2026-11-06T00:00:01Z', prompt: 'PRIVATE', finalResponse: 'SECRET' };
  const facts = remoteAgentFacts([{ ...base, remote: { connectionId: 'host-a', worker: { instructions: 'PRIVATE' } } },
    { ...base, remoteAcceptedAt: base.createdAt, remote: { connectionId: 'host-b' }, observation: { state: 'input_required' } },
    { ...base, remote: { connectionId: 'host-c' }, status: 'unavailable', observationError: 'credential-secret' }]);
  assert.deepEqual(facts.map(f => [f.hostId, f.status]), [['host-a', 'queued'], ['host-b', 'waiting'], ['host-c', 'unavailable']]);
  assert.doesNotMatch(JSON.stringify(facts), /PRIVATE|SECRET|credential/);
  assert.ok(facts.every(f => f.transport === 'remote' && !f.canWake));
});


test('an automatic sandbox does not invent permissions for a voice-only session', async () => {
  const { registerSandboxEnvironment } = await import('../dist/environmentResources.js');
  const env = new RuntimeEnvironment();
  registerSandboxEnvironment(env, { commandSandbox: { mode: 'auto', network: 'disabled', readableRoots: [], writableRoots: [] } });
  assert.deepEqual((await env.snapshot({ sessionId: 'voice', turnId: 'call', metadata: {} })).sections.sandbox,
    { mode: 'auto', active: null, reason: 'request_policy_unknown' });
});

test('retired windows cannot start work as ordinary agents', async t => {
  const sessions = new SessionStore(), requests = [];
  const host = new InMemoryRuntimeHost({ sessionStore: sessions, registerDefaultWorkspaceTools: false,
    provider: { async *stream(req) { requests.push(req.sessionId); yield* answer(req); } } });
  t.after(() => host.sendCommand({ kind: 'runtime.shutdown', payload: {} }));
  for (const [id, metadata] of [['shadow:retired', {}], ['old', { shadowMode: 'fork' }],
    ['reader', { shadowReadOnly: true }], ['legacy', { shadowConversationId: 'stale' }]]) {
    const input = request(id, metadata);
    await assert.rejects(host.runSessionTurn(input), { code: 'unsupported_session_mode' });
    await assert.rejects(host.runModelTurn({ ...input, protocol: 'bush.model_request.v1', messages: input.prefixMessages }),
      { code: 'unsupported_session_mode' });
    assert.equal(sessions.snapshot(id), undefined);
    assert.equal(host.hasActiveSession(id), false);
  }
  assert.deepEqual(requests, []);
  assert.equal((await host.runSessionTurn(request('ordinary'))).payload.status, 'completed');
  assert.deepEqual(requests, ['ordinary']);
});
