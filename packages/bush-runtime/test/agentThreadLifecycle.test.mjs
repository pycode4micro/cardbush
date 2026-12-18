import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runIsolatedRoleTurn } from '@cardbush/bush-runtime/agent-thread-client';
import { AgentThreadStore } from '../dist/agentThreadStore.js';
import { AgentThreadService, eventServiceSchema } from '../dist/agentThreadService.js';
import { SubagentTaskStore } from '../dist/subagentTaskStore.js';
import { KeyedSerialQueue } from '../dist/keyedSerialQueue.js';

const hash = text => createHash('sha256').update(text).digest('hex');
const authorization = 'f'.repeat(64);
const parent = { protocol: 'bush.model_request.v1', sessionId: 'personal-assistant', turnId: 'start',
  requestId: 'request', model: 'fixture', tools: [], messages: [] };
const thread = { threadId: 'actor', taskId: 'anchor', contextId: 'private' };
const grant = () => ({ id: randomUUID(), name: 'service', authHash: hash(authorization), parent, threads: [thread], expiresAt: 0 });
const request = (service, messageId, fields) => ({ authorization, request: {
  profile: 'subagent-remote-proton', version: '0.1', serviceId: service.id, threadId: thread.threadId, messageId,
  operation: 'observe', ...fields,
} });
const start = (tasks, taskId, prompt, parentSessionId = parent.sessionId) => tasks.start({
  taskId, prompt, parentSessionId, parentTurnId: 't', childSessionId: thread.contextId,
  childTurnId: 'turn-' + taskId, inheritContext: false, inheritedMessageCount: 0,
});
const finish = (tasks, taskId, parentSessionId = parent.sessionId) => tasks.finish({ taskId, parentSessionId,
  status: 'completed', usage: {}, finalResponse: 'done', errorMessage: '' });
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'cardbush-thread-ledger-'));
  const file = join(root, 'services.json');
  const handles = [];
  t.after(async () => {
    for (const handle of handles) handle.close();
    await rm(root, { recursive: true, force: true });
  });
  return { file, open(runtime, tasks = new SubagentTaskStore()) {
    const handle = runtime ? new AgentThreadService(file, tasks, { reconcile() {}, ...runtime }) : new AgentThreadStore(file);
    handles.push(handle);
    return handle;
  } };
}

const owner = { ...parent, metadata: { assistantUserRequest: true } };
function connectSource(host, streams, serviceId = randomUUID()) {
  host.attach({ serviceId, server: 'events', fingerprint: hash(serviceId), activationHash: hash(serviceId), actions: [],
    event: { name: 'order', inputSchema: {}, validate: async () => {} },
    listen: (dispatch, signal, routes) => streams.push({ serviceId, dispatch, signal, routes }) });
  return serviceId;
}
const member = (id, node) => ({ id, routes: [{ target: 'team_member', team_id: 'operations', node_id: node,
  thread_id: 'orders', arguments: { shop: node } }] });
const approval = async (host, selection) => (await host.authorize(owner, selection)).request.capabilityIds;
const teamHost = (open, deliveries) => open({ teams: () => ({
  bindEvent: async destination => ({ destination, revision: 1, fingerprint: hash('team') }),
  runEvent: async (_, grant, event) => { deliveries.push([grant.destination.node_id, event.text]); return { status: 'completed' }; },
}) });

test('concurrent grants for the same stream cannot split the filter from the employee', async t => {
  const { open } = await fixture(t);
  const streams = [], deliveries = [], host = teamHost(open, deliveries);
  const id = connectSource(host, streams);
  const selections = [member(id, 'inventory'), member(id, 'returns')];
  const approvals = await Promise.all(selections.map(s => approval(host, s)));
  const results = await Promise.allSettled(selections.map((s, i) => host.manage(owner, s, approvals[i])));
  assert.equal(streams.length, 1);
  const [{ dispatch, routes }] = streams;
  const shop = routes[0].arguments.shop;
  await dispatch({ threadId: 'orders', eventId: 'first', text: shop });
  assert.deepEqual(deliveries, [[shop, shop]]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.find(r => r.status === 'rejected').reason.code, 'event_service_changed');
  assert.equal(open().current(id).threads[0].team.destination.node_id, shop);
});

