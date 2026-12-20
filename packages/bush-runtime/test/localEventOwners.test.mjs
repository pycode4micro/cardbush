import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { AutomationScheduler, InMemoryRuntimeHost, RegisteredAgentStore, SessionStore, ToolRegistry } from '../dist/index.js';
import { PERSONAL_ASSISTANT_SESSION as assistant } from '@cardbush/bush-protocol';

const target = { target: 'agent', agent_id: 'employee' };
const future = () => new Date(Date.now() + 60000).toISOString();
async function until(check) {
  for (let i = 0; i < 300; i++) { if (await check()) return; await sleep(10); }
  assert.fail('Expected event did not arrive');
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'cardbush-local-events-'));
  const id = randomUUID(), calls = [], streams = [], isolated = [], replies = [];
  const agents = new RegisteredAgentStore(join(root, 'registered-agents'));
  const definition = { id: 'employee', name: 'Employee', system_prompt: 'Review assigned orders only.', allowed_tools: ['read_file'] };
  await agents.put(definition, 0);
  const sessions = new SessionStore();
  for (const s of [assistant, 'a', 'b']) {
    sessions.ensureSession(s);
    await mkdir(join(root, s));
    await writeFile(join(root, s, 'test.txt'), 'SCOPE-' + s);
  }
  let clock = Date.now(), host, scheduler, registry;
  const state = { calls, streams, replies, isolated, id, agents, definition, root, canRun: true,
    get scheduler() { return scheduler; }, get host() { return host; },
    owner(sessionId, metadata = {}) {
      return { protocol: 'bush.model_request.v1', requestId: randomUUID(), turnId: randomUUID(), sessionId,
        model: 'fixture', tools: registry.definitions(), permissionMode: 'all_free', messages: [{ role: 'user', content: 'PRIVATE-' + sessionId }],
        metadata: { workspaceDir: join(root, sessionId), projectId: sessionId, desktopConversation: true,
          ...(sessionId === assistant && { assistantUserRequest: true }), ...metadata } };
    },
    async remember(sessionId, metadata) {
      await scheduler.remember({ ...state.owner(sessionId, metadata), prefixMessages: [],
        requestCapabilities: { interactiveRequests: true, vision: false } });
    },
    async invoke(sessionId, input, options = {}) {
      const tool = registry.resolve('assistant_event');
      const request = state.owner(sessionId, options.metadata);
      const context = { sessionId, toolCall: { id: options.id ?? randomUUID() }, input: tool.decodeInput(input), turn: { request } };
      const admission = await tool.authorize(context);
      if (options.approval) return admission.request;
      if (admission.kind === 'ask') assert.equal(admission.request.requiresHuman, true);
      return tool.execute({ ...context, capabilityIds: options.capabilities ?? admission.request?.capabilityIds ?? [] });
    },
    subscribe(s, route = target, options) {
      return state.invoke(s, { action: 'subscribe', service: { id, routes: [{ thread_id: 'shared', ...route }] } }, options);
    },
    list: async s => (await state.invoke(s, { action: 'list', service: { id } })).services[0],
    revoke: s => state.invoke(s, { action: 'delete', service: { id } }),
    send: (stream, message = 'one', body = { data: 'test' }) =>
      streams[stream].send({ threadId: 'shared', eventId: message, text: JSON.stringify(body) }),
    async advance() { clock += 120000; await scheduler.tick(); },
    async open() {
      registry = new ToolRegistry();
      scheduler = new AutomationScheduler({ path: join(root, 'jobs.json'), now: () => clock,
        canRun: () => state.canRun, sessionExists: s => sessions.hasSession(s),
        run: async (job, run, context, signal) => {
          isolated.push({ job, run, context, signal });
          return { status: 'completed', reason: 'done', result: 'local-' + job.sessionId };
        } });
      host = new InMemoryRuntimeHost({ dataRoot: root, sessionStore: sessions, toolRegistry: registry, automation: scheduler,
        provider: { async *stream(request, options) {
          calls.push(request);
          await state.beforeReply?.(request, options);
          const event = { protocol: 'bush.model_event.v1', requestId: request.requestId, createdAt: new Date().toISOString() };
          const step = request.sessionId === 'a' && state.steps?.shift();
          if (step) {
            yield { ...event, sequence: 0, kind: 'tool_call_delta', index: 0, toolCallId: step[0], nameDelta: step[1],
              argumentsDelta: JSON.stringify(step[2]) };
            yield { ...event, sequence: 1, kind: 'response_completed', finishReason: 'tool_calls' };
            return;
          }
          const read = state.read && request.tools.some(tool => tool.name === 'read_file') && !request.messages.some(m => m.role === 'tool');
          if (read) yield { ...event, sequence: 0, kind: 'tool_call_delta', index: 0, toolCallId: 'read', nameDelta: 'read_file',
            argumentsDelta: JSON.stringify({ path: 'test.txt', _display_title: 'Inspect local data' }) };
          else yield { ...event, sequence: 0, kind: 'text_delta', delta: 'Done.' };
          yield { ...event, sequence: 1, kind: 'response_completed', finishReason: read ? 'tool_calls' : 'stop' };
        } } });
      host.attachMcpThreadService({ serviceId: id, server: 'inventory', fingerprint: 'a'.repeat(64), activationHash: 'b'.repeat(64),
        pluginId: 'orders', actions: [], event: { name: 'change', inputSchema: {}, validate: async () => {} },
        listen: (send, signal, [route]) => streams.push({ send, signal, route }),
        deliver: async result => { replies.push(result); await state.ack?.(result); } });
    },
    async close() { await scheduler.close(); await host.sendCommand({ kind: 'runtime.shutdown', payload: {} }); },
  };
  t.after(async () => { await state.close(); await rm(root, { recursive: true, force: true }); });
  await state.open();
  for (const s of ['a', 'b']) await state.remember(s);
  return state;
}

