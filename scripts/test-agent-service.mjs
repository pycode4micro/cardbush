import { renderPromptTemplate } from '@cardbush/platform/prompts';
import { conversationTitleLimit, REPORT_DELIVERY_INSTRUCTIONS } from '@cardbush/bush-protocol';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile, symlink } from 'node:fs/promises';
import { createCipheriv, randomBytes, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer, request as httpRequest } from 'node:http';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { gunzipSync } from 'node:zlib';
import { AgentHttpClient, AgentHttpError, AgentNetworkError } from '../dist-electron/agentHttpClient.mjs';
import { packSharedConfiguration } from '../dist-electron/agentSharedConfiguration.mjs';
import { AgentService } from '../dist-electron/agentService.mjs';
import { serveAgentHttp } from '../dist-electron/agentServer.mjs';
import { AgentConnectionManager } from '../dist-electron/agentConnections.mjs';
import { runRemoteSubagent } from '../dist-electron/remoteSubagent.mjs';
import { runDelegatedRoomRelay } from '../dist-electron/delegatedRoomRelay.mjs';
import { callRemoteWorker } from '../dist-electron/remoteWorkers.mjs';
import { InMemoryRuntimeHost, ToolRegistry, SubagentTaskStore } from '../packages/bush-runtime/dist/index.js';
import { createProductAgentTurnRequest, createTurnTimeContext } from '../packages/bush-product-agent/dist/index.js';
import { useIsolatedProductCredentials } from '../packages/cardbush-product-host/test/credentialFixture.mjs';
import createAgentChatroom from '../assets/plugins/agentchatroom/runtime/index.mjs';

useIsolatedProductCredentials();

// Native Windows sandbox helpers need room for nested attachment paths even in deep worktrees.
const tempRoot = join(tmpdir(), 'cb-agent-tests');
const fixtureDisposers = new WeakMap();

function fixtureCleanup(t, dispose) {
  let resources = fixtureDisposers.get(t);
  if (!resources) {
    // A single hook disposes in reverse order and continues after a cleanup error.
    resources = new AsyncDisposableStack();
    fixtureDisposers.set(t, resources);
    t.after(() => resources.disposeAsync());
  }
  resources.defer(dispose);
}

function closeFixtureServer(server) {
  return new Promise((resolve, reject) => {
    server.close(error => error && error.code !== 'ERR_SERVER_NOT_RUNNING' ? reject(error) : resolve());
    server.closeAllConnections();
  });
}

function openFixtureAgent(t, options) {
  const opening = AgentService.open(options);
  fixtureCleanup(t, async () => {
    const service = await opening.catch(() => undefined);
    await service?.close();
  });
  return opening;
}

test('expired approval errors retain their code through Worker and HTTP without dispatching work', async t => {
  const f = await openService(t, 'stale-approval');
  const token = 'offline-stale-approval-'.repeat(3);
  const server = await serveAgentHttp(f.service, { token, port: 0 });
  const client = new AgentHttpClient('http://127.0.0.1:' + server.port, token);
  try {
    await client.info();
    await assert.rejects(client.call('runtime.command', { kind: 'runtime.answer_permission', payload: {
      protocol: 'bush.runtime_permission_answer.v1', permissionId: 'expired-permission', answerId: 'late-answer',
      decision: 'allow_once', grantedCapabilityIds: ['fixture:write'],
    } }), error => error instanceof AgentHttpError && error.status === 409 && error.code === 'permission_not_pending');
    await assert.rejects(client.call('runtime.command', { kind: 'runtime.answer_solution_selection', payload: {
      selectionId: 'expired-question', sessionId: 'fixture-session', turnId: 'fixture-turn', kind: 'cancel',
    } }), error => error instanceof AgentHttpError && error.status === 409 && error.code === 'solution_not_pending');
    assert.deepEqual(await f.service.call('chat.jobs'), []);
    assert.equal(f.model.calls.length, 0);
  } finally { client.close(); await server.close(); await f.service.close(); }
});

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(read, predicate, timeout = 12000) {
  const start = Date.now(); let value;
  while (Date.now() - start < timeout) { value = await read(); if (predicate(value)) return value; await pause(30); }
  assert.fail(`Timed out: ${JSON.stringify(value)}`);
}
async function directory(t) {
  await mkdir(tempRoot, { recursive: true }); const root = await mkdtemp(join(tempRoot, 'agent-'));
  fixtureCleanup(t, async () => { assert.ok(resolve(root).startsWith(tempRoot + '\\') || resolve(root).startsWith(tempRoot + '/')); await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 }); });
  return root;
}
async function modelFixture(t, delay = 80, toolPath, compatibility = false, rejectRound) {
  const calls = [], titleCalls = [];
  const titlePrompt = renderPromptTemplate('conversation-title', { limit: conversationTitleLimit }).trim();
  const server = createServer(async (req, res) => {
    // Request chunks can split a UTF-8 code point in large tool catalogs.
    req.setEncoding('utf8');
    let raw = '';
    try { for await (const chunk of req) raw += chunk; }
    catch (error) {
      // Stopping during request upload intentionally closes the fixture socket.
      if (req.aborted && error.code === 'ECONNRESET') return;
      throw error;
    }
    const body = JSON.parse(raw); if (req.url.endsWith('/input_tokens')) { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ input_tokens: 100 })); return; }
    const isTitle = body.instructions?.includes(titlePrompt) || body.input?.some?.(message =>
      ['system','developer'].includes(message.role) && JSON.stringify(message.content).includes(titlePrompt));
    const n = isTitle ? 'title-' + titleCalls.push(body) : calls.push(body);
    if (rejectRound !== undefined && n === rejectRound) {
      res.writeHead(400, { 'content-type': 'application/json', 'x-request-id': 'worker-fixture-400' });
      res.end(JSON.stringify({ error: { code: 'InvalidParameter', message: 'Fixture parameter rejected' } }));
      return;
    }
    if (compatibility && n === 1) {
      res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: 'Unsupported parameter: store', type: 'invalid_request_error' } })); return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const emit = value => res.write(`data: ${JSON.stringify(value)}\n\n`);
    const tool = !isTitle && (typeof toolPath === 'function' ? await toolPath(n, body) : n === 1 ? toolPath : undefined);
    const item = tool
      ? { id: `function-${n}`, call_id: `call-${n}`, type: 'function_call', name: typeof tool === 'string' ? 'read_file' : tool.name, arguments: JSON.stringify(typeof tool === 'string' ? { path: tool } : tool.arguments), status: 'completed' }
      : { id: `msg_${n}`, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: `answer-${n}`, annotations: [] }] };
    const response = { id: `resp_${n}`, object: 'response', model: body.model, status: 'in_progress', store: false, output: [] };
    emit({ type: 'response.created', response });
    emit({ type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } });
    if (!isTitle) await (typeof delay === 'function' ? delay() : pause(delay));
    if (res.destroyed) return;
    emit(item.type === 'function_call'
      ? { type: 'response.function_call_arguments.delta', output_index: 0, delta: item.arguments }
      : { type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: `answer-${n}` });
    emit({ type: 'response.output_item.done', output_index: 0, item });
    emit({ type: 'response.completed', response: { ...response, status: 'completed', output: [item], usage: { input_tokens: 100, output_tokens: 5, total_tokens: 105 } } }); res.end();
  });
  fixtureCleanup(t, () => closeFixtureServer(server));
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  return { calls, titleCalls, url: `http://127.0.0.1:${server.address().port}/v1` };
}
async function openService(t, name = 'fixture', delay = 80, tool, compatibility = false, bundledRoot) {
  const root = await directory(t); const model = await modelFixture(t, delay, tool, compatibility);
  const service = await openFixtureAgent(t, { dataRoot: root, name, bundledRoot, env: { CARDBUSH_RUNTIME_PROVIDER_MAX_ATTEMPTS: '1' } });
  await service.call('product.command', { kind: 'models.update', config: { defaultModelId: 'fixture', models: [{ id: 'fixture', provider: 'openai', model: 'fixture', apiKey: 'fixture-secret', baseURL: model.url }] } });
  return { root, model, service };
}

test('a failing fixture disposer still closes the model listener and removes the test directory', async t => {
  const hooks = [];
  const fixture = { after: dispose => hooks.push(dispose) };
  t.after(async () => { await Promise.allSettled(hooks.map(dispose => dispose())); });
  const root = await directory(fixture);
  const model = await modelFixture(fixture);
  fixtureCleanup(fixture, () => { throw new Error('fixture cleanup failed'); });
  assert.equal(hooks.length, 1);
  await assert.rejects(hooks[0](), /fixture cleanup failed/);
  await assert.rejects(readFile(root), { code: 'ENOENT' });
  await assert.rejects(new Promise((resolve, reject) => {
    const request = httpRequest(model.url + '/responses/input_tokens', { method: 'POST', agent: false }, response => {
      response.resume();
      resolve(response.statusCode);
    });
    request.once('error', reject);
    request.end('{}');
  }), { code: 'ECONNREFUSED' });
});
const input = (sessionId, requestId, text = requestId) => ({ sessionId, requestId, text, modelId: 'fixture', permissionMode: 'ask_for_approval', language: 'en' });

const workerInput = (taskId, extra = {}) => ({ taskId, sessionId: `delegated-${taskId}`, turnId: `turn-${taskId}`, parentSessionId: 'parent',
  parentTurnId: 'parent-turn', prompt: 'Review the release.', permissionMode: 'ask_for_approval', language: 'en', ...extra });
const workerControl = (service, request, control, parentSessionId = request.parentSessionId) => service.call('delegation.control', {
  parentSessionId, control: { profile: 'subagent-remote-proton', version: '0.1', contextId: request.sessionId, taskId: request.taskId, ...control } });

test('a missing room extension is reported without blocking ordinary delegation', async t => {
  const { root, model, service } = await openService(t, 'worker-without-relay');
  const token = 'worker-without-relay-'.repeat(3);
  const server = await serveAgentHttp(service, { token, port: 0 });
  fixtureCleanup(t, () => server.close());
  const url = `http://127.0.0.1:${server.port}`;
  const manager = new AgentConnectionManager(join(root, 'worker-connections.json'), { encrypt: value => value, decrypt: value => value });
  fixtureCleanup(t, () => manager.close());
  const [connection] = await manager.save({ name: 'Worker without relay', transport: 'http', url, token });
  const info = await manager.connect(connection.id);
  const roomRelay = { status: 'unavailable', code: 'plugin_unavailable' };
  assert.deepEqual(info.roomRelay, roomRelay);
  assert.equal(info.capabilities.roomRelay, undefined);
  assert.deepEqual((await callRemoteWorker(manager, 'agents.verify', { connectionId: connection.id })).roomRelay, roomRelay);
  const readiness = await fetch(`${url}/api/agent/v1/readiness`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(readiness.status, 200);
  assert.deepEqual(await readiness.json(), { protocol: 'cardbush.agent_readiness.v1', roomRelay, defaultModel: { status: 'configured' } });
  assert.equal(model.calls.length + model.titleCalls.length, 0);

  // Simulate a parent holding an older capability snapshot when submitting.
  const cachedInfo = { ...info, capabilities: { ...info.capabilities, roomRelay: 1 } };
  let admission;
  const result = await runRemoteSubagent({ connect: async () => cachedInfo,
    call: (id, operation, input, signal) => manager.call(id, operation, input, signal),
    events: (id, input, signal) => manager.events(id, input, signal),
  }, { ...workerInput('no-relay'), connectionId: connection.id, agentId: info.id }, AbortSignal.timeout(15000), {
    onAccepted: receipt => { admission = receipt; },
    roomRuntime: async (_kind, { action }) => {
      assert.equal(action, 'identity');
      return { runtime_id: randomUUID() };
    },
  });
  assert.deepEqual(admission, { roomRelayIssue: 'plugin_unavailable' });
  assert.equal(result.status, 'completed');
  assert.equal(result.roomRelayIssue, 'plugin_unavailable');
  assert.equal(result.finalResponse, 'answer-1');
});

test('Worker liveness and model configuration readiness are independent', async t => {
  const service = await openFixtureAgent(t, { dataRoot: await directory(t) });
  const token = 'worker-model-readiness-'.repeat(3);
  const server = await serveAgentHttp(service, { token, port: 0 });
  fixtureCleanup(t, () => server.close());
  const url = `http://127.0.0.1:${server.port}`;
  const headers = { Authorization: `Bearer ${token}` };
  const readinessUrl = `${url}/api/agent/v1/readiness`;
  const client = new AgentHttpClient(url, token);
  fixtureCleanup(t, () => client.close());
  const unauthenticated = await fetch(readinessUrl);
  assert.equal(unauthenticated.status, 401);
  await unauthenticated.body.cancel();
  const liveness = await fetch(`${url}/health`, { headers });
  assert.equal(liveness.status, 200);
  await liveness.body.cancel();
  const read = async () => {
    const response = await fetch(readinessUrl, { headers });
    assert.equal(response.status, 200);
    return (await response.json()).defaultModel;
  };
  const sessions = await service.call('sessions.list');
  assert.deepEqual(await read(), { status: 'blocked', code: 'product_model_not_configured' });
  await assert.rejects(client.call('delegation.submit', workerInput('missing-model')), { code: 'product_model_not_configured' });

  await service.call('product.command', { kind: 'models.update', config: { defaultModelId: 'fixture',
    models: [{ id: 'fixture', provider: 'openai', model: 'fixture', apiKey: '' }] } });
  assert.deepEqual(await read(), { status: 'blocked', code: 'product_model_credential_missing' });
  await assert.rejects(client.call('delegation.submit', workerInput('missing-credential')), { code: 'product_model_credential_missing' });
  assert.deepEqual(await service.call('chat.jobs'), []);
  assert.deepEqual(await service.call('sessions.list'), sessions);
});

test('missing external credential key retains its cause when loading a sealed model configuration', async t => {
  const root = await directory(t);
  const service = await openFixtureAgent(t, { dataRoot: root });
  const token = 'external-key-readiness-'.repeat(3);
  const server = await serveAgentHttp(service, { token, port: 0 });
  fixtureCleanup(t, () => server.close());
  const client = new AgentHttpClient(`http://127.0.0.1:${server.port}`, token);
  fixtureCleanup(t, () => client.close());
  const key = randomBytes(32), iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update('fixture-credential', 'utf8'), cipher.final()]);
  const sealed = `cardbush-secret:v1:external:${Buffer.concat([iv, encrypted, cipher.getAuthTag()]).toString('base64')}`;
  key.fill(0);
  await mkdir(join(root, 'config'), { recursive: true });
  await writeFile(join(root, 'config', 'models.json'), JSON.stringify({ version: 1, defaultModelId: 'fixture',
    models: [{ id: 'fixture', provider: 'openai', model: 'fixture', apiKey: sealed }] }), { mode: 0o600 });
  const keyEnvironment = ['CARDBUSH_CREDENTIAL_KEY', 'CARDBUSH_CREDENTIAL_KEY_FILE'].map(name => [name, process.env[name]]);
  for (const [name] of keyEnvironment) delete process.env[name];
  try {
    assert.deepEqual((await service.readiness()).defaultModel, { status: 'blocked', code: 'credential_key_file_required' });
    await assert.rejects(client.call('delegation.submit', workerInput('missing-external-key')), { code: 'credential_key_file_required' });
  } finally {
    for (const [name, value] of keyEnvironment) if (value !== undefined) process.env[name] = value;
  }
});

test('new clients and configuration archives keep the strict Agent v1 permission spelling on the wire', async t => {
  const seen = [];
  const legacyEvent = { kind: 'permission_requested', payload: { scope: { mode: 'task_free', roots: ['fixture-root'] } } };
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const { operation, input } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    seen.push({ operation, input });
    if (operation !== 'chat.events' && !['task_free', 'all_free'].includes(input.permissionMode)) {
      response.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: 'Legacy permission enum' } }));
      return;
    }
    const result = operation === 'chat.events' ? { events: [legacyEvent], ended: false } : { permissionMode: input.permissionMode };
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ result }));
  });
  fixtureCleanup(t, () => closeFixtureServer(server));
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const client = new AgentHttpClient('http://127.0.0.1:' + server.address().port, 'fixture-approval-v1-'.repeat(2));
  fixtureCleanup(t, () => client.close());
  for (const [operation, request] of [['chat.send', input('fixture', 'fixture', 'Literal ask_for_approval')], ['delegation.submit', workerInput('fixture')]]) {
    const result = await client.call(operation, request);
    assert.equal(result.permissionMode, 'ask_for_approval');
    assert.equal(seen.at(-1).input.permissionMode, 'task_free');
  }
  assert.equal(seen[0].input.text, 'Literal ask_for_approval');
  assert.equal((await client.call('chat.send', { ...input('fixture', 'full'), permissionMode: 'all_free' })).permissionMode, 'all_free');
  assert.equal((await client.call('chat.events', {})).events[0].payload.scope.mode, 'ask_for_approval');
  const archive = await packSharedConfiguration({ models: {}, instructions: '', subagents: { childPermissionMode: 'ask_for_approval' } }, await directory(t));
  assert.equal(JSON.parse(gunzipSync(archive.data)).subagents.childPermissionMode, 'task_free');
});

test('a rejected remote relay poll reports a transport failure and detaches both ends', async t => {
  const waiting = Promise.withResolvers(), localActions = [], remoteActions = [];
  const local = async (_kind, { action }) => {
    localActions.push(action);
    if (action === 'poll') return waiting.promise;
    if (action === 'detach') waiting.resolve([]);
  };
  const manager = { async call(_id, _operation, { packet }) {
    remoteActions.push(packet.action);
    if (packet.action === 'poll') throw new AgentHttpError('Relay access revoked.', 403, 'forbidden');
  } };
  const onFailure = t.mock.fn();
  await runDelegatedRoomRelay(manager, workerInput('revoked-relay', { connectionId: 'worker' }), local,
    new AbortController().signal, { link_id: randomUUID(), peer_runtime_id: randomUUID() }, randomUUID(), onFailure);
  assert.equal(onFailure.mock.callCount(), 1);
  assert.deepEqual(localActions, ['attach', 'poll', 'detach']);
  assert.deepEqual(remoteActions, ['poll', 'detach']);
});

