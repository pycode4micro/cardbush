import assert from "node:assert/strict";
import test from "node:test";
import { STOP_RUNTIME_TURN_COMMAND, modelEventSchema, runtimeEventSchema } from "@cardbush/bush-protocol";
import { InMemoryRuntimeHost, ToolRegistry, defaultRuntimeRetryDelayMs } from "../dist/index.js";
import { executeBufferedModelRound } from '../dist/bufferedModelRetry.js';

const definition = { name: "retry_fixture", description: "Count one tool execution", inputSchema: { type: "object" } };
const request = {
  protocol: "bush.model_request.v1", requestId: "retry-test", sessionId: "retry-test", turnId: "retry-test",
  model: "fixture", messages: [{ role: "user", content: "perform the fixture" }], tools: [definition],
};
const event = (sequence, kind, fields = {}) => ({
  protocol: "bush.model_event.v1", requestId: request.requestId, sequence,
  createdAt: "2026-09-05T00:00:00.000Z", kind, ...fields,
});
const failed = (fields = {}) => event(2, "response_failed", {
  code: "ECONNRESET", message: "Connection error. (ECONNRESET)", retryable: true,
  diagnostics: { errorName: "APIConnectionError", causeNames: ["TypeError", "Error"], causeCodes: ["ECONNRESET"] },
  ...fields,
});

test("retry protocol retains old finite caps and represents sustained retries explicitly", () => {
  for (const maxAttempts of [5, null]) {
    const value = {
      protocol: "bush.runtime_event.v1", eventId: "retry-event", sequence: 1,
      requestId: request.requestId, sessionId: request.sessionId, turnId: request.turnId,
      createdAt: "2026-09-05T00:00:00.000Z", kind: "provider_retry",
      payload: { attempt: 2, maxAttempts, nextRetryMs: 1000, code: "ECONNRESET", message: "connection", diagnostics: failed().diagnostics },
    };
    assert.deepEqual(runtimeEventSchema.parse(value), value);
  }
  assert.deepEqual(modelEventSchema.parse(failed({ retryAfterMs: 3000 })), failed({ retryAfterMs: 3000 }));
});