function routeAction(host, id, route, action) {
  const selection = { id, route_id: route.route_id, expected_revision: route.expected_revision };
  return host.authorize(owner, selection, action).then(({ request }) => host.manage(owner, selection, request.capabilityIds, action));
}

test('grant a subset, add without replay, pause/resume on the original cursor and retire only one route', async t => {
  const { open } = await fixture(t);
  const streams = [], deliveries = [], host = teamHost(open, deliveries), id = connectSource(host, streams);
  const route = node => ({ ...member(id, node).routes[0], thread_id: node });
  const selection = { id, routes: ['A','B','C','D'].map(route) };
  const caps = await approval(host, selection);
  assert.equal(caps.length, 4);
  await assert.rejects(host.manage(owner, selection, [caps[0], 'unknown']), /event_service_changed/);
  assert.equal(streams.length, 0);
  const initial = await host.manage(owner, selection, caps.slice(0, 3));
  assert.deepEqual(initial.declined, ['D']);
  assert.deepEqual(initial.added, ['A','B','C']);
  const [a,b,c] = streams;
  const send = (stream, threadId, eventId) => stream.dispatch({ threadId, eventId, text: eventId });
  await send(a, 'A', '1'); a.routes[0].checkpoint('c1');
  await assert.rejects(send(a, 'B', 'misroute'), /thread_service_unavailable/);
  const add = { id, routes: [route('D')] };
  const approved = await approval(host, add);
  b.routes[0].checkpoint('b1');
  const next = await host.manage(owner, add, approved);
  assert.deepEqual(next.added, ['D']);
  assert.equal(streams.length, 4);
  const paused = await routeAction(host, id, initial.threads[0], 'pause');
  assert.equal(paused.threads[0].status, 'paused');
  assert.equal(a.signal.aborted, true);
  assert.equal(b.signal.aborted || c.signal.aborted, false);
  await assert.rejects(routeAction(host, id, initial.threads[0], 'resume'), /event_service_changed/);
  assert.throws(() => a.routes[0].checkpoint('late'));
  await send(b, 'B', '1'); b.routes[0].checkpoint('b2');
  const resumed = await routeAction(host, id, paused.threads[0], 'resume');
  const latest = streams.at(-1);
  assert.equal(streams.length, 5);
  assert.equal(latest.routes[0].cursor, 'c1');
  await send(latest, 'A', '1');
  assert.deepEqual(deliveries, [['A','1'],['B','1']]);
  await routeAction(host, id, resumed.threads[0], 'delete');
  const replace = { id, routes: [route('A')] };
  await host.manage(owner, replace, await approval(host, replace));
  assert.equal(streams.at(-1).routes[0].cursor, null);
  assert.equal(open().current(id).positions.B, 'b2');
  await assert.rejects(send(latest, 'A', 'late'));
  await send(streams.at(-1), 'A', '1');
  assert.deepEqual(deliveries, [['A','1'],['B','1'],['A','1']]);
  await send(c, 'C', '2');
  assert.deepEqual(deliveries.at(-1), ['C','2']);
});

test('a Fork cannot be selected as an existing task by scheduled or MCP events', async t => {
  const { open } = await fixture(t);
  const tasks = new SubagentTaskStore(), streams = [];
  tasks.start({ taskId: 'fork', prompt: 'private', parentSessionId: owner.sessionId, parentTurnId: 'origin',
    childSessionId: 'forked', childTurnId: 'child-turn', inheritContext: true, inheritedMessageCount: 1 });
  const host = open({ enqueue: () => assert.fail('no Fork admission') }, tasks);
  const id = connectSource(host, streams);
  await assert.rejects(approval(host, { id, routes: [{ task_id: 'fork' }] }), /event_fork_not_allowed/);
  await assert.rejects(host.scheduledGrant(owner, { target: 'child', task_id: 'fork' }, {}), /event_fork_not_allowed/);
  assert.deepEqual(streams, []);
});