test('a delegated Agent exchanges files and messages in either creator Runtime through the real Agent Service',
  { skip: process.platform !== 'win32' && !process.env.CARDBUSH_BWRAP_PATH }, async t => {
  const plan = Promise.withResolvers(), fileReady = Promise.withResolvers(), cloudOffered = Promise.withResolvers(), done = Promise.withResolvers();
  const relayDetached = Promise.withResolvers();
  void cloudOffered.promise.catch(() => {});
  const guard = AbortSignal.timeout(25000);
  const wait = promise => Promise.race([promise, new Promise((_, reject) => {
    guard.addEventListener('abort', () => reject(guard.reason), { once: true });
  })]);
  const tool = (action, value = {}) => ({ name: 'call_tool', arguments: { name: 'agentchatroom', arguments: { action, ...value } } });
  const output = body => JSON.parse(body.input.findLast(item => item.type === 'function_call_output').output);
  let parentRoom, desktop, receivedId, remote;
  const f = await openService(t, 'room-relay', 0, async (round, body) => {
    try {
      if (round === 1) {
        assert.match(JSON.stringify(body.input), /delegated_runtime/);
        assert.ok(JSON.stringify(body.input).includes(desktop.runtime_id), 'first model request knows the original parent Runtime');
        await wait(plan.promise);
        return { name: 'get_tool_schema', arguments: { name: 'agentchatroom' } };
      }
      if (round === 2) return tool('join', { room_id: parentRoom });
      if (round === 3) { assert.equal(output(body).joined, true); await wait(fileReady.promise); return tool('read', { room_id: parentRoom }); }
      if (round === 4) {
        const page = output(body);
        assert.equal(page.messages.length, 1);
        assert.equal(page.messages[0].name, 'parent');
        receivedId = page.messages[0].attachment.file_id;
        return tool('receive_file', { room_id: parentRoom, file_id: receivedId });
      }
      if (round === 5) return tool('share_file', { room_id: parentRoom, path: output(body).path, client_message_id: 'cloud-return',
        to_agents: [desktop] });
      if (round === 6) { assert.equal(output(body).status, 'shared'); return tool('create'); }
      if (round === 7) {
        remote = output(body).room_id;
        return tool('invite', { room_id: remote, ...desktop, reason: 'Review the return file.' });
      }
      if (round === 8) {
        assert.equal(output(body).invited, 'parent');
        cloudOffered.resolve(remote);
        await wait(done.promise);
        return;
      }
      assert.fail('The relay does not start an additional model turn.');
    } catch (error) { cloudOffered.reject(error); return undefined; }
  }, false, fileURLToPath(new URL('../assets', import.meta.url)));
  const root = await directory(t), workspace = join(root, 'work');
  await mkdir(workspace);
  const source = Buffer.alloc(420 * 1024, 0x88); source[0] = 0; source[source.length - 1] = 0x7a;
  await writeFile(join(workspace, 'handoff.bin'), source);
  const registry = new ToolRegistry(), active = Promise.withResolvers(), finish = Promise.withResolvers();
  const parent = new InMemoryRuntimeHost({ dataRoot: join(root, 'runtime'), toolRegistry: registry,
    provider: { async *stream(request) {
      active.resolve();
      await finish.promise;
      const event = { protocol: 'bush.model_event.v1', requestId: request.requestId, createdAt: new Date().toISOString() };
      yield { ...event, sequence: 0, kind: 'text_delta', delta: 'Parent finished.' };
      yield { ...event, sequence: 1, kind: 'response_completed', finishReason: 'stop' };
    } } });
  parent.installExtension(createAgentChatroom, { id: 'agentchatroom', enabled: true, dataDirectory: join(root, 'room-plugin') });
  const relayCommand = (kind, payload) => parent.sendCommand({ kind, payload });
  const parentTurn = parent.runSessionTurn({ protocol: 'bush.session_turn_request.v1', sessionId: 'parent', turnId: 'parent-turn', requestId: 'parent-request',
    model: 'fixture', prefixMessages: [], inputMessages: [{ messageId: 'u', message: { role: 'user', content: 'Exchange a binary.' } }],
    tools: registry.definitions(), permissionMode: 'all_free', metadata: { projectDir: workspace, workspaceDir: workspace, environmentContext: true } });
  const token = 'delegated-room-relay-fixture-'.repeat(2), server = await serveAgentHttp(f.service, { token, port: 0 });
  const client = new AgentHttpClient('http://127.0.0.1:' + server.port, token);
  const call = async (action, value = {}, presented) => {
    const registration = registry.resolve('agentchatroom');
    const result = await registration.execute({ sessionId: 'parent', turnId: 'parent-turn',
      input: registration.decodeInput({ action, ...value }), turn: { request: { metadata: {} } }, signal: guard });
    const binding = (await import('../packages/bush-runtime/dist/taskResultDelivery.js')).resultDelivery(result);
    try { await binding?.commit(presented ?? JSON.stringify(result)); }
    finally { binding?.release(); }
    return result;
  };
  let run;
  try {
    await wait(active.promise);
    const roomIdentity = await relayCommand('plugin.agentchatroom.relay', { action: 'identity' });
    desktop = { ...roomIdentity, agent_id: 'parent' };
    parentRoom = (await call('create')).room_id;
    const info = await client.info();
    assert.deepEqual(info.roomRelay, { status: 'ready' });
    assert.equal(info.capabilities.roomRelay, 1);
    const input = { ...workerInput('room-binary'), agentId: info.id, connectionId: 'room-worker', permissionMode: 'all_free' };
    let cloudSends = 0, link_id;
    run = runRemoteSubagent({ connect: async () => info, call: async (_id, operation, value, signal) => {
      if (operation === 'delegation.submit') link_id = value.room_relay?.link_id;
      // Deliver final history after the active relay observes the end of its link.
      if (operation === 'sessions.get') await wait(relayDetached.promise);
      const result = await client.call(operation, value, signal);
      if (operation === 'delegation.room_relay' && value.packet.action === 'detach') relayDetached.resolve();
      if (operation === 'delegation.room_relay' && value.packet.action === 'dispatch' && value.packet.packet.input.action === 'send' && ++cloudSends === 1)
        throw new AgentNetworkError('The fixture lost the acknowledgement after the host committed the message.');
      return result;
    },
      events: (_id, ...args) => client.events(...args) }, input, guard, { roomRuntime: relayCommand });
    const linked = await until(() => call('discover'), view => view.peers.some(peer => peer.agent_id === input.sessionId), 5000);
    const cloud = linked.peers.find(peer => peer.agent_id === input.sessionId);
    assert.notEqual(cloud.runtime_id, desktop.runtime_id);
    await assert.rejects(client.call('delegation.room_relay', { ...Object.fromEntries(['taskId', 'sessionId', 'turnId'].map(key => [key, input[key]])),
      parentSessionId: 'different-parent', packet: { action: 'poll', link_id } }), /owned task/);
    await assert.rejects(client.call('runtime.command', { kind: 'plugin.agentchatroom.relay', payload: { action: 'identity' } }), /scoped delegation/);
    await call('invite', { room_id: parentRoom, agent_id: cloud.agent_id, runtime_id: cloud.runtime_id, reason: 'Exchange a binary.' });
    plan.resolve();
    const joined = await until(() => call('discover'), view => view.rooms.find(room => room.room_id === parentRoom)?.members.includes(cloud.agent_id));
    assert.deepEqual(joined.rooms.find(room => room.room_id === parentRoom).members, ['parent', cloud.agent_id]);
    await call('share_file', { room_id: parentRoom, path: 'handoff.bin', client_message_id: 'desktop-send', to_agents: [{ agent_id: cloud.agent_id, runtime_id: cloud.runtime_id }] });
    fileReady.resolve();
    const cloudRoom = await wait(cloudOffered.promise);
    assert.notEqual(cloudRoom, parentRoom);
    assert.equal((await call('discover')).hosted_by_peers.find(room => room.room_id === cloudRoom).host.agent_id, cloud.agent_id);
    const remoteJoin = await call('join', { room_id: cloudRoom });
    assert.equal(remoteJoin.host.runtime_id, cloud.runtime_id);
    const sent = await call('send', { room_id: cloudRoom, client_message_id: 'desktop-in-cloud', text: 'The file matched.' });
    assert.equal(sent.message.name, 'parent');
    assert.equal(sent.duplicate, false);
    assert.equal(cloudSends, 2, 'the lost acknowledgement retries the same relay operation');
    assert.equal((await call('send', { room_id: cloudRoom, client_message_id: 'desktop-in-cloud', text: 'The file matched.' })).duplicate, true);
    assert.equal((await call('read', { room_id: cloudRoom }, '{}')).messages[0].text, 'The file matched.');
    assert.equal((await call('read', { room_id: cloudRoom })).messages.length, 1);
    assert.equal((await call('read', { room_id: cloudRoom })).messages.length, 0);
    const returned = (await call('read', { room_id: parentRoom })).messages.find(item => item.name === cloud.agent_id);
    assert.notEqual(returned.attachment.file_id, receivedId);
    const received = await call('receive_file', { room_id: parentRoom, file_id: returned.attachment.file_id });
    assert.deepEqual(await readFile(received.path), source);
    done.resolve();
    const result = await run;
    assert.equal(result.status, 'completed');
    assert.equal(result.roomRelayIssue, undefined);
    assert.equal(f.model.calls.length, 8);
    await assert.rejects(client.call('delegation.room_relay', { ...Object.fromEntries(['taskId', 'sessionId', 'turnId', 'parentSessionId'].map(key => [key, input[key]])),
      packet: { action: 'poll', link_id } }), /no longer active/);

    const manager = new AgentConnectionManager(join(f.root, 'verified-worker.json'), { encrypt: value => value, decrypt: value => value });
    fixtureCleanup(t, () => manager.close());
    const [connection] = await manager.save({ name: 'Worker with relay', transport: 'http', url: `http://127.0.0.1:${server.port}`, token });
    assert.equal((await manager.connect(connection.id)).capabilities.roomRelay, 1);
    const setRoomEnabled = async enabled => {
      const apps = await f.service.call('product.command', { kind: 'apps.get' });
      await f.service.call('product.command', { kind: 'apps.update', config: { ...apps, expectedRevision: apps.revision,
        plugins: apps.plugins.map(plugin => plugin.id === 'agentchatroom' ? { ...plugin, enabled } : plugin) } });
      return callRemoteWorker(manager, 'agents.verify', { connectionId: connection.id });
    };
    assert.deepEqual((await setRoomEnabled(false)).roomRelay, { status: 'unavailable', code: 'plugin_unavailable' });
    assert.equal((await manager.connect(connection.id)).capabilities.roomRelay, undefined);
    assert.deepEqual((await setRoomEnabled(true)).roomRelay, { status: 'ready' });
    assert.equal((await manager.connect(connection.id)).capabilities.roomRelay, 1);
  } finally {
    plan.resolve(); fileReady.resolve(); done.resolve(); finish.resolve();
    await run?.catch(() => {});
    await parentTurn.catch(() => {});
    await parent.sendCommand({ kind: 'runtime.shutdown', payload: {} });
    client.close(); await server.close();
  }
});

test('a legacy client and persisted job keep one submission and normalized approval mode on a new Agent', async t => {
  const f = await openService(t, 'legacy-approval-mode');
  const sessionId = 'legacy-approval', jobId = 'legacy-job';
  const sent = input(sessionId, jobId);
  await f.service.call('sessions.create', { sessionId });
  const token = 'fixture-legacy-permission-token-'.repeat(2);
  const listener = await serveAgentHttp(f.service, { token, port: 0 });
  fixtureCleanup(t, () => listener.close());
  const rawCall = async (operation, input) => {
    const response = await fetch(`http://127.0.0.1:${listener.port}/api/agent/v1/call`, { method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ operation, input }) });
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    return body.result;
  };
  assert.equal((await rawCall('chat.send', { ...sent, permissionMode: 'task_free' })).permissionMode, 'task_free');
  const done = await until(() => rawCall('chat.jobs', { sessionId }), jobs => jobs[0]?.status === 'completed');
  assert.equal(done[0].permissionMode, 'task_free');
  assert.equal((await f.service.call('chat.jobs', { sessionId }))[0].permissionMode, 'ask_for_approval');
  await listener.close();
  await f.service.close();
  const path = join(f.root, 'agent.json'), stored = JSON.parse(await readFile(path, 'utf8'));
  stored.jobs[0].input.permissionMode = 'task_free';
  await writeFile(path, JSON.stringify(stored));
  const reopened = await openFixtureAgent(t, { dataRoot: f.root, env: { CARDBUSH_REMOTE_PERMISSION_MODE: 'task_free' } });
  assert.equal((await reopened.call('chat.send', sent)).id, jobId);
  assert.equal((await reopened.call('chat.send', { ...sent, permissionMode: 'task_free' })).id, jobId);
  const jobs = await reopened.call('chat.jobs', { sessionId });
  assert.deepEqual(jobs.map(job => [job.id, job.status, job.permissionMode]), [[jobId, 'completed', 'ask_for_approval']]);
  assert.equal(f.model.calls.length, 1);
});

test('service turns use saved child approval routing and preserve explicit per-turn choices', async t => {
  const f = await openService(t, 'saved-child-routing');
  const requests = [];
  const run = f.service.runtime.runOwnedCommand.bind(f.service.runtime);
  f.service.runtime.runOwnedCommand = (command, signal) => {
    if (command.kind === 'runtime.run_session_turn') requests.push(structuredClone(command.payload));
    return run(command, signal);
  };
  const config = await f.service.call('product.command', { kind: 'subagents.get' });
  try {
    for (const [saved, explicit, expected] of [['parent', undefined, 'parent'], ['parent', 'user', 'user'], ['user', undefined, 'user']]) {
      await writeFile(join(f.root, 'config', 'subagents.json'), JSON.stringify({ ...config, permissionRouting: saved }));
      const sessionId = `routing-${requests.length}`;
      await f.service.call('sessions.create', { sessionId });
      await f.service.call('chat.send', { ...input(sessionId, sessionId), ...(explicit ? { subagentPermissionRouting: explicit } : {}) });
      await until(() => f.service.call('chat.jobs', { sessionId }), jobs => jobs[0]?.status === 'completed');
      assert.equal(requests.at(-1).metadata.subagentPermissionRouting, expected);
    }
  } finally { await f.service.close(); }
});

for (const remote of [false, true]) test(`unified child lifecycle through ${remote ? 'real HTTP worker' : 'local Runtime'}: queue, cancel, insert, question, resume`, { timeout: 40000 }, async t => {
  const f = remote ? await openService(t, 'unified-worker', 20, { name: 'ask_parent', arguments: { text: 'Which date?' } }) : undefined;
  let http, manager, connection;
  if (f) {
    const token = 'isolated-unified-worker-token-123456789';
    http = await serveAgentHttp(f.service, { port: 0, token });
    manager = new AgentConnectionManager(join(f.root, 'connections.json'), { encrypt: value => value, decrypt: value => value });
    [connection] = await manager.save({ name: 'Worker', transport: 'http', url: `http://127.0.0.1:${http.port}`, token });
    await manager.connect(connection.id);
  }
  const registry = new ToolRegistry(), tasks = new SubagentTaskStore(), childCalls = [];
  const canceledReceiptDelivery = Promise.withResolvers();
  let stage = 0, question, initial, canceled, queued;
  function* response(request, name, args, text = 'done') {
    const base = { protocol: 'bush.model_event.v1', requestId: request.requestId, createdAt: new Date().toISOString() };
    yield { ...base, sequence: 0, kind: 'response_started' };
    yield name ? { ...base, sequence: 1, kind: 'tool_call_delta', index: 0, toolCallId: randomUUID(), nameDelta: name, argumentsDelta: JSON.stringify(args) }
      : { ...base, sequence: 1, kind: 'text_delta', delta: text };
    yield { ...base, sequence: 2, kind: 'response_completed', finishReason: name ? 'tool_calls' : 'stop' };
  }
  const provider = { async *stream(request) {
    if (request.metadata.agentRole === 'child') {
      childCalls.push(request);
      yield* response(request, childCalls.length === 1 ? 'ask_parent' : undefined, { text: 'Which date?' }); return;
    }
    switch (++stage) {
      case 1: yield* response(request, 'subagent', { prompt: 'Prepare the release', name: 'Release reviewer', ...(remote ? { target_agent: connection.id } : {}) }); return;
      case 2:
        initial = await until(() => tasks.list('parent')[0], task => task?.observation?.interactions.length > 0);
        question = initial.observation.interactions[0];
        yield* response(request, 'tasks', { action: 'inspect', task_ids: [initial.taskId] }); return;
      case 3:
        assert.match(request.messages.filter(message => message.role === 'tool').at(-1).content, /input_required/, 'tasks inspect exposes the same observation shape');
        yield* response(request, 'subagent', { task_id: initial.taskId, prompt: 'Canceled review', delivery: 'queue' }); return;
      case 4:
        canceled = tasks.list('parent')[1]; assert.ok(canceled, 'queue must reserve a task immediately');
        yield* response(request, 'subagent', { task_id: initial.taskId, prompt: 'Final review', delivery: 'queue' }); return;
      case 5:
        queued = tasks.list('parent')[2]; assert.ok(queued);
        if (remote) await until(() => f.service.call('chat.jobs'), jobs => jobs.length === 3);
        yield* response(request, 'tasks', { action: 'stop', task_ids: [canceled.taskId] }); return;
      case 6:
        if (remote) {
          const receipt = JSON.parse(request.messages.findLast(message => message.role === 'tool').content);
          const cancellation = receipt.controls.find(control => control.task_id === canceled.taskId).result;
          assert.equal(cancellation.confirmed, true);
          assert.equal(cancellation.state, 'stopped');
          // The HTTP acknowledgement and the observed result are separate deliveries.
          canceledReceiptDelivery.resolve();
          await tasks.waitForCompletion('parent', canceled.taskId, turnSignal);
        }
        assert.equal(tasks.get('parent', canceled.taskId).status, 'stopped');
        assert.equal(tasks.get('parent', initial.taskId).status, 'running', 'canceling a queue entry cannot stop its active predecessor');
        await pause(80);
        assert.equal(remote ? f.model.calls.length : childCalls.length, 1, 'later queue entry cannot overtake a canceled predecessor');
        yield* response(request, 'subagent', { task_id: initial.taskId, prompt: 'Keep the layout stable', delivery: 'insert' }); return;
      case 7: {
        const receipt = JSON.parse(request.messages.findLast(message => message.role === 'tool').content);
        assert.equal(receipt.status, 'awaiting_solution');
        assert.equal(receipt.interactionId, question.interactionId);
        yield* response(request, 'subagent', { task_id: initial.taskId, response: { kind: 'answer', interactionId: receipt.interactionId, text: 'October 30' } });
        return;
      }
      default:
        assert.ok(stage < 14, 'no model polling loop');
        const ids = tasks.list('parent').filter(task => task.status === 'running').map(task => task.taskId);
        if (ids.length) yield* response(request, 'wait', { task_ids: ids });
        else yield* response(request);
    }
  } };
  const host = new InMemoryRuntimeHost({ provider, toolRegistry: registry, subagentTaskStore: tasks,
    ...(remote ? { remoteAgents: {
      list: signal => callRemoteWorker(manager, 'agents.list', {}, signal),
      run: async (input, signal, onAccepted) => {
        const result = await callRemoteWorker(manager, 'agents.delegate', input, signal, onAccepted);
        // Exercise a late terminal receipt even on runners with a fast event stream.
        if (input.taskId === canceled?.taskId) await canceledReceiptDelivery.promise;
        return result;
      },
      control: (input, signal) => callRemoteWorker(manager, 'agents.control', input, signal),
    } } : {}) });
  const turnSignal = AbortSignal.timeout(30000);
  try {
    const terminal = await host.runSessionTurn({ protocol: 'bush.session_turn_request.v1', requestId: 'parent-request', sessionId: 'parent', turnId: 'parent-turn', model: 'fixture',
      prefixMessages: [], inputMessages: [{ messageId: 'user', message: { role: 'user', content: 'Prepare a release.' } }], tools: registry.definitions(), permissionMode: 'ask_for_approval',
      metadata: { individuation: { habits: false, predictions: false } } }, { signal: turnSignal });
    assert.equal(terminal.payload.status, 'completed', JSON.stringify(terminal.payload));
    assert.deepEqual(tasks.list('parent').map(task => task.status), ['completed', 'stopped', 'completed']);
    assert.equal(queued.childSessionId, initial.childSessionId);
    const calls = remote ? f.model.calls : childCalls;
    assert.equal(calls.length, 3);
    assert.match(JSON.stringify(calls[1]), /October 30/);
    assert.doesNotMatch(JSON.stringify(calls[1]), /Keep the layout stable/, 'rejected guidance never reaches the child');
    const events = host.events('parent', 'parent-turn');
    assert.deepEqual(events.filter(event => event.kind === 'tool_failed').map(event => event.payload.error), []);
  } finally { canceledReceiptDelivery.resolve(); if (manager) await manager.close(); if (http) await http.close(); if (f) await f.service.close(); }
});

test('worker capability restrictions reject unsupported controls and queue admission before dispatch', async () => {
  let calls = 0;
  const manager = { connect: async () => ({ id: 'instance', capabilities: { delegation: true,
    workerInteraction: { profile: 'subagent-remote-proton', version: '0.1', operations: ['observe'] } } }),
    call: async () => { calls++; }, async *events() {} };
  const request = { ...workerInput('capabilities'), connectionId: 'worker', agentId: 'instance' };
  await assert.rejects(callRemoteWorker(manager, 'agents.control', { connectionId: 'worker', agentId: 'instance', parentSessionId: 'parent',
    control: { profile: 'subagent-remote-proton', version: '0.1', contextId: request.sessionId, taskId: request.taskId,
      operation: 'message', delivery: 'insert', messageId: 'insert', text: 'Change it' } }), /unsupported_operation/);
  await assert.rejects(runRemoteSubagent(manager, { ...request, queue: true }), /queue capability/);
  assert.equal(calls, 0);
});