test('three owners share one MCP source, route name and event ID without sharing authorization, context or output', async t => {
  const f = await fixture(t);
  const route = { ...target, allowed_tools: ['read_file'] };
  const cap = (await f.subscribe('a', route, { approval: true })).capabilityIds;
  await assert.rejects(f.subscribe('b', route, { capabilities: cap }), /event_service_changed/);
  await f.subscribe('a', route);
  assert.equal((await f.list('b')).routes, undefined);
  assert.equal((await f.list(assistant)).routes, undefined);
  await f.subscribe('b', route);
  await f.subscribe(assistant, route);
  f.read = true;
  await Promise.all([0, 1, 2].flatMap(i => [f.send(i), f.send(i)]));
  assert.equal(f.calls.length, 6);
  assert.equal(f.replies.length, 3);
  for (const [i, s] of ['a', 'b', assistant].entries()) {
    const calls = f.calls.filter(c => c.metadata.parentSessionId === s);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0].tools.map(tool => tool.name), ['read_file']);
    assert.equal(calls[0].metadata.subagentMode, 'clean');
    assert.equal(calls[0].metadata.registeredAgentId, target.agent_id);
    assert.equal(calls[0].metadata.eventChildReadTurn, true);
    assert.deepEqual(calls[1].messages.slice(0, calls[0].messages.length), calls[0].messages);
    assert.deepEqual(calls[1].tools, calls[0].tools);
    const receipts = calls[1].messages.filter(message => message.role === 'tool' && message.toolCallId === 'read');
    assert.equal(receipts.length, 1);
    assert.match(receipts[0].content, new RegExp('SCOPE-' + s));
    assert.doesNotMatch(JSON.stringify(calls), /PRIVATE-/);
    assert.deepEqual(f.replies[i], { threadId: 'shared', eventId: 'one', status: 'completed' });
  }
  await f.revoke('a');
  assert.equal(f.streams[0].signal.aborted, true);
  assert.equal(f.streams[1].signal.aborted, false);
  await assert.rejects(f.send(0, 'late'));
  await f.send(1, 'late');
  assert.equal(f.calls.length, 8);
});