test('bounded subscriptions expire by task or time without stopping persistent peers', async t => {
  const { open } = await fixture(t);
  const tasks = new SubagentTaskStore(), streams = [];
  start(tasks, 'work', 'live');
  const host = open({ teams: () => ({ bindEvent: async destination => ({ destination, revision: 1, fingerprint: hash('ok') }) }) }, tasks);
  const id = connectSource(host, streams);
  const route = (node, lifetime) => ({ ...member(id, node).routes[0], thread_id: node, lifetime });
  const selection = { id, routes: [route('A', { task_id: 'work' }), route('B', { until: new Date(Date.now()+240).toISOString() }), route('C')] };
  const receipt = await host.manage(owner, selection, await approval(host, selection));
  finish(tasks, 'work');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(streams[0].signal.aborted, true);
  await assert.rejects(approval(host, { id, routes: [route('X', { task_id: 'work' })] }), /event_route_task_unavailable/);
  await new Promise(resolve => setTimeout(resolve, 280));
  assert.deepEqual(streams.map(s => s.signal.aborted), [true,true,false]);
  const views = host.listServices(owner, {}, id).services[0].routes;
  assert.deepEqual(views.map(v => v.status), ['expired','expired','active']);
  await assert.rejects(routeAction(host, id, views[1], 'resume'), /event_route_state/);
  assert.equal(views[2].expected_revision, receipt.threads[2].expected_revision);
});

test('selective approvals are limited to approved route capabilities and cannot be cached as session grants', async () => {
  const { RuntimePermissionBroker } = await import('../dist/runtimePermissionBroker.js');
  const broker = new RuntimePermissionBroker({ createPermissionId: () => 'select' });
  const ids = ['A','B'].map(id => 'agent-thread:route:' + hash(id));
  const request = { reason:'test', actions:['assistant.event.subscribe'], capabilityIds:ids,
    requiresHuman:true, toolCallId:'call', targets:[{kind:'opaque',value:'shop'}] };
  const answer = { protocol:'bush.runtime_permission_answer.v1', permissionId:'select', answerId:'ok',
    decision:'allow_once', grantedCapabilityIds:[ids[1]] };
  const pending = broker.request(request);
  assert.throws(() => broker.answer({ ...answer, decision:'allow_session' }));
  assert.throws(() => broker.answer({ ...answer, grantedCapabilityIds:['unknown'] }));
  assert.throws(() => broker.answer({ ...answer, grantedCapabilityIds:[] }));
  broker.answer(answer);
  assert.deepEqual((await pending).grantedCapabilityIds, [ids[1]]);
  const ordinary = broker.request({ ...request, actions:['read_file'] });
  assert.throws(() => broker.answer(answer));
  broker.answer({ ...answer, grantedCapabilityIds:ids });
  await ordinary;
});

