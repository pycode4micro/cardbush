import assert from 'node:assert/strict';
import test from 'node:test';
import { observedCacheUsage } from './helpers/observed-cache-usage.mjs';

const event = { sessionId: 'session', requestId: 'request', turnId: 'turn' };
const projection = (sequence, patch = {}) => ({ ...event, sequence, kind: 'provider_input_observed', payload: {
  previousMessageCount: 5, prefixComparisonAvailable: true, frozenPrefixBreak: false,
  parametersChanged: false, transport: 'full', cacheRouting: { mode: 'provider_default' }, ...patch,
} });
const usage = (providerInputSequence, inputTokens, cachedInputTokens) => ({ ...event, kind: 'model_request_usage',
  payload: { providerInputSequence, inputTokens, cachedInputTokens } });

test('pairs by dispatch sequence and identity, not the last projection or an earlier turn', () => {
  const audit = observedCacheUsage();
  audit.addTurn([projection(1), projection(2, { parametersChanged: true }),
    usage(1, 200, 0), usage(2, 100, 50), { ...usage(1, 10, 10), requestId: 'another-request' }]);
  audit.addTurn([usage(1, 40, 20)]);
  const { total, groups } = audit.report();
  assert.equal(total.ratio, 80 / 350);
  assert.deepEqual(groups.map(g => [g.prefix, g.requests, g.zeroHits]), [
    ['stable', 1, 1], ['changed', 1, 0], ['unpaired', 2, 0],
  ]);
});

test('separates absent and impossible usage from zero hits, without counting unknown input against the ratio', () => {
  const audit = observedCacheUsage();
  const turn = audit.addTurn([projection(1), usage(1, 1000), usage(1, 5, 6), usage(1, 100, 60), usage(1, 20, 0)]);
  assert.equal(turn.input, 1125);
  assert.equal(turn.reportedInput, 120);
  assert.equal(turn.ratio, 0.5);
  assert.equal(turn.zeroHits, 1);
  assert.equal(turn.invalidUsage, 1);
  assert.equal(turn.missingCacheUsage, 1);
  assert.equal(audit.addTurn([usage(1, 500)]).ratio, null);
});

test('first requests, actual prefix breaks and session routing are distinct, without retaining private fields', () => {
  const audit = observedCacheUsage();
  audit.addTurn([projection(1, { prefixComparisonAvailable: false }), usage(1, 10, 0),
    projection(2, { frozenPrefixBreak: true }), usage(2, 12, 4),
    projection(3, { transport: 'continuation', cacheRouting: { mode: 'session', keyDigest: 'private' } }),
    usage(3, 100, 90)]);
  const report = audit.report();
  assert.deepEqual(report.groups.map(g => [g.route, g.transport, g.prefix]), [
    ['provider_default', 'full', 'unavailable'], ['provider_default', 'full', 'changed'],
    ['session', 'continuation', 'stable'],
  ]);
  assert.ok(!JSON.stringify(report).includes('private'));
});