test('cold ACK replay uses the persisted local receipt and rejects a changed registration', async t => {
  const f = await fixture(t);
  await f.subscribe('a');
  f.ack = () => { throw Error('lost ACK'); };
  await assert.rejects(f.send(0, 'one', { a: 1, b: 2 }), /lost ACK/);
  assert.equal(f.calls.length, 1);
  f.ack = undefined;
  await f.close(); await f.open();
  await f.send(1, 'one', { b: 2, a: 1 });
  assert.equal(f.calls.length, 1);
  await f.agents.put({ ...f.definition, enabled: false }, 1);
  await assert.rejects(f.send(1, 'two'), /event_target_changed/);
  assert.equal((await f.list('a')).routes[0].status, 'blocked');
  await assert.rejects(f.send(1, 'three'));
  assert.equal(f.calls.length, 1);
});

test('project clocks and hooks launch the same registered role once, never the default scheduler model', async t => {
  const f = await fixture(t);
  const at = future();
  const input = { action: 'create', at, text: 'review', event_target: target };
  await f.invoke('a', input);
  const [job] = (await f.scheduler.list()).jobs;
  await assert.rejects(f.scheduler.manage({ action: 'update', id: job.id, definition: {
    prompt: 'replacement', sessionId: 'a', name: 'bad', trigger: { kind: 'once', at } } }), /new_grant/);
  await f.close(); await f.open();
  await Promise.all([f.advance(), f.scheduler.tick(), f.scheduler.tick()]);
  await until(async () => (await f.scheduler.list()).jobs[0].runs.at(-1)?.status === 'completed');
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].metadata.parentSessionId, 'a');
  assert.deepEqual(f.calls[0].tools, []);
  assert.equal((await f.invoke('b', { action: 'results' })).total, 0);
  assert.equal((await f.invoke('a', { action: 'results' })).total, 1);
  const hook = { action: 'subscribe', topic: 'inventory', text: 'review changes', event_target: target, session_hook: { event: 'Stop' } };
  await f.invoke('b', hook); await f.invoke('b', hook);
  await f.scheduler.emit({ id: 'change', event: 'Stop', sessionId: 'a' });
  for (let i = 0; i < 2; i++) await f.scheduler.emit({ id: 'change', event: 'Stop', sessionId: 'b' });
  await f.scheduler.tick();
  await until(async () => (await f.scheduler.list('b')).jobs[0].runs.at(-1)?.status === 'completed');
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[1].metadata.parentSessionId, 'b');
  assert.deepEqual(f.isolated, []);
});

test('project inbox does not run with the interactive catalog and revocation cancels a queued wake', async t => {
  const f = await fixture(t);
  await f.subscribe('a', { target: 'conversation' });
  await f.send(0); await f.send(0);
  assert.equal(f.isolated.length, 1);
  assert.deepEqual(f.isolated[0].context.tools, []);
  assert.equal(f.isolated[0].context.metadata.toolExecutionPolicy, 'none');
  assert.notEqual(f.isolated[0].run.sessionId, 'a');
  assert.equal((await f.invoke('b', { action: 'results' })).total, 0);
  assert.equal((await f.invoke(assistant, { action: 'results' })).total, 0);
  assert.equal((await f.scheduler.reminder(undefined, assistant)).total, 0);
  assert.equal((await f.scheduler.reminder('a')).total, 1);
  f.canRun = false;
  const queued = assert.rejects(f.send(0, 'queued'));
  await until(async () => (await f.scheduler.list('a')).jobs[0].runs.at(-1).status === 'queued');
  await f.revoke('a'); await queued;
  f.canRun = true;
  await f.scheduler.tick();
  assert.equal(f.isolated.length, 1);
});

