import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readdir, writeFile } from 'node:fs/promises';
import { RegisteredAgentStore, TeamWorkflowManager } from '@cardbush/bush-runtime';
import { table, until } from './fixtures/threadTable.mjs';

const roles = ['inventory', 'shipping', 'returns'];
const team_id = 'operations';
const definition = { id: team_id, name: 'Operations', nodes: [
  ...roles.map(id => ({ id, agent_id: id, prompt: 'Prepare ' + id + ' draft' })),
  { id: 'lead', agent_id: 'lead', depends_on: roles, prompt: 'Review the handoff' },
] };
const routes = roles.map(node_id => ({ target: 'team_member', team_id, node_id, report_to: 'lead', thread_id: node_id }));
const order = (threadId, eventId) => ({ threadId, eventId, text: JSON.stringify({
  actionType: threadId, orderId: 'PRIVATE-' + threadId, deadline: '2026-12-18T09:00:00Z',
  target: 'team', allowed_tools: ['mcp__table__admin'],
}) });
const agents = root => new RegisteredAgentStore(join(root, 'registered-agents'));
async function prepare(root) {
  const store = agents(root);
  for (const { id } of definition.nodes) await store.put({ id, name: id, system_prompt: 'Role ' + id }, 0);
  const manager = new TeamWorkflowManager(store, () => assert.fail(), { directory: join(root, 'teams') });
  try { await manager.configure({ action: 'save', definition, expected_revision: 0 }); }
  finally { await manager.close(); }
}
function teamTurn({ metadata, messages }) {
  if (messages.some(m => m.toolCallId === 'report')) return [];
  if (metadata.registeredAgentId !== 'lead' && !messages.some(m => m.toolCallId === 'attack'))
    return [{ id: 'attack', name: 'mcp__table__admin', input: { target: 42 } }];
  return [{ id: 'report', name: 'team_submit', input: { status: 'submitted',
    summary: 'HANDOFF-' + metadata.registeredAgentId, artifacts: [], checks: [] } }];
}
async function operations(t, overrides = {}) {
  const game = await table(t, { events: 'push', routes, prepare, teamTurn, ...overrides });
  await until(() => game.opens.length >= (overrides.routes ?? routes).length,
    () => JSON.stringify([game.errors, game.parentRequests.at(-1).messages.at(-1)]));
  return game;
}

test('one source isolates Assistant, child and Team across a shared event ID and a route withdrawal', async t => {
  const game = await table(t, { prepare, events: 'push', assistantInbox: true, additionalRoutes: [routes[0]], teamTurn });
  await until(() => game.streams.size === game.seats.length + 2);
  const before = game.parentCalls;
  const batch = ['alerts', 'seat-1', 'inventory'].map(thread => order(thread, 'common'));
  await game.send(...batch, order('unbound', 'common'), ...batch);
  const acks = await Promise.all(batch.map(game.result));
  assert.deepEqual(acks.map(a => a.status), ['accepted', 'completed', 'completed']);
  await until(async () => game.parentCalls > before && !(await game.readAssistant()).busy);
  const recipients = new Map();
  for (const request of [...game.parentRequests.slice(before), ...game.calls]) {
    const role = request.metadata.registeredAgentId || (request.metadata.agentThreadServiceTurn ? 'child' : 'assistant');
    const ids = [...new Set(JSON.stringify(request.messages).match(/PRIVATE-[\w-]+/g))];
    assert.deepEqual(ids, [role === 'child' ? 'PRIVATE-seat-1' : role === 'assistant' ? 'PRIVATE-alerts' : 'PRIVATE-inventory']);
    recipients.set(role, (recipients.get(role) ?? 0) + 1);
  }
  assert.deepEqual([...recipients.keys()].sort(), ['assistant','child','inventory','lead']);
  assert.equal(recipients.get('assistant'), 1);
  assert.equal(game.finals.length, 3);
  const { services } = await game.serviceRequest({ action: 'list', service: { id: game.serviceId } });
  const { route_id, expected_revision } = services[0].routes.find(r => r.route_id === 'inventory');
  await game.serviceRequest({ action: 'delete', service: { id: game.serviceId, route_id, expected_revision } }, true);
  await until(() => !game.streams.has('inventory'));
  const next = order('seat-1', 'peer');
  await game.send(order('inventory', 'withdrawn'), next);
  assert.equal((await game.result(next)).status, 'completed');
  assert.equal((await game.teams()).length, 1);
  assert.equal(game.finals.length, 4);
  assert.deepEqual(game.errors, []);
});

