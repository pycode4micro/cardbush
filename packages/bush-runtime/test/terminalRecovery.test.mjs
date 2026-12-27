import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { openRecoveryHost } from './fixtures/terminalRecoveryHost.mjs';
import { TerminalReceiptJournal } from '../dist/terminalReceiptJournal.js';
import { RuntimeConversations } from '../dist/runtimeConversations.js';

function temporary(t) {
  const root = mkdtempSync(join(tmpdir(), 'cardbush-restart-'));
  t.after(() => {
    assert.equal(dirname(resolve(root)), resolve(tmpdir()));
    assert.match(root, /cardbush-restart-/);
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  return root;
}
const receipts = host => host.store.listByTool('owner', 'terminal_completion');
const markers = root => readdirSync(join(root, 'terminal-observers'));
const markerPath = root => join(root, 'terminal-observers', markers(root)[0]);
const notices = request => request.messages.filter(m => m.name === 'background_tool_result');

test('active owners, recorded exits, and a stale index cannot cause phantom interrupts or duplicate delivery',
  { timeout: 30000 }, async t => {
    const root = temporary(t), first = openRecoveryHost(root, true);
    let marker, body;
    try {
      await first.run('start');
      marker = markerPath(root);
      body = readFileSync(marker, 'utf8');
      const sibling = new TerminalReceiptJournal(join(root, 'terminal-observers'), first.store, assert.fail, () => true);
      assert.deepEqual([...sibling.restored('owner')], []);
      sibling.shutdown();
      await assert.rejects(first.host.sendCommand({ kind: 'runtime.shutdown', payload: {} },
        AbortSignal.abort()), { name: 'AbortError' });
      assert.equal(receipts(first).length, 0);
      const finished = Promise.withResolvers(), record = first.store.record.bind(first.store);
      t.mock.method(first.store, 'record', (...args) => {
        const entry = record(...args);
        if (entry.toolCall.name === 'terminal_completion') finished.resolve(entry);
        return entry;
      });
      writeFileSync(join(root, 'release'), '');
      assert.equal((await finished.promise).result.exitCode, 0);
      await t.waitFor(() => { assert.equal(markers(root).length, 0); }, { timeout: 12000 });
      assert.equal(first.requests.length, 3);
      assert.equal(notices(first.requests[2]).length, 1);
    } finally { await first.close(); }
    // Simulate a crash after durable context commit but before unlink.
    writeFileSync(marker, body);
    const resumed = openRecoveryHost(root);
    try {
      assert.equal(receipts(resumed).length, 1);
      assert.equal(receipts(resumed)[0].result.exitCode, 0);
      await resumed.run('next');
      assert.equal(resumed.requests.length, 1);
      assert.equal(notices(resumed.requests[0]).length, 1);
      assert.equal(markers(root).length, 0);
      assert.deepEqual(resumed.errors, []);
    } finally { await resumed.close(); }
  });

test('an opt-out terminal does not acquire a restart subscription', { timeout: 25000 }, async t => {
  const root = temporary(t), instance = openRecoveryHost(root, 'manual');
  try {
    await instance.run('manual');
    const { result } = instance.store.listByTool('owner', 'terminal_exec')[0];
    assert.equal(result.state, 'running');
    assert.equal(result.completion_notification, undefined);
    assert.equal(result.completion_task_id, undefined);
    assert.equal(markers(root).length, 0);
  } finally { await instance.close(); }
  assert.equal(receipts(instance).length, 0);
});

test('exit archived before a lost wake is restored once, without replacing success or starting the process again',
  { timeout: 30000 }, async t => {
    const root = temporary(t), first = openRecoveryHost(root, true);
    const handoff = Promise.withResolvers();
    const lost = t.mock.method(RuntimeConversations.prototype, 'complete', result => {
      handoff.resolve(result);
      return false;
    });
    try {
      await first.run('start');
      writeFileSync(join(root, 'release'), '');
      const result = await handoff.promise;
      assert.equal(result.reference.taskId, receipts(first)[0].toolCall.id);
      assert.equal(first.requests.length, 2);
    } finally { lost.mock.restore(); await first.close(); }
    const second = openRecoveryHost(root);
    try {
      assert.equal(second.requests.length, 0);
      assert.equal(receipts(second).length, 1);
      assert.equal(receipts(second)[0].result.exitCode, 0);
      await second.run('next');
      const [notice] = notices(second.requests[0]);
      assert.match(notice.content, /"exitCode":0/);
      assert.doesNotMatch(notice.content, /private-marker|terminal_runtime_shutdown/);
      assert.equal(second.store.listByTool('owner', 'terminal_exec').length, 1);
      assert.equal(markers(root).length, 0);
    } finally { await second.close(); }
  });

test('a damaged marker cannot poison valid receipts or manufacture a different task', { timeout: 25000 }, async t => {
  const root = temporary(t), first = openRecoveryHost(root, true);
  try { await first.run('start'); } finally { await first.close(); }
  const row = JSON.parse(readFileSync(markerPath(root), 'utf8'));
  for (const override of [{}, { sessionId: 'other' }, { attempt: 'different-turn' }, { callId: 'missing' }]) {
    const taskId = 'tool_task_terminal_' + crypto.randomUUID();
    writeFileSync(join(root, 'terminal-observers', taskId + '.json'), JSON.stringify({ ...row, taskId, ...override }));
  }
  writeFileSync(join(root, 'terminal-observers', 'tool_task_terminal_' + crypto.randomUUID() + '.json'), '{');
  writeFileSync(join(root, 'terminal-observers', 'tool_task_terminal_' + crypto.randomUUID() + '.json'), ' '.repeat(20000));
  const resumed = openRecoveryHost(root);
  try {
    assert.equal(resumed.errors.length, 2);
    assert.equal(receipts(resumed).length, 1);
    assert.equal(resumed.store.listByTool('other', 'terminal_completion').length, 0);
    await resumed.run('resume');
    assert.equal(notices(resumed.requests[0]).length, 1);
    assert.equal(markers(root).length, 2, 'preserve the unreadable records for diagnosis');
  } finally { await resumed.close(); }
});

for (const crash of [false, true]) test('terminal recovery after ' + (crash ? 'worker loss' : 'orderly shutdown'),
  { timeout: 60000 }, async t => {
    const root = temporary(t);
    const expected = crash ? 'terminal_runtime_interrupted' : 'terminal_runtime_shutdown';
    if (crash) {
      // A separate worker loses all JS state without running Runtime shutdown.
      const fixture = new URL('./fixtures/terminalRecoveryHost.mjs', import.meta.url).href;
      const script = `import { openRecoveryHost } from ${JSON.stringify(fixture)};
        const instance = openRecoveryHost(process.argv[1], true);
        const terminal = await instance.run('start');
        process.exit(terminal.payload.status === 'completed' ? 0 : 2);`;
      const worker = spawn(process.execPath, ['--input-type=module', '-e', script, root],
        { stdio: ['ignore', 'ignore', 'inherit'], windowsHide: true, signal: t.signal });
      const code = await new Promise((resolve, reject) => { worker.once('error', reject); worker.once('exit', resolve); });
      assert.equal(code, 0);
    } else {
      const first = openRecoveryHost(root, true);
      try {
        assert.equal((await first.run('start')).payload.status, 'completed');
        assert.equal(first.requests.length, 2);
        assert.equal(receipts(first).length, 0);
        assert.equal(markers(root).length, 1);
        assert.doesNotMatch(readFileSync(markerPath(root), 'utf8'), /private-marker|command|stdout/);
      } finally { await first.close(); }
      assert.deepEqual(first.errors, []);
      assert.equal(receipts(first)[0].result.errorCode, expected);
    }
    const second = openRecoveryHost(root);
    try {
      assert.deepEqual(second.errors, []);
      assert.equal(receipts(second).length, 1);
      const [start] = second.store.listByTool('owner', 'terminal_exec');
      const { terminalSessionId, completion_task_id } = start.result;
      const [receipt] = receipts(second);
      assert.equal(receipt.toolCall.id, completion_task_id);
      assert.equal(receipt.result.errorCode, expected);
      assert.equal(receipt.result.exitCode, null);
      assert.equal(receipt.execution.result, 'unknown');
      assert.equal(receipt.execution.recovery, 'inspect_existing');
      assert.doesNotMatch(receipt.modelText, /command failed/i);
      const status = sessionId => second.host.sendCommand({ kind: 'runtime.terminal_control',
        payload: { sessionId, terminalSessionId, action: 'status' } });
      assert.equal((await status('owner')).state, 'disconnected');
      await assert.rejects(status('other'), { code: 'terminal_session_not_found' });
      assert.equal(second.requests.length, 0, 'startup must not wake a model');
      await second.run('other-turn', 'other');
      assert.equal(notices(second.requests[0]).length, 0);
      assert.equal(markers(root).length, 1);
    } finally { await second.close(); }
    const third = openRecoveryHost(root);
    try {
      assert.equal(receipts(third).length, 1);
      await third.run('resume');
      assert.equal(third.requests.length, 1);
      const [notice] = notices(third.requests[0]);
      assert.equal(notice.visibility, 'internal');
      assert.ok(notice.content.includes(expected));
      assert.equal(markers(root).length, 0);
      await third.run('later');
      assert.equal(third.requests.length, 2);
      assert.equal(notices(third.requests[1]).length, 1, 'only the committed receipt remains');
      assert.deepEqual(third.requests[1].messages.slice(0, third.requests[0].messages.length), third.requests[0].messages);
      assert.deepEqual(third.requests[1].tools, third.requests[0].tools);
      assert.equal(third.store.listByTool('owner', 'terminal_exec').length, 1);
    } finally { await third.close(); }
  });
