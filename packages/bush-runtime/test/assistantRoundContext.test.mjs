import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PERSONAL_ASSISTANT_SESSION, runtimeSessionTurnRequestSchema } from '@cardbush/bush-protocol';
import { AssistantModelHistory } from '../dist/assistantModelHistory.js';
import { deferredAssistantImages } from '../dist/assistantImageInputs.js';
import { assistantRoundRequest } from '../dist/assistantRoundContext.js';
import { RuntimeEnvironment } from '../dist/runtimeEnvironment.js';
import { registerContextCompactionTool, estimateContextPressure, fitsCompactedContext } from '../dist/contextCompaction.js';
import { ToolRegistry } from '../dist/toolRegistry.js';

const internal = (name, content) => ({ role: 'user', name, content, visibility: 'internal' });
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'cardbush-assistant-round-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const history = new AssistantModelHistory(join(dir, 'history.jsonl'));
  const message = { role: 'user', content: 'main interaction' };
  history.append([message], ['input']);
  const controller = new AbortController();
  const tools = [{ name: 'fixture', description: 'test', inputSchema: { type: 'object' } }];
  const parent = runtimeSessionTurnRequestSchema.parse({ protocol: 'bush.session_turn_request.v1',
    requestId: 'request', model: 'fixture', sessionId: 'assistant', turnId: 'turn', tools, inputMessages: [{ messageId: 'input', message }] });
  const round = { history, parent,
    modelTools: tools, roundTools: tools, roundFacts: [], signal: controller.signal,
    sourceRefs: () => new Set(['one', 'two']), changedPreferences: () => [] };
  return { controller, round, history, reopen: () => new AssistantModelHistory(join(dir, 'history.jsonl')) };
}

for (const refine of [false, true]) test(`foreground Assistant admits an intact long summary by projected occupancy (refine=${refine})`, async t => {
  const { round, history, reopen } = await fixture(t);
  const registry = new ToolRegistry();
  registerContextCompactionTool(registry, () => assert.fail('only checkpoint maintenance can run'));
  round.parent = { ...round.parent, maxOutputTokens: 8000, metadata: { contextWindowTokens: 24000 } };
  history.append([{ role: 'assistant', content: 'original '.repeat(5200), toolCalls: [] },
    { role: 'user', content: 'Do not publish.' }, internal('live', 'latest context')]);
  const long = 'heading '.repeat(470) + 'KEEP_MIDDLE' + 'details '.repeat(470) + 'end';
  let calls = 0;
  const request = await assistantRoundRequest({ tasks: () => [], checkpoint: () => registry.definitions()[0],
    provider: { async *stream(input) {
      assert.equal(history.read().through, 0, 'no rejected candidate was applied');
      assert.doesNotMatch(JSON.stringify(input.messages), /6000 characters|4000 characters/);
      const summary = ++calls === 1 && refine ? 'oversized '.repeat(4000) : long;
      const base = { protocol: 'bush.model_event.v1', requestId: input.requestId, createdAt: new Date().toISOString() };
      yield { ...base, sequence: 0, kind: 'tool_call_delta', index: 0, toolCallId: 'checkpoint-' + calls,
        nameDelta: 'checkpoint_context', argumentsDelta: JSON.stringify({ updates: [{ source: 0, summary }] }) };
      yield { ...base, sequence: 1, kind: 'response_completed', finishReason: 'tool_calls' };
    } } }, round);
  assert.equal(calls, refine ? 2 : 1);
  assert.equal(reopen().read().summary, long);
  assert.ok(request.messages.some(m => m.name === 'conversation_memory' && m.content.includes(long)));
  assert.ok(request.messages.some(m => m.content === 'Do not publish.'));
  assert.ok(fitsCompactedContext(estimateContextPressure(request, request.messages)));
});