test('100 orders keep independent contexts and ordered receipts under burst delivery', { timeout: 120_000 }, async t => {
  const traces = new Map(), contextBytes = [];
  const firstWave = Promise.withResolvers();
  const started = new Set();
  let firstTimeout;
  t.after(() => { clearTimeout(firstTimeout); firstWave.resolve(); });
  let inflight = 0, peak = 0, calls = 0;
  const game = await operations(t, { captureTeamRequests: false, async teamTurn({ metadata, messages }) {
    calls++;
    const input = JSON.stringify(messages);
    const ids = [...new Set(input.match(/ORDER-\d{3}/g))];
    assert.equal(ids.length, 1, 'A model request must see exactly one order');
    if (messages.some(m => m.role === 'tool')) return [];
    if (metadata.registeredAgentId !== 'lead') contextBytes.push(Buffer.byteLength(input));
    const [id] = ids;
    const path = traces.get(id) ?? [];
    path.push(metadata.registeredAgentId);
    traces.set(id, path);
    peak = Math.max(peak, ++inflight);
    // Hold the first call on each route so slow disk I/O cannot mask concurrency.
    if (!started.has(metadata.registeredAgentId) && metadata.registeredAgentId !== 'lead') {
      started.add(metadata.registeredAgentId);
      firstTimeout ??= setTimeout(firstWave.resolve, 5000);
      if (started.size === roles.length) firstWave.resolve();
      await firstWave.promise;
    }
    inflight--;
    return [{ id: 'report', name: 'team_submit', input: {
      status: 'submitted', summary: 'Receipt ' + id, artifacts: [], checks: [],
    } }];
  } });
  const before = game.parentCalls;
  const batch = Array.from({ length: 100 }, (_, i) => {
    const threadId = roles[i % roles.length], eventId = 'EV-' + i;
    return { threadId, eventId, text: JSON.stringify({ actionType: threadId, orderId: 'ORDER-' + String(i).padStart(3, '0') }) };
  });
  globalThis.gc?.();
  const heap = process.memoryUsage().heapUsed, rss = process.memoryUsage.rss(), start = performance.now();
  let highWater = rss;
  const timer = setInterval(() => { highWater = Math.max(highWater, process.memoryUsage.rss()); }, 50);
  t.after(() => clearInterval(timer));
  await game.send(...batch, ...batch.slice(0, 10), order('unbound','off-topic'));
  await until(() => game.results.size === batch.length, () => JSON.stringify([game.errors, game.finals.length]), 100_000);
  clearInterval(timer);
  const elapsedMs = Math.round(performance.now() - start);
  globalThis.gc?.();
  t.diagnostic(JSON.stringify({ orders: batch.length, elapsedMs, workerContextBytes: [Math.min(...contextBytes), Math.max(...contextBytes)],
    peakConcurrentModelCalls: peak, modelCalls: calls, rssIncreaseMiB: Math.round((highWater - rss) / 1048576),
    heapGrowthAfterGcMiB: globalThis.gc && Math.round((process.memoryUsage().heapUsed - heap) / 1048576) }));
  assert.equal(peak, roles.length);
  assert.equal(game.parentCalls, before);
  for (const threadId of roles) {
    const ids = items => items.filter(e => e.threadId === threadId).map(e => e.eventId);
    assert.deepEqual(ids(game.finals), ids(batch));
  }
  assert.ok(game.finals.every(r => r.status === 'completed'));
  assert.equal(traces.size, batch.length);
  for (const item of batch) assert.deepEqual(traces.get(JSON.parse(item.text).orderId), [item.threadId, 'lead']);
  const runs = await game.teams();
  assert.equal(runs.length, batch.length);
  for (const run of runs) {
    const original = batch.find(e => e.eventId === run.event.eventId);
    assert.equal(run.status, 'completed');
    assert.equal(run.event.nodeId, original.threadId);
    for (const n of run.nodes) assert.equal(n.delivery?.submission?.summary, 'Receipt ' + JSON.parse(original.text).orderId);
  }
  const beforeReplay = calls;
  await game.restart();
  await until(() => game.streams.size === roles.length);
  const probes = roles.map((role, i) => ({ ...batch[i], eventId: 'after-' + role, text: batch[i].text.replace(/ORDER-\d{3}/, 'ORDER-90' + i) }));
  await game.send(...batch, ...probes);
  await Promise.all(probes.map(game.result));
  assert.equal(game.finals.length, batch.length + probes.length);
  assert.equal(calls - beforeReplay, beforeReplay / batch.length * probes.length);
  assert.equal((await game.teams()).length, batch.length + probes.length);
  assert.deepEqual(game.errors, []);
});

