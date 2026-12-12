import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { table, until } from './fixtures/threadTable.mjs';

const event = (threadId, eventId, extra) => ({ threadId, eventId, text: JSON.stringify({
  actionType: 'speak', secret: 'PRIVATE-' + threadId, ...extra,
}) });

test('approved Assistant notices wake once, survive lost acknowledgements and never export the conversation', async t => {
  const game = await table(t, { assistantInbox: true, beforeBind: async (state, permission) => {
    assert.match(JSON.stringify(permission), /alerts: Assistant/);
    assert.equal(state.reads, 0);
  } });
  const alert = event('alerts', 'notify-once');
  const before = game.parentCalls;
  game.badAck = true;
  await game.send(alert, alert, event('assistant', 'forged'));
  assert.deepEqual(await game.result(alert), { threadId: 'alerts', eventId: 'notify-once', status: 'accepted' });
  await until(async () => game.parentCalls > before && !(await game.readAssistant()).busy);
  game.badAck = false;
  await game.reconnect();
  await until(() => game.finals.length === 2);
  const seat = event('seat-1', 'normal');
  await game.send(alert, seat);
  await game.result(seat);
  assert.equal(game.parentCalls, before + 1);
  const messages = game.parentRequests.at(-1).messages.filter(m => m.content.includes('notify-once'));
  assert.equal(messages.length, 1);
  assert.equal(messages[0].name, 'background_task_result');
  assert.equal(messages[0].visibility, 'internal');
  assert.match(messages[0].content, /mcp_resource_event/);
  assert.doesNotMatch(JSON.stringify(messages), /forged/);
  assert.equal(game.calls.length, 1);
  assert.equal(game.finals.length, 3);
  assert.equal(game.finals[1].text, undefined);
  assert.doesNotMatch(JSON.stringify(game.calls[0].messages), /notify-once/);
});

test('an Assistant-only subscription cannot address players and resetting its owner retires the grant', async t => {
  const options = { assistantInbox: 'only', configure: transport => ({ id: 'table', pluginId: 'game', versionMode: 'legacy', transport }) };
  const denied = await table(t, { ...options, decision: 'deny' });
  assert.equal(denied.grants().size, 0);
  assert.equal(denied.reads, 0);
  const game = await table(t, options);
  const before = game.parentCalls;
  const alert = event('alerts', 'local');
  await game.send(event('seat-3', 'unauthorized'), alert);
  assert.equal((await game.result(alert)).status, 'accepted');
  await until(async () => game.parentCalls > before && !(await game.readAssistant()).busy);
  assert.equal(game.grants().size, 1);
  await game.resetAssistant();
  const reads = game.reads;
  await game.restart();
  assert.equal(game.grants().size, 0);
  assert.equal(game.reads, reads);
  assert.equal(game.calls.length, 0);
  assert.equal(game.parentCalls, before + 1);
  assert.equal(game.finals.length, 1);
});

test('a notification during the matching Assistant turn joins that assignment once', async t => {
  const alert = event('alerts', 'busy-event');
  const game = await table(t, { assistantInbox: true, onParent: async (_, state) => {
    if (state.parentCalls !== 4) return;
    await state.send(alert, alert);
    await state.result(alert);
  } });
  assert.equal(game.finals.length, 1);
  assert.equal(game.parentCalls, 5);
  const joined = game.parentRequests.at(-1);
  assert.equal(joined.messages.filter(m => m.content.includes('busy-event')).length, 1);
  assert.equal(joined.turnId, game.parentRequests[3].turnId);
  assert.notEqual(joined.requestId, game.parentRequests[3].requestId);
  assert.equal(joined.metadata.assistantReportId, undefined);
  assert.deepEqual((await game.readAssistant()).entries.filter(m => m.role === 'assistant').map(m => m.content), ['Ready']);
  assert.equal(game.calls.length, 0);
});

test('an action schema change blocks the initial subscription and revoked grants stay inactive after restart', async t => {
  const game = await table(t, { assistantInbox: true,
    configure: transport => ({ id: 'table', pluginId: 'game', versionMode: 'legacy', transport, defaultToolPolicy: { permission: 'allow' } }) });
  await until(() => game.reads);
  assert.equal(game.grants().size, 1);
  const before = game.reads;
  game.changedAction = true;
  game.inbox.push(event('alerts', 'changed'), event('seat-2', 'changed'));
  await game.restart();
  assert.equal(game.reads, before);
  await game.authorize('Revoke');
  assert.equal(game.grants().size, 0);
  game.changedAction = false;
  await game.restart();
  assert.equal(game.grants().size, 0);
  assert.equal(game.reads, before);
  assert.equal(game.finals.length, 0);
});

