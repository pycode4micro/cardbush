import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runtimeSessionTurnRequestSchema } from '@cardbush/bush-protocol';
import { AssistantModelHistory } from '../dist/assistantModelHistory.js';
import { assistantRoundRequest } from '../dist/assistantRoundContext.js';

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
  return { controller, round, history };
}

test('each report sees its own receipts on retry, preserving the foreground history and request prefix', async t => {
  const { round, history } = await fixture(t);
  const first = await assistantRoundRequest({}, round);
  for (const id of ['A', 'B']) history.append([internal('delegated_user_request', 'persisted brief'),
    internal('background_task_result', 'result ' + id)], [id], [], [id], id);
  const deps = { memory: { changes: () => assert.fail('reports must not read live preferences') },
    environment: { message: () => assert.fail('reports must not append environment snapshots') } };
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