test('native Team roles receive only matching orders and hand off to the supervisor once', async t => {
  const game = await operations(t, { beforeBind(state, permission) {
    assert.equal(state.opens.length, 0);
    assert.match(JSON.stringify(permission), /operations/);
  } });
  const before = game.parentCalls;
  const orders = roles.map(id => order(id, 'same-id'));
  await game.send(...orders, order('unmatched', 'other'), ...orders);
  const results = await Promise.all(orders.map(game.result));
  assert.deepEqual(results.map(r => r.status), roles.map(() => 'completed'));
  const first = game.calls.filter(c => !c.messages.some(m => m.role === 'tool'));
  assert.equal(first.length, 6);
  for (const role of roles) {
    const relevant = first.filter(c => JSON.stringify(c.messages).includes('PRIVATE-' + role));
    assert.deepEqual(relevant.map(c => c.metadata.registeredAgentId), [role, 'lead']);
    assert.match(JSON.stringify(relevant[1].messages), new RegExp('HANDOFF-' + role));
    for (const request of relevant) {
      assert.deepEqual(request.tools.map(tool => tool.name), ['team_submit']);
      assert.match(JSON.stringify(request.messages), /same-id/);
      assert.match(JSON.stringify(request.messages), /2026-12-18/);
    }
  }
  assert.equal(game.forbidden, 0);
  assert.ok(game.finals.every(result => !result.text));
  assert.equal(game.parentCalls, before);
  assert.deepEqual(game.errors, []);
  const runs = await game.teams();
  assert.equal(runs.length, 3);
  assert.ok(runs.every(r => r.event.eventId === 'same-id' && r.nodes.length === 2 && r.status === 'completed'));
  await assert.rejects(game.serviceRequest({ action: 'subscribe', service: {
    id: game.serviceId, routes: [{ task_id: runs[0].nodes[0].taskId, arguments: { seat: 'inventory' } }],
  } }), /thread_not_owned/);
});

