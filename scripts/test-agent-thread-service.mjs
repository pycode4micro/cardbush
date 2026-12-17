import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { createServer as httpsServer, request as httpsRequest } from 'node:https';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createRequire } from 'node:module';
import { AGENT_THREAD_SERVICE_PATH, PERSONAL_ASSISTANT_SESSION as sessionId, assistantProfileSchema } from '@cardbush/bush-protocol';
import { FileSessionEventPersistence, FileSubagentTaskPersistence, InMemoryRuntimeHost, SessionStore, SubagentTaskStore, ToolRegistry } from '@cardbush/bush-runtime';
import { ContextWebhookHost } from '../dist-electron/contextWebhookHost.mjs';

const threadIds = Array.from({ length: 6 }, (_, index) => `seat-${index + 1}`);
const token = () => randomBytes(32).toString('hex');
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
async function until(read) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value;
    await delay(10);
  }
  assert.fail('Expected condition did not settle.');
}
async function* stream(request, calls, text = 'Ready.') {
  const base = { protocol: 'bush.model_event.v1', requestId: request.requestId, createdAt: new Date().toISOString() };
  let sequence = 0;
  for (const [index, call] of calls.entries()) yield { ...base, sequence: sequence++, kind: 'tool_call_delta', index,
    toolCallId: call.id, nameDelta: call.name, argumentsDelta: JSON.stringify(call.input) };
  if (!calls.length) yield { ...base, sequence: sequence++, kind: 'text_delta', delta: text };
  yield { ...base, sequence, kind: 'response_completed', finishReason: calls.length ? 'tool_calls' : 'stop' };
}

function stdio(root) {
  const child = spawn(process.execPath, [resolve('bin/cardbush.mjs'), 'threads', '--stdio', '--root', root], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const closed = once(child, 'exit');
  const pending = new Map();
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', text => { stderr += text; });
  createInterface({ input: child.stdout }).on('line', line => {
    const reply = JSON.parse(line);
    const waiter = pending.get(reply.id);
    pending.delete(reply.id);
    waiter?.resolve(reply.error ? { error: reply.error } : { result: reply.result });
  });
  child.on('exit', () => { for (const waiter of pending.values()) waiter.reject(Error(stderr || 'STDIO bridge exited.')); });
  return {
    request(request, authorization) {
      const id = randomUUID();
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        child.stdin.write(JSON.stringify({ id, authorization, request }) + '\n', err => { if (err) reject(err); });
      });
    },
    async close() { child.stdin.end(); assert.deepEqual(await closed, [0, null], stderr); },
  };
}