test('an oversized protected foreground input cannot be checkpointed or sent after an impossible preflight', async t => {
  const { round, history, reopen } = await fixture(t);
  round.parent = { ...round.parent, maxOutputTokens: 8000, metadata: { contextWindowTokens: 24000 } };
  history.append([{ role: 'assistant', content: 'Old exchange.', toolCalls: [] },
    { role: 'user', content: 'Keep this input. ' + 'x'.repeat(40000) }, internal('live', 'latest')]);
  const before = history.read();
  await assert.rejects(assistantRoundRequest({ tasks: () => [], checkpoint: () => assert.fail('unnecessary checkpoint'),
    provider: { stream: () => assert.fail('unnecessary generation') } }, round),
  { code: 'context_compaction_result_limit_exceeded' });
  assert.deepEqual(reopen().read(), before);
});

test('only active journal-owned attachment receipts can be observed, once, across checkpoints and restart', async t => {
  const { history, reopen } = await fixture(t);
  const entries = ['first', 'second'].map(id => ({ id, attachments: [{ type: 'image', path: id + '.png' }] }));
  const records = entries.flatMap(entry => [internal('turn_runtime_context', 'fixture'),
    { role: 'user', content: 'same text', images: [{ url: entry.attachments[0].path }] }]);
  history.append(records, ['first', 'second'], [], ['second']);
  history.checkpoint(3, 'Earlier input');
  const restored = reopen();
  const changed = { ...entries[1], attachments: entries[0].attachments };
  assert.deepEqual(deferredAssistantImages(restored, [changed]), []);
  const pending = deferredAssistantImages(restored, entries);
  assert.deepEqual(pending.map(item => item.entryId), ['second']);
  assert.deepEqual(pending[0].message.images, [{ url: 'second.png' }]);
  restored.appendImageObservations(pending);
  const replayed = reopen();
  assert.deepEqual(deferredAssistantImages(replayed, entries), []);
  assert.deepEqual(replayed.replyInputs(), ['second']);
  assert.deepEqual(replayed.read().messages.flatMap(item => item.images ?? []), [{ url: 'second.png' }]);
  replayed.checkpoint(6, 'Both inputs and image');
  assert.equal(reopen().inputImages('second'), undefined);
});

test('report retries respect vision settings without mutating the saved image or mixing foreground messages', async t => {
  const { round, history } = await fixture(t);
  const report = { id: 'report', brief: internal('delegated_user_request', 'brief') };
  const images = [{ url: 'image.png' }];
  history.append([{ ...internal('background_task_result', 'result'), images }], ['task'], [], ['task'], report.id);
  for (const vision of [false, true, false]) {
    const request = await assistantRoundRequest({}, { ...round, report,
      parent: { ...round.parent, requestCapabilities: { vision } } });
    assert.deepEqual(request.messages.flatMap(item => item.images ?? []), vision ? images : []);
  }
  assert.deepEqual(history.reportMessages(report.id)[0].images, images);
  assert.equal(history.read().messages.length, 1);
});

test('each report sees its own receipts on retry, preserving the foreground history and request prefix', async t => {
  const { round, history } = await fixture(t);
  const first = await assistantRoundRequest({}, round);
  for (const id of ['A', 'B']) history.append([internal('delegated_user_request', 'persisted brief'),
    internal('background_task_result', 'result ' + id)], [id], [], [id], id);
  const deps = { memory: { changes: () => assert.fail('reports must not read live preferences') },
    environment: { modelObservation: () => assert.fail('reports must not append environment snapshots') } };
  const last = internal('closeout', 'fact');
  for (const id of ['B', 'A', 'B']) {
    const brief = internal('delegated_user_request', 'request ' + id);
    const report = await assistantRoundRequest(deps, { ...round, report: { id, brief }, roundTools: [], roundFacts: [last] });
    assert.deepEqual(report.messages, [first.messages[0], brief, internal('background_task_result', 'result ' + id), last]);
    assert.deepEqual(report.tools, []);
  }
  history.append([{ role: 'user', content: 'next interaction' }], ['second']);
  const next = await assistantRoundRequest({}, round);
  assert.deepEqual(next.messages, [...first.messages, { role: 'user', content: 'next interaction' }]);
  assert.notEqual(first.requestId, next.requestId);
  assert.deepEqual(next.tools, round.modelTools);
});