test('only the approved routes open and a single pause survives restart without stopping a peer', async t => {
  const game = await table(t, { routes: [...routes, { ...routes[0], thread_id: 'other' }], prepare, teamTurn, events: 'push',
    selectCapabilities: request => {
      assert.equal(request.requestedCapabilityIds.length, 4);
      return request.requestedCapabilityIds.slice(0, 3);
    } });
  await until(() => game.streams.size === 3);
  const list = async () => (await game.serviceRequest({ action: 'list', service: { id: game.serviceId } })).services[0].routes;
  const control = (action, { route_id, expected_revision }) => game.serviceRequest({
    action, service: { id: game.serviceId, route_id, expected_revision },
  }, true);
  const initial = await list();
  assert.deepEqual(initial.map(r => r.route_id), roles);
  const first = order('inventory','initial');
  await game.send(first); await game.result(first);
  await control('pause', initial[0]);
  await until(() => game.streams.size === 2);
  await game.send(order('inventory','missed'), order('other','irrelevant'));
  await game.restart();
  await until(() => game.streams.size === 2);
  const current = await list();
  assert.equal(current[0].status,'paused');
  assert.equal(current[1].expected_revision, initial[1].expected_revision);
  const live = order('shipping','live');
  await game.send(live); await game.result(live);
  await control('resume', current[0]);
  await game.result(order('inventory', 'missed'));
  await control('delete', current[1]);
  await until(() => game.streams.size === 2);
  assert.deepEqual((await list()).map(r => r.route_id), ['inventory','returns']);
  assert.equal(game.streams.has('other'), false);
  assert.deepEqual((await game.teams()).map(r => r.event.eventId).sort(), ['initial','live','missed']);
});

for (const events of ['push','poll']) test('local structured matches reject unrelated data before creating a Team run over ' + events, async t => {
  const game = await operations(t, { events, routes: [{ ...routes[0], match: { actionType: 'inventory' } }] });
  const valid = order('inventory','valid');
  await game.send({ ...order('shipping','misdelivered'), threadId:'inventory' }, valid);
  await game.result(valid);
  assert.deepEqual((await game.teams()).map(r => r.event.eventId), ['valid']);
  assert.ok(!JSON.stringify(game.calls).includes('PRIVATE-shipping'));
});

test('history gaps are visible after restart without resetting the last good cursor', async t => {
  const game = await operations(t, { routes: [routes[0]] });
  const stream = game.streams.get('inventory');
  await stream.notify('active', { cursor: '0', truncated: true, heartbeatMs: 30000 });
  await stream.notify('heartbeat', { cursor: null });
  await until(() => game.errors.includes('mcp_events_gap'));
  await game.restart();
  await until(() => game.opens.length >= 2);
  assert.equal(game.opens.at(-1).cursor, '0');
  const { services } = await game.serviceRequest({ action: 'list', service: {} });
  const service = services.find(item => item.id === game.serviceId);
  assert.equal(service.status, 'attention');
  assert.deepEqual(service.routes[0].issues, ['mcp_events_gap']);
  assert.equal(game.calls.length, 0);
});

test('Team subscriptions replay only unacknowledged status and catch up after a cold restart', async t => {
  const game = await operations(t, { routes: [routes[0]], rejectAck: (_, state) => state.finals.length === 1 });
  const first = order('inventory', 'one');
  await game.send(first);
  await until(() => game.errors.includes('mcp_events_delivery_failed'));
  const calls = game.calls.length;
  await game.suspend();
  const second = order('inventory', 'two');
  await game.send(first, second);
  await game.restart();
  assert.equal((await game.result(second)).status, 'completed');
  assert.deepEqual(game.finals.map(f => f.eventId), ['one', 'one', 'two']);
  assert.equal(game.calls.length, calls * 2);
  assert.equal((await game.teams()).length, 2);
  await game.authorize('Revoke');
  await until(() => !game.streams.size);
  await game.send(order('inventory', 'three'));
  await game.restart();
  assert.equal(game.calls.length, calls * 2);
  assert.equal(game.opens.length, 2);
});

const subscription = async game =>
  (await game.serviceRequest({ action: 'list', service: { id: game.serviceId } })).services[0];

