import assert from 'node:assert/strict';
import test from 'node:test';
import { modelRequestSchema } from '@cardbush/bush-protocol';
import { InMemoryRuntimeHost, SessionStore, ToolRegistry } from '../dist/index.js';
import { inputTokenBasis, hostedCachedRepeatTokens, reusableInputTokenFloor, calibrateInputTokens, runtimeInputTokenProjection } from '../dist/inputTokenBasis.js';
import { estimateContextPressure, requiresContextCompactionBeforeRound } from '../dist/contextCompaction.js';

test('token calibration follows the measured prefix rather than the last turn number', () => {
  const original = modelRequestSchema.parse({ protocol: 'bush.model_request.v1', requestId: 'r', sessionId: 's', turnId: 'one',
    model: 'fixture', tools: [], messages: [{ role: 'system', content: 'Stable' }, { role: 'user', content: 'Large original input' }] });
  const usage = { lastRequestInputTokens: 100000, lastRequestInputBasis: inputTokenBasis(original) };
  assert.equal(reusableInputTokenFloor(usage, { ...original, turnId: 'two', requestId: 'next',
    messages: [...original.messages, { role: 'user', content: 'Appended input' }] }), 100000);
  for (const change of [
    { messages: [original.messages[0], { role: 'user', content: 'Edited input' }] },
    { messages: [original.messages[0]] },
    { model: 'another-model' },
    { providerBinding: { bindingId: 'other', revision: 'new' } },
    { reasoningEffort: 'high' },
    { tools: [{ name: 'read', description: 'Read facts', inputSchema: { type: 'object' } }] },
  ]) assert.equal(reusableInputTokenFloor(usage, { ...original, ...change }), undefined);
  assert.equal(reusableInputTokenFloor({ lastRequestInputTokens: 100000 }, original), undefined,
    'legacy usage with no source basis cannot calibrate a possibly rebuilt context');
});

const request = (content = 'a'.repeat(400000)) => modelRequestSchema.parse({
  protocol: 'bush.model_request.v1', requestId: 'r', sessionId: 's', turnId: 't', model: 'fixture',
  tools: [], maxOutputTokens: 10000, metadata: { contextWindowTokens: 140000 },
  messages: [{ role: 'system', content: 'Stable' }, { role: 'user', content }],
});
const append = (r, content) => ({ ...r, messages: [...r.messages, { role: 'user', content }] });
const measured = (r, tokens, projection = runtimeInputTokenProjection(r)) => ({ lastRequestInputTokens: tokens,
  lastRequestInputBasis: { ...inputTokenBasis(r), projection } });

test('hosted passes keep raw usage, and discount only repeated cached prefixes on the same continuation', () => {
  const r = request('stable');
  const sent = { ...runtimeInputTokenProjection(r), format: 'openai.responses.input.v1', transport: 'continuation' };
  for (const [count, before, estimate, total, cached, expected] of [
    [2, 148332, 151030, 458079, 453376, 161415],
    [1, 154921, 158750, 323549, 317568, 168628],
  ]) {
    const preflight = { measurement: 'fallback_estimate', inputProjection: sent,
      calibration: { prefixInputTokens: before, inputTokens: estimate } };
    const raw = { inputTokens: total, cachedInputTokens: cached };
    const usage = measured(r, total, sent);
    usage.lastRequestInputBasis.hostedCachedRepeatTokens = hostedCachedRepeatTokens(count, raw, preflight, sent);
    assert.equal(reusableInputTokenFloor(structuredClone(usage), r, sent), expected);
    assert.equal(usage.lastRequestInputTokens, total);
    assert.equal(reusableInputTokenFloor(usage, r, { ...sent, inputDigests: ['changed'] }), undefined);
    for (const [passes, data, plan, wire] of [
      [0], [count + 1], [count, { ...raw, cachedInputTokens: before }],
      [count, { ...raw, inputTokens: total * 2 }], [count, { inputTokens: estimate, cachedInputTokens: before }],
      [count, raw, { ...preflight, measurement: 'provider' }], [count, raw, { ...preflight, calibration: undefined }],
      [count, raw, preflight, { ...sent, transport: 'full' }],
      [count, raw, preflight, { ...sent, format: 'other' }],
      [count, raw, preflight, { ...sent, parameterDigests: { changed: 'yes' } }],
      [count, raw, preflight, { ...sent, inputDigests: sent.inputDigests.map(() => 'changed') }],
    ]) assert.equal(hostedCachedRepeatTokens(passes, data ?? raw, plan ?? preflight, wire ?? sent), undefined);
  }
});

