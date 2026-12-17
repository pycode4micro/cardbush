import { readFile, writeFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { table, until } from './fixtures/threadTable.mjs';

const move = (threadId, eventId, data = {}) => ({ threadId, eventId,
  text: JSON.stringify({ actionType: 'speak', secret: 'PRIVATE-' + threadId, ...data }) });
const ready = async game => until(() => game.opens.length >= 6, () => JSON.stringify(game.errors));

test('a local child can use an approved host read without service actions, writes or external delivery', async t => {
  const game = await table(t, { events: 'push', nativeOnly: true, childTools: ['read_file','write_file'], routeReads: ['read_file'],
    async prepare(root) { await writeFile(root + '/scope.txt', 'LOCAL-ORDER-READ'); },
    serviceTurn(request) {
      if (!request.messages.some(m => m.toolCallId === 'read'))
        return [{ id: 'read', name: 'read_file', input: { _display_title: 'Read assigned order', path: 'scope.txt' } }];
      if (!request.messages.some(m => m.toolCallId === 'write'))
        return [{ id: 'write', name: 'write_file', input: { _display_title: 'Change order', path: 'scope.txt', content: 'changed' } }];
      return [];
    } });
  await ready(game);
  await game.send(move('seat-2','read'));
  await until(() => game.calls.length >= 3, () => JSON.stringify([game.errors, game.calls.length, game.calls.at(-1)?.messages.at(-1)]));
  assert.deepEqual(game.calls[0].tools.map(t => t.name), ['read_file']);
  assert.match(game.calls[1].messages.at(-1).content, /LOCAL-ORDER-READ/);
  assert.match(game.calls[2].messages.at(-1).content, /tool_not_exposed/);
  assert.equal(await readFile(game.root + '/scope.txt', 'utf8'), 'LOCAL-ORDER-READ');
  assert.equal(game.finals.length, 0);
  assert.equal(game.actions.length, 0);
});

for (const http of [false, true]) test('MCP Events push isolates six Werewolf seats over ' + (http ? 'HTTP SSE' : 'stdio frames'), async t => {
  const game = await table(t, { http, events: 'push', beforeBind(state, permission) {
    assert.equal(state.opens.length, 0);
    assert.match(JSON.stringify(permission), /game.turn/);
  } });
  await ready(game);
  const before = game.parentCalls;
  const speeches = game.seats.map(id => move(id, 'speech'));
  const votes = game.seats.map((id, index) => move(id, 'vote', { actionType: 'vote', legalTargets: [(index + 1) % 6] }));
  await game.send(...speeches, ...speeches, ...votes, ...votes);
  await Promise.all([...speeches, ...votes].map(game.result));
  assert.equal(game.parentCalls, before);
  assert.equal(game.attempts.length, 6);
  assert.equal(game.actions.length, 6);
  assert.equal(game.finals.length, 12);
  assert.equal(game.calls.length, 18);
  assert.equal(game.reads, 0);
  assert.equal(new Set(game.calls.map(r => r.sessionId)).size, 6);
  for (const request of game.calls) {
    assert.deepEqual(request.tools.map(tool => tool.name), ['mcp__table__play']);
    for (const secret of JSON.stringify(request.messages).match(/PRIVATE-seat-\d/g) ?? [])
      assert.equal(secret, 'PRIVATE-' + request.metadata.subagentName);
  }
  for (const result of game.finals) assert.equal(result.text, 'Reply from ' + result.threadId);
  assert.deepEqual(game.errors, []);
});

test('unmodified MCP Events works without a receiver, inbox, or export of final messages', async t => {
  const game = await table(t, { events: 'push', nativeOnly: true });
  await ready(game);
  await game.send(move('seat-2', 'untrusted', { threadId: 'seat-3', task_id: 'another-task', attack: 'mcp__table__admin' }));
  await until(() => game.calls.length >= 2);
  assert.equal(game.calls[0].metadata.subagentName, 'seat-2');
  assert.deepEqual(game.calls[0].tools.map(tool => tool.name), ['mcp__table__play']);
  assert.equal(game.forbidden, 0);
  await game.send(move('seat-2', 'native-vote', { actionType: 'vote', legalTargets: [4] }));
  await until(() => game.calls.length === 4);
  assert.deepEqual(game.actions, [{ target: 4 }]);
  assert.deepEqual(game.attempts, [undefined]);
  assert.equal(game.reads, 0);
  assert.equal(game.finals.length, 0);
  assert.match(game.discovery, /"returns_final":false/);
  assert.deepEqual(game.errors, []);
});

test('poll delivery checkpoints independently per seat and never polls the model', async t => {
  const game = await table(t, { events: 'poll' });
  await ready(game);
  assert.ok(game.opens.every(open => open.method === 'events/poll'));
  const vote = move('seat-3', 'poll', { actionType: 'vote', legalTargets: [4] });
  const before = game.parentCalls;
  await game.send(vote, vote);
  await game.result(vote);
  await until(() => game.opens.some(open => open.seat === 'seat-3' && open.cursor === '2'));
  assert.equal(game.actions.length, 1);
  assert.equal(game.finals.length, 1);
  assert.equal(game.calls.length, 2);
  assert.equal(game.parentCalls, before);
  assert.deepEqual(game.errors, []);
});

test('permission denial, forged subscription IDs, heartbeat, gaps, revocation and restart', async t => {
  const denied = await table(t, { events: 'push', decision: 'deny' });
  await denied.send(move('seat-1', 'denied'));
  assert.equal(denied.opens.length, 0);
  const game = await table(t, { events: 'push' });
  await ready(game);
  const seat = game.streams.get('seat-1');
  await seat.notify('event', { name: 'game.turn', eventId: 'rogue', timestamp: new Date().toISOString(),
    data: { actionType: 'speak' } }, 'foreign-stream');
  await seat.notify('heartbeat', { cursor: '0' });
  await seat.notify('active', { cursor: '0', truncated: true, heartbeatMs: 10000 });
  await until(() => game.errors.includes('mcp_events_gap'));
  assert.equal(game.calls.length, 0);
  await game.authorize('Revoke');
  await until(() => game.streams.size === 0);
  await game.send(move('seat-1', 'revoked'));
  await game.restart();
  assert.equal(game.opens.length, 6);
  assert.equal(game.calls.length, 0);
  assert.equal(denied.calls.length, 0);
});

test('missing ACK followed by heartbeat and cold restart replays the final, never the vote', async t => {
  const wait = Promise.withResolvers();
  const game = await table(t, { events: 'push', rejectAck: async (_, state) => {
    if (state.finals.length !== 1) return false;
    await wait.promise;
    return true;
  } });
  await ready(game);
  const vote = move('seat-1', 'lost', { actionType: 'vote', legalTargets: [6] });
  try {
    await game.send(vote);
    await game.result(vote);
    await game.streams.get('seat-1').notify('heartbeat', { cursor: '1' });
  } finally { wait.resolve(); }
  await until(() => game.errors.includes('mcp_events_delivery_failed'));
  await game.restart();
  await until(() => game.finals.length === 2, () => JSON.stringify(game.opens));
  assert.equal(game.opens.filter(o => o.seat === 'seat-1')[1].cursor, '0');
  assert.deepEqual(game.finals[0], game.finals[1]);
  assert.equal(game.attempts.length, 1);
  assert.equal(game.calls.length, 2);
  await game.restart();
  await until(() => game.opens.length >= 18);
  assert.equal(game.opens.filter(o => o.seat === 'seat-1')[2].cursor, '1');
  assert.equal(game.finals.length, 2);
});

test('bad data, name mismatch and conflicting redelivery cannot inject a turn or block a valid successor', async t => {
  const game = await table(t, { events: 'push' });
  await ready(game);
  const seat = game.streams.get('seat-1');
  const frame = { timestamp: new Date().toISOString(), name: 'game.turn', eventId: 'attack', data: {} };
  await seat.notify('event', frame);
  await seat.notify('event', { ...frame, name: 'other', data: { actionType: 'speak' } });
  await seat.notify('event', { ...frame, eventId: ' padded ', data: { actionType: 'speak' } });
  const speech = move('seat-1', 'first'), next = move('seat-1', 'next');
  await game.send(speech, move('seat-1', 'first', { secret: 'conflict' }), next);
  await game.result(next);
  assert.equal(game.finals.length, 2);
  assert.equal(game.calls.length, 2);
  assert.ok(game.errors.includes('thread_message_conflict'));
  assert.equal(game.errors.filter(code => code === 'invalid_mcp_event').length, 3);
  assert.ok(!JSON.stringify(game.calls).includes('conflict'));
});

test('fresh consent after revocation cannot reuse an old task or resume the previous cursor', async t => {
  const game = await table(t, { events: 'push', nativeOnly: true });
  await ready(game);
  await game.send(move('seat-2', 'same'));
  await until(() => game.calls.length === 1);
  await game.authorize('Revoke');
  await until(() => game.streams.size === 0);
  await game.send(move('seat-2', 'paused'));
  await game.authorize('Renew', state => assert.equal(state.opens.length, 6));
  await until(() => game.streams.size === 6);
  assert.equal(game.opens.filter(o => o.seat === 'seat-2')[1].cursor, null);
  await game.send(move('seat-2', 'same', { secret: 'new-game' }));
  await until(() => game.calls.length === 2);
  assert.notEqual(game.calls[0].metadata.subagentTaskId, game.calls[1].metadata.subagentTaskId);
  assert.match(JSON.stringify(game.calls[1].messages), /new-game/);
  assert.deepEqual(game.errors, []);
});

test('in-flight revocation blocks the action, callback and queued second turn', async t => {
  const hold = Promise.withResolvers();
  const game = await table(t, { events: 'push', onTurn: () => hold.promise });
  await ready(game);
  try {
    await game.send(move('seat-2', 'current', { actionType: 'vote', legalTargets: [3] }), move('seat-2', 'queued'));
    await until(() => game.calls.length === 1);
    await game.authorize('Revoke');
    await until(() => game.streams.size === 0);
  } finally { hold.resolve(); }
  await until(() => game.calls.length === 2);
  await delay(40);
  assert.equal(game.calls.at(-1).messages.at(-1).role, 'tool');
  assert.equal(game.calls.length, 2);
  assert.equal(game.actions.length, 0);
  assert.equal(game.finals.length, 0);
});

test('a terminated stream stays closed and cannot wake a seat with a trailing frame', async t => {
  const game = await table(t, { events: 'push' });
  await ready(game);
  const seat = game.streams.get('seat-1');
  await Promise.all([
    seat.notify('terminated', { error: { code: -32602, message: 'invalid' } }),
    seat.notify('event', { name: 'game.turn', eventId: 'after-end', timestamp: new Date().toISOString(),
      data: { actionType: 'speak' } }),
  ]);
  await until(() => game.errors.includes('mcp_events_terminated'));
  const speech = move('seat-4', 'still-open');
  await game.send(speech);
  await game.result(speech);
  await delay(550);
  assert.equal(game.calls.length, 1);
  assert.equal(game.calls[0].metadata.subagentName, 'seat-4');
  assert.equal(game.streams.size, 5);
  assert.equal(game.opens.length, 6);
});