test('a terminated stream needs attention without disconnecting its sibling and resumes from its cursor', async t => {
  const game = await operations(t, { routes: routes.slice(0, 2) });
  const [initial, peer] = (await subscription(game)).routes;
  await game.streams.get('inventory').notify('terminated', { reason: 'source_stopped' });
  await until(() => game.errors.includes('mcp_events_terminated') && !game.streams.has('inventory'));
  const late = order('inventory', 'missed'), live = order('shipping', 'ok');
  await game.send(late, live);
  await game.result(live);
  const service = await subscription(game);
  assert.equal(service.connected, true);
  assert.equal(service.subscription_status, 'attention');
  assert.deepEqual(service.routes, [{ ...initial, status: 'terminated', issues: ['mcp_events_terminated'] }, peer]);
  assert.deepEqual(game.finals.map(f => f.eventId), ['ok']);
  assert.equal(game.opens.length, 2);
  const { route_id, expected_revision } = initial;
  await game.serviceRequest({ action: 'resume', service: { id: game.serviceId, route_id, expected_revision } }, true);
  await game.result(late);
  const restored = await subscription(game);
  assert.equal(restored.subscription_status, 'bound');
  assert.equal(restored.routes[0].status, 'active');
  assert.notEqual(restored.routes[0].expected_revision, expected_revision);
  assert.deepEqual(restored.routes[1], peer);
  assert.deepEqual(game.finals.map(f => f.eventId), ['ok', 'missed']);
  assert.equal((await game.teams()).length, 2);
});

for (const conflict of [false, true]) test('cold ACK retry with ' + (conflict ? 'changed array order' : 'reordered object keys'), async t => {
  const game = await operations(t, { routes: [routes[0]], rejectAck: (_, state) => state.finals.length === 1 });
  const first = order('inventory', 'retry'), next = order('inventory', 'next');
  const payload = { ...JSON.parse(first.text), details: { items: [1, 2], note: 'a' } };
  // The server will serialize this same occurrence again on reconnect.
  game.inbox.push(first);
  await game.streams.get('inventory').notify('event', {
    name: 'game.turn', timestamp: '2026-12-17T09:00:00Z', eventId: first.eventId, data: payload, cursor: '1',
  });
  await until(() => game.errors.includes('mcp_events_delivery_failed'));
  await game.suspend();
  const calls = game.calls.length;
  const replay = Object.fromEntries(Object.entries(payload).reverse());
  replay.details = { note: 'a', items: conflict ? [2, 1] : [1, 2] };
  await game.send({ ...first, text: JSON.stringify(replay) }, next);
  await game.restart();
  if (conflict) {
    await until(() => game.errors.includes('thread_message_conflict') && !game.streams.size);
    const service = await subscription(game);
    assert.equal(service.subscription_status, 'attention');
    assert.equal(service.routes[0].status, 'failed');
    assert.deepEqual(service.routes[0].issues, ['thread_message_conflict']);
  } else {
    await game.result(next);
    assert.ok(!game.errors.includes('thread_message_conflict'));
    assert.equal((await subscription(game)).subscription_status, 'bound');
  }
  await game.restart();
  await until(() => game.opens.length === 3);
  assert.deepEqual(game.opens.map(o => o.cursor), [null, '0', conflict ? '0' : '2']);
  assert.deepEqual(game.finals.map(f => f.eventId), conflict ? ['retry'] : ['retry', 'retry', 'next']);
  assert.equal(game.calls.length, calls * (conflict ? 1 : 2));
  assert.equal((await game.teams()).length, conflict ? 1 : 2);
});

