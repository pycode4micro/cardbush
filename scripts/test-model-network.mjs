import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { ModelBackoff } from '../dist-electron/modelBackoff.mjs';
import { ModelNetwork } from '../dist-electron/modelNetwork.mjs';
import { bindDesktopModelProvider } from '../dist-electron/modelProviderBinding.mjs';
import { createModelProvider } from '@cardbush/bush-provider-openai';
import { modelRequestSchema } from '@cardbush/bush-protocol';
import { defaultRuntimeRetryDelayMs, modelFailureAction, modelRetryDelayMs, modelRetryScope } from '@cardbush/bush-runtime';

const same = () => ({ route: 'proxy-A', service: 'endpoint', quota: 'account-1' });
const reset = { code: 'ECONNRESET', retryable: true, diagnostics: { causeCodes: ['ECONNRESET'] } };
function gate(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 });
  const g = new ModelBackoff(() => 0);
  t.after(() => g.close());
  return g;
}
async function outage(g) {
  const live = await Promise.all(Array.from({ length: 4 }, () => g.enter(same)));
  for (const item of live.slice(0, 3)) item.finish(reset);
  live[3].finish('success'); // stale success
  assert.equal(g.blocked(same()), true);
}

test('request and shared retry policies agree on eligibility and delay bounds', () => {
  for (const [failure, scope] of [
    [reset, 'route'], [{ code: 'provider_timeout' }, 'route'], [{ code: 'rate_limit_error' }, 'quota'],
    [{ code: 'server_error' }, 'service'], [{ ...reset, status: 429 }, 'quota'], [{ ...reset, status: 503 }, 'service'],
    [{ ...reset, status: 401 }, undefined], [{ code: 'context_length_exceeded' }, undefined],
    [{ code: 'provider_connection_error', retryable: false }, undefined], [{ code: 'request_aborted' }, undefined],
    [{ code: 'local_resource', retryable: true }, undefined],
  ]) {
    assert.equal(modelRetryScope(failure), scope);
    if (scope) assert.equal(modelFailureAction(failure), 'retry');
  }
  for (const index of [0, 1, 3, 5, 20]) for (const retryAfterMs of [undefined, 0, 12345, 1_000_000]) {
    const delay = defaultRuntimeRetryDelayMs({ nextAttempt: index + 2, maxAttempts: null, code: 'timeout', retryAfterMs });
    assert.equal(modelRetryDelayMs(index, retryAfterMs), delay);
    assert.ok(modelRetryDelayMs(index, retryAfterMs, 0.5) >= delay);
  }
});

test('four failed parallel tasks share one real probe, no polling requests or stale reopen', async t => {
  const g = gate(t);
  await outage(g);
  const admitted = [];
  const queue = Array.from({ length: 4 }, () => g.enter(same).then(item => admitted.push(item)));
  await flush();
  assert.equal(admitted.length, 0);
  t.mock.timers.tick(1000); await flush();
  assert.equal(admitted.length, 1);
  admitted[0].finish(reset);
  await flush(); t.mock.timers.tick(1999); await flush();
  assert.equal(admitted.length, 1);
  t.mock.timers.tick(1); await flush();
  assert.equal(admitted.length, 2);
  admitted[1].finish('success');
  await flush(); t.mock.timers.tick(10); await flush();
  await Promise.all(queue);
  assert.equal(admitted.length, 4);
  assert.equal(g.blocked(same()), false);
});

test('A/B: four tasks during a minute-long outage share attempts and receive independent recovery', async t => {
  const g = gate(t);
  const online = Date.now() + 60_000;
  async function simulate(shared, now, advance) {
    let calls = 0;
    const done = [];
    const tasks = [0, 1, 2, 3].map(async id => {
      for (let attempt = 0; ; attempt++) {
        const lease = shared ? await g.enter(same) : undefined;
        calls++;
        if (now() >= online) {
          lease?.progress();
          lease?.finish('success');
          done.push(id);
          return;
        }
        lease?.finish(reset);
        await new Promise(resolve => setTimeout(resolve, Math.min(30000, 1000 * 2 ** attempt)));
      }
    });
    for (let ticks = 0; ticks < 100 && done.length < 4; ticks++) {
      await flush(); advance();
    }
    await Promise.all(tasks);
    assert.deepEqual(done.sort(), [0, 1, 2, 3]);
    return calls;
  }
  const start = Date.now();
  const control = await simulate(false, Date.now, () => t.mock.timers.tick(1000));
  const elapsed = Date.now() - start;
  const issued = await simulate(true, () => Date.now() - elapsed, () => t.mock.timers.tick(1000));
  t.diagnostic('Requests with independent retries ' + control + ', shared ' + issued);
  assert.ok(issued < control);
});

test('active recovery streams free held requests on content, late completions cannot undo another outage', async t => {
  const g = gate(t);
  await outage(g);
  t.mock.timers.tick(1000);
  const lease = await g.enter(same);
  assert.equal(g.blocked(same()), true);
  lease.progress();
  assert.equal(g.blocked(same()), false);
  await outage(g);
  lease.finish('success');
  assert.equal(g.blocked(same()), true);
});

