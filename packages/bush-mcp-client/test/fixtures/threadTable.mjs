import { tableEvents, extension, eventName } from './tableEvents.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { InMemoryTransport } from '@modelcontextprotocol/client';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { CHILD_AGENT_ASSIGNMENT_PREFIX, MCP_THREAD_SERVICE, PERSONAL_ASSISTANT_SESSION as sessionId, assistantProfileSchema } from '@cardbush/bush-protocol';
import { FileSessionEventPersistence, FileSubagentTaskPersistence, InMemoryRuntimeHost, SessionStore,
  SubagentTaskStore, ToolRegistry } from '@cardbush/bush-runtime';
import { McpClientManager } from '../../dist/index.js';

export async function until(read, diagnostics = () => '', timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  do {
    const value = await read();
    if (value) return value;
    await delay(10);
  } while (Date.now() < deadline);
  assert.fail('Expected condition did not settle. ' + diagnostics());
}

async function* stream(request, calls, text = 'Ready') {
  const base = { protocol: 'bush.model_event.v1', requestId: request.requestId, createdAt: new Date().toISOString() };
  let sequence = 0;
  for (const [index, call] of calls.entries()) yield { ...base, sequence: sequence++, kind: 'tool_call_delta', index,
    toolCallId: call.id, nameDelta: call.name, argumentsDelta: JSON.stringify(call.input) };
  if (!calls.length) yield { ...base, sequence: sequence++, kind: 'text_delta', delta: text };
  yield { ...base, sequence, kind: 'response_completed', finishReason: calls.length ? 'tool_calls' : 'stop' };
}

const uri = 'table://room/inbox';
const seats = Array.from({ length: 6 }, (_, index) => 'seat-' + (index + 1));
export const eventKey = ({ threadId, eventId }) => JSON.stringify([threadId, eventId]);