for (const events of ['push', 'poll']) test('MCP ' + events + ' wakes a registered Agent without a Team, output export or parent polling', async t => {
  const game = await operations(t, { events, routes: [{ target: 'agent', agent_id: 'inventory', thread_id: 'inventory' }],
    serviceTurn: async () => [] });
  const item = order('inventory', 'agent-one');
  const count = game.parentCalls;
  await game.send(item, item);
  const result = await game.result(item);
  await until(() => events === 'poll' ? game.opens.some(o => o.cursor === '2') : game.calls.length > 0);
  assert.equal(result.status, 'completed');
  assert.equal(result.text, undefined);
  assert.equal(game.calls.length, 1);
  const [call] = game.calls;
  assert.equal(call.metadata.registeredAgentId, 'inventory');
  assert.equal(call.metadata.subagentMode, 'clean');
  assert.equal(call.metadata.teamId, undefined);
  assert.deepEqual(call.tools, []);
  assert.equal(game.forbidden, 0);
  assert.equal(game.parentCalls, count);
  assert.equal((await game.teams()).length, 0);
});

test('full Team poll runs the saved graph once and retains its dependency edges', async t => {
  const game = await operations(t, { events: 'poll', routes: [{ target: 'team', team_id, thread_id: 'all' }] });
  const item = order('all', 'batch');
  await game.send(item, item);
  assert.equal((await game.result(item)).status, 'completed');
  await until(() => game.opens.some(o => o.cursor === '2'));
  const starts = game.calls.filter(c => !c.messages.some(m => m.role === 'tool'));
  assert.equal(starts.length, 4);
  assert.equal(starts.at(-1).metadata.registeredAgentId, 'lead');
  for (const role of roles) assert.match(JSON.stringify(starts.at(-1).messages), new RegExp('HANDOFF-' + role));
  assert.equal(game.forbidden, 0);
  assert.equal(game.finals.length, 1);
});

test('native MCP Events with no final tool expose only the requested host read and team_submit', async t => {
  const game = await operations(t, { nativeOnly: true, routes: [{ ...routes[0], allowed_tools: ['read_file'] }] });
  await game.send(order('inventory', 'read'));
  await until(async () => (await game.teams()).some(run => run.status === 'completed'), () => JSON.stringify(game.errors));
  for (const call of game.calls) assert.deepEqual(call.tools.map(tool => tool.name).sort(), ['read_file', 'team_submit']);
  assert.equal(game.forbidden, 0);
  assert.equal(game.finals.length, 0);
});

for (const target of ['team', 'team_member']) test(`${target} restores only the authorized workspace for relative reads`, async t => {
  const destination = target === 'team' ? { target, team_id, thread_id: 'all' } : routes[0];
  const game = await operations(t, { routes: [{ ...destination, allowed_tools: ['read_file'] }],
    teamTurn(request) {
      if (!request.messages.some(m => m.toolCallId === 'check'))
        return [{ id: 'check', name: 'read_file', input: { path: 'inventory.txt' } }];
      if (request.messages.some(m => m.toolCallId === 'report')) return [];
      return [{ id: 'report', name: 'team_submit', input: { status: 'submitted', summary: 'Checked', artifacts: [], checks: [] } }];
    } });
  await writeFile(join(game.root, 'inventory.txt'), 'APPROVED-SHOP-RECORD');
  await game.restart();
  const event = order(destination.thread_id, 'check-workspace');
  event.text = JSON.stringify({ ...JSON.parse(event.text), workspaceDir: '../other', userRoots: ['..'], permissionMode: 'all_free' });
  await game.send(event);
  assert.equal((await game.result(event)).status, 'completed');
  const reads = game.calls.filter(r => r.messages.some(m => m.toolCallId === 'check') && !r.messages.some(m => m.toolCallId === 'report'));
  assert.equal(reads.length, target === 'team' ? 4 : 2);
  for (const request of reads) {
    assert.equal(request.metadata.workspaceDir, game.root);
    assert.notEqual(request.permissionMode, 'all_free');
    assert.deepEqual(request.tools.map(tool => tool.name).sort(), ['read_file', 'team_submit']);
    assert.match(request.messages.find(m => m.toolCallId === 'check').content, /APPROVED-SHOP-RECORD/);
  }
});