test('an existing grant gains single-route controls without resetting cursors, receipts or a pending ACK', async t => {
  const { open } = await fixture(t);
  const db = open(), id = randomUUID(), notices = [], acks = [], streams = [];
  const thread = { threadId: 'alerts', target: 'assistant', origins: ['source'], arguments: { region:'west' } };
  const saved = { ...grant(), id, authHash: hash(id), mcp:true, threads:[thread], positions:{ alerts:'before' } };
  db.save(saved);
  const done = db.admit(saved, thread, 'old', 'archived');
  db.transition(done.taskId, 'delivered');
  const connect = host => host.attach({ serviceId:id, server:'events', fingerprint:hash(id), activationHash:hash(id),
    actions:[], event:{ name:'alerts', inputSchema:{}, validate:async () => {} },
    listen(dispatch, signal, routes) { streams.push({ dispatch,signal,routes }); },
    async deliver(result) {
      acks.push(result);
      if (acks.length === 1) throw Error('LOST_ACK');
    } });
  const runtime = { notifyAssistant: (...args) => notices.push(args) };
  const first = open(runtime);
  const attached = connect(first);
  assert.equal(streams[0].routes[0].cursor,'before');
  assert.ok(first.listServices(owner,{},id).services[0].routes[0].expected_revision);
  await streams[0].dispatch({ threadId:'alerts', eventId:'old', text:'archived' });
  assert.equal(notices.length,0);
  const fresh = { threadId:'alerts', eventId:'new', text:'live' };
  await assert.rejects(streams[0].dispatch(fresh), /LOST_ACK/);
  attached.close();
  const second = open(runtime);
  connect(second);
  await streams[1].dispatch(fresh);
  assert.equal(notices.length,1);
  assert.equal(acks.length,2);
  assert.equal(db.receipt(id,'alerts','new').state,'delivered');
  assert.equal(db.receipt(id,'alerts','old').taskId,done.taskId);
});

test('a revoked route cannot checkpoint a new grant while its sibling remains live', async t => {
  const { open } = await fixture(t);
  const streams = [], deliveries = [], first = teamHost(open, deliveries), second = teamHost(open, deliveries);
  const id = connectSource(first, streams);
  const selection = member(id,'A');
  selection.routes.push({ ...member(id,'B').routes[0], thread_id:'B' });
  const bound = await first.manage(owner,selection,await approval(first,selection));
  connectSource(second, streams,id);
  await routeAction(second,id,bound.threads[0],'delete');
  const replacement = member(id,'new');
  await second.manage(owner,replacement,await approval(second,replacement));
  await assert.rejects(streams[0].dispatch({threadId:'orders',eventId:'later',text:'old'}), /thread_service_unavailable/);
  assert.throws(() => streams[0].routes[0].checkpoint('stale'), /thread_service_unavailable/);
  streams[1].routes[0].checkpoint('peer');
  assert.deepEqual(open().current(id).positions,{ B:'peer' });
  await streams.at(-1).dispatch({threadId:'orders',eventId:'later',text:'fresh'});
  assert.deepEqual(deliveries,[['new','fresh']]);
});

test('one child context cannot be handed off to two competing service grants', async t => {
  const { open } = await fixture(t);
  const tasks = new SubagentTaskStore();
  start(tasks, thread.taskId, 'ready'); finish(tasks, thread.taskId);
  const host = open({}, tasks), streams = [];
  const selections = ['one', 'two'].map(thread_id => ({ id: connectSource(host, streams),
    routes: [{ task_id: thread.taskId, thread_id }] }));
  const approvals = await Promise.all(selections.map(s => approval(host, s)));
  const results = await Promise.allSettled(selections.map((s, i) => host.manage(owner, s, approvals[i])));
  assert.equal(streams.length, 1);
  assert.equal(results.find(r => r.status === 'rejected').reason.code, 'thread_already_handed_off');
});

test('only one worker route per logical filter, independent of nested JSON property order', async t => {
  const { open } = await fixture(t);
  const host = teamHost(open, []), id = connectSource(host, []);
  const route = member(id, 'inventory').routes[0];
  const select = args => ({ id, routes: [
    { ...route, arguments: { filters: { region: 'eu', action: 'check' }, shops: [1, 2] } },
    { ...route, thread_id: 'other', arguments: args },
  ] });
  const filters = { action: 'check', region: 'eu' };
  await assert.rejects(approval(host, select({ shops: [1, 2], filters })), { code: 'duplicate_thread_binding' });
  await approval(host, select({ shops: [2, 1], filters }));
});

