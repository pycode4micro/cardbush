import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runIsolatedRoleTurn } from '@cardbush/bush-runtime/agent-thread-client';
import { AgentThreadStore } from '../dist/agentThreadStore.js';
import { AgentThreadService } from '../dist/agentThreadService.js';
import { SubagentTaskStore } from '../dist/subagentTaskStore.js';
import { KeyedSerialQueue } from '../dist/keyedSerialQueue.js';

const hash = text => createHash('sha256').update(text).digest('hex');
const authorization = 'f'.repeat(64);
const parent = { protocol: 'bush.model_request.v1', sessionId: 'personal-assistant', turnId: 'start',
  requestId: 'request', model: 'fixture', tools: [], messages: [] };
const thread = { threadId: 'actor', taskId: 'anchor', contextId: 'private' };
const grant = () => ({ id: randomUUID(), name: 'service', authHash: hash(authorization), parent, threads: [thread], expiresAt: 0 });
const request = (service, messageId, fields) => ({ authorization, request: {
  profile: 'subagent-remote-proton', version: '0.1', serviceId: service.id, threadId: thread.threadId, messageId,
  operation: 'observe', ...fields,
} });
const start = (tasks, taskId, prompt, parentSessionId = parent.sessionId) => tasks.start({
  taskId, prompt, parentSessionId, parentTurnId: 't', childSessionId: thread.contextId,
  childTurnId: 'turn-' + taskId, inheritContext: false, inheritedMessageCount: 0,
});
const finish = (tasks, taskId, parentSessionId = parent.sessionId) => tasks.finish({ taskId, parentSessionId,
  status: 'completed', usage: {}, finalResponse: 'done', errorMessage: '' });
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'cardbush-thread-ledger-'));
  const file = join(root, 'services.json');
  const handles = [];
  t.after(async () => {
    for (const handle of handles) handle.close();
    await rm(root, { recursive: true, force: true });
  });
  return { file, open(runtime, tasks = new SubagentTaskStore()) {
    const handle = runtime ? new AgentThreadService(file, tasks, { reconcile() {}, ...runtime }) : new AgentThreadStore(file);
    handles.push(handle);
    return handle;
  } };
}

test('10,000 legacy receipts migrate once, allow new messages, and retain conflict identity after compaction', async t => {
  const { file, open } = await fixture(t);
  const service = { ...grant(), mcp: true }, { threadId } = thread;
  const receipts = Array.from({ length: 10_000 }, (_, i) => {
    const messageId = 'event-' + i;
    return { threadId, messageId, taskId: 'service-thread-' + hash(JSON.stringify([service.id, threadId, messageId])),
      digest: hash('first'), delivered: true };
  });
  const original = JSON.stringify([{ ...service, receipts }]);
  await writeFile(file, original);
  const store = open();
  assert.equal(store.admit(service, thread, 'event-0', 'first').state, 'delivered');
  assert.throws(() => store.admit(service, thread, 'event-0', 'changed'), { code: 'thread_message_conflict' });
  const next = store.admit(service, thread, 'new', 'new input');
  assert.equal(store.transition(next.taskId, 'submitted', true), true);
  assert.equal(store.transition(next.taskId, 'submitted', true), false);
  assert.equal(store.route(service.id, next.taskId).messageId, 'new');
  assert.ok(store.transition(next.taskId, 'delivered'));
  assert.equal(store.route(service.id, next.taskId), undefined);
  store.close();
  const reopened = open();
  assert.equal(reopened.admit(service, thread, 'new', 'new input').state, 'delivered');
  reopened.save({ ...service, revoked: true });
  reopened.close();
  const retired = open();
  assert.equal(retired.current(service.id).revoked, true);
  assert.equal(retired.receipt(service.id, threadId, 'new'), undefined);
  assert.equal(await readFile(file, 'utf8'), original);
});