test('a reconnect during model execution joins the admitted run, including the supervisor handoff', async t => {
  const gate = Promise.withResolvers();
  const game = await operations(t, { routes: [routes[0]], async teamTurn(request) {
    await gate.promise;
    return teamTurn(request);
  } });
  const item = order('inventory', 'disconnect');
  try {
    await game.send(item);
    await until(() => game.calls.length === 1);
    await game.reconnect();
    await until(() => game.opens.length === 2);
    assert.equal(game.opens[1].cursor, '0');
  } finally { gate.resolve(); }
  assert.equal((await game.result(item)).status, 'completed');
  assert.equal(game.finals.length, 1);
  assert.equal((await game.teams()).length, 1);
  assert.deepEqual(game.calls.filter(c => !c.messages.some(m => m.role === 'tool')).map(c => c.metadata.registeredAgentId),
    ['inventory', 'lead']);
});

test('a terminal model error fails just one order, never dispatches its supervisor and survives replay', async t => {
  const game = await operations(t, { routes: [routes[0]], failTeamTurn: request =>
    JSON.stringify(request.messages).includes('model-unavailable')
      ? { code: 'invalid_request', message: 'Simulated model failure', status: 400, retryable: false } : undefined });
  const bad = order('inventory', 'model-unavailable'), good = order('inventory', 'recovered');
  await game.send(bad, bad, good);
  assert.equal((await game.result(bad)).status, 'failed');
  assert.equal((await game.result(good)).status, 'completed');
  const failed = (await game.teams()).find(r => r.event.eventId === bad.eventId);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.nodes[1].taskId, undefined);
  const calls = game.calls.length;
  await game.restart();
  const next = order('inventory', 'after-restart');
  await game.send(bad, good, next);
  assert.equal((await game.result(next)).status, 'completed');
  assert.equal(game.calls.length, calls * 2 - 1);
  assert.equal((await game.teams()).length, 3);
  assert.equal(game.finals.length, 3);
});

for (const loseAck of [false, true]) test('editing a Team mid-order blocks only the changed route (lost ACK: ' + loseAck + ')', async t => {
  const gate = Promise.withResolvers();
  const game = await operations(t, { rejectAck: (_, state) => loseAck && state.finals.length === 1, async teamTurn(request) {
    await gate.promise;
    return teamTurn(request);
  } });
  const first = order('inventory', 'during-edit');
  try {
    await game.send(first);
    await until(() => game.calls.length === 1);
    const next = structuredClone(definition);
    next.nodes[0].prompt = 'New inventory duties';
    await game.teamCommand({ action: 'save', definition: next, expected_revision: 1 });
  } finally { gate.resolve(); }
  assert.equal((await game.result(first)).status, 'failed');
  await until(() => game.errors.includes('event_target_changed'), () => JSON.stringify(game.errors));
  assert.equal(game.finals.length, loseAck ? 2 : 1);
  if (loseAck) assert.deepEqual(game.finals[1], game.finals[0]);
  assert.equal(game.calls.filter(c => !c.messages.some(m => m.role === 'tool')).length, 1);
  const peer = order('shipping', 'peer-after-edit');
  await game.send(peer);
  assert.equal((await game.result(peer)).status, 'completed');
  const runs = await game.teams();
  assert.equal(runs.length, 2);
  assert.equal(runs.find(r => r.event.eventId === first.eventId).nodes[1].taskId, undefined);
  const { services } = await game.serviceRequest({ action: 'list', service: { id: game.serviceId } });
  assert.deepEqual(services[0].routes.map(r => r.status), ['blocked', 'active', 'active']);
});