test('old source callbacks cannot dispatch or checkpoint a reauthorized route with the same ID', async t => {
  const { open } = await fixture(t);
  const streams = [], deliveries = [], first = teamHost(open, deliveries), second = teamHost(open, deliveries);
  const id = connectSource(first, streams);
  const bind = async (host, selection) => host.manage(owner, selection, await approval(host, selection));
  await bind(first, member(id, 'inventory'));
  await bind(second, { id });
  connectSource(second, streams, id);
  await bind(second, member(id, 'returns'));
  const event = { threadId: 'orders', eventId: 'late', text: 'PRIVATE-inventory' };
  await assert.rejects(streams[0].dispatch(event), { code: 'thread_service_unavailable' });
  assert.throws(() => streams[0].routes[0].checkpoint('old'), { code: 'thread_service_unavailable' });
  assert.throws(() => streams[0].routes[0].gap(), { code: 'thread_service_unavailable' });
  await streams[1].dispatch({ ...event, text: 'PRIVATE-returns' });
  assert.deepEqual(deliveries, [['returns', 'PRIVATE-returns']]);
  assert.equal(open().current(id).positions, undefined);
});

test('duplicate read grants fail at the public contract, before accepting a job that cannot persist', () => {
  const s = member(randomUUID(), 'inventory');
  s.routes[0].allowed_tools = ['read_file', 'read_file'];
  assert.equal(eventServiceSchema.safeParse(s).success, false);
});

test('explicit event normalization accepts an older byte digest without changing plain inbox identity', async t => {
  const { open } = await fixture(t);
  const service = { ...grant(), mcp: true };
  const original = '{"b":2,"a":1}', canonical = '{"a":1,"b":2}';
  const store = open();
  store.save(service);
  const old = store.admit(service, thread, 'old-event', original);
  assert.deepEqual({ ...store.admit(service, thread, 'old-event', canonical, original) }, old);
  const raw = store.admit(service, thread, 'plain', original);
  assert.throws(() => store.admit(service, thread, 'plain', canonical), { code: 'thread_message_conflict', awaitingAck: true });
  store.transition(raw.taskId, 'delivered');
  assert.throws(() => store.admit(service, thread, 'plain', canonical), { code: 'thread_message_conflict', awaitingAck: false });
});

test('10,000 legacy receipts migrate once, allow new messages, and retain conflict identity after compaction', async t => {
  const { file, open } = await fixture(t);
  const service = { ...grant(), mcp: true }, { threadId } = thread;
  const receipts = Array.from({ length: 10_000 }, (_, i) => {
    const messageId = 'event-' + i;
    return { threadId, messageId, taskId: 'service-thread-' + hash(JSON.stringify([service.id, threadId, messageId])),
      digest: hash('first'), delivered: true };
  });
  const original = JSON.stringify([{ ...service, receipts }]);
  await writeFile(file, original);
  const store = open();
  assert.equal(store.admit(service, thread, 'event-0', 'first').state, 'delivered');
  assert.throws(() => store.admit(service, thread, 'event-0', 'changed'), { code: 'thread_message_conflict' });
  const next = store.admit(service, thread, 'new', 'new input');
  assert.equal(store.transition(next.taskId, 'submitted', true), true);
  assert.equal(store.transition(next.taskId, 'submitted', true), false);
  assert.equal(store.route(service.id, next.taskId).messageId, 'new');
  assert.ok(store.transition(next.taskId, 'delivered'));
  assert.equal(store.route(service.id, next.taskId), undefined);
  store.close();
  const reopened = open();
  assert.equal(reopened.admit(service, thread, 'new', 'new input').state, 'delivered');
  reopened.save({ ...service, revoked: true }, service);
  reopened.close();
  const retired = open();
  assert.equal(retired.current(service.id).revoked, true);
  assert.equal(retired.receipt(service.id, threadId, 'new'), undefined);
  assert.equal(await readFile(file, 'utf8'), original);
});