test('no child, Fork, remote source, background receipt or approval substitution may create a grant', async t => {
  const f = await fixture(t);
  for (const metadata of [{ agentRole: 'child' }, { subagentMode: 'fork' }, { remoteDelegation: true },
    { automationRunId: 'run' }, { botSourceRef: 'external' }, { assistantReportId: 'report' }])
    await assert.rejects(f.subscribe('a', target, { metadata }), /owner_required/);
  await assert.rejects(f.subscribe('a', { target: 'assistant' }));
  await assert.rejects(f.invoke('a', { action: 'create', at: future(), text: 'wake' },
    { metadata: { subagentMode: 'fork' } }), /IDENTITY_REQUIRED/);
  await assert.rejects(f.subscribe(assistant, { target: 'conversation' }));
  await assert.rejects(f.subscribe('a', { ...target, allowed_tools: ['terminal_exec'] }), /event_tool_not_allowed/);
  await assert.rejects(f.subscribe('a', target, { capabilities: [] }), /event_service_changed/);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.streams, []);
});

test('the shipped employee examples register a role lazily and a declined subscription leaves it dormant', async t => {
  const f = await fixture(t);
  const guide = await readFile(new URL('../../../assets/skills/cardbush-docs/references/agent-threads.md', import.meta.url), 'utf8');
  const section = guide.split('### 直接唤醒注册型 Agent')[1].split('### ')[0];
  const [save, subscribe] = [...section.matchAll(/```json\s*([\s\S]+?)```/g)].map(([, json]) => JSON.parse(json));
  subscribe.service.id = f.id;
  f.steps = [
    ['save-schema', 'get_tool_schema', { name: 'subagent', action: 'save' }],
    ['hire', 'call_tool', { name: 'subagent', arguments: save }],
    ['route-schema', 'get_tool_schema', { name: 'assistant_event', action: 'subscribe' }],
    ['bind', 'call_tool', { name: 'assistant_event', arguments: subscribe }],
  ];
  const { messages, ...parent } = f.owner('a');
  const turn = f.host.runSessionTurn({ ...parent, protocol: 'bush.session_turn_request.v1', prefixMessages: [],
    inputMessages: [{ messageId: 'm1', message: messages[0] }] });
  const permission = () => f.host.events('a', parent.turnId).find(e => e.kind === 'permission_requested')?.payload;
  await until(() => permission() || f.calls.length > 4);
  const approval = permission();
  assert.ok(approval, f.calls.at(-1)?.messages.at(-1)?.content.slice(-400));
  assert.deepEqual(approval.actions, ['assistant.event.subscribe']);
  assert.deepEqual(f.streams, []);
  await f.host.sendCommand({ kind: 'runtime.answer_permission', payload: { protocol: 'bush.runtime_permission_answer.v1',
    permissionId: approval.permissionId, decision: 'deny', answerId: randomUUID() } });
  assert.equal((await turn).payload.status, 'completed');
  const hired = JSON.parse(f.calls[2].messages.find(m => m.toolCallId === 'hire').content);
  assert.equal(hired.team_event_eligible, true);
  assert.equal(hired.agent_id, subscribe.service.routes[0].agent_id);
  assert.deepEqual((await f.agents.get(hired.agent_id)).definition.allowed_tools, []);
  assert.equal((await f.list('a')).subscription_status, 'unsubscribed');
  assert.deepEqual(f.streams, []);
  assert.equal(f.calls.length, 5);
  for (const request of f.calls) assert.deepEqual(request.tools, f.calls[0].tools);
});

test('connection and builtin discovery cannot authorize an event employee, even with a valid route capability', async t => {
  const f = await fixture(t);
  const builtin = { target: 'agent', agent_id: 'builtin.cardbush' };
  for (const owner of [assistant, 'a']) {
    const source = await f.list(owner);
    assert.equal(source.connected, true);
    assert.equal(source.subscription_status, 'unsubscribed');
    const { capabilityIds } = await f.subscribe(owner, target, { approval: true });
    await assert.rejects(f.subscribe(owner, builtin, { capabilities: capabilityIds }), /event_local_agent_required/);
    await assert.rejects(f.invoke(owner, { action: 'create', at: future(), text: 'wake', event_target: builtin }),
      /event_local_agent_required/);
    assert.equal((await f.list(owner)).routes, undefined);
  }
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.streams, []);
});