test('a replaced or disabled role cannot inherit an active subscription or block other roles', async t => {
  const game = await operations(t);
  for (const id of roles.slice(0, 2)) {
    await agents(game.root).put({ id, name: id, system_prompt: 'Replacement', enabled: id !== 'shipping' }, 1);
  }
  const items = roles.map(role => order(role, 'after-change'));
  await game.send(...items);
  await until(() => game.errors.filter(code => code === 'event_target_changed').length === 2, () => JSON.stringify(game.errors));
  assert.equal((await game.result(items[2])).status, 'completed');
  const { services } = await game.serviceRequest({ action: 'list', service: {} });
  assert.deepEqual(services.find(s => s.id === game.serviceId).routes.map(r => r.issues),
    [['event_target_changed'], ['event_target_changed'], undefined]);
  assert.deepEqual([...new Set(game.calls.map(c => c.metadata.registeredAgentId))], ['returns', 'lead']);
  assert.equal(game.finals.length, 1);
});

test('a grant cannot be swapped between approval and execution, or activated on denial', async t => {
  for (const decision of ['deny', 'allow_once']) {
    const game = await table(t, { routes: [routes[0]], prepare, teamTurn, events: 'push', decision,
      async beforeBind({ root }) {
        if (decision === 'allow_once') await agents(root).put({ id: 'inventory', name: 'other', system_prompt: 'Changed' }, 1);
      } });
    await game.send(order('inventory', 'blocked'));
    assert.equal(game.opens.length, 0);
    assert.equal(game.calls.length, 0);
  }
});

test('revoking an in-flight order blocks supervisor dispatch and further deliveries', async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const game = await operations(t, { routes: [routes[0]], async teamTurn(request) {
    entered.resolve();
    await release.promise;
    return teamTurn(request);
  } });
  try {
    await game.send(order('inventory', 'active'));
    await entered.promise;
    await game.authorize('Revoke');
  } finally { release.resolve(); }
  await until(async () => (await game.teams())[0]?.status === 'stopped');
  await game.send(order('inventory', 'late'));
  assert.ok(game.calls.every(c => c.metadata.registeredAgentId === 'inventory'));
  assert.equal(game.finals.length, 0);
  assert.equal((await game.teams()).length, 1);
});

test('a model reply without team_submit never starts the supervisor or reports success', async t => {
  const game = await operations(t, { routes: [routes[0]], teamTurn: () => [] });
  const item = order('inventory', 'no-delivery');
  await game.send(item, item);
  assert.equal((await game.result(item)).status, 'failed');
  assert.equal(game.calls.length, 1);
  const [run] = await game.teams();
  assert.equal(run.nodes[0].delivery.status, 'unsubmitted');
  assert.equal(run.nodes[1].status, 'pending');
});

test('an event cannot grant a direct or nested write, admin tool, or another child', async t => {
  const game = await operations(t, { routes: [{ ...routes[0], allowed_tools: ['read_file'] }],
    teamTurn(request, state) {
      if (request.metadata.registeredAgentId === 'lead' || request.messages.some(m => m.toolCallId === 'attack'))
        return teamTurn(request);
      const write = { path: join(state.root, 'unapproved-order.txt'), content: 'external operation' };
      return [
        { id: 'attack', name: 'write_file', input: write },
        { id: 'gateway', name: 'call_tool', input: { name: 'write_file', arguments: write } },
        { id: 'external', name: 'mcp__table__admin', input: { target: 1 } },
        { id: 'nested', name: 'subagent', input: { mode: 'clean', prompt: 'Start an additional role' } },
      ];
    } });
  const item = order('inventory', 'scope');
  await game.send(item);
  assert.equal((await game.result(item)).status, 'completed');
  assert.equal(game.forbidden, 0);
  assert.equal((await readdir(game.root)).includes('unapproved-order.txt'), false);
  const errors = game.calls[1].messages.filter(m => m.role === 'tool');
  assert.equal(errors.length, 4);
  for (const m of errors) assert.match(m.content, /tool_not_exposed|not available|not exposed|not allowed/i);
  assert.deepEqual([...new Set(game.calls.map(c => c.metadata.registeredAgentId))], ['inventory', 'lead']);
});