test('worker interaction asks the parent in words, resumes the same run and deduplicates answers', async t => {
  const f = await openService(t, 'worker-question', 20, { name: 'ask_parent', arguments: { text: 'Which release date should I use?' } });
  const request = workerInput('question', { worker: { id: 'reviewer', revision: 3, name: 'Release reviewer', instructions: 'Review release readiness; ask about missing dates.' } });
  try {
    assert.equal(f.service.info().capabilities.workerInteraction.profile, 'subagent-remote-proton');
    await f.service.call('delegation.submit', request);
    const waiting = await until(() => workerControl(f.service, request, { operation: 'observe' }), state => state.interactions.length > 0);
    assert.equal(waiting.state, 'input_required'); assert.equal(waiting.interactions[0].kind, 'question');
    assert.deepEqual(waiting.interactions[0].suggestions, []);
    assert.equal((await f.service.call('chat.jobs'))[0].status, 'running');
    assert.match(JSON.stringify(f.model.calls[0]), /Review release readiness/);
    await assert.rejects(workerControl(f.service, request, { operation: 'observe' }, 'another-parent'), /another parent/);
    await assert.rejects(workerControl(f.service, { ...request, taskId: 'unsubmitted-task' }, { operation: 'observe' }), /task was not found/);
    const guidance = await workerControl(f.service, request, { operation: 'message', delivery: 'insert', messageId: 'guide-1', text: 'Use October 30.' });
    assert.equal(guidance.accepted, false);
    assert.equal(guidance.pendingSolutionId, waiting.interactions[0].interactionId);
    assert.equal(guidance.receipt.queueDepth, 0);
    assert.equal(f.model.calls.length, 1, 'guidance does not wake a blocking solution');
    const answer = { operation: 'respond', messageId: 'answer-1', response: { kind: 'answer', interactionId: waiting.interactions[0].interactionId, text: 'Use October 30.' } };
    const receipt = await workerControl(f.service, request, answer);
    assert.deepEqual(await workerControl(f.service, request, answer), receipt);
    await assert.rejects(workerControl(f.service, request, { ...answer, response: { ...answer.response, text: 'Changed answer' } }), /idempotency_conflict/);
    await until(() => f.service.call('chat.jobs'), jobs => jobs[0]?.status === 'completed');
    assert.equal(f.model.calls.length, 2);
    assert.match(JSON.stringify(f.model.calls[1]), /Use October 30/);
    assert.equal((await workerControl(f.service, request, { operation: 'observe' })).interactions.length, 0);
  } finally { await f.service.close(); }
});

test('remote submission negotiates routing and never silently downgrades model approval on old workers', async () => {
  const submitted = [];
  let accepted = 0;
  const info = { id: 'instance', capabilities: { delegation: true, workerInteraction: {
    profile: 'subagent-remote-proton', version: '0.1', permissions: 'human_required',
  } } };
  const manager = { connect: async () => info, async *events() {}, call: async (_id, op, input) => {
    if (op === 'delegation.submit') { submitted.push(input); throw Error('submission fixture'); }
    throw Error(op);
  } };
  const request = { ...workerInput('routing'), connectionId: 'worker', agentId: 'instance' };
  await assert.rejects(runRemoteSubagent(manager, { ...request, outputOnly: true }), { code: 'remote_thread_output_only_unsupported' });
  await assert.rejects(runRemoteSubagent(manager, { ...request, permissionRouting: 'parent' }, undefined, { onAccepted: () => { accepted++; } }), /Update the remote Agent service/);
  assert.equal(accepted, 0, 'unsupported approval routing must not acknowledge submission');
  assert.equal(submitted.length, 0);
  await assert.rejects(runRemoteSubagent(manager, { ...request, permissionRouting: 'user' }), /submission fixture/);
  assert.equal(submitted[0].permissionRouting, undefined, 'human-only old workers keep their strict request schema');
  info.capabilities.workerInteraction.permissionRouting = true;
  await assert.rejects(runRemoteSubagent(manager, { ...request, permissionRouting: 'parent' }), /submission fixture/);
  assert.equal(submitted[1].permissionRouting, 'parent');
  assert.equal(request.permissionRouting, undefined, 'negotiation does not mutate the caller request');
});

test('worker-backed service turns keep context, suppress tool execution and keep the policy on queued turns', async t => {
  const f = await openService(t, 'worker-thread', 80);
  const token = 'remote-delegation-test-token-1234567890';
  const listener = await serveAgentHttp(f.service, { port: 0, token });
  const manager = new AgentConnectionManager(join(f.root, 'connections.json'), { encrypt: value => value, decrypt: value => value });
  try {
    const [connection] = await manager.save({ name: 'Worker', transport: 'http', url: `http://127.0.0.1:${listener.port}`, token });
    const first = { ...workerInput('service-thread'), connectionId: connection.id, agentId: f.service.info().id, prompt: 'Remember this seat as Lantern.' };
    assert.equal((await runRemoteSubagent(manager, first)).status, 'completed');
    const second = { ...first, taskId: 'exported-turn', turnId: 'turn-exported-turn', outputOnly: true, queue: true, prompt: 'Read the next seat action.' };
    const result = await runRemoteSubagent(manager, second);
    assert.equal(result.status, 'completed');
    assert.match(result.finalResponse, /answer-2/);
    assert.equal((await runRemoteSubagent(manager, second)).finalResponse, result.finalResponse);
    assert.equal(f.model.calls.length, 2, 'a retry must not start another worker turn');
    assert.ok(f.model.calls[0].tools?.length > 0);
    assert.equal(f.model.calls[1].tools?.length ?? 0, 0);
    assert.match(JSON.stringify(f.model.calls[1].input), /Remember this seat as Lantern/);
    const serviceToken = randomBytes(32).toString('hex');
    const headers = { Authorization: `Bearer ${serviceToken}`, 'Content-Type': 'application/json' };
    const prepare = { profile: 'subagent-remote-proton', version: '0.1', serviceId: randomUUID(), operation: 'prepare', name: 'Table' };
    const response = await fetch(`http://127.0.0.1:${listener.port}/api/agent-threads/v1`, { method: 'POST', headers, body: JSON.stringify(prepare) });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).result.status, 'pending');
    assert.equal((await fetch(`http://127.0.0.1:${listener.port}/api/agent/v1/info`, { headers })).status, 401);
  } finally { await manager.close(); await listener.close(); }
});

test('a parent model approves a remote child through the real HTTP bridge and the child resumes exactly once', async t => {
  const root = await directory(t), outside = join(root, 'protected.txt'); await writeFile(outside, 'parent-approved fixture');
  const f = await openService(t, 'parent-model-approval', 20, outside);
  const token = 'parent-approval-offline-fixture-token';
  const server = await serveAgentHttp(f.service, { port: 0, token });
  fixtureCleanup(t, () => server.close());
  const manager = new AgentConnectionManager(join(f.root, 'connections.json'), { encrypt: value => value, decrypt: value => value });
  fixtureCleanup(t, () => manager.close());
  await t.test('the approval round trip completes within its own budget', { timeout: 30000 }, async t => {
    const [connection] = await manager.save({ name: 'Worker', transport: 'http', url: `http://127.0.0.1:${server.port}`, token });
    const registry = new ToolRegistry(), tasks = new SubagentTaskStore(); let round = 0, approvals = 0;
    const host = new InMemoryRuntimeHost({ toolRegistry: registry, subagentTaskStore: tasks, remoteAgents: {
      list: async () => [{ id: connection.id, name: 'Worker', agentId: f.service.info().id }],
      run: (input, signal, onAccepted) => runRemoteSubagent(manager, input, signal, { onAccepted }),
      control: (input, signal) => callRemoteWorker(manager, 'agents.control', input, signal),
    }, provider: { async *stream(request) {
      assert.ok(++round < 15, 'approval must resume the existing child without a polling loop');
      let call;
      const task = tasks.list('parent')[0], permission = task?.observation?.interactions.find(item => item.kind === 'permission');
      if (!task) call = ['subagent', { prompt: 'Read the fixture', target_agent: connection.id }];
      else if (permission && !approvals) {
        assert.equal(permission.authority, 'parent_delegate'); approvals++;
        call = ['subagent', { task_id: task.taskId, response: { kind: 'permission', interactionId: permission.interactionId,
          actionDigest: permission.actionDigest, decision: 'allow_once' } }];
      } else if (task.status === 'running') call = ['wait', { task_ids: [task.taskId] }];
      const base = { protocol: 'bush.model_event.v1', requestId: request.requestId, createdAt: new Date().toISOString() };
      yield call ? { ...base, sequence: 0, kind: 'tool_call_delta', index: 0, toolCallId: `call-${round}`, nameDelta: call[0], argumentsDelta: JSON.stringify(call[1]) }
        : { ...base, sequence: 0, kind: 'text_delta', delta: 'Child completed.' };
      yield { ...base, sequence: 1, kind: 'response_completed', finishReason: call ? 'tool_calls' : 'stop' };
    } } });
    fixtureCleanup(t, () => host.sendCommand({ kind: 'runtime.shutdown', payload: {} }));
    const terminal = await host.runSessionTurn({ protocol: 'bush.session_turn_request.v1', requestId: 'parent-request', sessionId: 'parent', turnId: 'parent-turn',
      model: 'fixture', prefixMessages: [], inputMessages: [{ messageId: 'user', message: { role: 'user', content: 'Read the remote fixture' } }],
      tools: registry.definitions(), permissionMode: 'ask_for_approval', metadata: { subagentPermissionRouting: 'parent', individuation: { habits: false, predictions: false } },
    }, { signal: AbortSignal.any([t.signal, AbortSignal.timeout(20000)]) });
    assert.equal(terminal.payload.status, 'completed', JSON.stringify(terminal.payload));
    assert.equal(approvals, 1); assert.equal(tasks.list('parent').length, 1);
    assert.equal(tasks.list('parent')[0].status, 'completed');
    assert.equal(f.model.calls.length, 2); assert.match(JSON.stringify(f.model.calls[1]), /parent-approved fixture/);
    const task = tasks.list('parent')[0];
    const events = await f.service.call('runtime.command', { kind: 'runtime.list_turn_events', payload: { sessionId: task.childSessionId, turnId: task.childTurnId } });
    assert.equal(events.filter(event => event.kind === 'permission_answered').length, 1);
    assert.equal(events.find(event => event.kind === 'permission_requested').payload.permissionRouting, 'parent');
  });
});

test('worker queue and insert retain order, exact run identity and role revision', async t => {
  const gate = Promise.withResolvers(); let calls = 0;
  const f = await openService(t, 'worker-queue', () => ++calls <= 2 ? gate.promise : Promise.resolve());
  const request = workerInput('queue', { worker: { id: 'writer', revision: 2, name: 'Writer', instructions: 'Keep the original layout.' } });
  try {
    await f.service.call('delegation.submit', request);
    await until(() => f.model.calls.length, n => n === 1);
    await assert.rejects(f.service.call('delegation.submit', { ...request, queue: true }), /different queue delivery/);
    await assert.rejects(f.service.call('delegation.submit', { ...request, taskId: 'replacement', turnId: 'turn-replacement' }), /still active/);
    const queued = await workerControl(f.service, request, { operation: 'message', delivery: 'queue', messageId: 'queue-1', text: 'Now review the result.' });
    assert.equal(queued.status, 'queued');
    assert.equal((await f.service.call('chat.jobs')).length, 2); assert.equal(f.model.calls.length, 1);
    const insert = { operation: 'message', delivery: 'insert', messageId: 'insert-1', text: 'Keep the chart labels too.' };
    const receipt = await workerControl(f.service, request, insert);
    assert.equal(receipt.accepted, true); assert.equal(receipt.applied, false);
    assert.equal(receipt.receipt.modelRequestInterrupted, true);
    await until(() => f.model.calls.length, n => n === 2);
    assert.match(JSON.stringify(f.model.calls[1].input), /Keep the chart labels/);
    assert.doesNotMatch(JSON.stringify(f.model.calls[1].input), /Now review the result/);
    assert.deepEqual(await workerControl(f.service, request, insert), receipt);
    gate.resolve();
    await until(() => f.service.call('chat.jobs'), jobs => jobs.every(job => job.status === 'completed'));
    await assert.rejects(workerControl(f.service, request, { ...insert, messageId: 'late-insert' }), /stale_target/);
    const snapshot = await f.service.call('sessions.get', { sessionId: request.sessionId });
    assert.equal(snapshot.metadata.remoteWorker.revision, 2);
    assert.equal(f.model.calls.length, 3);
    assert.match(JSON.stringify(f.model.calls[2].input), /Now review the result/);
    await assert.rejects(f.service.call('delegation.submit', { ...request, taskId: 'changed-role', turnId: 'turn-changed-role', worker: { ...request.worker, revision: 4 } }), /original registered role/);
  } finally { gate.resolve(); await f.service.close(); }
});

test('remote result preserves explicit child submission and execution facts with exact turn ownership', async () => {
  const request = { ...workerInput('submission'), connectionId: 'worker', agentId: 'instance' };
  const submission = { status: 'submitted', summary: 'Agent decision', artifacts: ['remote:/report.md'], checks: [] };
  let receiptTurn = request.turnId;
  const manager = {
    connect: async () => ({ id: 'instance', capabilities: { delegation: true } }),
    call: async (_id, operation) => {
      if (operation === 'delegation.submit') return {};
      if (operation === 'chat.jobs') return [{ id: request.taskId, sessionId: request.sessionId, turnId: request.turnId, status: 'completed', delegation: { parentSessionId: request.parentSessionId } }];
      if (operation === 'sessions.get') return { sessionId: request.sessionId, metadata: { delegationOwner: request.parentSessionId }, turns: [{ turnId: request.turnId,
        status: 'completed', reason: 'model_completed', createdAt: 'start', completedAt: 'end', usage: {}, messages: [
          { message: { role: 'assistant', content: '', toolCalls: [{ id: 'submit', name: 'team_submit', argumentsText: JSON.stringify(submission) }] } },
          { message: { role: 'tool', toolCallId: 'submit', content: JSON.stringify({ protocol: 'bush.team_submission.v1', sessionId: request.sessionId, turnId: receiptTurn, submission }) } },
          { message: { role: 'assistant', content: 'Finished', toolCalls: [] } },
        ] }] };
      assert.fail(operation);
    },
    async *events() { assert.fail('already complete'); },
  };
  const result = await runRemoteSubagent(manager, request);
  assert.deepEqual(result.submission, submission); assert.equal(result.diagnostics.toolCalls, 1);
  receiptTurn = 'previous-turn';
  assert.equal((await runRemoteSubagent(manager, request)).submission, undefined);
});

test('a real HTTP worker preserves the failed model request in its child receipt and history', async t => {
  const root = await directory(t), model = await modelFixture(t, 0, undefined, false, 1);
  const service = await openFixtureAgent(t, { dataRoot: root, env: { CARDBUSH_RUNTIME_PROVIDER_MAX_ATTEMPTS: '1' } });
  await service.call('product.command', { kind: 'models.update', config: { defaultModelId: 'fixture', models: [{
    id: 'fixture', provider: 'openai', model: 'fixture', apiKey: 'fixture-secret', baseURL: model.url,
  }] } });
  const token = 'remote-child-receipt-test-token-1234567890';
  const listener = await serveAgentHttp(service, { port: 0, token });
  fixtureCleanup(t, () => listener.close());
  const manager = new AgentConnectionManager(join(root, 'connections.json'), { encrypt: value => value, decrypt: value => value });
  fixtureCleanup(t, () => manager.close());
  const [connection] = await manager.save({ name: 'Worker', transport: 'http', url: `http://127.0.0.1:${listener.port}`, token });
  const request = { ...workerInput('failed-receipt'), connectionId: connection.id, agentId: service.info().id };
  const result = await callRemoteWorker(manager, 'agents.delegate', request);
  assert.equal(result.status, 'failed');
  assert.equal(result.finalResponse, '');
  assert.deepEqual(result.diagnostics.receipt, { failure: {
    stage: 'model_request', code: 'InvalidParameter', round: 1, httpStatus: 400, providerRequestId: 'worker-fixture-400',
  }, toolReceipts: [], terminals: [] });
  const read = { connectionId: connection.id, agentId: request.agentId, parentSessionId: request.parentSessionId, sessionId: request.sessionId };
  const snapshot = await callRemoteWorker(manager, 'agents.read-child', read);
  assert.deepEqual(snapshot.turns[0].childReceipt, result.diagnostics.receipt);
  await assert.rejects(callRemoteWorker(manager, 'agents.read-child', { ...read, sessionId: 'delegated-missing' }), { code: 'remote_child_history_unavailable' });
  await assert.rejects(callRemoteWorker(manager, 'agents.read-child', { ...read, parentSessionId: 'unrelated' }), { code: 'remote_child_history_forbidden' });
  assert.equal(model.calls.length, 1);
});

test('unavailable observation and unconfirmed cancellation never report a remote task as stopped', async () => {
  const request = { ...workerInput('network'), connectionId: 'worker', agentId: 'instance' };
  let attempts = 0;
  const manager = {
    connect: async () => ({ id: 'instance', capabilities: { delegation: true } }),
    call: async () => { attempts++; throw new AgentNetworkError('offline'); },
    async *events() { throw Error('unreachable'); },
  };
  const result = await runRemoteSubagent(manager, request, undefined, { attempts: 2, delayMs: 1 });
  assert.equal(result.status, 'unavailable'); assert.equal(attempts, 3);
  const abort = new AbortController();
  manager.call = async () => { abort.abort(); throw new AgentNetworkError('lost ack'); };
  const canceled = await runRemoteSubagent(manager, request, abort.signal);
  assert.equal(canceled.status, 'unavailable'); assert.match(canceled.errorMessage, /could not be confirmed/);
  let permanentCalls = 0;
  manager.call = async (_id, operation) => { permanentCalls++; if (operation === 'delegation.submit') return {}; throw new Error('access revoked'); };
  const revoked = await runRemoteSubagent(manager, request);
  assert.equal(revoked.status, 'unavailable'); assert.equal(permanentCalls, 2, 'a permanent read failure after acceptance must not retry or report remote failure');
});

test('a full worker receipt journal still permits stop and repeated cancellation reconciles state', async t => {
  const f = await openService(t, 'worker-full-journal', 20, { name: 'ask_parent', arguments: { text: 'Wait for the parent?' } });
  const request = workerInput('full-journal');
  await f.service.close();
  const path = join(f.root, 'agent.json'), state = JSON.parse(await readFile(path, 'utf8'));
  state.workerReceipts = Object.fromEntries(Array.from({ length: 10000 }, (_, index) => ['old-' + index, { input: '{}', state: 'applied', result: {} }]));
  await writeFile(path, JSON.stringify(state));
  const service = await AgentService.open({ dataRoot: f.root });
  try {
    await service.call('delegation.submit', request);
    await until(() => workerControl(service, request, { operation: 'observe' }), value => value.state === 'input_required');
    const cancel = { operation: 'cancel', messageId: 'stop' };
    await workerControl(service, request, cancel);
    const stopped = await until(() => workerControl(service, request, cancel), value => value.confirmed);
    assert.equal(stopped.state, 'stopped');
  } finally { await service.close(); }
});