test('a failed migration never publishes a partial grant or discards the old file', async t => {
  const { file, open } = await fixture(t);
  const service = grant(), data = JSON.stringify([{ ...service, receipts: [] }, { ...service, receipts: [] }]);
  await writeFile(file, data);
  assert.throws(() => open().all());
  assert.equal(await readFile(file, 'utf8'), data);
  await writeFile(file, JSON.stringify([{ ...service, receipts: [] }]));
  assert.equal(open().all().length, 1);
});

test('cold HTTP observation restores only pending work in order, never replays a claimed turn with no outcome', async t => {
  const { open } = await fixture(t);
  const store = open(), service = grant(), tasks = new SubagentTaskStore(), executed = [];
  store.save(service);
  const claimed = store.admit(service, thread, 'unknown', 'unknown');
  store.transition(claimed.taskId, 'submitted');
  for (const id of ['first', 'second']) store.admit(service, thread, id, id);
  store.close();
  const host = open({ async enqueue(_parent, _anchor, task, text, claim) {
    claim();
    executed.push(text);
    start(tasks, task, text);
    finish(tasks, task);
  } }, tasks);
  const observe = messageId => host.command(request(service, messageId, { after: 0, waitMs: 1_000 }));
  await Promise.all([observe('second'), observe('first'), observe('first')]);
  assert.deepEqual(executed, ['first', 'second']);
  assert.equal((await host.command(request(service, 'second'))).output, 'done');
  assert.equal((await host.command(request(service, 'unknown', { operation: 'message', text: 'unknown', delivery: 'queue' }))).code, 'outcome_unknown');
  assert.deepEqual(executed, ['first', 'second']);
  assert.deepEqual(open().pending(service.id), []);
});

test('revocation while preparing a child prevents its admission and wakes pending observers', async t => {
  const { open } = await fixture(t);
  const service = grant(), store = open();
  store.save(service);
  store.close();
  const ready = Promise.withResolvers(), gate = Promise.withResolvers(), done = Promise.withResolvers();
  let started = false;
  const host = open({ async enqueue(_parent, _anchor, _task, _text, claim) {
    ready.resolve();
    await gate.promise;
    try { claim(); started = true; } finally { done.resolve(); }
  } });
  await host.command(request(service, 'new', { operation: 'message', delivery: 'queue', text: 'go' }));
  await ready.promise;
  const read = host.command(request(service, 'new', { after: 0, waitMs: 30_000 }));
  host.revokeSubscriptions();
  gate.resolve();
  await assert.rejects(read, { code: 'thread_service_unavailable' });
  await done.promise;
  assert.equal(started, false);
  await assert.rejects(host.command(request(service, 'new')), { code: 'thread_service_unavailable' });
});

test('task waits ignore other children and parents and running indexes are reconstructed on replay', async () => {
  const rows = [], persistence = { append: event => rows.push(event), load: id => rows.filter(row => row.parentSessionId === id) };
  const tasks = new SubagentTaskStore({ persistence });
  start(tasks, 'a', 'one'); start(tasks, 'b', 'two');
  const observer = new AbortController();
  const waiting = tasks.waitForCompletion(parent.sessionId, 'a', observer.signal);
  const change = tasks.waitForChange(parent.sessionId, 'a', 1, observer.signal);
  let resolved = false;
  waiting.then(() => { resolved = true; });
  change.then(() => { resolved = true; });
  finish(tasks, 'b');
  start(tasks, 'a', 'independent', 'other');
  finish(tasks, 'a', 'other');
  const restored = new SubagentTaskStore({ persistence });
  assert.deepEqual(restored.runningForChild(parent.sessionId, thread.contextId).map(task => task.taskId), ['a']);
  await Promise.resolve();
  assert.equal(resolved, false);
  finish(tasks, 'a');
  await Promise.all([waiting, change]);
  assert.deepEqual(tasks.runningForChild(parent.sessionId, thread.contextId), []);
});

