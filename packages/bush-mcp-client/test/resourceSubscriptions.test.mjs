import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { McpResourceSubscriptions } from '../dist/resourceSubscriptions.js';

function fixture(client) {
  const reports = [], failures = [];
  let notify;
  const subscriptions = new McpResourceSubscriptions({
    getProtocolEra: () => 'legacy',
    setNotificationHandler(method, handler) {
      assert.equal(method, 'notifications/resources/updated');
      notify = uri => handler({ params: { uri } });
    },
    ...client,
  }, code => reports.push(code), error => failures.push(error));
  return { subscriptions, notify, reports, failures };
}

test('multiplexes subscribers by URI, coalesces notifications during reads and discards late snapshots', async () => {
  const pending = [], log = [], snapshots = [];
  const { subscriptions, notify, reports, failures } = fixture({
    async subscribeResource({ uri }) { log.push('subscribe ' + uri); },
    async unsubscribeResource({ uri }) { log.push('unsubscribe ' + uri); },
    async readResource({ uri }) {
      log.push('read ' + uri);
      const result = Promise.withResolvers();
      pending.push(result);
      return result.promise;
    },
  });
  const a = new AbortController(), b = new AbortController(), c = new AbortController();
  subscriptions.watch('a', data => snapshots.push('first ' + data), a.signal);
  subscriptions.watch('a', data => snapshots.push('second ' + data), b.signal);
  subscriptions.watch('b', data => snapshots.push('other ' + data), c.signal);
  await tick();
  assert.deepEqual(log, ['subscribe a', 'subscribe b', 'read a', 'read b']);
  for (let count = 0; count < 24; count++) notify('a');
  notify('unknown');
  pending[0].resolve(1);
  await tick();
  assert.deepEqual(snapshots, ['first 1', 'second 1']);
  assert.equal(pending.length, 3);
  assert.equal(log.at(-1), 'read a');
  a.abort();
  c.abort();
  pending[1].resolve(2);
  pending[2].resolve(3);
  await tick();
  assert.deepEqual(snapshots, ['first 1', 'second 1', 'second 3']);
  assert.deepEqual(log.slice(5), ['unsubscribe b']);
  subscriptions.close();
  b.abort();
  notify('a');
  await tick();
  assert.deepEqual(log.slice(5), ['unsubscribe b', 'unsubscribe a']);
  assert.deepEqual(failures, []);
  assert.deepEqual(reports, []);
});

test('a modern server must acknowledge the requested URI before the first read', async () => {
  const closed = Promise.withResolvers();
  let reads = 0, closes = 0;
  const { subscriptions, reports, failures, notify } = fixture({
    getProtocolEra: () => 'modern',
    async listen() { return { honoredFilter: { resourceSubscriptions: ['different'] },
      closed: closed.promise, close() { closes++; closed.resolve(); } }; },
    readResource() { reads++; },
  });
  subscriptions.watch('inbox', () => {}, new AbortController().signal);
  await tick();
  notify('inbox');
  await tick();
  assert.equal(reads, 0);
  assert.equal(closes, 1);
  assert.deepEqual(reports, ['mcp_resource_subscription_failed']);
  assert.equal(failures.length, 1);
  subscriptions.close();
});

test('an unexpected modern stream close reaches the existing supervisor, local retirement does not', async () => {
  const streams = [];
  const { subscriptions, failures } = fixture({
    getProtocolEra: () => 'modern',
    async listen(filter, { signal }) {
      const stream = Promise.withResolvers();
      streams.push(stream);
      signal.addEventListener('abort', () => stream.resolve());
      return { honoredFilter: filter, closed: stream.promise };
    },
    async readResource() { return { contents: [] }; },
  });
  for (const uri of ['inbox', 'retired']) subscriptions.watch(uri, () => {}, new AbortController().signal);
  await tick();
  streams[0].resolve();
  await tick();
  assert.equal(failures.length, 1);
  subscriptions.close();
  await tick();
  assert.equal(failures.length, 1);
});