for (const [admin, routing, delegateApproval] of [
  ['0', undefined, false], ['1', undefined, true],
  ['', 'parent', true], ['', 'user', false], ['1', 'user', false], ['0', 'parent', false],
]) test(`worker permissions respect the remote ceiling and task routing (admin=${admin || 'unset'}, route=${routing ?? 'legacy'})`, async t => {
  const root = await directory(t), outside = join(root, 'protected.txt'); await writeFile(outside, 'protected contents');
  const model = await modelFixture(t, 20, outside);
  const service = await openFixtureAgent(t, { dataRoot: join(root, 'worker'), env: { CARDBUSH_REMOTE_PARENT_APPROVAL: admin, CARDBUSH_REMOTE_PERMISSION_MODE: 'ask_for_approval' } });
  const request = workerInput('permission', { permissionMode: 'all_free', ...(routing ? { permissionRouting: routing } : {}) });
  try {
    await service.call('product.command', { kind: 'models.update', config: { defaultModelId: 'fixture', models: [{ id: 'fixture', provider: 'openai', model: 'fixture', apiKey: 'fixture', baseURL: model.url }] } });
    await service.call('delegation.submit', request);
    const waiting = await until(() => workerControl(service, request, { operation: 'observe' }), state => state.interactions.length > 0);
    const permission = waiting.interactions[0]; assert.equal(permission.kind, 'permission');
    assert.equal(permission.authority, delegateApproval ? 'parent_delegate' : 'human_required');
    const escalated = routing === 'parent' && admin === '0';
    assert.equal(permission.escalationReason, escalated ? 'remote_policy_requires_human' : undefined);
    assert.equal(service.info().capabilities.workerInteraction.permissionRouting, true);
    await assert.rejects(service.call('delegation.submit', { ...request, permissionRouting: (routing ?? (admin === '1' ? 'parent' : 'user')) === 'parent' ? 'user' : 'parent' }), /different permission routing/);
    const events = await service.call('runtime.command', { kind: 'runtime.list_turn_events', payload: { sessionId: request.sessionId, turnId: request.turnId } });
    const pending = events.find(event => event.kind === 'permission_requested');
    assert.equal(pending.sessionId, request.sessionId, 'remote approvals remain in the child journal on the remote host');
    assert.equal(pending.payload.permissionRouting, delegateApproval ? 'parent' : 'user');
    assert.equal(pending.payload.permissionEscalationReason, permission.escalationReason);
    assert.equal(pending.payload.subagentTaskId, request.taskId);
    assert.equal(JSON.parse(await readFile(join(root, 'worker', 'agent.json'), 'utf8')).jobs[0].input.permissionMode, 'ask_for_approval', 'parent full access cannot raise the remote ceiling');
    const response = { operation: 'respond', messageId: 'permission-1', response: { kind: 'permission', interactionId: permission.interactionId, actionDigest: permission.actionDigest, decision: 'allow_once' } };
    await assert.rejects(workerControl(service, request, { ...response, response: { ...response.response, actionDigest: 'sha256:' + '0'.repeat(64) } }), /action_changed/);
    await assert.rejects(workerControl(service, request, { ...response, response: { kind: 'answer', interactionId: permission.interactionId, text: 'Approved' } }), /structured_permission/);
    if (delegateApproval) {
      await workerControl(service, request, response);
      await workerControl(service, request, response); // Same receipt cannot grant access twice.
    }
    else {
      await assert.rejects(workerControl(service, request, response), /human_authority/);
      if (escalated) await service.call('runtime.command', { kind: 'runtime.answer_permission', payload: {
        protocol: 'bush.runtime_permission_answer.v1', permissionId: permission.interactionId, answerId: 'human-answer',
        decision: 'allow_once', grantedCapabilityIds: pending.payload.requestedCapabilityIds, answeredBy: 'parent', // The human endpoint owns attribution.
      } });
      else await workerControl(service, request, { ...response, response: { ...response.response, decision: 'deny' } });
    }
    let terminal;
    for await (const event of service.eventStream({ sessionId: request.sessionId, turnId: request.turnId }, t.signal)) {
      if (event.kind === 'turn_terminal') terminal = event;
    }
    assert.equal(terminal?.payload.status, 'completed', JSON.stringify(terminal));
    await until(() => service.call('chat.jobs'), jobs => jobs[0]?.status === 'completed');
    if (delegateApproval || escalated) assert.match(JSON.stringify(model.calls[1]), /protected contents/);
    else assert.doesNotMatch(JSON.stringify(model.calls[1]), /protected contents/);
    const resolved = await service.call('runtime.command', { kind: 'runtime.list_turn_events', payload: { sessionId: request.sessionId, turnId: request.turnId } });
    const answers = resolved.filter(event => ['permission_answered', 'permission_rejected'].includes(event.kind));
    assert.equal(answers.length, 1);
    assert.equal(answers[0].payload.answeredBy, escalated ? 'user' : 'parent');
    if (!delegateApproval && !escalated) {
      assert.equal(answers[0].payload.reason, 'parent_rejected');
      assert.match(JSON.stringify(model.calls[1]), /parent Agent rejected/);
    }
    assert.equal((await workerControl(service, request, { operation: 'observe' })).interactions.length, 0);
    if (routing) {
      await workerControl(service, request, { operation: 'message', delivery: 'queue', messageId: 'continue', text: 'Continue the same task' });
      const jobs = await service.call('chat.jobs');
      assert.equal(jobs[1].delegation.permissionRouting, routing, 'queued continuation retains the selected routing');
      await until(() => service.call('chat.jobs'), jobs => jobs[1]?.status === 'completed');
    }
  } finally { await service.close(); }
});

for (const guide of [false, true]) test(`Runtime-owned collaboration turns retain the service queue and accept ${guide ? 'guidance' : 'subsequent human turns'}`, async t => {
  const gate = Promise.withResolvers(); let dispatches = 0;
  const f = await openService(t, 'native-coordination', () => ++dispatches === 1 ? gate.promise : Promise.resolve(), undefined, false, resolve('assets'));
  let native;
  try {
    await f.service.call('sessions.create', { sessionId: 'native' });
    const selected = await f.service.product.resolveSubagentModel('fixture');
    const request = createProductAgentTurnRequest({ requestId: 'peer-request', sessionId: 'native', turnId: 'peer-turn', messageId: 'peer-message', createdAt: new Date().toISOString(),
      userText: 'Coordinate the existing task', model: selected.model, providerBinding: selected.binding, tools: [], permissionMode: 'ask_for_approval' });
    request.metadata.peerMessageWake = true;
    native = f.service.runtime.runOwnedCommand({ kind: 'runtime.run_session_turn', payload: request }, new AbortController().signal);
    await until(() => f.model.calls.length, count => count === 1);
    const status = await f.service.call('runtime.command', { kind: 'plugin.agentchatroom.session_status', payload: { sessionId: 'native' } });
    assert.equal(status.activeTurnId, 'peer-turn');
    const queued = await f.service.call('chat.send', { ...input('native', 'queued-native', 'Check the revised contract'), queueOnly: true });
    await pause(150);
    assert.equal((await f.service.call('chat.jobs')).find(item => item.id === queued.id).status, 'queued', 'native work must not fail or consume a queued human message');
    if (guide) {
      await f.service.call('chat.queue', { action: 'guide', id: queued.id, turnId: 'peer-turn', mode: 'interrupt_and_continue' });
      await native;
      const job = (await f.service.call('chat.jobs')).find(item => item.id === queued.id);
      assert.equal(job.guidance.applied, true);
      assert.equal(job.status, 'stopped');
      const saved = await f.service.call('sessions.get', { sessionId: 'native' });
      assert.equal(saved.turns.length, 1);
      assert.match(JSON.stringify(f.model.calls[1].input), /Check the revised contract/);
    } else {
      gate.resolve(); await native;
      await until(() => f.service.call('chat.jobs'), jobs => jobs.find(item => item.id === queued.id)?.status === 'completed');
      assert.equal((await f.service.call('sessions.get', { sessionId: 'native' })).turns.length, 2);
    }
    assert.equal(f.model.calls.length, 2);
  } finally { gate.resolve(); await native?.catch(() => {}); await f.service.close(); }
});

test('prompt context stays out of public job text while queued and executing', async t => {
  const f = await openService(t, 'prompt-context');
  try {
    await f.service.call('sessions.create', { sessionId: 'context' });
    await f.service.call('chat.queue', { action: 'lock', sessionId: 'context', locked: true });
    const context = [{ kind: 'preview-selection', requestId: 'selection', content: 'Internal locator: h1 in C:/slides.pptx' }];
    const job = await f.service.call('chat.send', { ...input('context', 'context-request', '修改选区\n\n' + context[0].content), queueOnly: true,
      userMessageMetadata: { composerReferenceContent: '修改选区', promptContext: context } });
    const queued = (await f.service.call('chat.jobs', { sessionId: 'context' })).find(item => item.id === job.id);
    assert.equal(queued.text, '修改选区'); assert.deepEqual(queued.userMessageMetadata.promptContext, context);
    await f.service.call('chat.queue', { action: 'guide', id: job.id });
    await until(() => f.service.call('chat.jobs'), jobs => jobs.find(item => item.id === job.id)?.status === 'completed');
    assert.ok(JSON.stringify(f.model.calls[0]).includes('Internal locator'));
    const saved = await f.service.call('sessions.get', { sessionId: 'context' });
    const user = saved.turns[0].messages.find(item => item.message.role === 'user' && !item.message.visibility);
    assert.equal(user.metadata.composerReferenceContent, '修改选区'); assert.deepEqual(user.metadata.promptContext, context);
  } finally { await f.service.close(); }
});

for (const queued of [false, true]) test(`immediate guidance aborts remote inference and continues without releasing the old response (${queued ? 'queue' : 'direct'})`, async t => {
  const release = Promise.withResolvers(); let dispatches = 0;
  const f = await openService(t, 'immediate-guidance', () => ++dispatches === 1 ? release.promise : Promise.resolve());
  try {
    await f.service.call('sessions.create', { sessionId: 'immediate' });
    const job = await f.service.call('chat.send', input('immediate', 'active-immediate'));
    await until(() => f.model.calls.length, count => count === 1);
    const command = queued ? { operation: 'chat.queue', payload: { action: 'guide', id: 'queued-immediate', turnId: job.turnId, mode: 'interrupt_and_continue' } } :
      { operation: 'runtime.command', payload: { kind: 'runtime.enqueue_guidance', payload: {
        protocol: 'bush.runtime_guidance.v1', sessionId: 'immediate', turnId: job.turnId, messageId: 'direct-immediate',
        content: 'Use the new scope', createdAt: new Date().toISOString(), mode: 'interrupt_and_continue' } } };
    if (queued) await f.service.call('chat.send', { ...input('immediate', 'queued-immediate', 'Use the new scope'), queueOnly: true });
    await f.service.call(command.operation, command.payload);
    await until(() => f.service.call('chat.jobs'), jobs => jobs.find(item => item.id === job.id)?.status === 'completed');
    await f.service.call(command.operation, command.payload); // retry after completion must only acknowledge
    assert.equal(f.model.calls.length, 2);
    assert.match(JSON.stringify(f.model.calls[1].input), /Use the new scope/);
    assert.equal(f.model.calls[1].previous_response_id, undefined);
    const history = await f.service.call('sessions.get', { sessionId: 'immediate' });
    assert.equal(history.turns.length, 1);
    assert.equal(history.turns[0].messages.filter(message => message.message.name === 'turn_guidance').length, 1);
    assert.equal(history.turns[0].messages.some(message => message.message.content === 'answer-1'), false);
    if (queued) {
      const saved = (await f.service.call('chat.jobs')).find(item => item.id === 'queued-immediate');
      assert.equal(saved.guidance.mode, 'interrupt_and_continue'); assert.equal(saved.guidance.applied, true);
    }
  } finally { release.resolve(); await f.service.close(); }
});

test('an Agent can delete an idle conversation while another task keeps running', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { service, model } = await openService(t, 'scoped deletion', () => gate);
  try {
    for (const sessionId of ['running', 'idle', 'idle-runtime']) await service.call('sessions.create', { sessionId });
    const job = await service.call('chat.send', input('running', 'deletion-loop'));
    await until(async () => model.calls.length, count => count === 1);
    await assert.rejects(service.call('sessions.delete', { sessionId: 'running' }), /finish|stop/);
    assert.equal((await service.call('sessions.delete', { sessionId: 'idle' })).deleted, true);
    assert.equal((await service.call('runtime.command', { kind: 'runtime.delete_session', payload: { sessionId: 'idle-runtime' } })).deleted, true);
    assert.equal((await service.call('chat.jobs', { sessionId: 'running' }))[0].status, 'running');
    release();
    await until(() => service.call('chat.jobs'), jobs => jobs.find(item => item.id === job.id)?.status === 'completed');
  } finally { release(); await service.close(); }
});

test('explicit history deletion clears service jobs and presentation, survives restart and preserves settings', async t => {
  const f = await openService(t, 'history-cleanup', 0);
  const root = f.root;
  try {
    for (const sessionId of ['delete-ui', 'delete-runtime', 'keep-until-clear']) {
      await f.service.call('sessions.create', { sessionId });
      await f.service.call('sessions.rename', { sessionId, title: `Saved ${sessionId}` });
      const job = await f.service.call('chat.send', input(sessionId, `job-${sessionId}`));
      await until(() => f.service.call('chat.jobs'), jobs => jobs.find(item => item.id === job.id)?.status === 'completed');
    }
    const settings = await readFile(join(root, 'config/models.json'), 'utf8');
    await f.service.call('sessions.delete', { sessionId: 'delete-ui' });
    await f.service.call('runtime.command', { kind: 'runtime.delete_session', payload: { sessionId: 'delete-runtime' } });
    assert.deepEqual((await f.service.call('chat.jobs')).map(job => job.sessionId), ['keep-until-clear']);
    let saved = JSON.parse(await readFile(join(root, 'agent.json'), 'utf8'));
    assert.deepEqual(Object.keys(saved.sessions), ['keep-until-clear']);
    const result = await f.service.call('runtime.command', { kind: 'runtime.clear_sessions', payload: {} });
    assert.deepEqual(result.errors, []);
    assert.deepEqual(await f.service.call('chat.jobs'), []);
    saved = JSON.parse(await readFile(join(root, 'agent.json'), 'utf8'));
    assert.deepEqual(saved.sessions, {}); assert.deepEqual(saved.jobs, []);
    assert.equal(await readFile(join(root, 'config/models.json'), 'utf8'), settings);
    await f.service.close();
    const reopened = await AgentService.open({ dataRoot: root, env: { CARDBUSH_RUNTIME_PROVIDER_MAX_ATTEMPTS: '1' } });
    try {
      assert.deepEqual(await reopened.call('chat.jobs'), []);
      assert.deepEqual(await reopened.call('sessions.list', { projection: 'summary' }), []);
    } finally { await reopened.close(); }
  } finally { await f.service.close(); }
});

test('busy automatic configuration sync preserves the active runtime and queued turns, then applies after both finish', async t => {
  let release; const gate = new Promise(resolve => { release = resolve; });
  const f = await openService(t, 'deferred configuration', () => gate);
  const token = 'offline-configuration-'.repeat(3);
  const server = await serveAgentHttp(f.service, { token, port: 0 });
  const client = new AgentHttpClient('http://127.0.0.1:' + server.port, token);
  let packs = 0;
  const manager = new AgentConnectionManager(join(f.root, 'connections.json'), { encrypt: v => v, decrypt: v => v }, {
    configurationRetryMs: 20, sharedConfiguration: async settings => {
      packs++;
      return packSharedConfiguration({ roots: [], instructions: 'Rules applied only after task completion.',
        models: { defaultModelId: 'fixture', models: [{ id: 'fixture', provider: 'openai', model: 'fixture', apiKey: 'fixture-secret', baseURL: f.model.url }] },
        apps: { serviceEnabled: true, plugins: [] }, mcp: { servers: [] }, subagents: {},
      }, join(f.root, 'desktop-source'), settings);
    },
  });
  try {
    const [connection] = await manager.save({ name: 'Fixture', transport: 'http', url: 'http://127.0.0.1:' + server.port, token });
    await f.service.call('sessions.create', { sessionId: 'busy-sync' });
    await f.service.call('chat.send', input('busy-sync', 'active-job'));
    await until(async () => f.model.calls.length, count => count === 1);
    await assert.rejects(client.call('configuration.sync', { action: 'begin', digest: 'a'.repeat(64), size: 1 }),
      error => error instanceof AgentHttpError && error.code === 'agent_busy');
    await manager.call(connection.id, 'conversation.catalog');
    await manager.call(connection.id, 'chat.send', input('busy-sync', 'queued-job'));
    await pause(80);
    assert.equal(packs, 0); assert.equal(f.model.calls.length, 1);
    const jobs = await f.service.call('chat.jobs');
    assert.equal(jobs.find(job => job.id === 'active-job').status, 'running');
    assert.equal(jobs.find(job => job.id === 'queued-job').status, 'queued');
    assert.equal((await manager.list())[0].configurationError, undefined);
    release();
    await until(() => f.service.call('chat.jobs'), jobs => jobs.length === 2 && jobs.every(job => job.status === 'completed'));
    await until(() => f.service.instructions.read(), rules => rules.content === 'Rules applied only after task completion.');
    assert.equal(packs, 1); assert.equal(f.model.calls.length, 2);
    assert.equal((await manager.list())[0].configurationError, undefined);
  } finally { release(); client.close(); await manager.close(); await server.close(); await f.service.close(); }
});

test('sandbox settings on the Agent enable installed isolation and persist an explicit opt-out across restart', async t => {
  const root = await directory(t);
  const model = await modelFixture(t, 20, { name: 'terminal_exec', arguments: {
    command: 'echo sandbox-settings-ok', cwd: '', shell: process.platform === 'win32' ? 'cmd' : 'posix', yield_time_ms: 30000,
  } });
  const options = { dataRoot: root, env: { CARDBUSH_EXECUTION_SANDBOX: 'auto', CARDBUSH_RUNTIME_PROVIDER_MAX_ATTEMPTS: '1' } };
  let service = await AgentService.open(options);
  try {
    assert.equal(service.info().capabilities.sandboxSettings, true);
    const status = await service.call('product.command', { kind: 'sandbox.get' });
    assert.equal(status.state, 'ready', JSON.stringify(status)); assert.equal(status.enabled, true);
    await service.call('product.command', { kind: 'models.update', config: { defaultModelId: 'fixture', models: [{ id: 'fixture', provider: 'openai', model: 'fixture', apiKey: 'fixture-secret', baseURL: model.url }] } });
    await service.call('sessions.create', { sessionId: 'sandbox-settings' });
    const job = await service.call('chat.send', input('sandbox-settings', 'sandbox-settings-first'));
    await until(() => service.call('chat.jobs'), jobs => jobs.find(item => item.id === job.id)?.status === 'completed');
    const records = await service.call('runtime.command', { kind: 'runtime.list_turn_tool_executions', payload: { sessionId: 'sandbox-settings', turnId: job.turnId } });
    assert.equal(records[0].result.exitCode, 0);
    assert.ok(records[0].result.sandbox, 'actual worker reads host-owned sandbox settings');
    const events = await service.call('chat.events', { sessionId: 'sandbox-settings', turnId: job.turnId, waitMs: 1, limit: 200 });
    assert.ok(!events.events.some(event => event.kind === 'permission_requested'));
    assert.ok(events.events.filter(event => event.kind === 'provider_input_observed').every(event => !event.payload.frozenPrefixBreak));
    await service.call('product.command', { kind: 'sandbox.update', enabled: false });
    await service.close(); service = await AgentService.open(options);
    assert.equal((await service.call('product.command', { kind: 'sandbox.get' })).enabled, false);
  } finally { await service.close(); }
});

test('Agent preserves an explicit host search executable through its Worker without falling back', async t => {
  // Searching the service data root would hit the private asset guard before reaching the Worker.
  const root = await directory(t), workspace = await directory(t), missing = join(root, 'not-installed-rg.exe');
  const model = await modelFixture(t, 20, { name: 'search_file_content', arguments: { path: workspace, query: 'needle' } });
  const previous = process.env.CARDBUSH_RG_PATH; process.env.CARDBUSH_RG_PATH = missing;
  let service;
  try { service = await AgentService.open({ dataRoot: root, env: { CARDBUSH_RUNTIME_PROVIDER_MAX_ATTEMPTS: '1' } }); }
  finally { if (previous === undefined) delete process.env.CARDBUSH_RG_PATH; else process.env.CARDBUSH_RG_PATH = previous; }
  try {
    await service.call('product.command', { kind: 'models.update', config: { defaultModelId: 'fixture', models: [{ id: 'fixture', provider: 'openai', model: 'fixture', apiKey: 'fixture-secret', baseURL: model.url }] } });
    await service.call('sessions.create', { sessionId: 'search-environment' });
    const job = await service.call('chat.send', { ...input('search-environment', 'search-env-turn'), permissionMode: 'all_free' });
    await until(() => service.call('chat.jobs'), jobs => jobs[0]?.status === 'completed');
    const records = await service.call('runtime.command', { kind: 'runtime.list_turn_tool_executions', payload: { sessionId: 'search-environment', turnId: job.turnId } });
    assert.equal(records[0].error?.code, 'workspace_search_unavailable', JSON.stringify(records));
  } finally { await service.close(); }
});

test('cloud Runtime retains the deployment sandbox policy even for a full-control turn', async t => {
  const root = await directory(t), workspace = await directory(t);
  const marker = join(workspace, 'must-not-exist.txt');
  const model = await modelFixture(t, 20, { name: 'terminal_exec', arguments: {
    command: 'echo unexpected>must-not-exist.txt', cwd: workspace, yield_time_ms: 1, shell: process.platform === 'win32' ? 'cmd' : 'posix',
  } });
  const previous = process.env.CARDBUSH_EXECUTION_SANDBOX;
  process.env.CARDBUSH_EXECUTION_SANDBOX = 'required';
  let service;
  try { service = await AgentService.open({ dataRoot: root, env: { CARDBUSH_RUNTIME_PROVIDER_MAX_ATTEMPTS: '1' } }); }
  finally { if (previous === undefined) delete process.env.CARDBUSH_EXECUTION_SANDBOX; else process.env.CARDBUSH_EXECUTION_SANDBOX = previous; }
  try {
    await service.call('product.command', { kind: 'models.update', config: { defaultModelId: 'fixture', models: [{ id: 'fixture', provider: 'openai', model: 'fixture', apiKey: 'fixture-secret', baseURL: model.url }] } });
    await service.call('sessions.create', { sessionId: 'sandbox' });
    await service.call('chat.send', { ...input('sandbox', 'sandbox-turn'), permissionMode: 'all_free' });
    await until(() => service.call('chat.jobs'), jobs => jobs[0]?.status === 'completed');
    assert.ok(model.calls.length >= 2, 'model receives the tool result');
    assert.match(JSON.stringify(model.calls[1].input), /sandbox_policy_invalid|sandbox_unavailable|sandbox_host_limit/);
    await assert.rejects(readFile(marker), { code: 'ENOENT' });
  } finally { await service.close(); }
});