test('desktop catalog stays frozen through lazy recall, explicit approval and an asynchronous event', async t => {
  const f = await fixture(t);
  f.steps = [
    ['recall', 'get_tool_schema', { name: 'assistant_event', action: 'subscribe' }],
    ['bind', 'call_tool', { name: 'assistant_event', arguments: { action: 'subscribe',
      service: { id: f.id, routes: [{ ...target, thread_id: 'shared' }] } } }],
  ];
  const { messages, ...parent } = f.owner('a');
  const turn = f.host.runSessionTurn({ ...parent, protocol: 'bush.session_turn_request.v1', prefixMessages: [],
    inputMessages: [{ messageId: 'm1', message: messages[0] }] });
  const permission = () => f.host.events('a', parent.turnId).find(e => e.kind === 'permission_requested')?.payload;
  await until(() => permission() || f.calls.length > 2);
  const approval = permission();
  assert.ok(approval, JSON.stringify(f.calls.at(-1)?.messages.at(-1)).slice(-500));
  assert.equal(f.streams.length, 0);
  assert.equal(approval.requestedCapabilityIds.length, 1);
  assert.match(approval.requestedCapabilityIds[0], /^agent-thread:route:/);
  await f.host.sendCommand({ kind: 'runtime.answer_permission', payload: { protocol: 'bush.runtime_permission_answer.v1',
    permissionId: approval.permissionId, decision: 'allow_once', answerId: randomUUID(), grantedCapabilityIds: approval.requestedCapabilityIds } });
  assert.equal((await turn).payload.status, 'completed');
  assert.equal(f.calls.length, 3);
  const first = f.calls[0].tools.find(tool => tool.name === 'assistant_event');
  assert.equal(first.inputSchema.properties.service, undefined);
  assert.match(f.calls[1].messages.find(m => m.toolCallId === 'recall').content, /agent_id/);
  for (const i of [1, 2]) {
    const before = f.calls[i - 1], after = f.calls[i];
    assert.deepEqual(after.tools, before.tools);
    assert.deepEqual(after.messages.slice(0, before.messages.length), before.messages);
  }
  await f.send(0);
  assert.equal(f.calls.length, 4);
  assert.equal(f.calls.at(-1).metadata.registeredAgentId, 'employee');
});

test('a grant revoked during inference stops the child, suppresses the next tool and rejects late deliveries', async t => {
  const f = await fixture(t);
  await f.subscribe('a', { ...target, allowed_tools: ['read_file'] });
  const start = Promise.withResolvers(), gate = Promise.withResolvers();
  f.read = true;
  f.beforeReply = async (_, options) => { start.resolve(options.signal); await gate.promise; };
  const active = assert.rejects(f.send(0));
  const signal = await start.promise;
  try {
    await f.revoke('a');
    await until(() => signal.aborted);
  } finally { gate.resolve(); }
  await active;
  await assert.rejects(f.send(0, 'two'));
  assert.deepEqual(f.replies, []);
  assert.equal(f.calls.length, 1);
});

test('a different project cannot reuse a session grant and deleting a schedule cancels a queued dispatch', async t => {
  const f = await fixture(t);
  await f.subscribe('a');
  const input = { action: 'create', at: future(), text: 'review', event_target: target };
  const { eventId } = await f.invoke('a', input);
  f.canRun = false;
  await f.advance();
  assert.equal((await f.scheduler.list('a')).jobs[0].runs[0].status, 'queued');
  await f.invoke('a', { action: 'delete', eventId });
  await f.remember('a', { projectId: 'moved' });
  f.canRun = true;
  await f.scheduler.tick();
  await assert.rejects(f.send(0), /event_target_changed/);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.isolated, []);
});