test('subscription consent cannot grant the MCP action permission or approve the next vote', async t => {
  const game = await table(t, { configure: transport => ({ id: 'table', versionMode: 'legacy', transport,
    defaultToolPolicy: { permission: 'ask' } }) });
  const parent = game.parentCalls;
  for (const decision of ['allow_once', 'deny']) {
    const vote = event('seat-2', decision, { actionType: 'vote', legalTargets: [5] });
    await game.send(vote, vote);
    const permission = await until(async () => (await game.readAssistant()).management.permissions[0],
      () => JSON.stringify({ attempts: game.attempts.length, errors: game.errors, finals: game.finals }));
    assert.equal(permission.subagentTaskId, game.calls.at(-1).metadata.subagentTaskId);
    assert.equal(game.attempts.length, decision === 'allow_once' ? 0 : 1);
    await game.answer(permission, decision);
    await game.result(vote);
    assert.equal((await game.readAssistant()).management.permissions.length, 0);
  }
  assert.deepEqual(game.actions, [{ threadId: 'seat-2', eventId: 'allow_once', target: 5 }]);
  assert.equal(game.attempts.length, 1);
  assert.equal(game.parentCalls, parent);
});

test('MCP wakes six isolated seats, actions use the scoped catalog and final text returns without another parent turn', async t => {
  const game = await table(t, { http: true, beforeBind: async state => {
    await state.send(event('seat-1', 'opening'));
    assert.equal(state.reads, 0);
    assert.equal(state.calls.length, 0);
  } });
  const parentCalls = game.parentCalls;
  await game.result(event('seat-1', 'opening'));
  const speech = game.seats.map(id => event(id, 'speech'));
  await game.send(...speech);
  await Promise.all(speech.map(game.result));
  const votes = game.seats.map((id, index) => event(id, 'vote', { actionType: 'vote', legalTargets: [(index + 1) % 6] }));
  await game.send(...votes);
  await Promise.all(votes.map(game.result));
  assert.equal(game.actions.length, 6);
  assert.equal(game.attempts.length, 6);
  assert.equal(game.finals.length, 13);
  assert.equal(game.calls.length, 19);
  assert.equal(game.parentCalls, parentCalls);
  const sessions = new Map();
  for (const request of game.calls) {
    const seat = request.metadata.subagentName;
    if (!sessions.has(seat)) sessions.set(seat, request.sessionId);
    assert.equal(sessions.get(seat), request.sessionId);
    assert.deepEqual(request.tools.map(tool => tool.name), ['mcp__table__play']);
    for (const message of request.messages) {
      for (const secret of message.content.match(/PRIVATE-seat-\d/g) ?? []) assert.equal(secret, 'PRIVATE-' + seat);
    }
  }
  assert.equal(new Set(sessions.values()).size, 6);
  for (const result of game.finals) assert.equal(result.text, 'Reply from ' + result.threadId);
  const reads = game.reads;
  await delay(100);
  assert.equal(game.reads, reads);
  assert.deepEqual(game.errors, []);
});

test('forged seats, conflicting content, duplicate notifications and disallowed calls cannot advance the game', async t => {
  const game = await table(t);
  const first = event('seat-2', 'one', { actionType: 'vote', legalTargets: [3] });
  await game.send(first, first, event('seat-2', 'one'), event('seat-7', 'invalid'), { ...first, eventId: '' }, { ...first, eventId: ' one' });
  await Promise.all(Array.from({ length: 12 }, game.notify));
  await game.result(first);
  await game.send(first, event('seat-2', 'one', { actionType: 'inspect' }));
  const forbidden = ['mcp__table__admin', 'mcp__table__receive_final', 'write_file', 'call_tool'].map((attack, index) =>
    event('seat-2', 'forged-' + index, { attack }));
  await game.send(...forbidden);
  await Promise.all(forbidden.map(game.result));
  assert.equal(game.forbidden, 0);
  assert.deepEqual(game.attempts, [{ threadId: 'seat-2', eventId: 'one' }]);
  assert.equal(game.actions.length, 1);
  assert.equal(game.finals.length, 1 + forbidden.length);
  assert.equal(new Set(game.finals.map(r => r.eventId)).size, game.finals.length);
  assert.ok(game.finals.every(r => r.threadId === 'seat-2'));
  assert.ok(game.errors.includes('thread_message_conflict'));
  assert.ok(game.errors.includes('invalid_thread_event'));
  for (const request of game.calls) assert.deepEqual(request.tools.map(tool => tool.name), ['mcp__table__play']);
});

test('an update during a lost ACK redelivers the receipt without another read, vote or model turn', async t => {
  const hold = Promise.withResolvers();
  const game = await table(t, { rejectAck: async (_, state) => {
    if (state.finals.length !== 1) return false;
    await hold.promise;
    return true;
  } });
  const vote = event('seat-6', 'late-ack', { actionType: 'vote', legalTargets: [2] });
  let reads;
  try {
    await game.send(vote);
    await game.result(vote);
    const initial = game.reads;
    await game.notify();
    await until(() => game.reads > initial);
    await new Promise(resolve => setImmediate(resolve));
    reads = game.reads;
    assert.equal(game.finals.length, 1);
  } finally { hold.resolve(); }
  await until(() => game.errors.includes('thread_event_failed'));
  await until(() => game.inbox.length === 0);
  assert.equal(game.finals.length, 2);
  assert.deepEqual(game.finals[0], game.finals[1]);
  assert.equal(game.reads, reads);
  assert.equal(game.attempts.length, 1);
  assert.equal(game.calls.length, 2);
  assert.equal(game.results.size, 1);
});

