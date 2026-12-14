import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { priceUsage } from '../dist-electron/usageCosts.js';
import { usageTariffs } from '../dist-electron/usageTariffs.js';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { UsageLedger } from '../dist-electron/usageLedger.js';
import { usageRecordingProvider } from '../dist-electron/usageRecordingProvider.mjs';

function fixture(t) {
  const prefix = join(tmpdir(), 'cardbush-usage-test-');
  const root = mkdtempSync(prefix), path = join(root, 'usage', 'ledger.sqlite');
  const ledger = new UsageLedger(path);
  t.after(() => { ledger.close(); assert.ok(resolve(root).startsWith(prefix)); rmSync(root, { recursive: true, force: true }); });
  return { root, path, ledger };
}
const request = { requestId: 'reused-request', sessionId: 'main-session', model: 'test-model' };
const event = (sequence, kind, fields = {}) => ({ protocol: 'bush.model_event.v1', requestId: request.requestId,
  sequence, createdAt: new Date().toISOString(), kind, ...fields });
async function drain(provider, input = request) { for await (const unused of provider.stream(input)) void unused; }

test('pricing partitions ordinary, read, write, output and hosted search; no silent price for unknown contracts', () => {
  const item = { model: 'gpt-6.3-astra', source: 'openai_api', inputTokens: 100, outputTokens: 20,
    cachedInputTokens: 60, cacheWriteTokens: 30, webSearches: 2 };
  const receipt = priceUsage(item);
  assert.equal(receipt.low, 10 * 8000 + 60 * 400 + 30 * 10000 + 20 * 40000);
  assert.equal(receipt.high, receipt.low);
  assert.equal(receipt.tools, 20000000);
  const range = priceUsage({ ...item, cacheWriteTokens: undefined });
  assert.equal(range.low, receipt.low - 60000);
  assert.equal(range.high, receipt.high + 20000);
  for (const override of [{ source: 'chatgpt' }, { source: 'custom' }, { serviceTier: 'priority' }, { model: 'unknown' },
    { cachedInputTokens: undefined }, { cacheWriteTokens: 41 }, { outputTokens: undefined }]) {
    assert.equal(priceUsage({ ...item, ...override }), undefined);
  }
  assert.equal(priceUsage({ ...item, inputTokens: 272000 }).low, 271910 * 8000 + 1124000);
  assert.equal(priceUsage({ ...item, inputTokens: 272001 }).low, 271911 * 16000 + 600000 + 48000 + 1200000);
});

test('additional models and scheduled tariff changes use data only and preserve earlier versions', () => {
  const original = { ...usageTariffs[0], source: 'custom', model: 'fixture', id: 'earlier' };
  const revised = { ...original, id: 'later', startsAt: '2027-01-01T00:00:00Z',
    rates: [{ minInput: 0, ordinary: 90, cached: 10, written: 30, generated: 100 }] };
  const model = { model: 'fixture', source: 'custom', inputTokens: 10, cachedInputTokens: 0, outputTokens: 1 };
  const before = { ...model, recordedAt: '2026-12-31T23:59:59Z' };
  const after = { ...model, recordedAt: revised.startsAt };
  for (const catalog of [[original, revised], [revised, original]]) {
    assert.equal(priceUsage(before, catalog).tariff, original.id);
    assert.deepEqual(priceUsage(after, catalog), { tariff: revised.id, low: 400, high: 1000, tools: 0 });
    assert.equal(priceUsage(after, catalog, original.id).tariff, original.id);
    assert.equal(priceUsage(after, catalog, 'unknown'), undefined);
  }
});

test('a failed details write rolls back aggregate counters across readers', t => {
  const { ledger, path } = fixture(t);
  const stream = { id: 'two-tables', sessionId: 's', model: 'gpt-6.3-astra', recordedAt: '2026-12-12T10:00:00Z',
    source: 'openai_api', inputTokens: 100, outputTokens: 10, cachedInputTokens: 50, cacheWriteTokens: 30 };
  ledger.record(stream);
  const before = ledger.snapshot();
  const db = new DatabaseSync(path);
  try {
    db.exec("CREATE TRIGGER test_abort BEFORE UPDATE ON usage_details BEGIN SELECT RAISE(ABORT, 'write interrupted'); END");
    assert.throws(() => ledger.record({ ...stream, outputTokens: 99 }), /write interrupted/);
    assert.deepEqual(ledger.snapshot(), before);
    assert.equal(db.prepare('SELECT output_tokens FROM requests').get().output_tokens, 10);
    db.exec('DROP TRIGGER test_abort');
    ledger.record({ ...stream, outputTokens: 12 });
    assert.equal(ledger.snapshot().completionTokens, 12);
  } finally { db.close(); }
});