test('a failed migration never publishes a partial grant or discards the old file', async t => {
  const { file, open } = await fixture(t);
  const service = grant(), data = JSON.stringify([{ ...service, receipts: [] }, { ...service, receipts: [] }]);
  await writeFile(file, data);
  assert.throws(() => open().all());
  assert.equal(await readFile(file, 'utf8'), data);
  await writeFile(file, JSON.stringify([{ ...service, receipts: [] }]));
  assert.equal(open().all().length, 1);
});

test('cold HTTP observation restores only pending work in order, never replays a claimed turn with no outcome', async t => {
  const { open } = await fixture(t);
  const store = open(), service = grant(), tasks = new SubagentTaskStore(), executed = [];
  store.save(service);
  const claimed = store.admit(service, thread, 'unknown', 'unknown');
  store.transition(claimed.taskId, 'submitted');
  for (const id of ['first', 'second']) store.admit(service, thread, id, id);
  store.close();
  const host = open({ async enqueue(_parent, _anchor, task, text, claim) {
    claim();
    executed.push(text);
    start(tasks, task, text);
    finish(tasks, task);
  } }, tasks);
  const observe = messageId => host.command(request(service, messageId, { after: 0, waitMs: 1_000 }));
  await Promise.all([observe('second'), observe('first'), observe('first')]);
  assert.deepEqual(executed, ['first', 'second']);
  assert.equal((await host.command(request(service, 'second'))).output, 'done');
  assert.equal((await host.command(request(service, 'unknown', { operation: 'message', text: 'unknown', delivery: 'queue' }))).code, 'outcome_unknown');
  assert.deepEqual(executed, ['first', 'second']);
  assert.deepEqual(open().pending(service.id), []);
});

test('revocation while preparing a child prevents its admission and wakes pending observers', async t => {
  const { open } = await fixture(t);
  const service = grant(), store = open();
  store.save(service);
  store.close();
  const ready = Promise.withResolvers(), gate = Promise.withResolvers(), done = Promise.withResolvers();
  let started = false;
  const host = open({ async enqueue(_parent, _anchor, _task, _text, claim) {
    ready.resolve();
    await gate.promise;
    try { claim(); started = true; } finally { done.resolve(); }
  } });
  await host.command(request(service, 'new', { operation: 'message', delivery: 'queue', text: 'go' }));
  await ready.promise;
  const read = host.command(request(service, 'new', { after: 0, waitMs: 30_000 }));
  host.revokeSubscriptions();
  gate.resolve();
  await assert.rejects(read, { code: 'thread_service_unavailable' });
  await done.promise;
  assert.equal(started, false);
  await assert.rejects(host.command(request(service, 'new')), { code: 'thread_service_unavailable' });
});

test('task waits ignore other children and parents and running indexes are reconstructed on replay', async () => {
  const rows = [], persistence = { append: event => rows.push(event), load: id => rows.filter(row => row.parentSessionId === id) };
  const tasks = new SubagentTaskStore({ persistence });
  start(tasks, 'a', 'one'); start(tasks, 'b', 'two');
  const observer = new AbortController();
  const waiting = tasks.waitForCompletion(parent.sessionId, 'a', observer.signal);
  const change = tasks.waitForChange(parent.sessionId, 'a', 1, observer.signal);
  let resolved = false;
  waiting.then(() => { resolved = true; });
  change.then(() => { resolved = true; });
  finish(tasks, 'b');
  start(tasks, 'a', 'independent', 'other');
  finish(tasks, 'a', 'other');
  const restored = new SubagentTaskStore({ persistence });
  assert.deepEqual(restored.runningForChild(parent.sessionId, thread.contextId).map(task => task.taskId), ['a']);
  await Promise.resolve();
  assert.equal(resolved, false);
  finish(tasks, 'a');
  await Promise.all([waiting, change]);
  assert.deepEqual(tasks.runningForChild(parent.sessionId, thread.contextId), []);
});

