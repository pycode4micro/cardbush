import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { ToolRegistry } from '../dist/index.js';
import { AssistantEvents } from '../dist/assistantEvents.js';
import { FRIENDS_SESSION, PERSONAL_ASSISTANT_SESSION as sessionId } from '@cardbush/bush-protocol';

const at = '2026-12-12T16:50:00+08:00';
const targetAt = '2026-12-12T17:00:00+08:00';
const late = '2026-12-12T16:57:00+08:00';
const tomorrow = '2026-12-13T09:39:51.514+08:00';
const iso = stamp => new Date(stamp).toISOString();
const original = { action: 'create', at, destination: 'here', text: 'Major reminder',
  reminderText: '提醒：10 分钟后 17:00 开打 PGL Major 新加坡站半决赛 G2 vs NAVI。' };
const match = { ...original, targetAt, expiresAt: targetAt, reminderText: 'PGL Major 新加坡站半决赛 G2 vs NAVI' };
const daily = { ...match, action: 'subscribe', topic: 'Daily fixture', at: undefined,
  recurrence: { unit: 'day', interval: 1, startLocal: '2026-12-12T16:50', timeZone: 'Asia/Shanghai' } };
const configure = { action: 'configure', assistant: { name: 'Assistant' },
  profile: { name: 'Assistant', language: 'zh', timeZone: 'Asia/Shanghai', confirmedAt: iso(at), recognition: {} },
  parent: { protocol: 'bush.session_turn_request.v1', sessionId, requestId: 'cfg', turnId: 'cfg',
    model: 'fixture', tools: [], metadata: {}, permissionMode: 'ask_for_approval', prefixMessages: [],
    inputMessages: [{ messageId: 'cfg', message: { role: 'user', content: 'configure' } }] } };

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'assistant-timing-'));
  const timers = new Map(), requests = [], deliveries = [], errors = [];
  let now = Date.parse('2026-12-12T15:14:59+08:00'), service, tools;
  const f = {
    requests, deliveries, errors, fault: '', timers,
    async open(restore = false) {
      tools = new ToolRegistry();
      service = new AssistantEvents(join(root, 'events.json'), {
        tools, now: () => now, clock: {
          schedule(wake, delay) { timers.set(wake, now + delay); },
          cancel(wake) { timers.delete(wake); },
        },
        deliveredAt: turn => deliveries.find(d => d.turnId === turn)?.createdAt,
        publish(notice) {
          if (f.fault === 'before') throw Error('before append');
          deliveries.push(notice);
          if (f.fault === 'after') throw Error('after append');
        },
        onError(error) { errors.push(error.message); },
        async run(request, signal) {
          requests.push(JSON.parse(request.messages.find(m => m.name === 'friends_event_data').content));
          if (f.block) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
          signal.throwIfAborted();
          await tools.resolve('friends_decide').execute({ sessionId: FRIENDS_SESSION, turnId: request.turnId,
            input: { disposition: requests.at(-1).event.subscription ? 'watching' : 'completed', basis: 'Fixture', notifyUser: true, habitRefs: [] } });
          return { terminal: { kind: 'turn_terminal', payload: { status: 'completed' } }, text: 'Checked' };
        },
      });
      if (restore) assert.equal(await service.restoreAssistant(async parent => parent, new AbortController().signal), true);
      else await service.command(configure);
    },
    async restart(when) {
      await service.close();
      assert.equal(timers.size, 0);
      now = Date.parse(when);
      await f.open(true);
    },
    async manage(input) {
      const tool = tools.resolve('assistant_event');
      return tool.execute({ sessionId, toolCall: { id: crypto.randomUUID() },
        turn: { request: { turnId: 'fixture', metadata: { assistantUserRequest: true } } }, input: tool.decodeInput(input) });
    },
    async wait(check) {
      for (let i = 0; i < 200; i++) {
        const event = (await service.snapshot()).events[0];
        if (check(event)) return event;
        await sleep(10);
      }
      assert.fail(JSON.stringify({ errors, timers: [...timers.values()], deliveries, requests: requests.length }));
    },
    async fire(when) {
      const time = Date.parse(when);
      await f.wait(() => Math.min(...timers.values()) <= time);
      now = time;
      for (const [wake, due] of [...timers]) if (due <= now) { timers.delete(wake); wake(); }
    },
  };
  await f.open();
  t.after(async () => { await service.close(); await rm(root, { recursive: true, force: true }); });
  return f;
}