test('a conflicting stream identity rolls back before changing the old receipt', t => {
  const { ledger } = fixture(t);
  const base = { id: 'stream', sessionId: 's', model: 'm', recordedAt: '2026-12-12T10:00:00Z', source: 'custom', inputTokens: 12 };
  ledger.record(base);
  for (const change of [{ source: 'chatgpt' }, { sessionId: 'other' }, { model: 'other' }]) {
    assert.throws(() => ledger.record({ ...base, ...change, inputTokens: 888 }), /identity changed/);
  }
  ledger.record({ ...base, outputTokens: 1 });
  assert.equal(ledger.snapshot().totalTokens, 13);
});

test('the ledger merges partial receipts atomically across writers including explicit zero corrections', t => {
  const { ledger, path } = fixture(t);
  const peer = new UsageLedger(path);
  try {
    const identity = { id: 'one', sessionId: 'worker', model: 'gpt-6.3-astra', recordedAt: '2026-12-13T23:59:59Z' };
    ledger.record({ ...identity, source: 'openai_api', serviceTier: 'default', accountRef: 'account',
      taskId: 'origin', inputTokens: 100, cachedInputTokens: 60, cacheWriteTokens: 20, outputTokens: 5, webSearches: 1 });
    peer.record({ ...identity, recordedAt: '2026-12-14T00:00:01Z', outputTokens: 20, inputTokens: undefined });
    ledger.record({ ...identity, outcome: 'completed' });
    const snapshot = peer.snapshot();
    assert.equal(snapshot.totalTokens, 120);
    assert.equal(snapshot.costs.priced, 1);
    assert.equal(snapshot.costs.writes, 20);
    assert.equal(snapshot.costs.low, 0.001184);
    assert.equal(snapshot.costs.high, snapshot.costs.low);
    assert.equal(snapshot.costs.tools, 0.01);
    assert.equal(snapshot.costs.recent[0].id, 'origin');
    assert.equal(snapshot.costs.recent[0].latest, identity.recordedAt);
    peer.record({ ...identity, cacheWriteTokens: 0, webSearches: 0 });
    assert.equal(ledger.snapshot().costs.writes, 0);
    assert.equal(ledger.snapshot().costs.low, 0.001144);
    assert.equal(ledger.snapshot().costs.tools, 0);
    assert.equal(ledger.snapshot().requestCount, 1);
  } finally { peer.close(); }
});

test('costs remain attributed across retries, interrupted streaming and distinct accounts without storing inputs', async t => {
  const { ledger, path } = fixture(t);
  const req = { ...request, model: 'gpt-6.3-astra', turnId: 'child-turn', providerBinding: { bindingId: 'secret', revision: 'sensitive' },
    metadata: { subagentTaskId: 'my-task', parentSessionId: 'parent', parentTurnId: 'parent-turn', teamRunId: 'team', extra: 'do not record' } };
  const bind = (stream, source = 'openai_api') => usageRecordingProvider({ stream }, r => ledger.record(r), source);
  const stream = async function* () {
    yield event(0, 'hosted_tool', { index: 0, status: 'completed', name: 'web_search' });
    yield event(1, 'hosted_tool', { index: 0, status: 'completed', name: 'web_search' });
    yield event(2, 'usage', { inputTokens: 100, outputTokens: 5, cachedInputTokens: 60, cacheWriteTokens: 30 });
    yield event(3, 'usage', { outputTokens: 20 });
    yield event(4, 'response_completed');
  };
  await drain(bind(async function* () { yield event(0, 'response_failed', { code: 'timeout', message: 'timeout', retryable: true }); }), req);
  await Promise.all([drain(bind(stream), req), drain(bind(stream, 'chatgpt'), { ...req, providerBinding: { bindingId: 'login', revision: 'other' } })]);
  for await (const item of bind(stream).stream(req)) if (item.kind === 'usage') break;
  const result = ledger.snapshot();
  assert.equal(result.requestCount, 3);
  assert.equal(result.totalTokens, 345);
  assert.equal(result.costs.missing, 1);
  assert.equal(result.costs.partial, 1);
  assert.equal(result.costs.priced, 2);
  assert.equal(result.costs.unpriced, 1);
  assert.equal(result.costs.writes, 90);
  assert.equal(result.costs.tools, 0.02);
  assert.equal(result.costs.low, 0.001808);
  assert.equal(result.costs.high, result.costs.low);
  assert.equal(result.costs.recent.length, 2);
  const reader = new DatabaseSync(path, { readOnly: true });
  try {
    const rows = reader.prepare('SELECT * FROM usage_details').all();
    assert.equal(rows.length, 4);
    assert.ok(rows.every(row => row.parent_session_id === 'parent' && row.task_id === 'my-task' && row.parent_turn_id === 'parent-turn' && row.team_run_id === 'team'));
    assert.doesNotMatch(JSON.stringify(rows), /sensitive|secret|do not record/);
  } finally { reader.close(); }
});

