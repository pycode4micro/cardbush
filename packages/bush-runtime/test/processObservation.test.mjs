import test from 'node:test';
import assert from 'node:assert/strict';
import { RuntimeEnvironment } from '../dist/runtimeEnvironment.js';
import { projectProcesses, restoreProcesses } from '../dist/processObservation.js';
import { modelRequestSchema } from '@cardbush/bush-protocol';
import { toResponsesCreateParams } from '../../bush-provider-openai/dist/responses.js';

const req = { sessionId: 'shared', turnId: 'turn', metadata: {} };
const fresh = () => ({
  terminals: Array.from({ length: 15 }, (_, i) => ({ terminalSessionId: 't' + i, state: 'open', pid: 42, cwd: '/same' })),
  background: Array.from({ length: 15 }, (_, i) => ({ id: 'b' + i, name: 'same', status: 'running' })),
});
const fact = m => JSON.parse(m.content);
function fixture() {
  const env = new RuntimeEnvironment();
  let state = fresh();
  env.register('processes', () => state);
  return { env, state, replace: value => { state = value; } };
}
const wire = messages => toResponsesCreateParams(modelRequestSchema.parse({
  ...req, protocol: 'bush.model_request.v1', model: 'fixture', requestId: 'round', messages,
})).input;

test('model sees exactly one baseline and the latest cumulative overlay, every provider prefix remains stable', async () => {
  const { env, state, replace } = fixture();
  const messages = [{ role: 'user', content: 'start' }];
  let prior = wire(messages), baseline, oldSize = 0, newSize = 0;
  for (let i = 0; i < 6; i++) {
    if (i === 1) state.background[0].status = 'completed';
    if (i === 2) state.terminals.splice(1, 1);
    if (i === 3) state.background.push({ id: 'new', name: 'same', status: 'failed' });
    if (i === 4) replace(fresh()); // latest delta is empty, superseding all previous changes
    if (i === 5) replace({ ...fresh(), background: [] });
    const snapshot = (await env.snapshot(req)).sections.processes;
    const before = structuredClone(messages);
    const msg = await env.message(req, messages);
    const obs = fact(msg);
    assert.deepEqual(messages, before);
    messages.push(msg);
    assert.equal(await env.message(req, messages), undefined);
    const next = wire(messages);
    assert.deepEqual(next.slice(0, prior.length), prior);
    assert.ok(next.length > prior.length);
    prior = next;
    if (i === 0 || i === 5) {
      assert.ok(obs.processBaseV1);
      baseline = obs.sections.processes;
      assert.deepEqual(baseline, snapshot);
    } else {
      assert.ok(!Object.hasOwn(obs.sections, 'processes'));
      assert.equal(obs.processDeltaV1.revision, i);
      assert.deepEqual(restoreProcesses(req, baseline, obs.processDeltaV1), snapshot);
      if (i === 4) assert.equal(obs.processDeltaV1.background, undefined);
    }
    oldSize += JSON.stringify(snapshot).length;
    newSize += JSON.stringify(obs.processDeltaV1 ?? baseline).length;
  }
  assert.ok(newSize < oldSize * 0.6);
});

test('projection accepts frozen inputs and has no hidden state between calls', async () => {
  const { env, state } = fixture();
  const first = fact(await env.message(req, []));
  state.terminals[0].state = 'closed';
  const freeze = x => {
    if (x && typeof x === 'object') { Object.freeze(x); Object.values(x).forEach(freeze); }
    return x;
  };
  const history = freeze([first]);
  const expected = projectProcesses(req, history, true, freeze(state), first.processObservation);
  assert.equal(expected.kind, 'delta');
  assert.equal(projectProcesses(req, history, true, fresh(), first.processObservation).kind, 'unchanged');
  assert.deepEqual(projectProcesses(req, history, true, state, first.processObservation), expected);
});

test('a cancelled sample never becomes the next base, forks and discarded history need independent full snapshots', async () => {
  const { env, state } = fixture();
  const first = await env.message(req, []);
  state.terminals[0].state = 'closed';
  const uncommitted = await env.message(req, [first]);
  state.background[3].status = 'completed';
  const latest = await env.message(req, [first]);
  const delta = fact(latest).processDeltaV1;
  assert.notEqual(delta.result, fact(uncommitted).processDeltaV1.result);
  assert.equal(delta.revision, 1);
  assert.deepEqual(restoreProcesses(req, fact(first).sections.processes, delta), state);
  const fork = await env.message({ ...req, sessionId: 'child' }, [first, latest]);
  assert.deepEqual(fact(fork).sections.processes, state);
  assert.equal(fact(fork).kind, 'snapshot');
  const restored = await env.message(req, [latest]);
  assert.deepEqual(fact(restored).sections.processes, state);
  const nextTurn = await env.message({ ...req, turnId: 'new' }, [first, latest]);
  assert.deepEqual(fact(nextTurn).sections.processes, state);
  const legacy = fact(first);
  delete legacy.processObservation;
  delete legacy.processBaseV1;
  const updated = await env.message(req, [{ ...first, content: JSON.stringify(legacy) }]);
  assert.deepEqual(fact(updated).sections.processes, state);
  assert.equal(fact(updated).processDeltaV1, undefined);
});

test('corrupt, duplicated, out-of-order or incomplete deltas restore the authoritative list', async () => {
  const { env, state } = fixture();
  const base = await env.message(req, []);
  state.background[1].status = 'stopped';
  const first = await env.message(req, [base]);
  state.background[2].status = 'completed';
  const second = await env.message(req, [base, first]);
  const broken = fact(second);
  broken.processDeltaV1.base = 'invalid';
  const forged = fact(second);
  forged.processDeltaV1.background.upsert[0].status = 'wrong';
  for (const history of [[second], [first, first], [second, first],
    [first, { ...second, content: JSON.stringify(broken) }], [first, { ...second, content: JSON.stringify(forged) }]]) {
    const repaired = await env.message(req, [base, ...history]);
    assert.deepEqual(fact(repaired).sections.processes, state);
    assert.equal(await env.message(req, [base, ...history, repaired]), undefined);
  }
});

test('reordering, ambiguous identities, unsupported sources and large deltas use full observations', async () => {
  for (const change of [
    x => x.terminals.reverse(),
    x => { x.background[1].id = x.background[0].id; },
    x => { delete x.background[1].id; },
    x => { x.background.length = 0; x.terminals.length = 0; },
    x => { x.extra = true; },
  ]) {
    const { env, state } = fixture();
    const base = await env.message(req, []);
    change(state);
    assert.deepEqual(fact(await env.message(req, [base])).sections.processes, state);
  }
  const { env, replace } = fixture();
  const base = await env.message(req, []);
  replace({ status: 'unavailable' });
  const missing = await env.message(req, [base]);
  assert.deepEqual(fact(missing).sections.processes, { status: 'unavailable' });
  replace(fresh());
  assert.deepEqual(fact(await env.message(req, [base, missing])).sections.processes, fresh());
});