for (const [name, time] of [['on time', at], ['seven minutes late', late]]) {
  test('Major reminder delivered ' + name + ' with one durable receipt and no inference', async t => {
    const f = await fixture(t);
    const registration = await f.manage(match);
    assert.equal(registration.nextAt, iso(at));
    assert.equal(registration.expiresAt, iso(targetAt));
    await f.fire(time);
    const event = await f.wait(e => e.receipts?.[0].deliveredAt);
    const notice = f.deliveries[0];
    assert.deepEqual(notice.eventReceipt, { turnId: notice.turnId, scheduledAt: iso(at), targetAt: iso(targetAt),
      expiresAt: iso(targetAt), triggeredAt: iso(time), deliveredAt: iso(time) });
    assert.deepEqual(event.receipts, [notice.eventReceipt]);
    await f.restart(tomorrow);
    assert.deepEqual((await f.manage({ action: 'read', eventId: event.id })).receipts, event.receipts);
    assert.deepEqual(f.deliveries.map(d => d.text), [match.reminderText]);
    assert.deepEqual(f.requests, []);
  });
}

test('original unbounded text is preserved on cold restart, with both dates', async t => {
  const f = await fixture(t);
  await f.manage(original);
  await f.restart(tomorrow);
  const event = await f.wait(e => e.receipts?.[0].deliveredAt);
  assert.equal(Date.parse(event.receipts[0].deliveredAt) - Date.parse(event.receipts[0].scheduledAt), 60_591_514);
  assert.deepEqual(f.deliveries.map(n => n.text), [original.reminderText]);
  assert.deepEqual(f.requests, []);
});

for (const [name, time, restart] of [['boundary', targetAt, false], ['late wake', tomorrow, false], ['restart', tomorrow, true]]) {
  test('Major deadline suppresses expired delivery at ' + name, async t => {
    const f = await fixture(t);
    await f.manage(match);
    if (restart) await f.restart(time); else await f.fire(time);
    const event = await f.wait(e => e.status === 'expired');
    assert.equal(event.receipts[0].expiredAt, iso(time));
    assert.equal(event.receipts[0].deliveredAt, undefined);
    assert.equal(event.result, undefined);
    await f.restart(tomorrow);
    assert.equal((await f.manage({ action: 'read', eventId: event.id })).status, 'expired');
    assert.deepEqual(f.requests, []);
    assert.deepEqual(f.deliveries, []);
  });
}

for (const fault of ['before', 'after']) {
  test('crash ' + fault + ' journal append, restart beyond deadline', async t => {
    const f = await fixture(t);
    f.fault = fault;
    await f.manage(match);
    await f.fire(late);
    await f.wait(() => f.errors.length > 0);
    assert.deepEqual(f.errors, [fault + ' append']);
    f.fault = '';
    await f.restart(tomorrow);
    const delivered = fault === 'after';
    const event = await f.wait(e => e.receipts[0].deliveredAt || e.receipts[0].expiredAt);
    assert.equal(event.status, delivered ? 'completed' : 'expired');
    assert.equal(event.receipts[0].deliveredAt, delivered ? iso(late) : undefined);
    assert.equal(event.receipts[0].expiredAt, delivered ? undefined : iso(tomorrow));
    assert.equal(f.deliveries.length, delivered ? 1 : 0);
    assert.equal(f.requests.length, 0);
  });
}

test('expired occurrence does not end a subscription or shift the next deadline', async t => {
  const f = await fixture(t);
  const { eventId } = await f.manage(daily);
  await f.restart(tomorrow);
  const missed = await f.wait(e => e.receipts?.[0].expiredAt);
  assert.equal(missed.status, 'watching');
  const next = await f.manage({ action: 'read', eventId });
  assert.equal(next.nextAt, '2026-12-13T08:50:00.000Z');
  assert.equal(next.expiresAt, '2026-12-13T09:00:00.000Z');
  await f.fire(next.nextAt);
  const event = await f.wait(e => e.receipts?.[1]?.deliveredAt);
  assert.equal(event.receipts[1].targetAt, next.expiresAt);
  assert.notEqual(event.receipts[0].turnId, event.receipts[1].turnId);
  assert.equal(f.deliveries.length, 1);
  assert.equal(f.requests.length, 0);
});