test('old ledger rows remain readable without retrospective billing, accounting failures cannot retry the provider', async t => {
  const { ledger, path } = fixture(t);
  const legacy = new DatabaseSync(path);
  legacy.exec("INSERT INTO requests VALUES ('old','before','gpt-6.3-astra','2026-10-02T01:00:00Z','2026-10-02',100,20,60)");
  legacy.close();
  assert.equal(ledger.snapshot().costs.unpriced, 1);
  let called = 0;
  const transport = usageRecordingProvider({ async *stream() {
    called++;
    yield event(0, 'usage', { inputTokens: 10 });
    yield event(1, 'response_completed');
  } }, () => { throw Error('busy'); });
  const result = [];
  for await (const item of transport.stream(request)) result.push(item.kind);
  assert.deepEqual(result, ['usage', 'response_completed']);
  assert.equal(called, 1);
});

test('durable reported usage survives runtime/history deletion and fresh readers', t => {
  const { root, path, ledger } = fixture(t);
  const record = { id: 'attempt-1', sessionId: 'main', model: 'test', recordedAt: '2026-09-10T12:00:00Z', inputTokens: 100, outputTokens: 20, cachedInputTokens: 60 };
  ledger.record(record);
  ledger.record(record);
  ledger.record({ ...record, inputTokens: undefined, cachedInputTokens: undefined, outputTokens: 30 });
  assert.equal(ledger.snapshot().totalTokens, 130, 'duplicate/corrected usage replaces one request');
  assert.equal(ledger.snapshot().requestCount, 1);
  const cache = join(root, 'runtime-state'); mkdirSync(cache); writeFileSync(join(cache, 'history.json'), '{}');
  assert.ok(resolve(cache).startsWith(resolve(root) + sep)); rmSync(cache, { recursive: true });
  const reader = new UsageLedger(path);
  try {
    assert.equal(reader.snapshot().totalTokens, 130);
    assert.equal(reader.snapshot().promptCacheMissTokens, 40);
    ledger.record({ ...record, id: 'child-attempt', sessionId: 'child', recordedAt: '2026-09-11T12:00:00Z', inputTokens: 10, outputTokens: 5, cachedInputTokens: 0 });
    const updated = reader.snapshot();
    assert.equal(updated.totalTokens, 145);
    assert.equal(updated.conversationCount, 2);
    assert.equal(updated.longestStreak, 2);
    assert.equal(updated.activity.reduce((sum, day) => sum + day.tokens, 0), updated.totalTokens);
  } finally { reader.close(); }
});

test('provider observer counts each actual attempt, including child calls and usage before failure', async t => {
  const { ledger } = fixture(t);
  const provider = usageRecordingProvider({ async *stream() {
    yield event(0, 'usage', { inputTokens: 100, outputTokens: 10 });
    yield event(1, 'usage', { inputTokens: 100, outputTokens: 20 });
    yield event(2, 'usage', { inputTokens: 100, outputTokens: 20 });
    throw Error('connection interrupted after reported usage');
  } }, usage => ledger.record(usage));
  await assert.rejects(drain(provider), /interrupted/);
  await assert.rejects(drain(provider), /interrupted/);
  await assert.rejects(drain(provider, { ...request, sessionId: 'child-session' }), /interrupted/);
  const result = ledger.snapshot();
  assert.equal(result.totalTokens, 360);
  assert.equal(result.requestCount, 3, 'retrying the same request id is real additional use');
  assert.equal(result.conversationCount, 2);
});

test('no accounting guesses from estimates, missing usage, invalid or mismatched events', async t => {
  const { ledger } = fixture(t);
  const provider = usageRecordingProvider({
    estimateInputTokens: async () => 5000,
    countInputTokens: async () => ({ inputTokens: 4999, source: 'provider' }),
    async *stream() {
      yield event(0, 'usage', { inputTokens: 200, requestId: 'unrelated' });
      yield event(1, 'usage', { inputTokens: -1 });
      yield event(2, 'response_completed');
    },
  }, usage => ledger.record(usage));
  assert.equal(await provider.estimateInputTokens(request), 5000);
  assert.equal((await provider.countInputTokens(request)).inputTokens, 4999);
  await drain(provider);
  assert.equal(ledger.snapshot().totalTokens, 0);
  assert.equal(ledger.snapshot().requestCount, 0);
});

test('reported output-only usage persists before a consumer cancels the stream', async t => {
  const { ledger } = fixture(t);
  const provider = usageRecordingProvider({ async *stream() { yield event(0, 'usage', { outputTokens: 42 }); } }, usage => ledger.record(usage));
  for await (const unused of provider.stream(request)) { void unused; break; }
  assert.equal(ledger.snapshot().totalTokens, 42);
  assert.equal(ledger.snapshot().promptTokens, 0);
});