test('independent owners do not block, a failed write releases its queue and later writes stay ordered', async () => {
  const queue = new KeyedSerialQueue(), gate = Promise.withResolvers(), seen = [];
  const failed = queue.run('a', async () => { await gate.promise; seen.push(1); throw Error('io'); });
  const next = queue.run('a', async () => seen.push(2));
  await queue.run('b', async () => seen.push(0));
  assert.deepEqual(seen, [0]);
  gate.resolve();
  await assert.rejects(failed, /io/);
  await Promise.all([next, queue.flush()]);
  assert.deepEqual(seen, [0, 1, 2]);
});

test('an MCP reconnect during preparation takes over the pending event without starting two turns', async t => {
  const { open } = await fixture(t);
  const service = { ...grant(), mcp: true };
  const store = open(), tasks = new SubagentTaskStore();
  store.save(service);
  store.close();
  const entered = Promise.withResolvers(), gate = Promise.withResolvers();
  let preparations = 0;
  const started = [], delivered = [];
  const host = open({ async enqueue(_parent, _anchor, task, text, claim) {
    preparations++;
    entered.resolve();
    await gate.promise;
    claim();
    started.push(text);
    start(tasks, task, text);
    finish(tasks, task);
  } }, tasks);
  const connect = () => {
    let receive;
    const connection = host.attach({
      serviceId: service.id, server: service.name, actions: [], fingerprint: service.authHash,
      listen(callback) { receive = callback; },
      async deliver(result) { delivered.push(result); },
    });
    return { ...connection, send: () => receive({ threadId: thread.threadId, eventId: 'event', text: 'input' }) };
  };
  const first = connect();
  const disconnected = assert.rejects(first.send(), { name: 'AbortError' });
  await entered.promise;
  first.close();
  const second = connect();
  const resumed = second.send();
  gate.resolve();
  await Promise.all([disconnected, resumed]);
  await second.send();
  assert.equal(preparations, 2);
  assert.deepEqual(started, ['input']);
  assert.deepEqual(delivered, [{ threadId: thread.threadId, eventId: 'event', status: 'completed', text: 'done' }]);
});

test('a role observer rejects results from a different task, parent, child or turn after waking', async () => {
  const task = { taskId: 'dispatch', parentSessionId: 'role', parentTurnId: 'webhook-1',
    childSessionId: 'child', childTurnId: 'work', status: 'running' };
  const input = { owner: 'role', turnId: 'webhook-1', recovering: true, parent,
    role: { name: 'test', instructions: '' }, text: 'event', revoked: () => false };
  const signal = new AbortController().signal;
  for (const key of ['taskId', 'parentSessionId', 'parentTurnId', 'childSessionId', 'childTurnId']) {
    const runtime = { async command(kind, payload, received) {
      if (kind === 'runtime.list_subagent_tasks') return [task];
      assert.equal(kind, 'runtime.get_subagent_task');
      assert.equal(received, signal);
      assert.deepEqual(payload, { parentSessionId: 'role', taskId: 'dispatch', waitMs: 15_000 });
      return { ...task, status: 'completed', [key]: 'different', finalResponse: 'private' };
    } };
    await assert.rejects(runIsolatedRoleTurn(runtime, input, signal), { code: 'role_task_unavailable' });
  }
});

test('timing out or aborting a task read never cancels execution or masks a later completion', async () => {
  const tasks = new SubagentTaskStore(), signal = new AbortController();
  start(tasks, 'owned', 'work');
  await tasks.waitForTerminal(parent.sessionId, 'owned', 5);
  const interrupted = tasks.waitForTerminal(parent.sessionId, 'owned', 30_000, signal.signal);
  signal.abort();
  await assert.rejects(interrupted, { name: 'AbortError' });
  assert.equal(tasks.get(parent.sessionId, 'owned').status, 'running');
  const completion = tasks.waitForTerminal(parent.sessionId, 'owned', 30_000);
  finish(tasks, 'owned');
  await completion;
  assert.equal(tasks.get(parent.sessionId, 'owned').finalResponse, 'done');
});