test('hosted continuation keeps full billing while the next request uses the corrected prefix once', async t => {
  const sessionStore = new SessionStore(), toolRegistry = new ToolRegistry();
  toolRegistry.register({ definition: { name: 'fixture_probe', description: 'Check status.', inputSchema: { type: 'object' } },
    manifest: { effect_kind: 'observation', operation: 'fixture', risk: 'low', owner: 'fixture', dispatch_scope: 'turn', mutating: false },
    decodeInput: x => x, execute: () => ({ status: 'ok' }) });
  let calls = 0;
  const project = input => {
    const projection = runtimeInputTokenProjection(input);
    projection.format = 'openai.responses.input.v1';
    projection.transport = calls ? 'continuation' : 'full';
    projection.tokenEstimate.tokens = 150000 + input.messages.length * 100;
    return projection;
  };
  const host = new InMemoryRuntimeHost({ sessionStore, toolRegistry, registerDefaultWorkspaceTools: false, provider: {
    estimateInputTokens(input, options) {
      const p = project(input);
      options.onInputProjection(p);
      return p.tokenEstimate.tokens;
    },
    async *stream(input, options) {
      options.onInputProjection(project(input));
      assert.ok(!input.messages.some(m => m.name === 'context_pressure'));
      const n = ++calls;
      let sequence = 0;
      const emit = (kind, data) => ({ protocol: 'bush.model_event.v1', requestId: input.requestId, kind,
        sequence: sequence++, createdAt: '2026-12-19T07:00:00Z', ...data });
      if (n === 2) for (const status of ['running', 'completed', 'completed'])
        yield emit('hosted_tool', { name: 'web_search', index: 0, status });
      if (n < 3) yield emit('tool_call_delta', { index: 0, toolCallId: 'probe-' + n, nameDelta: 'fixture_probe', argumentsDelta: '{}' });
      else yield emit('text_delta', { delta: 'Done.' });
      yield emit('usage', { inputTokens: n === 2 ? 305000 : 150000, cachedInputTokens: n === 2 ? 300000 : 0 });
      yield emit('response_completed', { finishReason: n === 3 ? 'stop' : 'tool_calls' });
    },
  } });
  t.after(() => host.sendCommand({ kind: 'runtime.shutdown', payload: {} }));
  const terminal = await host.runSessionTurn({ protocol: 'bush.session_turn_request.v1', requestId: 'hosted', sessionId: 's',
    turnId: 't', model: 'fixture', maxOutputTokens: 128000, metadata: { contextWindowTokens: 530000 },
    prefixMessages: [], inputMessages: [{ messageId: 'user', message: { role: 'user', content: 'Check.' } }],
    tools: toolRegistry.definitions(), permissionMode: 'all_free' });
  assert.equal(terminal.payload.status, 'completed', JSON.stringify(terminal.payload));
  const events = host.events('s', 't');
  const usage = events.filter(e => e.kind === 'model_request_usage').map(e => e.payload);
  assert.equal(calls, 3);
  assert.equal(usage[1].hostedCachedRepeatTokens, 150000);
  assert.equal(usage[1].conversationInputTokens, 155000);
  assert.equal(usage[2].inputCalibration.prefixInputTokens, 155000);
  assert.equal(usage[2].conversationInputTokens, 150000);
  assert.equal(sessionStore.snapshot('s').turns[0].usage.inputTokens, 605000);
  assert.ok(events.filter(e => e.kind === 'cache_chain_observed' || e.kind === 'provider_input_observed')
    .every(e => !e.payload.frozenPrefixBreak));
});

test('tool image bytes affect prefix identity but are counted as images, not Base64 text', () => {
  const withImage = url => ({ ...request('inspect'), messages: [
    { role: 'assistant', content: '', toolCalls: [{ id: 'image', name: 'capture', argumentsText: '{}' }] },
    { role: 'tool', toolCallId: 'image', content: 'captured', images: [{ url, detail: 'high' }] },
  ] });
  const small = withImage('https://example.test/screen.png');
  const large = withImage(`data:image/png;base64,${'a'.repeat(100000)}`);
  const before = runtimeInputTokenProjection(small);
  const after = runtimeInputTokenProjection(large);
  assert.equal(before.tokenEstimate.tokens, after.tokenEstimate.tokens);
  assert.notDeepEqual(before.inputDigests, after.inputDigests);
  const noImage = { ...small, messages: small.messages.map(({ images, ...message }) => message) };
  assert.ok(before.tokenEstimate.tokens >= runtimeInputTokenProjection(noImage).tokenEstimate.tokens + 1024);
  assert.equal(reusableInputTokenFloor(measured(small, 10000), large), undefined);
});

test('measured prefix replaces an overestimate without discounting the unknown suffix or rewriting input', () => {
  const original = request();
  const usage = measured(original, 50000);
  const next = append(original, 'new'.repeat(45000));
  const unchanged = structuredClone(next);
  const projection = runtimeInputTokenProjection(next);
  const calibration = calibrateInputTokens(usage, next, projection);
  assert.equal(calibration.prefixInputTokens, 50000);
  assert.equal(calibration.suffixScale, 1, 'low-density old text cannot discount newly appended content');
  assert.ok(calibration.inputTokens > 50000 + calibration.suffixEstimateTokens, 'unknown suffix retains headroom');
  const pressure = estimateContextPressure(next, next.messages, undefined, {
    projectedInputTokens: projection.tokenEstimate.tokens, calibration });
  assert.equal(requiresContextCompactionBeforeRound(estimateContextPressure(next, next.messages)), true);
  assert.equal(requiresContextCompactionBeforeRound(pressure), false, 'raw-prefix overcount must not cause premature compaction');
  assert.deepEqual(next, unchanged);
  const exact = estimateContextPressure(next, next.messages, 125000, { calibration });
  assert.equal(exact.estimatedPromptTokens, 125000);
  assert.equal(exact.calibration, undefined, 'server count takes precedence over local calibration');
  assert.equal(requiresContextCompactionBeforeRound(exact), true);
});