test('independent owners do not block, a failed write releases its queue and later writes stay ordered', async () => {
  const queue = new KeyedSerialQueue(), gate = Promise.withResolvers(), seen = [];
  const failed = queue.run('a', async () => { await gate.promise; seen.push(1); throw Error('io'); });
  const next = queue.run('a', async () => seen.push(2));
  await queue.run('b', async () => seen.push(0));
  assert.deepEqual(seen, [0]);
  gate.resolve();
  await assert.rejects(failed, /io/);
  await Promise.all([next, queue.flush()]);
  assert.deepEqual(seen, [0, 1, 2]);
});

test('an MCP reconnect during preparation takes over the pending event without starting two turns', async t => {
  const { open } = await fixture(t);
  const service = { ...grant(), mcp: true };
  const store = open(), tasks = new SubagentTaskStore();
  store.save(service);
  store.close();
  const entered = Promise.withResolvers(), gate = Promise.withResolvers();
  let preparations = 0;
  const started = [], delivered = [];
  const host = open({ async enqueue(_parent, _anchor, task, text, claim) {
    preparations++;
    entered.resolve();
    await gate.promise;
    claim();
    started.push(text);
    start(tasks, task, text);
    finish(tasks, task);
  } }, tasks);
  const connect = () => {
    let receive;
    const connection = host.attach({
      serviceId: service.id, server: service.name, actions: [], fingerprint: service.authHash,
      listen(callback) { receive = callback; },
      async deliver(result) { delivered.push(result); },
    });
    return { ...connection, send: () => receive({ threadId: thread.threadId, eventId: 'event', text: 'input' }) };
  };
  const first = connect();
  const disconnected = assert.rejects(first.send(), { name: 'AbortError' });
  await entered.promise;
  first.close();
  const second = connect();
  const resumed = second.send();
  gate.resolve();
  await Promise.all([disconnected, resumed]);
  await second.send();
  assert.equal(preparations, 2);
  assert.deepEqual(started, ['input']);
  assert.deepEqual(delivered, [{ threadId: thread.threadId, eventId: 'event', status: 'completed', text: 'done' }]);
});

test('a role observer rejects results from a different task, parent, child or turn after waking', async () => {
  const task = { taskId: 'dispatch', parentSessionId: 'role', parentTurnId: 'webhook-1',
    childSessionId: 'child', childTurnId: 'work', status: 'running' };
  const input = { owner: 'role', turnId: 'webhook-1', recovering: true, parent,
    role: { name: 'test', instructions: '' }, text: 'event', revoked: () => false };
  const signal = new AbortController().signal;
  for (const key of ['taskId', 'parentSessionId', 'parentTurnId', 'childSessionId', 'childTurnId']) {
    const runtime = { async command(kind, payload, received) {
      if (kind === 'runtime.list_subagent_tasks') return [task];
      assert.equal(kind, 'runtime.get_subagent_task');
      assert.equal(received, signal);
      assert.deepEqual(payload, { parentSessionId: 'role', taskId: 'dispatch', waitMs: 15_000 });
      return { ...task, status: 'completed', [key]: 'different', finalResponse: 'private' };
    } };
    await assert.rejects(runIsolatedRoleTurn(runtime, input, signal), { code: 'role_task_unavailable' });
  }
});

test('timing out or aborting a task read never cancels execution or masks a later completion', async () => {
  const tasks = new SubagentTaskStore(), signal = new AbortController();
  start(tasks, 'owned', 'work');
  await tasks.waitForTerminal(parent.sessionId, 'owned', 5);
  const interrupted = tasks.waitForTerminal(parent.sessionId, 'owned', 30_000, signal.signal);
  signal.abort();
  await assert.rejects(interrupted, { name: 'AbortError' });
  assert.equal(tasks.get(parent.sessionId, 'owned').status, 'running');
  const completion = tasks.waitForTerminal(parent.sessionId, 'owned', 30_000);
  finish(tasks, 'owned');
  await completion;
  assert.equal(tasks.get(parent.sessionId, 'owned').finalResponse, 'done');
});