test("default backoff grows to 30s and honors a bounded server retry delay", () => {
  const delay = (nextAttempt, retryAfterMs) => defaultRuntimeRetryDelayMs({ nextAttempt, maxAttempts: null, code: "ECONNRESET", retryAfterMs });
  assert.deepEqual([2, 3, 4, 5, 6, 7, 8, 10000].map(attempt => delay(attempt)), [1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
  assert.equal(delay(2, 12000), 12000);
  assert.equal(delay(2, 99999999), 300000);
  for (const value of [undefined, -500, NaN, Infinity]) assert.equal(delay(2, value), 1000);
});

test('plan exhaustion terminates even with unlimited transient retries and a stale retryable hint', async t => {
  let calls = 0;
  const host = new InMemoryRuntimeHost({ maxAttempts: null, registerDefaultWorkspaceTools: false,
    wait: async () => { assert.fail('quota exhaustion must not schedule backoff'); },
    provider: { async *stream() { calls++; yield failed({ code: 'GoUsageLimitError', status: 429,
      message: 'Synthetic monthly allowance exhausted.', retryable: true, retryAfterMs: 300000 }); } },
  });
  t.after(() => host.sendCommand({ kind: 'runtime.shutdown', payload: {} }));
  const terminal = await host.runModelTurn({ ...request, tools: [] });
  assert.equal(terminal.payload.status, 'failed');
  assert.equal(calls, 1);
  assert.equal(host.events(request.sessionId, request.turnId).some(e => e.kind === 'provider_retry'), false);
});

test("retries past five attempts without replaying tools or changing the frozen request", async () => {
  let executions = 0;
  const registry = new ToolRegistry().register({
    definition, decodeInput: value => value,
    manifest: { effect_kind: "observation", operation: "fixture.count", risk: "low", owner: "fixture", dispatch_scope: "turn", mutating: false },
    execute() { executions += 1; return { result: "already executed" }; },
  });
  const requests = [], waits = [];
  const host = new InMemoryRuntimeHost({
    maxAttempts: null, toolRegistry: registry,
    wait: async delay => { waits.push(delay); },
    provider: {
      async *stream(input) {
        requests.push(structuredClone(input));
        yield event(0, "response_started");
        if (requests.length === 1) {
          yield event(1, "tool_call_delta", { index: 0, toolCallId: "call-once", nameDelta: definition.name, argumentsDelta: "{}" });
          yield event(2, "response_completed", { finishReason: "tool_calls" });
        } else if (requests.length <= 8) {
          yield event(1, "text_delta", { delta: "unfinished attempt" });
          yield failed();
        } else {
          yield event(1, "text_delta", { delta: "recovered" });
          yield event(2, "response_completed", { finishReason: "stop" });
        }
      },
    },
  });
  const terminal = await host.runModelTurn(request);
  assert.equal(terminal.payload.status, "completed");
  assert.equal(terminal.payload.details.rounds, 2);
  assert.equal(executions, 1);
  assert.equal(requests.length, 9);
  for (const retried of requests.slice(2)) assert.deepEqual(retried, requests[1]);
  assert.deepEqual(waits, [1000, 2000, 4000, 8000, 16000, 30000, 30000]);
  const events = host.events(request.sessionId, request.turnId);
  assert.equal(events.filter(item => item.kind === "tool_returned").length, 1);
  const toolEvent = events.find(item => item.kind === "tool_returned");
  assert.ok(events.filter(item => item.kind === "replay_reset").every(item => !item.payload.supersededEventIds.includes(toolEvent.eventId)));
  assert.ok(events.filter(item => item.kind === "cache_chain_observed").every(item => !item.payload.frozenPrefixBreak));
  const retries = events.filter(item => item.kind === "provider_retry");
  assert.equal(retries.length, 7);
  assert.equal(retries.at(-1).payload.attempt, 8);
  assert.equal(retries.at(-1).payload.maxAttempts, null);
  assert.deepEqual(retries[0].payload.diagnostics, failed().diagnostics);
  assert.equal(events.filter(item => item.kind === "turn_terminal").length, 1);
  assert.equal(events.filter(item => item.kind === "assistant_segment_completed").at(-1).payload.content, "recovered");
});

test('automatic turns bound transient failures per request and respect a stricter provider limit', { timeout: 10000 }, async () => {
  for (const [metadata, options, limit] of [
    [{ peerMessageWake: true }, { maxAttempts: null }, 5],
    [{ automationRunId: 'periodic' }, { maxAttempts: null, backgroundMaxAttempts: 2 }, 2],
    [{ friendsExecution: true }, { maxAttempts: 8, backgroundMaxAttempts: 3 }, 3],
    [{ peerMessageWake: true }, { maxAttempts: 1, backgroundMaxAttempts: 4 }, 1],
  ]) {
    const requests = [];
    const host = new InMemoryRuntimeHost({ ...options, registerDefaultWorkspaceTools: false, wait: async () => {},
      provider: { async *stream(input) {
        requests.push(structuredClone(input));
        if (requests.length > limit) { yield event(1, 'response_completed', { finishReason: 'stop' }); return; }
        yield failed({ code: 'provider_http_502', status: 502 });
      } } });
    try {
      const result = await host.runModelTurn({ ...request, metadata, tools: [] });
      assert.equal(result.payload.status, 'failed');
      assert.equal(requests.length, limit);
      const events = host.events(request.sessionId, request.turnId);
      const retries = events.filter(e => e.kind === 'provider_retry');
      assert.equal(retries.length, limit - 1);
      assert.ok(retries.every(e => e.payload.maxAttempts === limit));
      assert.equal(events.filter(e => e.kind === 'turn_terminal').length, 1);
      assert.equal(host.hasActiveWork(), false);
      for (const retry of requests.slice(1)) assert.deepEqual(retry, requests[0]);
    } finally { await host.sendCommand({ kind: 'runtime.shutdown', payload: {} }); }
  }
});

test('a recovered background request does not replay prior tools or spend the next request budget', async t => {
  let calls = 0, executions = 0;
  const registry = new ToolRegistry().register({
    definition, decodeInput: value => value,
    manifest: { effect_kind: 'observation', operation: 'fixture.count', risk: 'low', owner: 'fixture', dispatch_scope: 'turn', mutating: false },
    execute() { executions++; return { result: 'once' }; },
  });
  const host = new InMemoryRuntimeHost({ maxAttempts: null, backgroundMaxAttempts: 2,
    toolRegistry: registry, wait: async () => {}, provider: { async *stream() {
      calls++;
      if (calls === 1 || calls === 3) { yield failed(); return; }
      if (calls === 2) {
        yield event(1, 'tool_call_delta', { index: 0, toolCallId: 'background-once', nameDelta: definition.name, argumentsDelta: '{}' });
        yield event(2, 'response_completed', { finishReason: 'tool_calls' });
      } else {
        yield event(1, 'text_delta', { delta: 'recovered' });
        yield event(2, 'response_completed', { finishReason: 'stop' });
      }
    } } });
  t.after(() => host.sendCommand({ kind: 'runtime.shutdown', payload: {} }));
  const result = await host.runModelTurn({ ...request, metadata: { peerMessageWake: true } });
  assert.equal(result.payload.status, 'completed');
  assert.equal(calls, 4);
  assert.equal(executions, 1);
  const observations = host.events(request.sessionId, request.turnId).filter(e => e.kind === 'cache_chain_observed');
  assert.ok(observations.length > 0 && observations.every(e => !e.payload.frozenPrefixBreak));
});

test("Stop interrupts a long backoff immediately and prevents another request", { timeout: 3000 }, async (context) => {
  let calls = 0;
  const host = new InMemoryRuntimeHost({
    maxAttempts: null,
    provider: { async *stream() { calls += 1; yield failed({ retryAfterMs: 300000 }); } },
  });
  context.after(() => host.sendCommand({ kind: STOP_RUNTIME_TURN_COMMAND, payload: { sessionId: request.sessionId, turnId: request.turnId } }));
  const running = host.runModelTurn(request);
  // Wait for the fact under test. A fixed number of event-loop ticks can
  // expire before startup I/O settles when other test workers are running.
  for await (const item of host.openEventStream({ sessionId: request.sessionId, turnId: request.turnId, signal: context.signal })) {
    if (item.kind === "provider_retry") break;
  }
  assert.ok(host.events(request.sessionId, request.turnId).some(item => item.kind === "provider_retry"));
  const start = Date.now();
  await host.sendCommand({ kind: STOP_RUNTIME_TURN_COMMAND, payload: { sessionId: request.sessionId, turnId: request.turnId } });
  const terminal = await running;
  assert.equal(terminal.payload.status, "stopped");
  assert.equal(calls, 1);
  assert.ok(Date.now() - start < 1000);
});

test("non-retryable failures stop even with no attempt cap, retaining diagnostics", async () => {
  let calls = 0;
  const host = new InMemoryRuntimeHost({
    maxAttempts: null,
    provider: { async *stream() { calls += 1; yield failed({ code: "invalid_api_key", status: 401, retryable: false }); } },
  });
  const terminal = await host.runModelTurn(request);
  assert.equal(calls, 1);
  assert.equal(terminal.payload.status, "failed");
  assert.equal(terminal.payload.details.status, 401);
  assert.deepEqual(terminal.payload.details.diagnostics, failed().diagnostics);
  assert.equal(host.events(request.sessionId, request.turnId).filter(item => item.kind === "provider_retry").length, 0);
});

test('execution and buffered rounds enforce the same policy over incorrect adapter retry flags', async t => {
  for (const [code, status, retryable] of [
    ['ECONNRESET', 401, true], ['incomplete_tool_call', 401, true],
    ['server_error', 501, true], ['server_error', 505, true],
    ['insufficient_quota', 429, true], ['usage_limit_reached', 429, false],
    ['context_length_exceeded', 403, true],
  ]) await t.test(`${status}: ${code}`, async t => {
    const provider = { async *stream() { yield failed({ code, status, retryable }); } };
    const wait = async () => assert.fail('Permanent refusals must not enter backoff');
    const host = new InMemoryRuntimeHost({ provider, maxAttempts: 2, wait, registerDefaultWorkspaceTools: false });
    t.after(() => host.sendCommand({ kind: 'runtime.shutdown', payload: {} }));
    const terminal = await host.runModelTurn(request);
    const buffered = await executeBufferedModelRound(provider, request, { signal: new AbortController().signal, wait });
    assert.equal(terminal.payload.status, 'failed'); assert.equal(terminal.payload.details.attempts, 1);
    assert.equal(terminal.payload.reason, code); assert.equal(buffered.status, 'failed');
    assert.equal(buffered.error.code, code); assert.equal(buffered.error.retryable, false);
    assert.equal(host.events(request.sessionId, request.turnId).filter(item => item.kind === 'provider_retry').length, 0);
  });
});