test('density correction applies only to the suffix and follows the latest measured basis', () => {
  const first = request('a'.repeat(80000));
  const second = append(first, 'b'.repeat(800000));
  const highDensity = calibrateInputTokens(measured(first, 60000), second, runtimeInputTokenProjection(second));
  assert.ok(highDensity.suffixScale > 2.5);
  const third = append(second, 'c'.repeat(4000));
  const current = calibrateInputTokens(measured(second, 110000), third, runtimeInputTokenProjection(third));
  assert.equal(current.prefixInputTokens, 110000);
  assert.equal(current.suffixScale, 1, 'an earlier high ratio must not ratchet all future input upward');
  assert.ok(current.inputTokens < 112000);
});

test('edits, compaction, model capabilities and actual wire rewrites invalidate the measured basis', () => {
  const original = request('original context');
  const usage = measured(original, 20);
  for (const change of [
    { messages: [original.messages[0]] },
    { messages: [original.messages[0], { role: 'user', content: 'rewritten summary' }] },
    { requestCapabilities: { vision: true, interactiveRequests: false } },
    { reasoningEffort: 'high' },
    { providerBinding: { bindingId: 'new', revision: 'new' } },
  ]) {
    const changed = { ...original, ...change };
    assert.equal(calibrateInputTokens(usage, changed, runtimeInputTokenProjection(changed)), undefined);
  }
  const next = append(original, 'new message');
  const wire = runtimeInputTokenProjection(next);
  for (const change of [
    { inputDigests: ['rewritten-tool-schema', ...wire.inputDigests.slice(1)] },
    { parameterDigests: { ...wire.parameterDigests, tools: 'fallback-to-function-tools' } },
    { format: 'another-protocol' },
    { tokenEstimate: { ...wire.tokenEstimate, method: 'new-estimator-version' } },
  ]) assert.equal(calibrateInputTokens(usage, next, { ...wire, ...change }), undefined);
});

test('output-only changes reuse input counts while complete wire diagnostics still retain the parameter change', () => {
  const original = request('Measured input');
  const usage = measured(original, 20);
  const maintenance = { ...original, maxOutputTokens: 2000 };
  const projection = runtimeInputTokenProjection(maintenance);
  assert.equal(calibrateInputTokens(usage, maintenance, projection).inputTokens, 20);
  assert.notDeepEqual(usage.lastRequestInputBasis.projection.parameterDigests, projection.parameterDigests,
    'generation parameters remain observable even when the counted input is identical');
  const legacy = structuredClone(usage);
  delete legacy.lastRequestInputBasis.inputShapeDigest;
  delete legacy.lastRequestInputBasis.projection.tokenEstimate.inputParametersDigest;
  assert.equal(calibrateInputTokens(legacy, maintenance, projection), undefined,
    'old persisted count bases cannot silently acquire new capabilities');
});

test('serialized usage can calibrate a continued full context but never a transport delta alone', () => {
  const original = request('original input');
  const usage = JSON.parse(JSON.stringify(measured(original, 10)));
  const next = append(original, 'next input');
  const projection = runtimeInputTokenProjection(next);
  assert.deepEqual(calibrateInputTokens(usage, next, { ...projection, transport: 'continuation' }),
    calibrateInputTokens(usage, next, projection));
  assert.equal(calibrateInputTokens(usage, next, { ...projection, inputDigests: projection.inputDigests.slice(2) }), undefined);
  assert.equal(calibrateInputTokens(usage, original, usage.lastRequestInputBasis.projection).inputTokens, 10);
});

test('missing usage, legacy estimates and estimator drift never acquire measured-prefix status', () => {
  const original = request('original input');
  const usage = measured(original, 10);
  const projection = runtimeInputTokenProjection(original);
  assert.equal(calibrateInputTokens({ lastRequestInputBasis: usage.lastRequestInputBasis }, original, projection), undefined);
  assert.equal(calibrateInputTokens({ lastRequestInputTokens: 10, lastRequestInputBasis: inputTokenBasis(original) }, original, projection), undefined);
  assert.equal(calibrateInputTokens(usage, original, { ...projection,
    tokenEstimate: { ...projection.tokenEstimate, tokens: projection.tokenEstimate.tokens + 100 } }), undefined);
  const changedMetadata = { ...original, metadata: { ...original.metadata, tracingId: 'new-turn' } };
  assert.equal(calibrateInputTokens(usage, changedMetadata, runtimeInputTokenProjection(changedMetadata)).inputTokens, 10,
    'Runtime-only tracing data must not change a canonical fallback context');
});