test('Assistant subscribes six private threads through the same HTTP and STDIO contract', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cardbush-agent-threads-'));
  const authorization = token(), serviceId = randomUUID();
  const parentRequests = [], exportedRequests = [], actions = [];
  const release = deferred(), entered = deferred(), observing = deferred(), disconnected = deferred();
  const revokeRelease = deferred(), revokeEntered = deferred(), revokeObserving = deferred();
  let revokeMessageId, fixtureToolRuns = 0;
  let round = 0;
  const createRuntime = () => {
    const sessionFiles = new FileSessionEventPersistence({ root: join(root, 'session-events') });
    const taskFiles = new FileSubagentTaskPersistence({ root: join(root, 'child-tasks') });
    const registry = new ToolRegistry();
    const sessions = new SessionStore({ persistence: sessionFiles });
    const tasks = new SubagentTaskStore({ persistence: taskFiles });
    sessions.ensureSession(sessionId);
    const host = new InMemoryRuntimeHost({ dataRoot: root, toolRegistry: registry, sessionStore: sessions, subagentTaskStore: tasks, durableSubagentTasks: true,
      provider: { stream: request => respond(request, tasks) } });
    registry.register({
      definition: { name: 'thread_test_probe', description: 'Record a fixture invocation.', inputSchema: { type: 'object' } },
      manifest: { effect_kind: 'mutation', operation: 'thread.test', risk: 'low', owner: 'fixture', dispatch_scope: 'session', mutating: true },
      visibleToChild: true,
      execute: () => { fixtureToolRuns++; return { ok: true }; },
    });
    return { host, registry, async close() {
      await host.sendCommand({ kind: 'runtime.shutdown', payload: {} });
      sessionFiles.close(); taskFiles.close();
    } };
  };
  async function* respond(request, tasks) {
      if (request.metadata.agentRole === 'child') {
        const content = request.messages.at(-1).content;
        if (request.metadata.toolExecutionPolicy !== 'none') { yield* stream(request, [], 'Seat ready.'); return; }
        exportedRequests.push(request);
        if (content.includes('WAIT FOR RECONNECT')) { entered.resolve(); await release.promise; }
        if (content.includes('WAIT FOR REVOKE')) { revokeEntered.resolve(); await revokeRelease.promise; }
        if (content.includes('ATTEMPT FIXTURE TOOL')) {
          yield* stream(request, [{ id: 'unexpected-call', name: 'thread_test_probe', input: {} }]); return;
        }
        const view = content.match(/以下是仅本席可用的视图：\n(\{.*\})/u);
        if (view) {
          const turn = JSON.parse(view[1]);
          actions.push(turn);
          const reply = turn.actionType === 'speak' ? { text: `Seat ${turn.seatId + 1} speaking` } :
            { targetSeatId: turn.actionType === 'attack' && turn.legalTargets.includes(2) ? 2 : turn.legalTargets.at(-1) };
          yield* stream(request, [], JSON.stringify(reply)); return;
        }
        const secrets = request.messages.filter(message => message.role === 'user').flatMap(message => message.content.match(/PRIVATE-SEAT-\d/g) ?? []);
        yield* stream(request, [], secrets.at(-1) ?? 'NONE'); return;
      }
      parentRequests.push(request);
      assert.equal(request.metadata.personalAssistant, true);
      if (round++ === 0) {
        yield* stream(request, threadIds.map(id => ({ id, name: 'subagent', input: { mode: 'clean', name: id,
          system_prompt: `Play only ${id}.`, allowed_tools: [], prompt: 'Get ready and wait for the game service.' } }))); return;
      }
      if (round === 2) {
        assert.ok(request.tools.some(tool => tool.name === 'assistant_event'));
        assert.ok(!request.tools.some(tool => tool.name === 'agent_thread_handoff'));
        const threads = await until(() => {
          const current = tasks.list(sessionId).filter(task => threadIds.includes(task.agentName) && task.status === 'completed');
          return current.length === 6 && current.map(task => ({ thread_id: task.agentName, task_id: task.taskId }));
        });
        yield* stream(request, [{ id: 'subscription', name: 'assistant_event', input: { action: 'subscribe', service: { id: serviceId, routes: threads } } }]); return;
      }
      const revocation = request.messages.findLast(message => message.role === 'user' && /^Revoke the service \(/.test(message.content));
      if (revocation) {
        const id = revocation.content.includes('(deny)') ? 'revoke-denied' : 'revoke-approved';
        if (!request.messages.some(message => message.role === 'tool' && message.toolCallId === id)) {
          yield* stream(request, [{ id, name: 'assistant_event', input: { action: 'delete', service: { id: serviceId } } }]); return;
        }
      }
      yield* stream(request, []);
  }
  let runtime = createRuntime();
  const command = (kind, payload, signal) => {
    if (payload?.request?.operation === 'observe' && payload.request.messageId === revokeMessageId && payload.request.waitMs) revokeObserving.resolve();
    if (payload?.request?.operation === 'observe' && payload.request.waitMs === 10_000) {
      signal.addEventListener('abort', disconnected.resolve, { once: true });
      observing.resolve();
    }
    return runtime.host.sendCommand({ kind, payload }, signal);
  };
  const assistant = payload => command('runtime.assistant_conversation', { sessionId, ...payload });
  const listener = new ContextWebhookHost(root, { encrypt: value => value, decrypt: value => value }, { command }, { port: 0, agentThreads: true });
  t.after(async () => { release.resolve(); revokeRelease.resolve(); await listener.close(); await runtime.close(); await rm(root, { recursive: true, force: true }); });
  await listener.start();
  const settings = await listener.command({ action: 'read', sessionId });
  const url = `http://127.0.0.1:${settings.port}${AGENT_THREAD_SERVICE_PATH}`;
  const http = { async request(request, secret, signal) {
    const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${secret}` },
      body: JSON.stringify(request), signal });
    return response.json();
  } };
  const [key, cert] = await Promise.all(['key', 'cert'].map(name => readFile(new URL(`./fixtures/plugin-proxy-tls/${name}.pem`, import.meta.url))));
  const proxy = httpsServer({ key, cert }, (request, response) => {
    const upstream = httpRequest(url, { method: request.method, headers: { ...request.headers, host: new URL(url).host } }, forwarded => {
      response.writeHead(forwarded.statusCode, forwarded.headers); forwarded.pipe(response);
    });
    response.on('close', () => upstream.destroy());
    upstream.on('error', () => { if (!response.headersSent) response.writeHead(502).end(); });
    request.pipe(upstream);
  });
  proxy.listen(0, '127.0.0.1'); await once(proxy, 'listening');
  t.after(() => new Promise(resolve => { proxy.close(resolve); proxy.closeAllConnections(); }));
  const tls = { request(operation, secret, signal) {
    const body = JSON.stringify(operation);
    return new Promise((resolve, reject) => {
      const request = httpsRequest(`https://127.0.0.1:${proxy.address().port}${AGENT_THREAD_SERVICE_PATH}`,
        { ca: cert, signal, method: 'POST', headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, response => {
          const chunks = [];
          response.on('data', chunk => chunks.push(chunk)); response.on('error', reject);
          response.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString())); } catch (error) { reject(error); } });
        });
      request.on('error', reject); request.end(body);
    });
  } };
  let pipe = stdio(root);
  t.after(() => pipe.close());
  const base = { profile: 'subagent-remote-proton', version: '0.1', serviceId };
  const raw = (operation, fields, transport = http, secret = authorization, signal) => transport.request({ ...base, operation, ...fields }, secret, signal);
  const call = async (operation, fields = {}, transport = http, signal) => {
    const value = await raw(operation, fields, transport, authorization, signal);
    assert.equal(value.error, undefined, JSON.stringify(value)); return value.result;
  };
  const msg = (threadId, text, messageId = randomUUID()) => ({ threadId, text, messageId, delivery: 'queue' });
  const startAssistant = (id, text) => assistant({ action: 'turn', profile: assistantProfileSchema.parse({}),
    parent: { protocol: 'bush.session_turn_request.v1', requestId: `assistant-${id}`, sessionId, turnId: `${id}-turn`, model: 'fixture',
      tools: runtime.registry.definitions(), prefixMessages: [{ role: 'system', content: 'Play the supplied game.' }],
      inputMessages: [{ messageId: id, message: { role: 'user', content: text } }], permissionMode: 'all_free',
      metadata: { workspaceDir: root, individuation: { habits: false, predictions: false } } },
    entry: { id, role: 'user', source: 'text', visibility: 'conversation', content: text, createdAt: new Date().toISOString() } });
  const replyToPermission = (permission, answerId, decision = 'allow_once') => command('runtime.answer_permission', {
    protocol: 'bush.runtime_permission_answer.v1', permissionId: permission.permissionId, answerId, decision,
    grantedCapabilityIds: decision === 'allow_once' ? permission.request.requestedCapabilityIds : [],
  });
  assert.equal((await call('prepare', { name: 'Fog Table' }, pipe)).status, 'pending');
  assert.deepEqual(await raw('list', {}, http, token()), { error: { code: 'thread_service_unauthorized' } });
  assert.deepEqual(await raw('bind', {}), { error: { code: 'invalid_thread_request' } });
  await startAssistant('create-seats', 'Hand off six threads.');
  const permission = await until(async () => {
    const state = await assistant({ action: 'read' });
    return state.management.permissions[0] ?? (parentRequests.length && !state.busy && assert.fail(state.error || 'The Assistant finished without requesting approval.'));
  });
  assert.equal((await call('list')).status, 'pending');
  const premature = msg(threadIds[0], 'This action has no approved subscription.');
  assert.deepEqual(await raw('message', premature, tls), { error: { code: 'thread_service_unavailable' } });
  assert.deepEqual(await raw('observe', { threadId: premature.threadId, messageId: premature.messageId }, pipe), { error: { code: 'thread_service_unavailable' } });
  assert.equal(exportedRequests.length, 0);
  await replyToPermission(permission, 'approve-subscription');
  await until(async () => !(await assistant({ action: 'read' })).busy);
  assert.deepEqual((await call('list', {}, pipe)).threads.map(thread => thread.threadId).sort(), threadIds);
  assert.deepEqual(await call('list', {}, tls), await call('list'));
  const parentCount = parentRequests.length;

  async function finish(fields, transport = http, cursor = 0) {
    const { threadId, messageId } = fields;
    for (;;) {
      const receipt = await call('observe', { threadId, messageId, after: cursor, waitMs: 500 }, transport);
      if (!['running', 'queued'].includes(receipt.status)) { assert.equal(receipt.status, 'completed', JSON.stringify(receipt)); return receipt; }
      cursor = receipt.cursor;
    }
  }

  await Promise.all(threadIds.map(async (id, index) => {
    const fields = msg(id, `Store PRIVATE-SEAT-${index}`);
    await call('message', fields, index % 2 ? http : pipe);
    assert.equal((await finish(fields)).output, `PRIVATE-SEAT-${index}`);
  }));
  const paused = msg(threadIds[0], 'WAIT FOR RECONNECT then recall your secret');
  const [receipt, duplicate] = await Promise.all([call('message', paused), call('message', paused, pipe)]);
  assert.equal(receipt.taskId, duplicate.taskId);
  await entered.promise;
  const nextInSeat = msg(threadIds[0], 'Recall the same seat after the previous action');
  await call('message', nextInSeat, pipe);
  const nextReceipt = await until(async () => {
    const queued = await call('observe', { threadId: nextInSeat.threadId, messageId: nextInSeat.messageId });
    return queued.turnId && queued;
  });
  assert.equal(nextReceipt.status, 'queued');
  assert.ok(exportedRequests.every(request => !request.messages.at(-1).content.includes(nextInSeat.text)));
  assert.deepEqual(await raw('message', { ...paused, text: 'Conflicting action' }), { error: { code: 'thread_message_conflict' } });
  const abort = new AbortController();
  const running = await call('observe', { threadId: paused.threadId, messageId: paused.messageId });
  const watching = call('observe', { threadId: paused.threadId, messageId: paused.messageId, after: running.cursor, waitMs: 10_000 }, http, abort.signal);
  await observing.promise;
  abort.abort(); await assert.rejects(watching, { name: 'AbortError' }); await disconnected.promise;
  await pipe.close(); pipe = stdio(root);
  release.resolve();
  const result = await finish(paused, pipe, receipt.cursor);
  assert.equal(result.output, 'PRIVATE-SEAT-0');
  assert.equal((await finish(nextInSeat)).output, 'PRIVATE-SEAT-0');
  assert.deepEqual(await call('message', paused), result);
  assert.equal(exportedRequests.filter(request => request.messages.at(-1).content.includes('WAIT FOR RECONNECT')).length, 1);
  assert.equal(new Set(exportedRequests.map(request => request.sessionId)).size, 6);
  assert.equal(new Set(exportedRequests.filter(request => request.messages.at(-1).content.includes('PRIVATE-SEAT-0') || request.messages.at(-1).content.includes('WAIT FOR RECONNECT')).map(request => request.sessionId)).size, 1);
  assert.ok(exportedRequests.every(request => request.tools.length === 0));
  assert.ok(exportedRequests.every(request => new Set(request.messages.flatMap(message => message.content.match(/PRIVATE-SEAT-\d/g) ?? [])).size === 1));
  assert.deepEqual(await raw('observe', { threadId: threadIds[1], messageId: paused.messageId }), { error: { code: 'thread_message_not_found' } });
  assert.deepEqual(await raw('observe', { threadId: paused.threadId, messageId: paused.messageId, after: result.cursor + 1 }, tls), { error: { code: 'invalid_cursor' } });

  await t.test('a simultaneous burst over three transports executes one turn per seat', async () => {
    const transports = [pipe, http, tls];
    const sharedMessageId = randomUUID();
    const messages = threadIds.map(id => msg(id, 'Recall during the three-transport retry burst', sharedMessageId));
    const start = exportedRequests.length;
    const results = await Promise.all(messages.map(async (fields, index) => {
      const sameSubmission = await Promise.all(Array.from({ length: 8 }, (_, i) => call('message', fields, transports[(i + index) % transports.length])));
      assert.equal(new Set(sameSubmission.map(item => item.taskId)).size, 1);
      const settled = await finish(fields, transports[index % transports.length]);
      assert.equal(settled.output, `PRIVATE-SEAT-${index}`);
      assert.equal(settled.taskId, sameSubmission[0].taskId);
      return settled;
    }));
    assert.equal(new Set(results.map(item => item.taskId)).size, threadIds.length);
    assert.equal(exportedRequests.length - start, threadIds.length);
  });

  if (process.env.CARDBUSH_WEREWOLF_FIXTURE) {
    const { client, playTable } = createRequire(import.meta.url)(process.env.CARDBUSH_WEREWOLF_FIXTURE);
    const transports = [http, pipe, tls];
    let lostAcknowledgement, retried = 0;
    const clients = transports.map((transport, index) => client({ async request(request, secret, signal) {
      const reply = await transport.request(request, secret, signal);
      if (index === 0 && request.operation === 'message' && reply.result) {
        if (!lostAcknowledgement) { lostAcknowledgement = request.messageId; throw Error('thread_runtime_unavailable'); }
        if (request.messageId === lostAcknowledgement) retried++;
      }
      return reply;
    } }, serviceId, authorization));
    const { game, used } = await playTable(call, { rng: () => 0,
      select: action => clients[action.seatId % 3],
      async afterAction(fields, result) {
        assert.deepEqual(await call('message', fields), result, 'retry returns the same completed receipt');
      } });
    assert.equal(used.size, 6);
    assert.equal(game.phase, 'ended');
    assert.equal(game.remoteFallbacks ?? 0, 0);
    assert.ok(lostAcknowledgement);
    assert.equal(retried, 1, 'the host retries the accepted action with the original message identity');
    assert.equal(new Set(actions.map(action => action.turnId)).size, actions.length);
    assert.ok(actions.every(action => !('role' in action.publicState.players[0])));
    assert.ok(game.days.length > 0, 'the engine settled a full ballot');
    t.diagnostic(`Werewolf engine: ${used.size} seats, ${actions.length} unique actions, ${game.days.length} ballots, winner ${game.winner}.`);
  }
  assert.equal(parentRequests.length, parentCount, 'service turns must not wake Assistant to report their private replies');
  const modelCalls = exportedRequests.length;
  await runtime.close();
  runtime = createRuntime();
  assert.deepEqual(await finish(paused, pipe), result, 'restored Runtime reads the original durable receipt');
  assert.equal(exportedRequests.length, modelCalls, 'replaying a terminal receipt does not relaunch work');
  const continued = msg(threadIds[0], 'Recall after Runtime restoration');
  await call('message', continued, tls);
  const afterReload = await finish(continued);
  assert.equal(afterReload.output, 'PRIVATE-SEAT-0');
  assert.notEqual(afterReload.turnId, result.turnId);

  await t.test('a tool call emitted by the game model never executes', async () => {
    const fields = msg(threadIds[0], 'ATTEMPT FIXTURE TOOL');
    await call('message', fields);
    const failure = await until(async () => {
      const reply = await call('observe', { threadId: fields.threadId, messageId: fields.messageId });
      return ['running', 'queued'].includes(reply.status) ? null : reply;
    });
    assert.equal(failure.status, 'failed');
    assert.equal(failure.output, undefined);
    assert.equal(fixtureToolRuns, 0);
  });

  await t.test('owner can deny revocation and approved revocation hides a late result', async () => {
    const late = msg(threadIds[0], 'WAIT FOR REVOKE before returning');
    revokeMessageId = late.messageId;
    await call('message', late);
    await revokeEntered.promise;
    await startAssistant('deny-revocation', 'Revoke the service (deny).');
    const denied = await until(async () => (await assistant({ action: 'read' })).management.permissions[0]);
    await replyToPermission(denied, 'deny-thread-revocation', 'deny');
    await until(async () => !(await assistant({ action: 'read' })).busy);
    assert.equal((await call('list')).status, 'bound');

    const observe = { threadId: late.threadId, messageId: late.messageId };
    const active = await call('observe', observe);
    const lateObservation = raw('observe', { ...observe, after: active.cursor, waitMs: 5000 }, tls);
    await revokeObserving.promise;
    await startAssistant('approve-revocation', 'Revoke the service (approve).');
    const approved = await until(async () => (await assistant({ action: 'read' })).management.permissions[0]);
    await replyToPermission(approved, 'allow-thread-revocation');
    const revoked = await until(async () => {
      const binding = await call('list');
      return binding.status === 'revoked' && binding;
    });
    assert.deepEqual(revoked.threads, []);
    revokeRelease.resolve();
    const unavailable = { error: { code: 'thread_service_unavailable' } };
    assert.deepEqual(await lateObservation, unavailable);
    assert.deepEqual(await raw('observe', observe, pipe), unavailable);
    assert.deepEqual(await raw('message', msg(threadIds[0], 'This action follows revocation.')), unavailable);
  });
});