test('distinct routes, services, quota scopes, permanent refusals and Retry-After remain isolated', async t => {
  const g = gate(t);
  for (const status of [401, 403, 400, 501, 505]) (await g.enter(same)).finish({ ...reset, status });
  (await g.enter(same)).finish({ code: 'credit_balance_exhausted', status: 429, retryable: false });
  assert.equal(g.blocked(same()), false);
  (await g.enter(same)).finish({ code: 'rate_limit_exceeded', status: 429, retryAfterMs: 5000 });
  const other = () => ({ ...same(), quota: 'account-2' });
  assert.equal(g.blocked(other()), false);
  assert.equal(g.blocked({ ...same(), route: 'direct' }), true);
  const wait = g.enter(same);
  await flush(); t.mock.timers.tick(4999); await flush();
  assert.equal(g.blocked(same()), true);
  t.mock.timers.tick(1); await flush();
  (await wait).finish('success');
  for (let i = 0; i < 3; i++) (await g.enter(other)).finish({ code: 'server_error', status: 503 });
  assert.equal(g.blocked(same()), true);
  assert.equal(g.blocked({ ...same(), service: 'healthy' }), false);
});

test('proxy changes take effect during wait, cancellation and shutdown release all waiters', async t => {
  const g = gate(t);
  await outage(g);
  let current = same();
  const pending = g.enter(() => current);
  const controller = new AbortController();
  const cancelled = g.enter(same, controller.signal);
  await flush();
  controller.abort(); await assert.rejects(cancelled, { name: 'AbortError' });
  current = { ...current, route: 'proxy-B' };
  t.mock.timers.tick(1000); await flush();
  t.mock.timers.tick(1); await flush();
  (await pending).finish('success');
  assert.equal(g.blocked(same()), true);
  const probe = await g.enter(same);
  const next = g.enter(same);
  await flush(); probe.finish(); // cancelled half-open probe
  const replacement = await next;
  const last = g.enter(same);
  await flush(); g.close(); replacement.finish(reset);
  await assert.rejects(last, { name: 'AbortError' });
});

const model = 'gpt-6.3-astra';
const request = id => modelRequestSchema.parse({ protocol: 'bush.model_request.v1', sessionId: 's', requestId: id,
  turnId: 't', model, messages: [{ role: 'user', content: id }] });
const collect = async iterable => { const result = []; for await (const value of iterable) result.push(value); return result; };

test('real SDK projection with isolated local fetch preserves request bytes, parses writes and attributes each stream', async () => {
  const bodies = [], recorded = [];
  const mock = async (_url, init) => {
    bodies.push(init.body);
    const response = { id: 'resp_test', model, object: 'response', status: 'completed', output: [],
      service_tier: 'default', usage: { input_tokens: 110, output_tokens: 20, input_tokens_details: { cached_tokens: 60, cache_write_tokens: 25 } } };
    const event = JSON.stringify({ type: 'response.completed', sequence_number: 0, response });
    return new Response('data: ' + event + '\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
  };
  const config = { apiKey: 'fixture', adapter: 'openai_responses' };
  const direct = createModelProvider({ ...config, fetch: mock });
  const host = new ModelNetwork(async () => ({ key: 'proxy', fetch: mock }));
  const bound = bindDesktopModelProvider(host, config, createModelProvider, r => recorded.push(r));
  const req = request('original');
  await collect(direct.stream(req));
  const result = await collect(bound.stream(req));
  assert.equal(result.at(-1).kind, 'response_completed');
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0], bodies[1]);
  assert.equal(recorded.at(-1).cacheWriteTokens, 25);
  assert.equal(recorded.at(-1).dispatches, 1);
  assert.equal(recorded.at(-1).source, 'openai_api');
  assert.equal(recorded.at(-1).serviceTier, 'default');
  assert.equal(recorded.at(-1).outcome, 'completed');
  host.close();
});

test('proxy resolution failure stays in SDK recovery and never sends directly', async () => {
  const host = new ModelNetwork(async () => { throw Object.assign(Error('unavailable'), { code: 'ECONNRESET' }); });
  const provider = bindDesktopModelProvider(host, { apiKey: 'fixture', baseURL: 'https://fixture.invalid/v1' }, createModelProvider);
  const result = await collect(provider.stream(request('single')));
  assert.equal(result.at(-1).kind, 'response_failed');
  assert.equal(result.at(-1).code, 'ECONNRESET');
  assert.equal(result.at(-1).retryable, true);
  host.close();
});

test('concurrent bindings pin distinct routes, count preflight never clears a route failure', async () => {
  let route = 'a', requests = 0;
  const host = new ModelNetwork(async () => {
    const current = route;
    return { key: current, fetch: async () => { requests++; return current; } };
  });
  const config = { apiKey: 'not-a-key', baseURL: 'https://test.invalid/v1' };
  const provider = bindDesktopModelProvider(host, config, ({ fetch }) => ({
    async countInputTokens() { throw Error('unexpected preflight'); },
    async *stream(req) {
      await flush();
      const wire = await fetch();
      assert.equal(wire, req.requestId);
      yield { kind: 'response_failed', requestId: req.requestId, ...reset };
    },
  }));
  const first = collect(provider.stream(request('a')));
  route = 'b';
  await Promise.all([first, collect(provider.stream(request('b')))]);
  await collect(provider.stream(request('b')));
  await collect(provider.stream(request('b')));
  assert.equal(await provider.countInputTokens(request('b')), undefined);
  route = 'a';
  await collect(provider.stream(request('a')));
  assert.equal(requests, 5);
  host.close();
});