for (const compatibility of [false, true]) test(`remote guidance appends within the active turn, keeps cache prefixes and deduplicates retries (${compatibility ? 'compatibility' : 'native'})`, async t => {
  const f = await openService(t, 'remote-guidance', 1200, undefined, compatibility);
  const probeRequests = compatibility ? 1 : 0;
  const token = 'fixture-guidance-token-for-isolated-tests';
  const http = await serveAgentHttp(f.service, { host: '127.0.0.1', port: 0, token });
  const client = new AgentHttpClient(`http://127.0.0.1:${http.port}`, token);
  try {
    await client.call('sessions.create', { sessionId: 'guidance' });
    const userTimeZone = 'America/Los_Angeles';
    const job = await client.call('chat.send', { ...input('guidance', 'first', 'Initial request'), userMessageMetadata: { userTimeZone } });
    await until(() => f.model.calls.length, count => count === 1 + probeRequests);
    const guidanceAt = new Date(Date.parse(job.createdAt) + 86400000).toISOString();
    const timeContext = createTurnTimeContext({ createdAt: guidanceAt, timeZone: userTimeZone });
    const command = { kind: 'runtime.enqueue_guidance', payload: { protocol: 'bush.runtime_guidance.v1', sessionId: 'guidance', turnId: job.turnId,
      messageId: 'same-guidance', content: 'Adjust the result.', createdAt: guidanceAt, metadata: { userTimeZone, timeContext } } };
    assert.equal((await client.call('runtime.command', command)).accepted, true);
    await until(() => f.model.calls.length, count => count === 2 + probeRequests);
    assert.equal((await client.call('runtime.command', command)).accepted, true, 'receipt retry after queue drain acknowledges the original guidance');
    await until(() => client.call('chat.jobs'), jobs => jobs[0].status === 'completed');
    assert.equal((await client.call('runtime.command', command)).accepted, true, 'late retry after completion is also idempotent');
    const snapshot = await client.call('sessions.get', { sessionId: 'guidance' });
    const guidance = snapshot.turns[0].messages.filter(message => message.message.name === 'turn_guidance');
    assert.equal(snapshot.turns.length, 1); assert.equal(guidance.length, 1); assert.equal(f.model.calls.length, 2 + probeRequests);
    assert.equal(guidance[0].messageId, command.payload.messageId);
    const [before, after] = f.model.calls.slice(probeRequests);
    assert.deepEqual(after.tools, before.tools, 'guidance does not alter tool declarations');
    assert.deepEqual(after.input.slice(0, before.input.length), before.input, 'guidance appends after the complete previous request prefix');
    const initialTimeContext = createTurnTimeContext({ createdAt: job.createdAt, timeZone: userTimeZone });
    const clocks = snapshot.turns[0].messages.filter(item => item.message.name === 'turn_runtime_context');
    assert.equal(clocks.length, 2, 'one snapshot for submission and one for guidance, regardless of retries');
    assert.ok(clocks[0].message.content.includes(initialTimeContext));
    assert.equal(clocks[1].message.content, timeContext);
    assert.ok(clocks.every(item => item.message.role === 'user' && item.message.visibility === 'internal'));
    assert.ok(JSON.stringify(before.input).includes(JSON.stringify(initialTimeContext).slice(1, -1)), 'client time zone reaches actual provider input');
    assert.ok(JSON.stringify(after.input).includes(JSON.stringify(timeContext).slice(1, -1)));
    const replay = await client.call('chat.events', { sessionId: 'guidance', turnId: job.turnId, waitMs: 1 });
    assert.equal(replay.events.filter(event => event.kind === 'guidance_applied').length, 1);
    const observations = replay.events.filter(event => ['cache_chain_observed', 'provider_input_observed'].includes(event.kind));
    assert.ok(observations.length >= 4);
    const appliedSequence = replay.events.find(event => event.kind === 'guidance_applied').sequence;
    const afterGuidance = observations.filter(event => event.sequence > appliedSequence);
    assert.ok(afterGuidance.length >= 2);
    assert.ok(afterGuidance.every(event => !event.payload.frozenPrefixBreak),
      'guidance must preserve the established native/compatibility prefix after initial provider capability negotiation');
    if (compatibility) assert.ok(snapshot.turns[0].messages.some(message => message.message.providerReplay?.data.compatibilityMode === true), 'fixture actually exercised compatibility mode');
    const restored = await client.call('runtime.command', { kind: 'runtime.get_user_message', payload: { sessionId: 'guidance', turnId: job.turnId, messageId: guidance[0].messageId } });
    assert.equal(restored.message.content, command.payload.content);
  } finally { client.close(); await http.close(); await f.service.close(); }
});

test('cloud reasoning and output settings reach the provider and model limits survive service restart', async t => {
  const f = await openService(t, 'model-settings'); let service = f.service;
  try {
    const original = await service.call('product.command', { kind: 'models.get' });
    const config = { ...original, models: original.models.map(model => ({ ...model, apiKey: '', maxContextTokens: 64000, maxCompletionTokens: 16384 })) };
    await assert.rejects(service.call('product.command', { kind: 'models.update', config: {
      ...config, models: config.models.map(model => ({ ...model, maxCompletionTokens: 64000 })),
    } }), /less than/);
    const saved = await service.call('product.command', { kind: 'models.update', config });
    assert.equal(saved.models[0].hasApiKey, true, 'blank key retains the server credential');
    assert.equal(saved.models[0].maxCompletionTokens, 16384);
    await service.call('sessions.create', { sessionId: 'settings' });
    await service.call('chat.send', { ...input('settings', 'no-reasoning'), reasoningEffort: 'none', planEnabled: false, conversationStyle: { mode: 'concise', customTone: '' } });
    await until(() => service.call('chat.jobs'), jobs => jobs.find(job => job.id === 'no-reasoning')?.status === 'completed');
    assert.deepEqual(f.model.calls[0].reasoning, { effort: 'none' });
    assert.equal(service.info().capabilities.sharedSettings, true);
    assert.match(JSON.stringify(f.model.calls[0].input), /Mode: concise/, 'shared response style reaches the model');
    assert.equal(f.model.calls[0].max_output_tokens, 16384);
    await service.close(); service = await AgentService.open({ dataRoot: f.root });
    const restored = await service.call('product.command', { kind: 'models.get' });
    assert.equal(restored.models[0].maxContextTokens, 64000); assert.equal(restored.models[0].maxCompletionTokens, 16384);
    await service.call('chat.send', { ...input('settings', 'high-reasoning'), reasoningEffort: 'high', planEnabled: false });
    await until(() => service.call('chat.jobs'), jobs => jobs.find(job => job.id === 'high-reasoning')?.status === 'completed');
    assert.deepEqual(f.model.calls[1].reasoning, { effort: 'high' });
    assert.equal(f.model.calls[1].max_output_tokens, 16384);
  } finally { await service.close(); }
});

test('conversation presentation survives restart and stays independent of active Runtime metadata', async t => {
  const f = await openService(t, 'presentation', 500); let service = f.service;
  try {
    await service.call('sessions.create', { sessionId: 'presentation', title: '新对话' });
    const job = await service.call('chat.send', input('presentation', 'first-title', '帮我检查服务器日志'));
    await until(() => f.model.calls.length, count => count === 1);
    assert.equal((await service.call('sessions.list'))[0].metadata.title, '帮我检查服务器日志');
    const listed = (await service.call('sessions.list', { projection: 'summary' }))[0];
    assert.equal(listed.metadata.title, '帮我检查服务器日志'); assert.equal('turns' in listed, false);
    const raw = await service.call('runtime.command', { kind: 'runtime.get_session', payload: { sessionId: 'presentation' } });
    await service.call('sessions.rename', { sessionId: 'presentation', title: '自定义标题' });
    await service.call('sessions.update', { sessionId: 'presentation', pinned: true, archived: true, forcedUnread: true, readAt: '2026-09-01T00:00:00.000Z' });
    await Promise.all([
      service.call('sessions.update', { sessionId: 'presentation', individuation: { habits: true } }),
      service.call('sessions.update', { sessionId: 'presentation', individuation: { predictions: true } }),
    ]);
    await assert.rejects(service.call('sessions.update', { sessionId: 'presentation', individuation: { habits: 'on' } }));
    const after = await service.call('runtime.command', { kind: 'runtime.get_session', payload: { sessionId: 'presentation' } });
    assert.deepEqual(after.metadata, raw.metadata, 'presentation does not mutate active model metadata');
    assert.equal(after.revision, raw.revision);
    const done = await until(() => service.call('chat.jobs'), jobs => jobs[0].status === 'completed');
    assert.ok(Date.parse(done[0].startedAt) >= Date.parse(done[0].createdAt));
    assert.ok(Date.parse(done[0].completedAt) >= Date.parse(done[0].startedAt));
    assert.equal(done[0].turnId, job.turnId);
    assert.equal(f.model.titleCalls.length, 1, 'the first user message also requests a separate title');
    await service.close(); service = await AgentService.open({ dataRoot: f.root });
    const restored = await service.call('sessions.get', { sessionId: 'presentation' });
    assert.equal(restored.metadata.title, '自定义标题'); assert.equal(restored.metadata.pinned, true); assert.equal(restored.metadata.archived, true); assert.equal(restored.metadata.forcedUnread, true);
    assert.equal(restored.metadata.individuation.habits, true); assert.equal(restored.metadata.individuation.predictions, true);
    assert.equal(restored.metadata.individuation.eventTokenThreshold, 10000);
    const page = await service.call('runtime.command', { kind: 'runtime.get_session_history', payload: { sessionId: 'presentation', limit: 1 } });
    assert.equal(page.summary.metadata.title, '自定义标题'); assert.equal(page.snapshot.metadata.pinned, true);
    assert.equal(page.snapshot.turns.length, 1); assert.equal(page.summary.turnCount, 1);
    await service.call('sessions.update', { sessionId: 'presentation', archived: false, forcedUnread: false });
    const fork = await service.call('sessions.fork', { sessionId: 'presentation' });
    assert.equal(fork.turns.length, 1); assert.equal(fork.metadata.forkSourceSessionId, 'presentation');
    assert.equal(fork.turns[0].cacheChainState, undefined, 'a server-side conversation fork has its own cache chain');
    assert.notEqual(fork.metadata.runtimeWorkspace.workspaceDir, restored.metadata.runtimeWorkspace.workspaceDir);
    assert.deepEqual(fork.metadata.individuation, restored.metadata.individuation);
    await service.call('sessions.update', { sessionId: fork.sessionId, individuation: { habits: false } });
    assert.equal((await service.call('sessions.get', { sessionId: 'presentation' })).metadata.individuation.habits, true);
    assert.equal((await service.call('sessions.get', { sessionId: fork.sessionId })).metadata.individuation.predictions, true);
    assert.equal((await service.call('sessions.get', { sessionId: 'presentation' })).metadata.archived, false);
    // Recreate a previously stored, unnamed session from before title generation was introduced.
    const legacyDir = join(f.root, 'legacy-workspace');
    await mkdir(legacyDir);
    await service.call('runtime.command', { kind:'runtime.create_session', payload:{ sessionId:'legacy-title',
      metadata:{ title:'New conversation' }, workspace:{ mode:'direct', sourceDir:legacyDir } } });
    await service.call('chat.send', input('legacy-title', 'legacy-job', '恢复已有会话的标题'));
    await until(() => service.call('chat.jobs'), jobs => jobs.find(job => job.id === 'legacy-job')?.status === 'completed');
    assert.equal((await service.call('sessions.get', { sessionId: 'legacy-title' })).metadata.title, '恢复已有会话的标题');
  } finally { await service.close(); }
});

test('server review uses Runtime evidence, protects active work and supports revert and restore', async t => {
  const f = await openService(t, 'review', 300, { name: 'write_file', arguments: { path: 'review-test.txt', content: 'server review content\n' } });
  try {
    const session = await f.service.call('sessions.create', { sessionId: 'review' });
    const job = await f.service.call('chat.send', input('review', 'review-write', 'Create review-test.txt'));
    const command = kind => f.service.call('runtime.command', { kind, payload: { sessionId: 'review', turnIds: [job.turnId] } });
    await assert.rejects(command('runtime.revert_workspace_changes'), /finish|stop/);
    await assert.rejects(f.service.call('sessions.fork', { sessionId: 'review' }), /finish|stop/);
    await until(() => f.service.call('chat.jobs'), jobs => jobs[0].status === 'completed');
    const target = join(session.metadata.runtimeWorkspace.workspaceDir, 'review-test.txt');
    assert.equal(await readFile(target, 'utf8'), 'server review content\n');
    const page = await f.service.call('files.list', { sessionId: 'review' });
    assert.ok(page.entries.some(entry => entry.path === target));
    await assert.rejects(f.service.call('files.list', { sessionId: 'review', directoryPath: f.root }), /outside/);
    const records = await f.service.call('runtime.command', { kind: 'runtime.list_turn_tool_executions', payload: { sessionId: 'review', turnId: job.turnId } });
    assert.ok(records.some(record => record.workspaceChanges.some(change => change.path === target)), 'review evidence belongs to the server file');
    await command('runtime.revert_workspace_changes');
    await assert.rejects(readFile(target), { code: 'ENOENT' });
    await command('runtime.restore_workspace_changes');
    assert.equal(await readFile(target, 'utf8'), 'server review content\n');
    await writeFile(target, 'user edit after completion\n');
    await assert.rejects(command('runtime.revert_workspace_changes'), /changed|conflict|revision|修改|不匹配/i);
    assert.equal(await readFile(target, 'utf8'), 'user edit after completion\n', 'revert does not overwrite subsequent user edits');
  } finally { await f.service.close(); }
});

test('remote subagent HTTP bridge deduplicates uncertain acknowledgement, returns results and resumes', async t => {
  const f = await openService(t, 'delegate', 80, { name: 'subagent', arguments: { prompt: 'nested child' } }); const token = 'remote-delegation-test-token-1234567890';
  const http = await serveAgentHttp(f.service, { port: 0, token });
  const manager = new AgentConnectionManager(join(f.root, 'connections.json'), { encrypt: value => value, decrypt: value => value });
  try {
    const [connection] = await manager.save({ name: 'Server', transport: 'http', url: `http://127.0.0.1:${http.port}`, token });
    const realCall = manager.call.bind(manager); let loseAck = true;
    manager.call = async (...args) => { const value = await realCall(...args); if (args[1] === 'delegation.submit' && loseAck) { loseAck = false; throw new AgentNetworkError('lost acknowledgement'); } return value; };
    const taskText = 'Review this server';
    const request = { connectionId: connection.id, agentId: f.service.info().id, taskId: 'test-remote-1', sessionId: 'delegated-test-remote-1', turnId: 'turn-test-remote-1', parentSessionId: 'parent', parentTurnId: 'parent-turn', prompt: `${REPORT_DELIVERY_INSTRUCTIONS}\n\n${taskText}`, permissionMode: 'ask_for_approval', language: 'en' };
    const result = await runRemoteSubagent(manager, request);
    assert.equal(result.status, 'completed'); assert.match(result.finalResponse, /answer-2/);
    assert.equal(f.model.calls.length, 2, 'uncertain acknowledgement cannot execute twice');
    const dispatched = [f.model.calls[0].instructions, JSON.stringify(f.model.calls[0].input)].join('\n');
    assert.equal(dispatched.split(REPORT_DELIVERY_INSTRUCTIONS.split('\n')[0]).length - 1, 1);
    assert.match(JSON.stringify(f.model.calls[1].input), /child_agent_tool_disabled|child.*(?:cannot|disabled)|子.*(?:禁止|不能)/i, 'child delegation is denied at execution');
    const session = await realCall(connection.id, 'sessions.get', { sessionId: request.sessionId });
    assert.ok(session.metadata.runtimeWorkspace.workspaceDir.startsWith(f.root));
    assert.equal(session.metadata.delegationOwner, 'parent');
    assert.ok(session.turns[0].messages.some(entry => entry.message.role === 'user' && entry.message.content === taskText));
    await assert.rejects(realCall(connection.id, 'delegation.submit', { ...Object.fromEntries(Object.entries(request).filter(([key]) => !['connectionId', 'agentId'].includes(key))), prompt: 'different' }), /different content/);
    const resumed = await runRemoteSubagent(manager, { ...request, taskId: 'test-remote-2', turnId: 'turn-test-remote-2', prompt: 'Continue review' });
    assert.equal(resumed.status, 'completed'); assert.equal(f.model.calls.length, 3);
    const continued = await realCall(connection.id, 'sessions.get', { sessionId: request.sessionId });
    assert.equal(continued.turns.length, 2);
    await realCall(connection.id, 'runtime.command', { kind: 'runtime.collect_cache', payload: {} });
    const retained = await realCall(connection.id, 'sessions.get', { sessionId: request.sessionId });
    assert.equal(retained?.turns.length, 2, 'the remote parent is not a local orphan; cache collection must retain worker history');
    assert.equal(continued.turns[1].cacheChainState.requestOrdinal, continued.turns[0].cacheChainState.requestOrdinal + 1);
    const continuedEvents = await realCall(connection.id, 'chat.events', { sessionId: request.sessionId, turnId: 'turn-test-remote-2', waitMs: 1 });
    const observations = continuedEvents.events.filter(event => ['cache_chain_observed', 'provider_input_observed'].includes(event.kind));
    assert.ok(observations.some(event => event.kind === 'provider_input_observed'));
    assert.ok(observations.every(event => !event.payload.frozenPrefixBreak), 'resuming a remote child preserves its own Runtime and provider input prefixes');
    const human = await realCall(connection.id, 'chat.send', input(request.sessionId, 'human-child-followup', 'Check the spacing too'));
    await until(() => realCall(connection.id, 'chat.jobs', { sessionId: request.sessionId }), jobs => jobs.find(job => job.id === human.id)?.status === 'completed');
    const afterHuman = await realCall(connection.id, 'sessions.get', { sessionId: request.sessionId });
    assert.equal(afterHuman.metadata.agentRole, 'child');
    assert.equal(afterHuman.metadata.parentSessionId, 'parent');
    assert.equal(afterHuman.turns.length, 3);
    assert.equal(afterHuman.turns[2].messages.find(entry => entry.message.role === 'user').metadata.subagentAuthor, 'user');
    assert.equal(afterHuman.turns[0].messages.find(entry => entry.message.role === 'user').metadata.subagentAuthor, 'parent');
    assert.ok(f.model.calls.at(-1).input.some(message => JSON.stringify(message).includes('Continue review')), 'human follow-up keeps the child conversation history');
    await assert.rejects(runRemoteSubagent(manager, { ...request, taskId: 'test-remote-3', turnId: 'turn-test-remote-3', parentSessionId: 'someone-else' }), /another parent/);
  } finally { await manager.close(); await http.close(); await f.service.close(); }
});

