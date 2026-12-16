import assert from 'node:assert/strict';
import test from 'node:test';
import { createProductAgentTurnRequest } from '@cardbush/bush-product-agent';
import { CacheChainTracker, InMemoryRuntimeHost, SessionStore, ToolRegistry } from '../dist/index.js';
import { toResponsesCreateParams } from '@cardbush/bush-provider-openai';
import { responsesInputFingerprint } from '../../bush-provider-openai/dist/responsesInputFingerprint.js';

const retired = ['get_goal', 'create_goal', 'update_goal'];
const sessionId = 'ordinary';
const now = '2026-12-16T00:00:00Z';

function fixture(t) {
  const registry = new ToolRegistry(), calls = [], sessions = new SessionStore();
  const host = new InMemoryRuntimeHost({ toolRegistry: registry, sessionStore: sessions, provider: {
    async countInputTokens() { return { inputTokens: 500, source: 'provider' }; },
    async *stream(r) {
      calls.push(structuredClone(r));
      const event = (sequence, kind, fields) => ({ protocol: 'bush.model_event.v1', requestId: r.requestId,
        createdAt: now, sequence, kind, ...fields });
      yield event(0, 'text_delta', { delta: 'Done.' });
      yield event(1, 'response_completed', { finishReason: 'stop' });
    },
  } });
  t.after(() => host.sendCommand({ kind: 'runtime.shutdown', payload: {} }));
  let turnCount = 0;
  function turn(userText, userMessageName) {
    const turnId = 'turn-' + ++turnCount;
    return createProductAgentTurnRequest({ requestId: 'request-' + turnId, sessionId, turnId,
      messageId: 'input-' + turnId, createdAt: now, uiLanguage: 'en', model: 'fixture',
      desktopConversation: true, permissionMode: 'all_free', planEnabled: true,
      tools: registry.definitions(), maxContextTokens: 100000, maxOutputTokens: 1000,
      userText, userMessageName });
  }
  return { calls, host, sessions, turn };
}

function assertStablePrefixes(calls) {
  for (const toolSearchMode of ['native', 'function']) {
    const tracker = new CacheChainTracker();
    for (const request of calls) {
      assert.deepEqual(request.tools, calls[0].tools);
      assert.equal(tracker.observe(request).frozenPrefixBreak, false);
      const wire = toResponsesCreateParams(request, { toolSearchMode, compatibilityMode: toolSearchMode === 'function', disableProviderState: true });
      const observed = tracker.observeProviderInput(responsesInputFingerprint(wire, wire, request.providerBinding));
      assert.equal(observed.frozenPrefixBreak, false);
      assert.deepEqual(observed.changedParameters, []);
    }
  }
}

test('old bound tools are filtered on every request without rewriting the saved contract or the next prefix', async t => {
  const { host, sessions, calls, turn } = fixture(t);
  const request = turn('/goal ordinary text');
  sessions.ensureSession(sessionId);
  const { id, version } = request.metadata.systemPolicy;
  const saved = sessions.bindModelContract(sessionId, {
    policyId: id, version, system: request.prefixMessages[0],
    tools: [...request.tools, ...retired.map(name => ({ name, description: 'legacy', inputSchema: { type: 'object', properties: {} } }))],
  });
  await host.runSessionTurn(request);
  await host.runSessionTurn(turn('Second message'));
  assert.equal(calls.length, 2);
  assert.ok(calls[0].messages.some(m => m.role === 'user' && m.content === '/goal ordinary text'));
  assert.ok(calls[0].tools.some(tool => tool.name === 'update_task_plan'));
  assert.ok(!calls[0].tools.some(tool => retired.includes(tool.name)));
  assert.deepEqual(sessions.modelContract(sessionId), saved);
  assertStablePrefixes(calls);
});

test('stale self-checks never call the provider and stale flags do not suppress independent event work', async t => {
  const { host, calls, turn } = fixture(t);
  const stale = turn('Continue', 'goal_continuation');
  const event = turn('Handle the event', 'automation_prompt');
  const metadata = { goalManagement: true, goalContinuation: { goalId: 'old', afterTurnId: 'previous' } };
  Object.assign(stale.metadata, metadata);
  Object.assign(event.metadata, metadata, { automationRunId: 'independent' });
  await assert.rejects(host.runSessionTurn(stale), { code: 'goal_retired' });
  assert.equal(calls.length, 0);
  await host.runSessionTurn(event);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].messages.some(m => m.name === 'automation_prompt' && m.content === 'Handle the event'));
});

test('repeated retired wakeups cannot replace the last real execution or occupy turn admission', async t => {
  const { host, sessions, calls, turn } = fixture(t);
  const first = turn('Ordinary message');
  await host.runSessionTurn(first);
  const current = async () => (await host.readEnvironment(sessionId)).sections.agents.self;
  const before = await current();
  assert.equal(before.executionId, first.turnId);
  assert.equal(before.status, 'completed');

  const stale = turn('Continue', 'goal_continuation');
  const attempts = [stale, structuredClone(stale), turn('Continue again', 'goal_continuation')];
  const results = await Promise.allSettled(attempts.map(request => host.runSessionTurn(request)));
  assert.deepEqual(await current(), before);
  for (const result of results) {
    assert.equal(result.status, 'rejected');
    assert.equal(result.reason.code, 'goal_retired');
  }
  assert.equal(calls.length, 1);
  assert.equal(sessions.snapshot(sessionId).turns.length, 1);
  for (const request of attempts) assert.deepEqual(host.events(sessionId, request.turnId), []);

  const followup = turn('Continue the real work');
  await host.runSessionTurn(followup);
  assert.equal((await current()).executionId, followup.turnId);
  assert.equal(calls.length, 2);
  assertStablePrefixes(calls);
});