test('one conversation inbox processes distinct simultaneous events in order and skips a concurrent replay', async t => {
  const f = await fixture(t);
  await f.subscribe('a', { target: 'conversation' });
  await Promise.all(['first', 'second', 'first', 'third'].map(id => f.send(0, id)));
  assert.deepEqual(f.isolated.map(({ job }) => JSON.parse(job.prompt).eventId), ['first', 'second', 'third']);
  assert.equal(new Set(f.isolated.map(({ run }) => run.sessionId)).size, 3);
  assert.equal(f.calls.length, 0);
});

test('shutdown cannot acknowledge an unstarted wake and only a matching replay can resume it', async t => {
  const f = await fixture(t);
  f.canRun = false;
  await f.subscribe('a', { target: 'conversation' });
  const pending = assert.rejects(f.send(0, 'pending'));
  await until(async () => (await f.scheduler.list('a')).jobs[0]?.runs[0]?.status === 'queued');
  await f.close(); await pending;
  assert.deepEqual(f.replies, []);
  f.canRun = true;
  await f.open(); await f.scheduler.tick();
  assert.equal(f.isolated.length, 0);
  await f.send(1, 'pending');
  await f.send(1, 'pending');
  assert.equal(f.isolated.length, 1);
  assert.deepEqual(f.replies.map(r => r.status), ['completed']);
  assert.deepEqual((await f.scheduler.list('a')).jobs[0].runs.map(r => r.status), ['completed']);
});

test('an offline queue needs the live grant again and cannot block a renewed subscription', async t => {
  const f = await fixture(t);
  f.canRun = false;
  await f.subscribe('a', { target: 'conversation' });
  const pending = assert.rejects(f.send(0, 'same', { shop: 'old' }));
  await until(async () => (await f.scheduler.list('a')).jobs[0]?.runs[0]?.status === 'queued');
  await f.close(); await pending;
  f.canRun = true;
  await f.open();
  await f.scheduler.tick();
  assert.equal(f.isolated.length, 0);
  await f.revoke('a');
  await f.subscribe('a', { target: 'conversation' });
  await assert.rejects(f.send(1, 'same', { shop: 'old' }));
  await f.send(2, 'same', { shop: 'new' });
  assert.equal(f.isolated.length, 1);
  assert.match(f.isolated[0].job.prompt, /new/);
  assert.doesNotMatch(f.isolated[0].job.prompt, /old/);
  assert.deepEqual((await f.scheduler.list('a')).jobs[0].runs.map(r => r.status), ['stopped', 'completed']);
});

test('revoking read or delegation permissions invalidates an approved desktop route before inference', async t => {
  const f = await fixture(t);
  for (const [index, session] of ['a', 'b'].entries()) {
    await f.subscribe(session, { ...target, allowed_tools: ['read_file'] });
    await f.remember(session, index ? { disabledTools: ['subagent'] } : { childAgentPolicy: { disabledTools: ['read_file'] } });
    await assert.rejects(f.send(index), /event_target_changed/);
  }
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.replies, []);
});

test('a scheduled Clean continuation cannot use another project through an old task ID', async t => {
  const f = await fixture(t);
  f.steps = [['clean', 'subagent', { prompt: 'Check the original order', mode: 'clean', system_prompt: 'Review orders.' }]];
  await f.host.runModelTurn(f.owner('a'));
  await until(() => f.calls.some(request => request.metadata.subagentMode === 'clean'));
  const child = f.calls.find(request => request.metadata.subagentMode === 'clean');
  const request = { action: 'create', at: future(), text: 'Review the new order',
    event_target: { target: 'child', task_id: child.metadata.subagentTaskId } };
  const metadata = { projectId: 'different' };
  await f.remember('a', metadata);
  await f.invoke('a', request, { metadata });
  await f.advance();
  const job = async () => (await f.scheduler.list('a')).jobs[0];
  await until(async () => (await job()).runs[0]?.status === 'failed');
  assert.match((await job()).runs[0].error, /event_target_changed/);
  assert.equal(f.calls.filter(r => r.metadata.agentRole === 'child').length, 1);
});