test('server CacheChain survives conversation reads, metadata rename, subsequent turns and process restart', async t => {
  const f = await openService(t, 'cache-chain'); let service = f.service;
  const run = async requestId => {
    const submitted = await service.call('chat.send', input('cache-session', requestId));
    await until(() => service.call('chat.jobs', { sessionId: 'cache-session' }), jobs => jobs.find(job => job.id === requestId)?.status === 'completed');
    const events = await service.call('chat.events', { sessionId: 'cache-session', turnId: submitted.turnId, waitMs: 1 });
    const observations = events.events.filter(event => ['cache_chain_observed', 'provider_input_observed'].includes(event.kind));
    assert.equal(observations.length, 2);
    assert.ok(observations.every(event => !event.payload.frozenPrefixBreak), JSON.stringify(observations.map(event => ({ kind: event.kind, payload: event.payload }))));
    return service.call('sessions.get', { sessionId: 'cache-session' });
  };
  try {
    await service.call('sessions.create', { sessionId: 'cache-session', title: 'Cache test' });
    const first = await run('cache-first');
    await service.call('sessions.get', { sessionId: 'cache-session' });
    await service.call('sessions.rename', { sessionId: 'cache-session', title: 'New UI title' });
    const second = await run('cache-second');
    assert.equal(second.turns[1].cacheChainState.requestOrdinal, first.turns[0].cacheChainState.requestOrdinal + 1);
    await service.close();
    service = await AgentService.open({ dataRoot: f.root });
    const third = await run('cache-third');
    assert.equal(third.turns[2].cacheChainState.requestOrdinal, second.turns[1].cacheChainState.requestOrdinal + 1);
  } finally { await service.close(); }
});

test('remote cancellation waits for the server task to stop', async t => {
  const f = await openService(t, 'cancel', 3000); const token = 'remote-cancel-test-token-1234567890123';
  const http = await serveAgentHttp(f.service, { port: 0, token });
  const manager = new AgentConnectionManager(join(f.root, 'connections.json'), { encrypt: value => value, decrypt: value => value });
  try {
    const [connection] = await manager.save({ name: 'Server', transport: 'http', url: `http://127.0.0.1:${http.port}`, token });
    const abort = new AbortController();
    const result = runRemoteSubagent(manager, { connectionId: connection.id, taskId: 'cancel-remote', sessionId: 'delegated-cancel-remote', turnId: 'turn-cancel-remote', parentSessionId: 'parent', parentTurnId: 'turn', prompt: 'work', permissionMode: 'ask_for_approval', language: 'en' }, abort.signal);
    await until(() => f.service.call('chat.jobs'), jobs => jobs.some(job => job.status === 'running'));
    abort.abort();
    assert.equal((await result).status, 'stopped');
    assert.equal((await f.service.call('chat.jobs'))[0].status, 'stopped');
  } finally { await manager.close(); await http.close(); await f.service.close(); }
});

test('conversation files transfer in chunks, reject conflicting retries and stay in their workspace', async t => {
  const f = await openService(t);
  try {
    const session = await f.service.call('sessions.create', { sessionId: 'files' });
    const uploadId = randomUUID(); const content = Buffer.alloc(512 * 1024, 65).toString('base64');
    const chunk = { sessionId: 'files', uploadId, name: 'note.txt', offset: 0, content };
    const first = await f.service.call('files.upload', chunk);
    assert.equal((await f.service.call('files.upload', chunk)).path, first.path);
    await assert.rejects(f.service.call('files.upload', { ...chunk, content: Buffer.from('different').toString('base64') }), /offset conflict/);
    await f.service.call('files.upload', { ...chunk, offset: 512 * 1024, content: Buffer.from('尾部').toString('base64') });
    assert.equal((await f.service.call('files.read', { sessionId: 'files', path: first.path })).done, false);
    const tail = await f.service.call('files.read', { sessionId: 'files', path: first.path, offset: 512 * 1024 });
    assert.equal(Buffer.from(tail.content, 'base64').toString(), '尾部'); assert.equal(tail.done, true);
    await assert.rejects(f.service.call('files.upload', { ...chunk, name: '../escape' }));
    await assert.rejects(f.service.call('files.read', { sessionId: 'files', path: join(f.root, 'agent.json') }), /outside/);
    const outside = join(f.root, 'outside'); await mkdir(outside); await writeFile(join(outside, 'secret.txt'), 'secret');
    await symlink(outside, join(session.metadata.runtimeWorkspace.workspaceDir, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(f.service.call('files.read', { sessionId: 'files', path: 'escape/secret.txt' }), /outside/);
  } finally { await f.service.close(); }
});

test('pasted text uploads over HTTP, is read on demand and keeps sent references after restart', async t => {
  const tool = { name: 'read_file', arguments: { path: '' } };
  const f = await openService(t, 'pasted text', 10, tool);
  const token = 'pasted-text-fixture-token-32-characters';
  const http = await serveAgentHttp(f.service, { host: '127.0.0.1', port: 0, token });
  const client = new AgentHttpClient(`http://127.0.0.1:${http.port}/`, token);
  let restarted;
  try {
    await client.call('sessions.create', { sessionId: 'pasted' });
    await client.call('sessions.create', { sessionId: 'other-paste' });
    const id = randomUUID();
    const body = Buffer.from('PASTED_BODY_ONLY_ON_DEMAND\r\n中文🙂\t'.repeat(20_000), 'utf8');
    let receipt;
    for (let offset = 0; offset < body.length; offset += 512 * 1024) {
      const chunk = body.subarray(offset, offset + 512 * 1024);
      receipt = await client.call('files.pasted-text', { sessionId: 'pasted', action: 'upload', id, offset, content: chunk.toString('base64'), complete: offset + chunk.length === body.length });
      assert.equal(receipt.nextOffset, offset + chunk.length);
    }
    assert.deepEqual(await readFile(receipt.path), body);
    tool.arguments.path = receipt.path;
    await assert.rejects(client.call('files.pasted-text', { sessionId: 'other-paste', action: 'retain', ids: [id] }), /ENOENT/);
    await client.call('files.pasted-text', { sessionId: 'pasted', action: 'retain', ids: [id] });
    const job = await client.call('chat.send', { ...input('pasted', 'paste-request', 'Summarize the attached text'), files: [receipt.path],
      userMessageMetadata: { attachments: [{ id, name: receipt.name, path: receipt.path, type: 'document' }] } });
    await until(() => f.service.call('chat.jobs'), jobs => jobs.find(item => item.id === job.id)?.status === 'completed');
    assert.ok(f.model.calls.length >= 2, 'model executed the read tool');
    assert.ok(JSON.stringify(f.model.calls[0]).includes(receipt.name), 'first prompt includes a file reference');
    assert.ok(!JSON.stringify(f.model.calls[0]).includes('PASTED_BODY_ONLY_ON_DEMAND'), 'no eager file body injection');
    assert.ok(JSON.stringify(f.model.calls[1]).includes('PASTED_BODY_ONLY_ON_DEMAND'), 'read_file can access the uploaded text when requested');
    await client.call('files.pasted-text', { sessionId: 'pasted', action: 'discard', id });
    assert.deepEqual(await readFile(receipt.path), body, 'late discard preserves sent file');
    await f.service.close();
    restarted = await AgentService.open({ dataRoot: f.root });
    const preview = await restarted.call('files.read', { sessionId: 'pasted', path: receipt.path });
    assert.equal(preview.name, receipt.name);
    const session = await restarted.call('sessions.get', { sessionId: 'pasted' });
    assert.ok(JSON.stringify(session).includes(receipt.name), 'history restores the file reference');
  } finally { client.close(); await http.close(); await restarted?.close(); await f.service.close(); }
});

test('a missing local listener explains the tunnel dependency and can be retried after recovery', async t => {
  const root = await directory(t);
  const info = { protocol: 'cardbush.agent.v1', apiVersion: 1, eventStreams: ['sse', 'ndjson'], id: 'recovered-agent', name: 'Recovery', platform: 'linux', capabilities: { durableQueue: true } };
  const server = createServer((_req, res) => { res.setHeader('x-cardbush-agent-id', info.id); res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(info)); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  const manager = new AgentConnectionManager(join(root, 'connections.json'), { encrypt: value => value, decrypt: value => value });
  try {
    const [connection] = await manager.save({ name: 'Recovery', transport: 'http', url: `http://127.0.0.1:${port}`, token: 'private-fixture-token' });
    await assert.rejects(manager.connect(connection.id), error => {
      assert.match(error.message, /ECONNREFUSED/);
      assert.match(error.message, /连接设置.*SSH 隧道/);
      assert.match(error.message, new RegExp(`127\\.0\\.0\\.1:${port}`));
      assert.doesNotMatch(error.message, /private-fixture-token|fetch failed/);
      return true;
    });
    assert.equal((await manager.list())[0].connected, false);
    server.listen(port, '127.0.0.1'); await once(server, 'listening');
    assert.equal((await manager.connect(connection.id)).id, info.id);
    assert.equal((await manager.list())[0].connected, true);
  } finally { await manager.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});

test('Agent network errors keep actionable causes without leaking credentials or retrying commands', async t => {
  const failures = [
    [new TypeError('fetch failed', { cause: new AggregateError([Object.assign(new Error('private cause'), { code: 'ECONNREFUSED' })]) }), /连接被拒绝.*ECONNREFUSED/],
    [new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } }), /域名.*ENOTFOUND/],
    [new TypeError('fetch failed', { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } }), /超时.*UND_ERR_CONNECT_TIMEOUT/],
    [new DOMException('timeout', 'TimeoutError'), /超时.*ETIMEDOUT/],
    [new TypeError('fetch failed', { cause: { code: 'CERT_HAS_EXPIRED' } }), /证书.*CERT_HAS_EXPIRED/],
    [new TypeError('fetch failed', { cause: { code: 'UND_ERR_SOCKET' } }), /连接中断.*UND_ERR_SOCKET/],
    [new TypeError('private unknown error', { cause: { code: 'SECRET-RAW-CODE' } }), /网络请求失败/],
  ];
  let failure, requests = 0;
  t.mock.method(globalThis, 'fetch', async (_url, init) => { requests++; init.signal.throwIfAborted(); throw failure; });
  const client = new AgentHttpClient('https://example.invalid/private-route/', 'private-token');
  try {
    for (const [error, pattern] of failures) {
      failure = error; const before = requests;
      await assert.rejects(client.call('chat.send', { text: 'private-message' }), caught => {
        assert.match(caught.message, pattern);
        assert.match(caught.message, /https:\/\/example.invalid/);
        assert.doesNotMatch(caught.message, /private|SECRET-RAW-CODE|SSH 隧道接入.*本机隧道/);
        assert.equal(caught.cause, failure);
        return true;
      });
      assert.equal(requests, before + 1, 'failed commands must never replay automatically');
    }
    const abort = new AbortController(); const reason = new DOMException('cancelled', 'AbortError'); abort.abort(reason);
    await assert.rejects(async () => { for await (const _ of client.events({ sessionId: 'session', turnId: 'turn' }, abort.signal)) {} }, error => error === reason);
  } finally { client.close(); }
});

test('independent service uses existing Runtime without assuming desktop availability', async t => {
  const f = await openService(t);
  try {
    assert.equal(f.service.info().capabilities.computerUse, false);
    const session = await f.service.call('sessions.create', { sessionId: 'chat-one' });
    assert.equal(session.sessionId, 'chat-one');
    assert.ok(session.metadata.runtimeWorkspace.workspaceDir.startsWith(f.root));
    const submitted = await f.service.call('chat.send', input('chat-one', 'send-one'));
    const jobs = await until(() => f.service.call('chat.jobs'), jobs => jobs[0]?.status === 'completed');
    assert.equal(jobs[0].id, submitted.id);
    const snapshot = await f.service.call('sessions.get', { sessionId: 'chat-one' });
    assert.equal(snapshot.turns.length, 1);
    assert.ok(snapshot.turns[0].messages.some(item => item.message.content === 'answer-1'));
    const payload = JSON.stringify(f.model.calls[0]);
    assert.match(payload, /independent CardBush Agent/);
    assert.match(payload, /actual observations/);
    assert.doesNotMatch(payload, /independent headless|graphical browser control are unavailable/);
    assert.doesNotMatch(payload, /mcp__computer_use|mcp__chrome_devtools/);
    const events = await f.service.call('chat.events', { sessionId: 'chat-one', turnId: submitted.turnId, waitMs: 500 });
    assert.equal(events.ended, true);
    assert.ok(events.events.some(item => item.kind === 'assistant_segment_delta'));
    const replay = await f.service.call('chat.events', { sessionId: 'chat-one', turnId: submitted.turnId, afterSequence: events.events[0].sequence, waitMs: 500 });
    assert.ok(replay.events.every(item => item.sequence > events.events[0].sequence));
    const config = await f.service.call('product.command', { kind: 'models.get' });
    assert.equal(config.models[0].apiKey, '');
    assert.doesNotMatch(JSON.stringify(config), /fixture-secret/);
    const identity = f.service.info().id;
    await f.service.close();
    const reopened = await AgentService.open({ dataRoot: f.root });
    try { assert.equal(reopened.info().id, identity); assert.equal((await reopened.call('sessions.get', { sessionId: 'chat-one' })).turns.length, 1);
      assert.equal((await reopened.call('chat.send', input('chat-one', 'send-one'))).turnId, submitted.turnId);
      assert.equal(f.model.calls.length, 1);
    }
    finally { await reopened.close(); }
  } finally { await f.service.close(); }
});

test('send retries deduplicate, same-session messages queue, and directory switches honor admission', async t => {
  const f = await openService(t, 'queue', 300);
  try {
    const p1 = join(f.root, 'project-one'), p2 = join(f.root, 'project-two'); await mkdir(p1); await mkdir(p2);
    const project = await f.service.call('projects.save', { name: 'one', path: p1 });
    const second = await f.service.call('projects.save', { name: 'two', path: p2 });
    await f.service.call('sessions.create', { sessionId: 'queue' });
    const sends = await Promise.all(Array.from({ length: 5 }, () => f.service.call('chat.send', input('queue', 'same'))));
    assert.equal(new Set(sends.map(item => item.turnId)).size, 1);
    await assert.rejects(f.service.call('chat.send', input('queue', 'same', 'different')), /different content/);
    await f.service.call('chat.send', input('queue', 'next'));
    await assert.rejects(f.service.call('sessions.bind', { sessionId: 'queue', projectId: second.id }), /finish/);
    await until(() => f.service.call('chat.jobs'), jobs => jobs.length === 2 && jobs.every(job => job.status === 'completed'));
    assert.equal(f.model.calls.length, 2);
    const snapshot = await f.service.call('sessions.get', { sessionId: 'queue' });
    assert.equal(snapshot.metadata.projectId, project.id);
    await f.service.call('sessions.bind', { sessionId: 'queue', projectId: second.id });
    await f.service.call('chat.send', input('queue', 'after-switch'));
    await until(() => f.service.call('chat.jobs'), jobs => jobs.at(-1).status === 'completed');
    assert.ok(JSON.stringify(f.model.calls.at(-1)).includes(p2.replaceAll('\\', '\\\\')));
    await assert.rejects(AgentService.open({ dataRoot: f.root }), { code: 'AGENT_DATA_DIRECTORY_BUSY' });
  } finally { await f.service.close(); }
});

test('HTTP requires authentication, rejects browser origins, survives disconnect and isolates Agents', async t => {
  const a = await openService(t, 'A', 600), b = await openService(t, 'B');
  const token = 'test-token-'.padEnd(48, 'x');
  const httpA = await serveAgentHttp(a.service, { port: 0, token }); const httpB = await serveAgentHttp(b.service, { port: 0, token });
  const urlA = `http://127.0.0.1:${httpA.port}`, urlB = `http://127.0.0.1:${httpB.port}`;
  const manager = new AgentConnectionManager(join(a.root, 'client-connections.json'), { encrypt: value => Buffer.from(value).toString('base64'), decrypt: value => Buffer.from(value, 'base64').toString() });
  try {
    assert.equal((await fetch(urlA)).status, 401);
    assert.equal((await fetch(urlA, { headers: { authorization: `Bearer ${token}`, origin: 'https://evil.invalid' } })).status, 401);
    await manager.save({ name: 'A', transport: 'http', url: urlA, token });
    const [ca, cb] = await manager.save({ name: 'B', transport: 'http', url: urlB, token });
    assert.notEqual((await manager.connect(ca.id)).id, (await manager.connect(cb.id)).id);
    await manager.call(ca.id, 'sessions.create', { sessionId: 'same-chat' }); await manager.call(cb.id, 'sessions.create', { sessionId: 'same-chat' });
    const job = await manager.call(ca.id, 'chat.send', input('same-chat', 'over-http'));
    await manager.disconnect(ca.id);
    await until(() => a.service.call('chat.jobs'), jobs => jobs[0]?.status === 'completed');
    assert.equal((await manager.call(cb.id, 'sessions.get', { sessionId: 'same-chat' })).turns.length, 0);
    assert.equal((await manager.call(ca.id, 'sessions.get', { sessionId: 'same-chat' })).turns.length, 1);
    assert.equal((await manager.call(ca.id, 'chat.send', input('same-chat', 'over-http'))).turnId, job.turnId);
    assert.equal(a.model.calls.length, 1);
    assert.doesNotMatch(JSON.stringify(await manager.list()), new RegExp(token));
    await assert.rejects(manager.save({ name: 'insecure', transport: 'http', url: 'http://server.invalid', token }), /HTTPS/);
    const info = await fetch(`${urlA}/api/agent/v1/info`, { headers: { authorization: `Bearer ${token}` } }).then(r => r.json());
    assert.equal(info.apiVersion, 1); assert.deepEqual(info.eventStreams, ['sse', 'ndjson']);
    assert.equal((await fetch(`${urlA}/mcp`, { headers: { authorization: `Bearer ${token}` } })).status, 404);
  } finally { await manager.close(); await httpA.close(); await httpB.close(); await a.service.close(); await b.service.close(); }
});