test('lost reply acknowledgement and a cold restart replay only the same final receipt, never the action', async t => {
  const game = await table(t);
  const move = event('seat-3', 'same', { actionType: 'vote', legalTargets: [1] });
  game.badAck = true;
  await game.send(move);
  await until(() => game.errors.includes('thread_event_failed'));
  assert.equal(game.actions.length, 1);
  assert.equal(game.finals.length, 1);
  game.badAck = false;
  await game.restart();
  await until(() => game.finals.length === 2);
  assert.deepEqual(game.finals[0], game.finals[1]);
  assert.equal(game.results.size, 1);
  assert.equal(game.attempts.length, 1);
  assert.equal(game.actions.length, 1);
  assert.equal(game.calls.length, 2);
  const next = event('seat-3', 'next');
  await game.send(move, next);
  await game.result(next);
  assert.equal(game.finals.length, 3);
  assert.equal(game.calls.length, 3);
  assert.equal(game.calls.at(-1).sessionId, game.calls[0].sessionId);
});

test('reconnecting in the middle of an action resumes the original task and delivers its reply once', async t => {
  const hold = Promise.withResolvers();
  const game = await table(t, { onTurn: () => hold.promise });
  const move = event('seat-1', 'pending', { actionType: 'vote', legalTargets: [4] });
  await game.send(move);
  await until(() => game.calls.length);
  const reads = game.reads;
  try {
    await game.reconnect();
    await until(() => game.reads > reads);
    await game.notify();
  } finally { hold.resolve(); }
  await game.result(move);
  assert.equal(game.calls.length, 2);
  assert.equal(new Set(game.calls.map(request => request.metadata.subagentTaskId)).size, 1);
  assert.deepEqual(game.attempts, [{ threadId: 'seat-1', eventId: 'pending' }]);
  assert.equal(game.actions.length, 1);
  assert.equal(game.finals.length, 1);
  assert.deepEqual(game.errors, []);
});

test('an expired vote and late final cannot settle a new turn on the same seat', async t => {
  const hold = Promise.withResolvers();
  const game = await table(t, { onTurn: () => hold.promise });
  const vote = round => event('seat-1', round, { actionType: 'vote', legalTargets: [4] });
  await game.send(vote('old'));
  await until(() => game.calls.length);
  game.inbox.length = 0;
  try {
    await game.send(vote('current'));
    await game.notify();
  } finally { hold.resolve(); }
  await game.result(vote('current'));
  await until(() => game.finals.length === 2);
  assert.deepEqual(game.attempts.map(action => action.eventId), ['old', 'current']);
  assert.deepEqual(game.actions, [{ threadId: 'seat-1', eventId: 'current', target: 4 }]);
  assert.equal(game.results.size, 1);
  assert.equal(new Set(game.calls.map(request => request.sessionId)).size, 1);
  assert.deepEqual(game.errors, []);
});

test('an unapproved service and a replaced endpoint cannot read an inbox or wake seats', async t => {
  const denied = await table(t, { decision: 'deny' });
  await denied.send(event('seat-1', 'unapproved'));
  const game = await table(t);
  await until(() => game.reads);
  const reads = game.reads;
  await game.reconnect('another-program');
  const move = event('seat-4', 'during-disconnect');
  await game.send(move);
  await delay(60);
  assert.equal(game.reads, reads);
  assert.equal(game.calls.length, 0);
  assert.equal(denied.reads, 0);
  assert.equal(denied.calls.length, 0);
  await game.reconnect();
  await game.result(move);
  assert.equal(game.calls.length, 1);
});

test('a failed child sends only its status and does not expose the provider error, prompt or history', async t => {
  const game = await table(t, { onTurn: () => { throw Error('private-provider-error'); } });
  const move = event('seat-5', 'failed');
  await game.send(move);
  assert.deepEqual(await game.result(move), { threadId: 'seat-5', eventId: 'failed', status: 'failed' });
  assert.equal(game.finals.length, 1);
  assert.equal(game.attempts.length, 0);
});

test('revoking while an event is in flight blocks both the subsequent action and the final callback', async t => {
  const hold = Promise.withResolvers();
  const game = await table(t, { onTurn: () => hold.promise });
  const first = event('seat-6', 'during-revoke', { actionType: 'vote', legalTargets: [0] });
  await game.send(first);
  await until(() => game.calls.length);
  try { await game.authorize('Revoke'); } finally { hold.resolve(); }
  await game.send(event('seat-6', 'after-revoke'));
  await until(() => game.calls.length === 2);
  assert.equal(game.calls[1].messages.at(-1).role, 'tool');
  assert.equal(game.attempts.length, 0);
  assert.equal(game.actions.length, 0);
  assert.equal(game.finals.length, 0);
  const reads = game.reads;
  await game.reconnect();
  assert.equal(game.reads, reads);
});