test('reschedule cancels a pending retry, invalid expiry edits are atomic', async t => {
  const f = await fixture(t);
  const { eventId } = await f.manage(match);
  const update = { action: 'continue', eventId, text: 'Updated reminder' };
  await assert.rejects(f.manage({ ...update, expiresAt: at }), /later/);
  f.fault = 'before';
  await f.fire(at);
  await f.wait(() => f.errors.length > 0);
  await f.manage({ ...update, at: late, reminderText: 'Changed' });
  f.fault = '';
  await f.restart(late);
  await f.wait(e => e.receipts?.at(-1)?.deliveredAt);
  assert.deepEqual(f.deliveries.map(n => n.text), ['Changed']);
  assert.equal(f.requests.length, 0);
});

test('recovery coalesces missed days into the most recent due slot while it is still valid', async t => {
  const f = await fixture(t);
  const { eventId } = await f.manage(daily);
  await f.restart('2026-12-14T16:57:00+08:00');
  const event = await f.wait(e => e.receipts?.[0].deliveredAt);
  assert.equal(event.receipts[0].scheduledAt, '2026-12-14T08:50:00.000Z');
  assert.equal(event.receipts[0].expiresAt, '2026-12-14T09:00:00.000Z');
  assert.equal((await f.manage({ action: 'read', eventId })).nextAt, '2026-12-15T08:50:00.000Z');
  await f.restart('2026-12-14T16:58:00+08:00');
  assert.equal(f.deliveries.length, 1);
  assert.equal(f.requests.length, 0);
});

test('delivery retry keeps the original trigger time but uses the journal commit time for delivery', async t => {
  const f = await fixture(t);
  f.fault = 'before';
  await f.manage(match);
  await f.fire(at);
  await f.wait(() => f.errors.length > 0);
  f.fault = '';
  await f.fire(late);
  const event = await f.wait(e => e.receipts?.[0].deliveredAt);
  assert.equal(event.receipts[0].triggeredAt, iso(at));
  assert.equal(event.receipts[0].deliveredAt, iso(late));
  assert.deepEqual(f.deliveries.map(d => d.eventReceipt), event.receipts);
  assert.equal(f.requests.length, 0);
});

test('timed model execution receives occurrence facts', async t => {
  const f = await fixture(t);
  await f.manage({ ...match, reminderText: undefined });
  await f.restart(late);
  const event = await f.wait(e => e.receipts?.[0].deliveredAt);
  assert.equal(f.requests.length, 1);
  const { deliveredAt, ...triggered } = event.receipts[0];
  assert.deepEqual(f.requests[0].eventReceipt, triggered);
  assert.equal(deliveredAt, iso(late));
});

test('expired dynamic events cannot start model execution on recovery', async t => {
  const f = await fixture(t);
  await f.manage({ ...match, reminderText: undefined });
  await f.restart(tomorrow);
  await f.wait(e => e.status === 'expired');
  assert.deepEqual(f.requests, []);
  assert.deepEqual(f.deliveries, []);
});

test('dynamic recurrence gets the saved intent and its own window separately from the previous receipt', async t => {
  const f = await fixture(t);
  const text = 'Check the current schedule before sending any update.';
  await f.manage({ ...daily, text, reminderText: undefined });
  await f.fire(at);
  const first = await f.wait(e => e.receipts?.[0].deliveredAt);
  await f.restart('2026-12-14T16:57:00+08:00');
  await f.wait(e => e.receipts?.[1]?.deliveredAt);
  assert.equal(f.requests.length, 2);
  const current = f.requests[1];
  assert.equal(current.event.intent, text);
  assert.equal(current.event.timeWindow, undefined);
  assert.deepEqual(current.previousReceipt, first.receipts[0]);
  assert.equal(current.clock.utc, '2026-12-14T08:57:00.000Z');
  assert.equal(current.eventReceipt.scheduledAt, '2026-12-14T08:50:00.000Z');
  assert.equal(current.eventReceipt.targetAt, '2026-12-14T09:00:00.000Z');
  assert.equal(current.eventReceipt.expiresAt, current.eventReceipt.targetAt);
  assert.equal(current.eventReceipt.deliveredAt, undefined);
});

test('a running occurrence waiting on approval is cancelled at the deadline', async t => {
  const f = await fixture(t);
  f.block = true;
  await f.manage({ ...match, reminderText: undefined });
  await f.fire(at);
  await f.wait(() => f.requests.length === 1);
  await f.fire(targetAt);
  const event = await f.wait(e => e.status === 'expired');
  assert.equal(event.receipts[0].triggeredAt, iso(at));
  assert.equal(f.deliveries.length, 0);
});