test('a bridge that returns after cancellation cannot cause another read or a model request', async t => {
  const { controller, round, history } = await fixture(t);
  const refs = [];
  const previous = history.read().messages;
  await assert.rejects(assistantRoundRequest({ botContext: async ref => {
    refs.push(ref);
    controller.abort();
    return { available: false, targets: [] };
  } }, round), { name: 'AbortError' });
  assert.deepEqual(refs, ['one']);
  assert.deepEqual(history.read().messages, previous);
});

test('each retry reads fresh bridge facts without appending transient routing data to history', async t => {
  const { round, history } = await fixture(t);
  const before = history.read().messages;
  const refs = [];
  for (const available of [true, false]) {
    const request = await assistantRoundRequest({ botContext: async ref => {
      refs.push(ref);
      return { available, targets: [] };
    } }, round);
    assert.deepEqual(request.messages.slice(1, -2), before);
    assert.deepEqual(request.messages.slice(-2).map(message => {
      const value = JSON.parse(message.content.split('\n').at(-1));
      return [value.messageSource.sourceRef, value.available];
    }), [['one', available], ['two', available]]);
  }
  assert.deepEqual(refs, ['one', 'two', 'one', 'two']);
  assert.deepEqual(history.read().messages, before);
});

test('bridge retries recheck the exact source and live connection even when the visible delta is empty', async t => {
  const { round, history, reopen } = await fixture(t);
  const ref = 'webhook:current', other = 'webhook:other';
  const parent = { ...round.parent, sessionId: PERSONAL_ASSISTANT_SESSION,
    metadata: { botSourceRef: ref, botSourceRefs: [ref], assistantUserRequest: true, userQuestionDelivery: 'final_reply' } };
  const online = { sourceRef: ref, context: { available: true, source: { sourceRef: ref, connectionId: 'A', available: true },
    connections: [{ connectionId: 'A', status: 'connected' }] } };
  let bots = [online], reads = 0;
  const environment = new RuntimeEnvironment();
  t.after(() => environment.close());
  environment.register('services', () => { reads++; if (!bots) throw Error('offline'); return { bots }; });
  const run = (refs = [ref], changes = {}) => assistantRoundRequest({ environment }, {
    ...round, parent, sourceRefs: () => new Set(refs), ...changes,
  });
  const first = await run();
  assert.equal(first.requestCapabilities.webSearch, true);
  const again = await run();
  assert.equal(again.requestCapabilities.webSearch, true);
  assert.deepEqual(again.messages, first.messages);
  assert.equal(reads, 2, 'one observation per request');
  for (const refs of [[ref, undefined], [ref, other], [other], []]) {
    assert.notEqual((await run(refs)).requestCapabilities.webSearch, true);
  }
  for (const unavailable of [[online, online], [{ ...online, sourceRef: other }],
    [{ ...online, context: { ...online.context, connections: [{ connectionId: 'A', status: 'offline' }] } }], undefined]) {
    bots = unavailable;
    assert.notEqual((await run()).requestCapabilities.webSearch, true);
  }
  bots = [online];
  const closeout = { roundTools: [], roundFacts: [internal('assistant_round_limit', 'done')] };
  const closing = await run([ref], closeout);
  assert.equal(closing.metadata.replayWebSearch, true);
  assert.notEqual(closing.requestCapabilities.webSearch, true);
  // A resumed request can carry a previous read-only projection. Only the
  // current observation can authorize replay, including after journal restart.
  bots = [];
  const resumed = await run([ref], { ...closeout, history: reopen(), parent: { ...parent, metadata: closing.metadata } });
  assert.notEqual(resumed.metadata.replayWebSearch, true);
  assert.notEqual(resumed.requestCapabilities.webSearch, true);
  assert.equal(closing.metadata.replayWebSearch, true);
  assert.ok(history.read().messages.some(message => message.name === 'runtime_environment'));
});