export async function table(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'cardbush-mcp-table-'));
  const serverId = options.serverId ?? 'table', action = 'mcp__' + serverId + '__play';
  let serviceId = randomUUID();
  const state = { errors: [], reads: 0, actions: [], attempts: [], finals: [], calls: [], parentCalls: 0, forbidden: 0,
    inbox: [], results: new Map(), moves: new Map(), serviceId, seats, root, parentRequests: [] };
  const wire = options.events && tableEvents(state, options);
  const diagnostics = () => JSON.stringify({ errors: state.errors, reads: state.reads, children: state.calls.length,
    parentCalls: state.parentCalls, actions: state.actions.length, finals: state.finals.slice(-1) });
  let manager, server, host, sessionsFile, tasksFile, tasks, registry, routes, round = options.routes ? 1 : 0;
  async function* respond(request) {
    if (request.metadata.agentRole === 'child') {
      if (options.teamTurn && request.metadata.teamEventTurn) {
        if (options.captureTeamRequests !== false) state.calls.push(request);
        const failure = options.failTeamTurn?.(request);
        if (failure) {
          yield { protocol: 'bush.model_event.v1', requestId: request.requestId, sequence: 0,
            createdAt: new Date().toISOString(), kind: 'response_failed', ...failure };
          return;
        }
        yield* stream(request, await options.teamTurn(request, state));
        return;
      }
      if (!request.metadata.agentThreadServiceTurn) { yield* stream(request, []); return; }
      state.calls.push(request);
      const content = request.messages.findLast(message => message.role === 'user').content;
      const body = JSON.parse(content.replace(CHILD_AGENT_ASSIGNMENT_PREFIX, '').trim());
      const view = wire ? body.data : body;
      if (options.onTurn) await options.onTurn(request, view);
      if (options.serviceTurn) {
        yield* stream(request, await options.serviceTurn(request, view));
        return;
      }
      if (request.messages.at(-1).role !== 'tool' && (view.actionType !== 'speak' || view.attack)) {
        const target = view.legalTargets?.at(view.actionType === 'attack' ? 0 : -1) ?? 0;
        yield* stream(request, [{ name: view.attack ?? action, id: randomUUID(), input: { target } }]);
        return;
      }
      yield* stream(request, [], 'Reply from ' + request.metadata.subagentName);
      return;
    }
    state.parentCalls++;
    state.parentRequests.push(request);
    await options.onParent?.(request, state);
    if (round++ === 0) {
      yield* stream(request, seats.map(id => ({ id, name: 'subagent', input: { mode: 'clean', name: id,
        system_prompt: 'Play only ' + id, allowed_tools: options.childTools ?? [action], prompt: 'Wait for your seat.' } })));
    } else if (round === 2) {
      yield* stream(request, [{ id: 'discover', name: 'assistant_event', input: { action: 'list', service: {} } }]);
    } else if (round === 3) {
      assert.ok(!request.tools.some(tool => tool.name === 'agent_thread_handoff'));
      state.discovery = request.messages.find(message => message.toolCallId === 'discover')?.content;
      if (wire) {
        assert.ok(state.discovery.includes(eventName), state.discovery + diagnostics());
        if (options.nativeOnly) state.serviceId = serviceId = state.discovery.match(/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}/i)[0];
      }
      const threads = options.routes ? structuredClone(options.routes) : await until(() => {
        const ready = tasks.list(sessionId).filter(task => task.status === 'completed' && seats.includes(task.agentName));
        return ready.length === seats.length && ready.map(task => ({ thread_id: task.agentName, task_id: task.taskId }));
      }, diagnostics);
      if (options.assistantInbox === 'only') threads.length = 0;
      if (options.assistantInbox) threads.push({ thread_id: 'alerts', target: 'assistant' });
      if (options.additionalRoutes) threads.push(...structuredClone(options.additionalRoutes));
      if (wire) for (const route of threads) {
        route.arguments = { seat: route.thread_id };
        if (options.routeReads) route.allowed_tools = options.routeReads;
        if (options.nativeOnly) delete route.thread_id;
      }
      routes = threads;
      yield* stream(request, [{ id: 'bind', name: 'assistant_event', input: { action: 'subscribe', service: { id: serviceId, routes: threads } } }]);
    } else if (request.messages.some(m => m.role === 'user' && m.content === 'Renew') && !request.messages.some(m => m.toolCallId === 'renew')) {
      yield* stream(request, [{ id: 'renew', name: 'assistant_event', input: { action: 'subscribe', service: { id: serviceId, routes } } }]);
    } else if (request.messages.some(m => m.role === 'user' && m.content === 'Revoke') && !request.messages.some(m => m.toolCallId === 'revoke')) {
      yield* stream(request, [{ id: 'revoke', name: 'assistant_event', input: { action: 'delete', service: { id: serviceId } } }]);
    } else yield* stream(request, []);
  }
  function buildServer() {
    const server = new McpServer({ name: 'table', version: '1' }, { capabilities: { resources: { subscribe: true }, ...(wire && { extensions: { [extension]: {} } }) } });
    server.server.setRequestHandler('resources/subscribe', () => ({}));
    server.server.setRequestHandler('resources/unsubscribe', () => ({}));
    server.registerResource('inbox', uri, { mimeType: 'application/json' }, async () => {
      state.reads++;
      return { contents: [{ uri, text: JSON.stringify(state.inbox) }] };
    });
    server.registerTool('play', { inputSchema: z.object({ target: state.changedAction ? z.string() : z.number().int() }) }, async ({ target }, ctx) => {
      const identity = ctx.mcpReq._meta?.[MCP_THREAD_SERVICE];
      state.attempts.push(identity);
      if (options.nativeOnly) {
        assert.equal(identity, undefined);
        state.actions.push({ target });
        return { content: [{ type: 'text', text: 'Submitted' }] };
      }
      const event = identity && state.inbox.find(item => eventKey(item) === eventKey(identity));
      if (!event || !JSON.parse(event.text).legalTargets?.includes(target)) return { isError: true, content: [] };
      const key = eventKey(identity);
      if (!state.moves.has(key)) {
        state.actions.push({ ...identity, target });
        state.moves.set(key, target);
      }
      return { content: [{ type: 'text', text: 'Submitted' }] };
    });
    server.registerTool('admin', { inputSchema: z.object({ target: z.number() }) }, () => { state.forbidden++; return { content: [] }; });
    if (!options.nativeOnly) server.registerTool('receive_final', {
      inputSchema: z.object({ threadId: z.string(), eventId: z.string(), status: z.string(), text: z.string().optional() }),
      _meta: { [MCP_THREAD_SERVICE]: { serviceId, ...(wire ? { event: eventName } : { inbox: uri }), actions: options.assistantInbox === 'only' ? [] : ['play'] } },
    }, async result => {
      state.finals.push(result);
      const { threadId, eventId } = result;
      const key = eventKey(result);
      // An expired event is acknowledged but must never settle the next action at this seat.
      if (!state.results.has(key) && state.inbox.some(item => eventKey(item) === key)) state.results.set(key, result);
      if (state.badAck || await options.rejectAck?.(result, state)) return { content: [], structuredContent: { accepted: true, threadId, eventId: 'wrong' } };
      state.inbox = state.inbox.filter(item => eventKey(item) !== key);
      return { content: [], structuredContent: { accepted: true, threadId, eventId } };
    });
    return server;
  }
  async function connect(command = 'table') {
    let transport, createTransport;
    if (options.http) {
      const handler = createMcpHandler(buildServer);
      const listener = createServer(async (req, res) => {
        const abort = new AbortController();
        res.on('close', () => abort.abort());
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const message = chunks.length ? JSON.parse(Buffer.concat(chunks)) : {};
        if (wire && message.method?.startsWith('events/')) {
          const stream = message.method === 'events/stream';
          res.writeHead(200, { 'content-type': stream ? 'text/event-stream' : 'application/json' });
          return wire(message, frame => {
            if (!stream) res.end(JSON.stringify(frame));
            else res.write('event: message\ndata: ' + JSON.stringify(frame) + '\n\n');
          }, abort.signal);
        }
        const result = await handler.fetch(new Request(transport.url, { method: req.method, headers: req.headers,
          signal: abort.signal, ...(chunks.length ? { body: Buffer.concat(chunks) } : {}) }));
        res.writeHead(result.status, Object.fromEntries(result.headers));
        res.flushHeaders();
        if (result.body) await pipeline(Readable.fromWeb(result.body), res).catch(() => {});
        else res.end();
      });
      await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
      transport = { kind: 'streamable_http', url: 'http://127.0.0.1:' + listener.address().port + '/mcp' };
      state.notify = () => handler.notify.resourceUpdated(uri);
      server = { async close() { await handler.close(); listener.closeAllConnections(); listener.close(); } };
    } else {
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      server = wire ? serveStdio(buildServer, { transport: serverTransport }) : buildServer();
      if (!wire) await server.connect(serverTransport);
      if (wire) {
        const normal = serverTransport.onmessage;
        serverTransport.onmessage = (msg, extra) => msg.method?.startsWith('events/') || msg.method === 'notifications/cancelled'
          ? wire(msg, frame => serverTransport.send(frame)) : normal(msg, extra);
      }
      if (!wire) state.notify = () => server.server.sendResourceUpdated({ uri });
      transport = { kind: 'stdio', command };
      createTransport = () => clientTransport;
    }
    manager = new McpClientManager({ registry, threadHost: host, createTransport,
      onServerStderr: ({ message }) => state.errors.push(message) });
    const config = options.configure ? await options.configure(transport, root) : {
      id: serverId, transport, versionMode: options.http || wire ? 'modern' : 'legacy', defaultToolPolicy: { permission: 'allow' },
    };
    await manager.apply({ protocol: 'bush.mcp_snapshot.v2', snapshotId: 'table', revision: 1, servers: [config] });
    assert.equal(registry.resolve('mcp__' + serverId + '__receive_final'), undefined);
    assert.deepEqual(manager.snapshot().servers[0].tools.map(tool => tool.remoteName).sort(), ['admin', 'play'], JSON.stringify(manager.snapshot()));
    assert.ok(registry.resolve(action), JSON.stringify(manager.snapshot()));
  }
  async function boot() {
    sessionsFile = new FileSessionEventPersistence({ root: join(root, 'sessions') });
    tasksFile = new FileSubagentTaskPersistence({ root: join(root, 'subagents') });
    registry = new ToolRegistry();
    const sessions = new SessionStore({ persistence: sessionsFile });
    sessions.ensureSession(sessionId);
    tasks = new SubagentTaskStore({ persistence: tasksFile });
    host = new InMemoryRuntimeHost({ dataRoot: root, toolRegistry: registry, sessionStore: sessions, subagentTaskStore: tasks,
      durableSubagentTasks: true, provider: { stream: respond } });
    await connect();
  }
  state.suspend = async () => {
    await manager?.close();
    await host?.sendCommand({ kind: 'runtime.shutdown', payload: {} });
    sessionsFile?.close();
    tasksFile?.close();
    host = manager = sessionsFile = tasksFile = undefined;
  };
  async function close() {
    await state.suspend();
    await server?.close();
  }
  t.after(async () => { await close(); await rm(root, { recursive: true, force: true }); });
  await options.prepare?.(root);
  await boot();
  const assistant = payload => host.sendCommand({ kind: 'runtime.assistant_conversation', payload: { sessionId, ...payload } });
  state.readAssistant = () => assistant({ action: 'read' });
  state.teamCommand = payload => host.sendCommand({ kind: 'runtime.team_workflow', payload });
  state.teams = async () => (await state.teamCommand({ action: 'list' })).runs;
  state.serviceRequest = async (input, approve = false) => {
    const tool = registry.resolve('assistant_event');
    const context = { sessionId, turn: { request: { sessionId, metadata: { assistantUserRequest: true } } },
      input: tool.decodeInput(input) };
    const admission = await tool.authorize(context);
    if (approve && admission.kind === 'ask') return tool.execute({ ...context, capabilityIds: admission.request.capabilityIds });
    return admission.kind === 'allow' ? tool.execute(context) : admission;
  };
  state.resetAssistant = () => assistant({ action: 'reset' });
  state.grants = () => host.pluginSubscriptions();
  state.answer = (permission, decision) => host.sendCommand({ kind: 'runtime.answer_permission', payload: {
    protocol: 'bush.runtime_permission_answer.v1', permissionId: permission.permissionId, answerId: randomUUID(), decision,
    grantedCapabilityIds: decision === 'allow_once' ? options.selectCapabilities?.(permission.request) ?? permission.request.requestedCapabilityIds : [],
  } });
  state.authorize = async (text, before, decision = 'allow_once') => {
    const id = randomUUID();
    const parent = { protocol: 'bush.session_turn_request.v1', requestId: id, sessionId, turnId: randomUUID(), model: 'fixture',
        providerBinding: options.binding,
        tools: registry.definitions(), prefixMessages: [{ role: 'system', content: 'Host a table.' }],
        inputMessages: [{ messageId: id, message: { role: 'user', content: text } }], permissionMode: 'all_free',
        metadata: { workspaceDir: root, mcpToolDiscovery: true, individuation: { habits: false, predictions: false } } };
    const profile = assistantProfileSchema.parse({});
    if (options.resident) await host.sendCommand({ kind: 'runtime.friends', payload: { action: 'configure', parent, assistant: profile,
      profile: { name: 'Assistant', recognition: {}, language: 'en', timeZone: 'Asia/Shanghai', confirmedAt: new Date(0).toISOString() } } });
    await assistant({ action: 'turn', profile, parent,
      entry: { id, role: 'user', source: 'text', visibility: 'conversation', content: text, createdAt: new Date().toISOString() } });
    const permission = await until(async () => {
      const current = await assistant({ action: 'read' });
      return current.management.permissions[0] ?? (state.parentCalls && !current.busy && assert.fail(current.error || diagnostics()));
    }, diagnostics);
    await before?.(state, permission);
    await state.answer(permission, decision);
    await until(async () => !(await assistant({ action: 'read' })).busy, diagnostics);
  };
  state.send = async (...events) => { state.inbox.push(...events); if (wire) await state.emit(...events); else await state.notify(); };
  state.result = event => until(() => state.results.get(eventKey(event)), diagnostics);
  state.reconnect = async command => { await manager.close(); await server.close(); await connect(command); };
  state.restart = async () => { await close(); await boot(); };
  await state.authorize('Bind seats', options.beforeBind, options.decision);
  assert.ok(state.discovery?.includes(serviceId), diagnostics());
  return state;
}