test('standalone HTTP CLI survives client removal and stdin EOF, and persists its identity', { timeout: 150_000 }, async t => {
  const root = await directory(t);
  const manager = new AgentConnectionManager(join(root, 'connections.json'), { encrypt: value => value, decrypt: value => value });
  const args = [fileURLToPath(new URL('../dist-electron/agentServiceCli.mjs', import.meta.url)), '--data-dir', join(root, 'service'), '--port', '0'];
  let child;
  const launch = async () => {
    const started = Date.now();
    child = spawn(process.execPath, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let logs = ''; child.stderr.on('data', chunk => logs += chunk); child.stdout.on('data', () => {}); child.stdin.end();
    // Match startServiceProcess's readiness budget. This starts the full bundled
    // Runtime twice, including a cold restart; the 12s RPC fixture budget can
    // expire before the Runtime's own 30s startup deadline under release load.
    await until(() => {
      assert.equal(child.exitCode, null, `CLI exited before readiness: ${logs}`);
      return logs;
    }, value => /listening on http:\/\/127.0.0.1:\d+/.test(value), 60_000);
    t.diagnostic(`CLI ready after ${Date.now() - started}ms`);
    const url = logs.match(/listening on (http:\/\/127.0.0.1:\d+)/)[1];
    const token = (await readFile(join(root, 'service', 'access-token'), 'utf8')).trim();
    assert.ok(!logs.includes(token)); return { url, token };
  };
  const stop = async () => { if (child && child.exitCode === null) { const exit = once(child, 'exit'); child.kill(); await exit; } };
  try {
    const endpoint = await launch();
    const [connection] = await manager.save({ name: 'local', transport: 'http', ...endpoint });
    const first = await manager.connect(connection.id);
    const catalog = await manager.call(connection.id, 'product.command', { kind: 'apps.get' });
    for (const name of ['agentchatroom','computer-use','chrome','xlsx','pptx','docx','pdf']) {
      assert.ok(catalog.plugins.some(plugin => plugin.id === name), `CLI discovers release-owned ${name} without copying it into the data directory`);
    }
    await assert.rejects(manager.call(connection.id, 'invalid-operation'));
    await manager.call(connection.id, 'sessions.create', { sessionId: 'http-chat' });
    await manager.remove(connection.id);
    assert.equal(child.exitCode, null, 'removing an HTTP connection never terminates the service');
    assert.equal((await fetch(endpoint.url + '/health', { headers: { authorization: `Bearer ${endpoint.token}` } })).status, 200);
    await stop();
    const second = await launch();
    const [reconnected] = await manager.save({ name: 'local-again', transport: 'http', ...second });
    const next = await manager.connect(reconnected.id);
    assert.equal(first.id, next.id);
    assert.equal((await manager.call(reconnected.id, 'sessions.list')).length, 1);
  } finally { await manager.close(); await stop(); }
});

test('service refuses desktop Runtime directories and does not replay interrupted tasks', async t => {
  const root = await directory(t); await mkdir(join(root, 'runtime-state'));
  await assert.rejects(AgentService.open({ dataRoot: root }), /separate data directory/);
  const state = { version: 1, id: 'fixture-agent', name: 'fixture', revision: 0, projects: [], defaultProjectId: null,
    jobs: [{ id: 'interrupted', sessionId: 'missing', turnId: 'turn', status: 'running', createdAt: new Date().toISOString(), input: input('missing', 'interrupted') }] };
  await writeFile(join(root, 'agent.json'), JSON.stringify(state));
  const service = await AgentService.open({ dataRoot: root });
  try { assert.equal((await service.call('chat.jobs'))[0].status, 'interrupted'); } finally { await service.close(); }
});

test('tools execute on the Agent host and permission waits survive event reader disconnect', async t => {
  const root = await directory(t), outside = join(root, 'server-only.txt');
  await writeFile(outside, 'SERVER_LOCAL_CONTENT');
  const model = await modelFixture(t, 20, outside);
  const service = await AgentService.open({ dataRoot: join(root, 'service') });
  try {
    await service.call('product.command', { kind: 'models.update', config: { models: [{ id: 'fixture', provider: 'openai', model: 'fixture', apiKey: 'fixture-key', baseURL: model.url }] } });
    await service.call('sessions.create', { sessionId: 'tools' });
    const job = await service.call('chat.send', input('tools', 'tool-read'));
    let permission;
    await until(async () => {
      const result = await service.call('chat.events', { sessionId: 'tools', turnId: job.turnId, waitMs: 500 });
      permission = result.events.find(event => event.kind === 'permission_requested'); return permission;
    }, Boolean);
    await pause(60);
    assert.equal((await service.call('chat.jobs'))[0].status, 'running', 'closing the event read must not cancel a permission wait');
    const payload = permission.payload;
    await service.call('runtime.command', { kind: 'runtime.answer_permission', payload: { protocol: 'bush.runtime_permission_answer.v1', permissionId: payload.permissionId, answerId: 'allow-server-file', decision: 'allow_once', grantedCapabilityIds: payload.requestedCapabilityIds } });
    await until(() => service.call('chat.jobs'), jobs => jobs[0]?.status === 'completed');
    assert.equal(model.calls.length, 2);
    assert.match(JSON.stringify(model.calls[1]), /SERVER_LOCAL_CONTENT/);
    const records = await service.call('runtime.command', { kind: 'runtime.list_turn_tool_executions', payload: { sessionId: 'tools', turnId: job.turnId } });
    assert.ok(records.some(record => record.toolCall.name === 'read_file' && record.outcome === 'returned'));
    const full = await service.call('sessions.get', { sessionId: 'tools' });
    const projected = await service.call('sessions.get', { sessionId: 'tools', messageProjection: 'conversation' });
    assert.ok(full.turns.some(turn => turn.messages.some(message => message.message.role === 'tool')));
    assert.equal(projected.turns.some(turn => turn.messages.some(message => message.message.role === 'tool')), false,
      'HTTP must honor the same conversation projection as IPC');
    assert.deepEqual(await service.call('sessions.get', { sessionId: 'tools' }), full, 'presentation reads leave the canonical history unchanged');
  } finally { await service.close(); }
});

test('stopping a queued job does not cancel the running job; explicit running stop settles', async t => {
  const f = await openService(t, 'stop', 700);
  try {
    await f.service.call('sessions.create', { sessionId: 'stop' });
    await f.service.call('chat.send', input('stop', 'running'));
    await until(() => f.service.call('chat.jobs'), jobs => jobs[0]?.status === 'running');
    await f.service.call('chat.send', input('stop', 'queued'));
    await f.service.call('chat.stop', { id: 'queued' });
    await until(() => f.service.call('chat.jobs'), jobs => jobs[0]?.status === 'completed');
    assert.equal((await f.service.call('chat.jobs'))[1].status, 'stopped');
    assert.equal(f.model.calls.length, 1);
    await f.service.call('chat.send', input('stop', 'stop-now'));
    await until(() => f.service.call('chat.jobs'), jobs => jobs.at(-1).status === 'running');
    await f.service.call('chat.send', input('stop', 'after-stop'));
    await f.service.call('chat.stop', { id: 'stop-now' });
    await until(() => f.service.call('chat.jobs'), jobs => jobs.find(job => job.id === 'stop-now').status === 'stopped');
    await until(() => f.service.call('chat.jobs'), jobs => jobs.at(-1).status === 'completed');
  } finally { await f.service.close(); }
});

test('saved connection pins Agent identity and rejects a different service at the same URL', async t => {
  const a = await openService(t, 'identity-A'), b = await openService(t, 'identity-B');
  const token = 'identity-token-'.padEnd(48, 'x');
  let listener = await serveAgentHttp(a.service, { port: 0, token }); const port = listener.port;
  const manager = new AgentConnectionManager(join(a.root, 'connections.json'), { encrypt: value => value, decrypt: value => value });
  try {
    const [connection] = await manager.save({ name: 'pinned', transport: 'http', url: `http://127.0.0.1:${port}`, token });
    await manager.connect(connection.id); await listener.close();
    listener = await serveAgentHttp(b.service, { port, token });
    // The old keep-alive socket may report its close before the replacement
    // service can reject the pinned identity. Neither path may replay the write.
    await assert.rejects(manager.call(connection.id, 'sessions.create', { sessionId: 'must-not-create' }), /identity changed|ECONNRESET|UND_ERR_SOCKET/);
    assert.equal((await b.service.call('sessions.list')).length, 0);
    await manager.disconnect(connection.id);
    await assert.rejects(manager.connect(connection.id), /identity changed/);
  } finally { await manager.close(); await listener.close(); await a.service.close(); await b.service.close(); }
});

test('optional plugin installation, activation and removal reuse the Product Host on a headless Agent', async t => {
  const root = await directory(t), source = join(root, 'plugin-source');
  await mkdir(join(source, '.codex-plugin'), { recursive: true });
  await writeFile(join(source, '.codex-plugin', 'plugin.json'), JSON.stringify({ name: 'headless-fixture', version: '1.0.0', description: 'Service plugin fixture', cardbush: { runtimeExtension: { apiVersion: 1, entry: './runtime.mjs' } } }));
  await writeFile(join(source, 'runtime.mjs'), `export const apiVersion=1;export default()=>({id:'headless-fixture',features:['headless_fixture'],commands:{'plugin.headless-fixture.check':async()=>({host:'service'})}});`);
  const service = await AgentService.open({ dataRoot: join(root, 'service') });
  try {
    await service.call('plugins.install', { path: source });
    const apps = await service.call('product.command', { kind: 'apps.get' });
    await service.call('product.command', { kind: 'apps.update', config: { ...apps, expectedRevision: apps.revision, plugins: apps.plugins.map(plugin => ({ ...plugin, installed: true, enabled: true })) } });
    const capabilities = await service.call('runtime.command', { kind: 'runtime.get_capabilities' });
    assert.ok(capabilities.features.includes('headless_fixture'));
    assert.deepEqual(await service.call('runtime.command', { kind: 'plugin.headless-fixture.check' }), { host: 'service' });
    const latestApps = await service.call('product.command', { kind: 'apps.get' });
    const savedConnections = await service.call('plugins.connections.save', { pluginId: 'headless-fixture', expectedRevision: latestApps.revision, connections: {} });
    assert.deepEqual(savedConnections.connections, {});
    await assert.rejects(service.call('plugins.connections.save', { pluginId: 'headless-fixture', expectedRevision: latestApps.revision, connections: {} }), /revision|changed/i, 'remote edits retain the shared revision guard');
    await service.call('plugins.uninstall', { id: 'headless-fixture' });
    assert.equal((await service.call('product.command', { kind: 'apps.get' })).plugins.length, 0);
    await assert.rejects(service.call('runtime.command', { kind: 'plugin.headless-fixture.check' }));
  } finally { await service.close(); }
});

test('restart reconciles a durable terminal event when the Agent job receipt was not committed', async t => {
  const f = await openService(t, 'terminal-recovery'); let reopened;
  try {
    await f.service.call('sessions.create', { sessionId: 'terminal-recovery' });
    await f.service.call('chat.send', input('terminal-recovery', 'completed-before-crash'));
    await until(() => f.service.call('chat.jobs'), jobs => jobs[0]?.status === 'completed');
    await f.service.close();
    const path = join(f.root, 'agent.json'), state = JSON.parse(await readFile(path, 'utf8'));
    state.jobs[0].status = 'running'; delete state.jobs[0].completedAt;
    await writeFile(path, JSON.stringify(state));
    reopened = await AgentService.open({ dataRoot: f.root });
    const recovered = (await reopened.call('chat.jobs'))[0];
    assert.equal(recovered.status, 'completed');
    assert.equal(recovered.error, undefined);
    assert.equal(f.model.calls.length, 1, 'terminal reconciliation must never execute the turn again');
  } finally { await reopened?.close(); await f.service.close(); }
});

test('queued work resumes after restart without replaying the stopped active task', async t => {
  const f = await openService(t, 'resume-queue', 600);
  let reopened;
  try {
    await f.service.call('sessions.create', { sessionId: 'durable-queue' });
    await f.service.call('chat.send', input('durable-queue', 'before-shutdown'));
    await until(async () => f.model.calls.length, count => count === 1);
    await f.service.call('chat.send', input('durable-queue', 'after-restart'));
    await f.service.close();
    reopened = await AgentService.open({ dataRoot: f.root });
    const jobs = await until(() => reopened.call('chat.jobs'), jobs => jobs.at(-1)?.status === 'completed');
    assert.equal(jobs[0].status, 'stopped'); assert.equal(jobs[1].status, 'completed');
    assert.equal(f.model.calls.length, 2);
  } finally { await reopened?.close(); await f.service.close(); }
});

for (const delivered of [false, true]) test(`restart settles a reserved guidance delivery without replaying it (delivered=${delivered})`, async t => {
  const gate = Promise.withResolvers(); let requests = 0;
  const f = await openService(t, 'guidance-recovery', () => ++requests === 1 ? gate.promise : Promise.resolve()); let reopened;
  try {
    await f.service.call('sessions.create', { sessionId: 'guidance-recovery' });
    const parent = await f.service.call('chat.send', input('guidance-recovery', 'parent'));
    await until(() => f.model.calls.length, count => count === 1);
    await f.service.call('chat.send', { ...input('guidance-recovery', 'reserved-guidance'), queueOnly: true });
    if (delivered) {
      await f.service.call('chat.queue', { action: 'guide', id: 'reserved-guidance', turnId: parent.turnId, mode: 'interrupt_and_continue' });
      await until(() => f.service.call('chat.jobs'), jobs => jobs[0]?.status === 'completed');
    }
    await f.service.close(); gate.resolve();
    const path = join(f.root, 'agent.json'), state = JSON.parse(await readFile(path, 'utf8'));
    const reserved = state.jobs.find(job => job.id === 'reserved-guidance');
    reserved.status = 'queued'; reserved.guidance = { turnId: parent.turnId, messageId: 'queued-guidance-reserved-guidance', createdAt: reserved.createdAt, mode: 'interrupt_and_continue' };
    await writeFile(path, JSON.stringify(state));
    const calls = f.model.calls.length;
    reopened = await AgentService.open({ dataRoot: f.root });
    const recovered = (await reopened.call('chat.jobs')).find(job => job.id === reserved.id);
    assert.equal(recovered.status, delivered ? 'stopped' : 'interrupted');
    assert.equal(recovered.guidance.applied, delivered ? true : undefined);
    if (!delivered) assert.match(recovered.error, /guidance.*confirmed/i);
    assert.equal(f.model.calls.length, calls, 'an uncertain guidance delivery never becomes an automatic new turn');
  } finally { gate.resolve(); await reopened?.close(); await f.service.close(); }
});

test('SSE delivers live events, reconnects by cursor, and NDJSON replays the same history', async t => {
  const f = await openService(t, 'streams', 1000), token = 'stream-token-'.padEnd(48, 'x');
  const listener = await serveAgentHttp(f.service, { port: 0, token });
  const base = `http://127.0.0.1:${listener.port}/`;
  const client = new AgentHttpClient(base, token);
  try {
    await client.info(); await client.call('sessions.create', { sessionId: 'stream' });
    const job = await client.call('chat.send', input('stream', 'live-stream', '你好，流式测试'));
    const request = { sessionId: 'stream', turnId: job.turnId };
    const abort = new AbortController(); let cursor;
    for await (const frame of client.events(request, abort.signal)) {
      if (frame.type !== 'event') continue;
      cursor = frame.event.sequence;
      assert.equal((await client.call('chat.jobs', {}))[0].status, 'running', 'SSE must arrive while the task is running');
      // A streaming response cannot block separate management or submission requests.
      await client.call('instructions.get', {});
      abort.abort(); break;
    }
    assert.ok(cursor > 0);
    const rest = [];
    for await (const frame of client.events({ ...request, afterSequence: cursor }, new AbortController().signal)) if (frame.type === 'event') rest.push(frame.event);
    assert.ok(rest.every(event => event.sequence > cursor));
    assert.equal(rest.at(-1).kind, 'turn_terminal');
    await until(() => client.call('chat.jobs', {}), jobs => jobs[0]?.status === 'completed');
    assert.equal(f.model.calls.length, 1, 'closing an event reader must not rerun the task');
    const frames = [];
    for await (const frame of client.events(request, new AbortController().signal, 'ndjson')) frames.push(frame);
    const history = frames.filter(frame => frame.type === 'event').map(frame => frame.event);
    assert.equal(frames[0].type, 'ready'); assert.equal(frames.at(-1).type, 'end');
    assert.deepEqual(history.filter(event => event.sequence > cursor), rest);
    assert.equal(new Set(history.map(event => event.sequence)).size, history.length);
    const query = new URLSearchParams(request);
    const resumed = await fetch(`${base}api/agent/v1/events?${query}`, { headers: { authorization: `Bearer ${token}`, accept: 'text/event-stream', 'last-event-id': String(cursor) } });
    assert.equal(resumed.headers.get('x-accel-buffering'), 'no');
    const text = await resumed.text();
    assert.match(text, /event: end/); assert.ok(!text.includes(`id: ${cursor}\n`));
    const finished = [];
    for await (const frame of client.events({ ...request, afterSequence: history.at(-1).sequence }, new AbortController().signal)) finished.push(frame);
    assert.deepEqual(finished.map(frame => frame.type), ['ready', 'end']);
  } finally { client.close(); await listener.close(); await f.service.close(); }
});

test('HTTP validates authentication, methods, bodies, stream cursors and task identity', async t => {
  const f = await openService(t), token = 'validation-'.padEnd(48, 'v');
  const listener = await serveAgentHttp(f.service, { port: 0, token });
  const base = `http://127.0.0.1:${listener.port}`, headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const post = body => fetch(base + '/api/agent/v1/call', { method: 'POST', headers, body });
  try {
    assert.equal((await fetch(base + '/health')).status, 401);
    assert.equal((await fetch(base + '/health', { headers: { ...headers, origin: 'null' } })).status, 401);
    assert.equal((await fetch(base + '/api/agent/v1/call', { headers })).status, 405);
    assert.equal((await post('{')).status, 400);
    assert.equal((await post(JSON.stringify({ operation: 'unknown' }))).status, 400);
    assert.equal((await post(' '.repeat(2 * 1024 * 1024 + 1))).status, 413);
    assert.equal((await fetch(base + '/api/agent/v1/call', { method: 'POST', headers: { authorization: headers.authorization }, body: '{}' })).status, 415);
    assert.equal((await fetch(base + '/api/agent/v1/events?sessionId=missing&turnId=missing', { headers })).status, 409);
    assert.equal((await fetch(base + '/api/agent/v1/events?sessionId=a&turnId=b&afterSequence=-1', { headers })).status, 400);
    await f.service.call('sessions.create', { sessionId: 'valid' });
    const job = await f.service.call('chat.send', input('valid', 'valid'));
    const url = base + '/api/agent/v1/events?' + new URLSearchParams({ sessionId: 'valid', turnId: job.turnId });
    assert.equal((await fetch(url, { headers: { ...headers, accept: 'application/xml' } })).status, 406);
    assert.equal((await fetch(url, { headers: { ...headers, 'last-event-id': 'NaN' } })).status, 400);
  } finally { await listener.close(); await f.service.close(); }
});

test('event streams end for queued stops and admission failures without fabricated Runtime events', async t => {
  const f = await openService(t, 'no-runtime-event', 900), token = 'empty-stream-'.padEnd(48, 'x');
  const listener = await serveAgentHttp(f.service, { port: 0, token });
  const client = new AgentHttpClient(`http://127.0.0.1:${listener.port}/`, token);
  try {
    await client.info(); await client.call('sessions.create', { sessionId: 'queued-stream' });
    await client.call('chat.send', input('queued-stream', 'blocker'));
    await until(() => f.model.calls.length, count => count === 1);
    const queued = await client.call('chat.send', input('queued-stream', 'cancel-before-start'));
    const frames = []; let started; const ready = new Promise(resolve => { started = resolve; });
    const read = (async () => {
      for await (const frame of client.events({ sessionId: 'queued-stream', turnId: queued.turnId }, AbortSignal.timeout(5000))) { frames.push(frame); if (frame.type === 'ready') started(); }
    })();
    await ready; await client.call('chat.stop', { id: queued.id }); await read;
    assert.deepEqual(frames.map(frame => frame.type), ['ready', 'end']);
    const failed = await client.call('chat.send', { ...input('queued-stream', 'invalid-model'), modelId: 'missing-model' });
    await until(() => client.call('chat.jobs', {}), jobs => jobs.at(-1).status === 'failed');
    const failedFrames = [];
    for await (const frame of client.events({ sessionId: 'queued-stream', turnId: failed.turnId }, AbortSignal.timeout(5000))) failedFrames.push(frame);
    assert.deepEqual(failedFrames.map(frame => frame.type), ['ready', 'end']);
  } finally { client.close(); await listener.close(); await f.service.close(); }
});

test('old HTTP connections keep credentials and identity; old stdio connections never launch', async t => {
  const f = await openService(t), token = 'migration-'.padEnd(48, 'm');
  const listener = await serveAgentHttp(f.service, { port: 0, token });
  const path = join(f.root, 'connections.json');
  await writeFile(path, JSON.stringify([
    { id: 'http-old', name: 'Old HTTP', transport: 'streamable_http', url: `http://127.0.0.1:${listener.port}/mcp`, token, agentId: f.service.info().id },
    { id: 'stdio-old', name: 'Old stdio', transport: 'stdio', command: 'must-not-launch', args: ['secret-argument'] },
  ]));
  const manager = new AgentConnectionManager(path, { encrypt: value => value, decrypt: value => value });
  try {
    assert.equal((await manager.connect('http-old')).id, f.service.info().id);
    await assert.rejects(manager.connect('stdio-old'), /HTTP/);
    const listed = await manager.list();
    assert.equal(listed[0].transport, 'http'); assert.match(listed[1].migrationIssue, /stdio/);
    assert.doesNotMatch(JSON.stringify(listed), /secret-argument|must-not-launch/);
    assert.equal(JSON.parse(await readFile(path, 'utf8'))[1].legacyLaunch.command, 'must-not-launch');
    await assert.rejects(manager.save({ name: 'new-stdio', transport: 'stdio', command: process.execPath }));
  } finally { await manager.close(); await listener.close(); await f.service.close(); }
});

test('HTTP stream parser handles split UTF-8 and rejects truncated streams', async () => {
  const info = { protocol: 'cardbush.agent.v1', apiVersion: 1, eventStreams: ['sse', 'ndjson'], id: 'parser-agent', name: 'parser', platform: 'linux', capabilities: { durableQueue: true } };
  let truncate = false;
  const event = { sessionId: 'session', turnId: 'turn', sequence: 1, payload: { text: '你好，世界' } };
  const server = createServer((req, res) => {
    res.setHeader('x-cardbush-agent-id', info.id);
    if (req.url.endsWith('/info')) { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(info)); return; }
    res.setHeader('content-type', 'text/event-stream');
    const frames = [{ type: 'ready', agentId: info.id }, { type: 'event', event }, ...truncate ? [] : [{ type: 'end', afterSequence: 1 }]];
    const bytes = Buffer.from(': ping\r\n\r\n' + frames.map(frame => `data: ${JSON.stringify(frame)}\r\n\r\n`).join(''));
    let offset = 0;
    const next = () => { if (offset >= bytes.length) { res.end(); return; } res.write(bytes.subarray(offset, offset += 3)); setImmediate(next); }; next();
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const client = new AgentHttpClient(`http://127.0.0.1:${server.address().port}/`, 'parser-token');
  try {
    await client.info(); const frames = [];
    for await (const frame of client.events({ sessionId: 'session', turnId: 'turn' }, new AbortController().signal)) frames.push(frame);
    assert.equal(frames[1].event.payload.text, '你好，世界');
    truncate = true;
    await assert.rejects(async () => { for await (const _ of client.events({ sessionId: 'session', turnId: 'turn' }, new AbortController().signal)) {} }, /disconnected/);
  } finally { client.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});


test('queue lock persists across turns and restart, permits manual guidance and answers, and resumes in order', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const f = await openService(t, 'locked-queue', () => gate);
  let service = f.service;
  const call = (op, payload) => service.call(op, payload);
  const queue = () => call('chat.queue', { action: 'get', sessionId: 'locked' });
  const done = id => until(() => call('chat.jobs', { sessionId: 'locked' }), jobs => jobs.find(job => job.id === id)?.status === 'completed');
  try {
    await call('sessions.create', { sessionId: 'locked' });
    const active = await call('chat.send', input('locked', 'active-lock'));
    await until(() => f.model.calls.length, n => n === 1);
    for (const id of ['first-held', 'second-held', 'manual-guide']) await call('chat.send', { ...input('locked', id), queueOnly: true });
    await call('chat.queue', { action: 'lock', sessionId: 'locked', locked: true });
    await call('chat.queue', { action: 'guide', id: 'manual-guide', turnId: active.turnId });
    release();
    await done('active-lock');
    await pause(120);
    assert.equal((await queue()).locked, true);
    assert.deepEqual((await queue()).jobs.filter(job => job.status === 'queued').map(job => job.id), ['first-held', 'second-held']);
    assert.equal((await queue()).jobs.find(job => job.id === 'manual-guide').guidance.applied, true);

    await call('chat.send', input('locked', 'answer-confirmation', 'Answer the unexpected question'));
    await done('answer-confirmation');
    assert.equal((await queue()).jobs.find(job => job.id === 'first-held').status, 'queued', 'an explicit answer must not unlock waiting guidance');

    await service.close();
    service = await AgentService.open({ dataRoot: f.root, env: { CARDBUSH_RUNTIME_PROVIDER_MAX_ATTEMPTS: '1' } });
    assert.equal((await queue()).locked, true, 'service restart preserves the lock');
    await call('chat.send', { ...input('locked', 'third-held'), queueOnly: true });
    await pause(120);
    assert.equal((await queue()).jobs.find(job => job.id === 'third-held').status, 'queued', 'enqueue during idle still honors the lock');
    await call('chat.queue', { action: 'guide', id: 'second-held' });
    await done('second-held');
    const callsBeforeRetry = f.model.calls.length;
    await call('chat.queue', { action: 'guide', id: 'second-held' });
    assert.equal(f.model.calls.length, callsBeforeRetry, 'retrying an acknowledged manual release never sends twice');
    assert.deepEqual((await queue()).jobs.filter(job => job.status === 'queued').map(job => job.id), ['first-held', 'third-held']);
    assert.equal((await queue()).locked, true);

    await call('sessions.create', { sessionId: 'other-chat' });
    await call('chat.send', input('other-chat', 'independent'));
    await until(() => call('chat.jobs'), jobs => jobs.find(job => job.id === 'independent')?.status === 'completed');
    await call('chat.queue', { action: 'lock', sessionId: 'locked', locked: false });
    await done('third-held');
    const jobs = (await queue()).jobs;
    assert.equal(jobs.find(job => job.id === 'first-held').status, 'completed');
    assert.ok(jobs.find(job => job.id === 'first-held').completedAt <= jobs.find(job => job.id === 'third-held').startedAt);
  } finally { release(); await service.close(); }
});

test('remote queue undo is bound to one removal, preserves the original job and obeys the live lock', async t => {
  const { service, model } = await openService(t, 'queue-undo');
  const sessionId = 'undo';
  const change = payload => service.call('chat.queue', payload);
  const list = async () => (await change({ action: 'get', sessionId })).jobs;
  try {
    await service.call('sessions.create', { sessionId });
    await service.call('sessions.create', { sessionId: 'other' });
    await change({ action: 'lock', sessionId, locked: true });
    for (const id of ['first', 'middle', 'last']) await service.call('chat.send', { ...input(sessionId, id), queueOnly: true });
    const original = (await list())[1];
    const { undoToken } = await change({ action: 'remove', id: original.id });
    assert.ok(undoToken);
    const restore = { action: 'restore', id: original.id, sessionId, undoToken };
    assert.equal((await list())[1].status, 'stopped');
    assert.ok(!JSON.stringify(await list()).includes(undoToken), 'the queue snapshot does not expose undo receipts');
    await assert.rejects(change({ ...restore, sessionId: 'other' }), /queue_restore_unavailable/);
    await assert.rejects(change({ ...restore, undoToken: 'invalid' }), /queue_restore_unavailable/);
    const pair = await Promise.allSettled([change(restore), change(restore)]);
    assert.deepEqual(pair.map(item => item.status), ['fulfilled', 'rejected']);
    assert.deepEqual((await list()).map(job => job.id), ['first', 'middle', 'last']);
    const restored = (await list())[1];
    assert.equal(restored.turnId, original.turnId);
    assert.equal(restored.status, 'queued');
    assert.equal(restored.text, original.text);
    const next = await change({ action: 'remove', id: original.id });
    await assert.rejects(change(restore), /queue_restore_unavailable/);
    await change({ ...restore, undoToken: next.undoToken });
    assert.equal(model.calls.length, 0);
    await change({ action: 'lock', sessionId, locked: false });
    await until(list, jobs => jobs.every(job => job.status === 'completed'));
    assert.equal(model.calls.length, 3);
    assert.equal((await service.call('sessions.get', { sessionId })).turns.length, 3);
    await assert.rejects(change({ ...restore, undoToken: next.undoToken }), /queue_restore_unavailable/);
  } finally { await service.close(); }
});

test('remote queue reorders both directions, removes and atomically converts one item to guidance', async t => {
  const f = await openService(t, 'queue-controls', 1300);
  try {
    await f.service.call('sessions.create', { sessionId: 'queue-controls' });
    const active = await f.service.call('chat.send', input('queue-controls', 'active', 'Initial request'));
    await until(() => f.model.calls.length, count => count === 1);
    for (const name of ['guide', 'remove', 'keep']) await f.service.call('chat.send', input('queue-controls', name, name));
    const queued = async () => (await f.service.call('chat.jobs')).filter(job => job.status === 'queued').map(job => job.id);
    await f.service.call('chat.queue', { action: 'reorder', id: 'guide', targetId: 'keep' });
    assert.deepEqual(await queued(), ['remove', 'keep', 'guide']);
    await f.service.call('chat.queue', { action: 'reorder', id: 'guide', targetId: 'remove' });
    assert.deepEqual(await queued(), ['guide', 'remove', 'keep']);
    await f.service.call('chat.queue', { action: 'remove', id: 'remove' });
    assert.deepEqual(await queued(), ['guide', 'keep']);
    await assert.rejects(f.service.call('chat.queue', { action: 'remove', id: active.id }), /already started/);
    const guide = { action: 'guide', id: 'guide', turnId: active.turnId };
    await f.service.call('chat.queue', guide); await f.service.call('chat.queue', guide);
    await until(() => f.service.call('chat.jobs'), jobs => jobs.find(job => job.id === 'keep')?.status === 'completed');
    const snapshot = await f.service.call('sessions.get', { sessionId: 'queue-controls' });
    assert.equal(snapshot.turns.length, 2, 'converted guidance cannot execute as a separate queued turn');
    assert.equal(snapshot.turns[0].messages.filter(message => message.message.name === 'turn_guidance').length, 1);
    assert.equal(f.model.calls.length, 3);
    assert.deepEqual(f.model.calls[1].input.slice(0, f.model.calls[0].input.length), f.model.calls[0].input, 'queue guidance preserves the previous provider prefix');
  } finally { await f.service.close(); }
});

test('remote edited messages use Runtime supersession and durable submission identities', async t => {
  const f = await openService(t, 'edit');
  try {
    await f.service.call('sessions.create', { sessionId: 'edit' });
    await f.service.call('chat.send', input('edit', 'original', 'Original question'));
    await until(() => f.service.call('chat.jobs'), jobs => jobs[0].status === 'completed');
    const original = await f.service.call('sessions.get', { sessionId: 'edit' });
    const messageIds = original.turns[0].messages.map(message => message.messageId);
    const edit = { ...input('edit', 'replacement', 'Edited question'), turnId: 'replacement-turn',
      supersession: { expectedRevision: original.revision, messageIds, reason: 'user_edit_regenerate' } };
    const submitted = await f.service.call('chat.send', edit);
    assert.equal(submitted.turnId, 'replacement-turn');
    assert.equal((await f.service.call('chat.send', edit)).id, submitted.id);
    await until(() => f.service.call('chat.jobs'), jobs => jobs[1].status === 'completed');
    const after = await f.service.call('sessions.get', { sessionId: 'edit' });
    assert.ok(messageIds.every(id => after.supersededMessageIds.includes(id)));
    assert.equal(after.turns.length, 2); assert.equal(f.model.calls.length, 2);
    assert.match(JSON.stringify(f.model.calls[1].input), /Edited question/);
    assert.doesNotMatch(JSON.stringify(f.model.calls[1].input), /Original question/);
    assert.equal(after.turns[0].messages[0].message.content, original.turns[0].messages[0].message.content, 'original history remains auditable');
  } finally { await f.service.close(); }
});

test('remote extraction uses the shared store, resolves on the server and exports into its workspace', async t => {
  const f = await openService(t, 'extract');
  try {
    const session = await f.service.call('sessions.create', { sessionId: 'extract' });
    await f.service.call('chat.send', input('extract', 'source', 'Reusable context'));
    await until(() => f.service.call('chat.jobs'), jobs => jobs[0].status === 'completed');
    const selection = { sessionId: 'extract', keys: [], title: 'Saved context', description: 'For followup', contextWindowTokens: 40000 };
    const preview = await f.service.call('conversation.extracts', { action: 'preview', selection });
    selection.keys = preview.source.defaultKeys;
    assert.ok(selection.keys.length > 0);
    const item = await f.service.call('conversation.extracts', { action: 'save', selection, kind: 'permanent' });
    const resolved = await f.service.call('conversation.extracts', { action: 'resolve', id: item.id });
    assert.ok(resolved.path.startsWith(f.root));
    const content = await f.service.call('conversation.extracts', { action: 'read', id: item.id });
    assert.match(content.content, /Reusable context/); assert.match(content.content, /answer-1/);
    const exported = await f.service.call('conversation.extracts', { action: 'export', selection });
    assert.ok(exported.path.startsWith(session.metadata.runtimeWorkspace.workspaceDir));
    assert.equal(await readFile(exported.path, 'utf8'), content.content);
    await assert.rejects(f.service.call('conversation.extracts', { action: 'read', id: '../private' }));
    await f.service.call('conversation.extracts', { action: 'remove', id: item.id });
    assert.equal((await f.service.call('conversation.extracts', { action: 'list' })).permanent.length, 0);
  } finally { await f.service.close(); }
});

test('agent restart stops old queued self-checks without dropping the next user job', async t => {
  const f = await openService(t, 'retired-queue', 40);
  await f.service.call('sessions.create', { sessionId: 'old-queue' });
  await f.service.close();
  const path = join(f.root, 'agent.json');
  const state = JSON.parse(await readFile(path, 'utf8'));
  state.jobs = ['old-wake', 'ordinary'].map(id => ({
    id, sessionId: 'old-queue', turnId: 'turn-' + id, status: 'queued', createdAt: new Date().toISOString(),
    input: input('old-queue', id), ...(id === 'old-wake' ? { goalContinuation: true } : {}),
  }));
  await writeFile(path, JSON.stringify(state));
  const service = await openFixtureAgent(t, { dataRoot: f.root });
  try {
    const jobs = await until(() => service.call('chat.jobs'), jobs => jobs[1]?.status === 'completed');
    assert.deepEqual(jobs.map(job => [job.id, job.status]), [['old-wake', 'stopped'], ['ordinary', 'completed']]);
    assert.equal(f.model.calls.length, 1);
    assert.doesNotMatch(JSON.stringify(f.model.calls), /old-wake/);
  } finally { await service.close(); }
});

test('retired Goal input cannot create a continuation or disturb queued remote work', async t => {
  const f = await openService(t, 'goal-queue', 400);
  try {
    await f.service.call('sessions.create', { sessionId: 'goal-queue' });
    await assert.rejects(f.service.call('chat.send', { ...input('goal-queue', 'removed'), goalObjective: 'Keep working' }), /goalObjective/);
    await f.service.call('chat.send', input('goal-queue', 'goal-start', '/goal Initial task'));
    await until(() => f.model.calls.length, count => count === 1);
    await f.service.call('chat.send', { ...input('goal-queue', 'user-followup', 'Please handle my queued correction first'),
      userMessageMetadata: { userTimeZone: 'Pacific/Auckland', attachments: [{ name: 'do-not-repeat.png' }] } });
    const jobs = await until(() => f.service.call('chat.jobs'), jobs => jobs.length === 2 && jobs.every(job => job.status === 'completed'));
    assert.deepEqual(jobs.slice(0, 2).map(job => [job.id, job.status]), [['goal-start', 'completed'], ['user-followup', 'completed']]);
    await pause(120);
    const snapshot = await f.service.call('sessions.get', { sessionId: 'goal-queue' });
    assert.equal(snapshot.turns.length, 2);
    assert.ok(snapshot.turns[0].messages.some(item => item.message.content === '/goal Initial task'));
    const context = snapshot.turns[1].messages.find(item => item.message.name === 'turn_runtime_context');
    assert.match(context.message.content, /Time zone: Pacific\/Auckland/);
    assert.equal((await f.service.call('chat.jobs')).length, 2);
    assert.equal(f.model.calls.length, 2);
    assert.deepEqual(f.model.calls[1].tools, f.model.calls[0].tools);
    assert.doesNotMatch(JSON.stringify(f.model.calls[0].tools), /(?:get|create|update)_goal/);
  } finally { await f.service.close(); }
});

test('unified configuration is applied before chat submission; acknowledged retries do not overwrite active task settings', async t => {
  const f = await openService(t, 'unified', 350);
  const { packSharedConfiguration } = await import('../dist-electron/agentSharedConfiguration.mjs');
  const source = join(f.root, 'desktop-source');
  let proxyRequests = 0;
  const proxy = createServer((req,res)=>{
    proxyRequests++;
    const upstream=httpRequest(req.url,{method:req.method,headers:{...req.headers,host:new URL(req.url).host}},response=>{res.writeHead(response.statusCode,response.headers);response.pipe(res);});
    upstream.on('error',()=>res.writeHead(502).end());req.pipe(upstream);
  });
  fixtureCleanup(t, () => closeFixtureServer(proxy));
  proxy.listen(0,'127.0.0.1');await once(proxy,'listening');
  const snapshot = { roots: [], models: { defaultModelId: 'fixture', models: [{ id: 'fixture', provider: 'openai', model: 'fixture', apiKey: 'unified-secret', baseURL: f.model.url }] },
    apps: { serviceEnabled: true, plugins: [] }, mcp: { servers: [] }, subagents: {}, network:{mode:'manual',httpProxy:'http://127.0.0.1:'+proxy.address().port,httpsProxy:'',noProxy:''}, instructions: 'Shared developer preference: use a patient voice.' };
  const server = await serveAgentHttp(f.service, {token:'u'.repeat(48),port:0});
  const manager = new AgentConnectionManager(join(source, 'connections.json'), {encrypt:value=>value,decrypt:value=>value}, {sharedConfiguration:()=>packSharedConfiguration(snapshot,source)});
  try {
    const [connection] = await manager.save({name:'Unified',transport:'http',url:'http://127.0.0.1:'+server.port,token:'u'.repeat(48)});
    await f.service.call('sessions.create',{sessionId:'unified-chat'});
    const request = input('unified-chat','unified-request');
    const first = await manager.call(connection.id,'chat.send',request);
    assert.equal((await f.service.instructions.read()).content,snapshot.instructions);
    assert.doesNotMatch(JSON.stringify(first),/unified-secret/);
    snapshot.instructions = 'Pending changed preference';
    const retry = await manager.call(connection.id,'chat.send',request);
    assert.equal(retry.id,first.id);
    assert.notEqual((await f.service.instructions.read()).content,snapshot.instructions,'an acknowledged retry is reconciliation, not a settings update');
    await until(()=>f.service.call('chat.jobs',{sessionId:'unified-chat'}),jobs=>jobs[0]?.status==='completed');
    assert.ok(JSON.stringify(f.model.calls).includes('Shared developer preference'));
    assert.ok(proxyRequests>0,'cloud model requests use the shared network proxy');
    await manager.call(connection.id,'product.command',{kind:'models.get'});
    assert.equal((await f.service.instructions.read()).content,snapshot.instructions);
    const delegation={taskId:'shared-child',sessionId:'delegated-shared-child',turnId:'turn-shared-child',parentSessionId:'unified-chat',parentTurnId:first.turnId,prompt:'A delegated fixture task',permissionMode:'all_free',language:'en'};
    await manager.call(connection.id,'delegation.submit',delegation);
    snapshot.instructions='Preference for the next task';
    assert.equal((await manager.call(connection.id,'delegation.submit',delegation)).id,delegation.taskId);
    assert.notEqual((await f.service.instructions.read()).content,snapshot.instructions,'acknowledged delegated tasks also keep their original configuration');
    await until(()=>f.service.call('chat.jobs',{sessionId:delegation.sessionId}),jobs=>jobs[0]?.status==='completed');
  } finally { await manager.close(); await server.close(); }
});


test('remote Source snapshots survive queueing and preserve the provider prefix across toggles', async t => {
  const f = await openService(t, 'source', 250);
  try {
    await f.service.call('sessions.create', { sessionId: 'source' });
    await f.service.call('chat.send', input('source', 'source-on'));
    await until(() => f.model.calls.length, count => count === 1);
    const off = { ...input('source', 'source-off'), userMessageMetadata: { sourceEnabled: false } };
    await f.service.call('chat.send', off);
    off.userMessageMetadata.sourceEnabled = true;
    await until(() => f.service.call('chat.jobs'), jobs => jobs.find(job => job.id === 'source-off')?.status === 'completed');
    const snapshot = await f.service.call('sessions.get', { sessionId: 'source' });
    const user = snapshot.turns[1].messages.find(item => item.message.role === 'user' && item.message.visibility !== 'internal');
    assert.equal(user.metadata.sourceEnabled, false);
    assert.match(snapshot.turns[1].messages.find(item => item.message.name === 'source_preference').message.content, /Source is disabled/);
    assert.deepEqual(f.model.calls[1].input.slice(0, f.model.calls[0].input.length), f.model.calls[0].input);
    assert.deepEqual(f.model.calls[1].tools, f.model.calls[0].tools);
  } finally { await f.service.close(); }
});

test('delegated files are prepared without a model call and bound to the owning workspace', async t => {
  const f = await openService(t, 'files-delegation');
  const owner = { sessionId:'delegated-files-test',parentSessionId:'parent-files',parentTurnId:'parent-turn' };
  try {
    await f.service.call('delegation.prepare',owner);
    assert.equal(f.model.calls.length,0);assert.deepEqual(await f.service.call('chat.jobs',{}),[]);
    await assert.rejects(f.service.call('delegation.prepare',{...owner,parentSessionId:'other-parent'}),/another parent/);
    const uploaded = await f.service.call('files.upload',{sessionId:owner.sessionId,uploadId:randomUUID(),name:'reference.txt',offset:0,content:Buffer.from('selected reference').toString('base64')});
    const request={...owner,taskId:'file-task',turnId:'turn-file-task',prompt:'Read the attached reference.',permissionMode:'all_free',language:'en'};
    await assert.rejects(f.service.call('delegation.submit',{...request,files:[join(f.service.root,'secret.txt')]}));
    await f.service.call('delegation.submit',{...request,files:[uploaded.path]});
    await until(()=>f.service.call('chat.jobs',{}),jobs=>jobs[0]?.status==='completed');
    const state=JSON.parse(await readFile(join(f.service.root,'agent.json'),'utf8'));
    assert.deepEqual(state.jobs[0].input.files,[uploaded.path]);
    assert.ok(JSON.stringify(f.model.calls).includes('reference.txt'));
    await assert.rejects(f.service.call('delegation.submit',{...request,files:[]}),/different files/);
  } finally { await f.service.close(); }
});
