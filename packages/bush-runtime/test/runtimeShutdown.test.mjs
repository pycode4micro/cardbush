import assert from 'node:assert/strict';
import test from 'node:test';
import { InMemoryRuntimeHost, RuntimeShutdown, SubagentTaskStore } from '../dist/index.js';

test('concurrent shutdown has one owner and failed resources never block later releases', async () => {
  const shutdown = new RuntimeShutdown();
  const order = [], pending = Promise.withResolvers();
  const stop = () => shutdown.run({
    host: async () => { order.push('host'); await pending.promise; throw Error('close'); },
    automation: () => { order.push('automation'); throw Error('cleanup'); },
    connections: async () => { order.push('connections'); },
  }, () => assert.fail('partial shutdown cannot report success'));
  const first = stop();
  assert.equal(shutdown.started, true);
  assert.equal(first, stop());
  pending.resolve();
  await assert.rejects(first, error => {
    assert.ok(error instanceof AggregateError);
    assert.deepEqual(error.errors.map(e => [e.message, e.cause.message]), [['host', 'close'], ['automation', 'cleanup']]);
    return true;
  });
  assert.equal(first, stop());
  assert.deepEqual(order, ['host', 'automation', 'connections']);
});

test('retired hosts cannot start new turns, including through a direct host call', async () => {
  let calls = 0, disposals = 0;
  const host = new InMemoryRuntimeHost({
    provider: { async *stream() { calls++; throw Error('must not dispatch'); } },
    extensions: [{ enabled: true, create: () => ({ id: 'fixture', features: [], commands: {}, dispose() { disposals++; } }) }],
  });
  const stop = () => host.sendCommand({ kind: 'runtime.shutdown', payload: {} });
  const first = stop();
  await assert.rejects(host.runModelTurn({ protocol: 'bush.model_request.v1', requestId: 'r', sessionId: 's',
    turnId: 't', model: 'test', tools: [], messages: [], metadata: {} }), /shutting down/);
  const results = await Promise.all([first, stop(), stop()]);
  assert.ok(results.every(result => result.accepted));
  assert.equal(disposals, 1);
  assert.equal(calls, 0);
});

test('host shutdown interrupts pending task reads without stopping the execution or requiring a second caller', async () => {
  const tasks = new SubagentTaskStore();
  const host = new InMemoryRuntimeHost({ subagentTaskStore: tasks });
  const owner = 'query-owner', taskId = 'long-running';
  tasks.start({ parentSessionId: owner, parentTurnId: 'turn', taskId, childSessionId: 'child', childTurnId: 'run',
    prompt: 'work', inheritContext: false, inheritedMessageCount: 0 });
  const query = { kind: 'runtime.get_subagent_task', payload: { parentSessionId: owner, taskId, waitMs: 30_000 } };
  const cancelled = assert.rejects(host.sendCommand(query), { name: 'AbortError' });
  await host.sendCommand({ kind: 'runtime.shutdown', payload: {} });
  await cancelled;
  assert.equal(tasks.get(owner, taskId).status, 'running');
  await assert.rejects(host.sendCommand(query), { name: 'AbortError' });
  assert.equal((await host.sendCommand({ ...query, payload: { ...query.payload, waitMs: 0 } })).taskId, taskId);
});
