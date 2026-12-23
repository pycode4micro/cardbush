import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AssistantEventStore } from '../dist/assistantEventStore.js';

async function fixture(t) {
  const root = await fs.mkdtemp(join(tmpdir(), 'cardbush-event-store-'));
  const path = join(root, 'events.json');
  t.after(async () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await fs.rm(root, { recursive: true, force: true });
  });
  const store = new AssistantEventStore(path);
  await store.change(state => { state.discoveryStarted = true; });
  const disk = async () => JSON.parse(await fs.readFile(path, 'utf8'));
  const rename = fs.rename;
  const attempts = [];
  function blockRename(failures) {
    t.mock.method(fs, 'rename', async (from, to) => {
      if (to === path) {
        attempts.push(from);
        const code = failures(attempts.length);
        if (code) throw Object.assign(new Error(code), { code });
      }
      return rename(from, to);
    });
    syncBuiltinESMExports();
  }
  return { store, root, path, disk, blockRename, attempts };
}

test('Windows sharing errors retry the same staged state without rerunning or overtaking a change',
  { skip: process.platform !== 'win32' }, async t => {
    const { store, root, path, disk, blockRename, attempts } = await fixture(t);
    const before = await disk();
    const blocked = Promise.withResolvers();
    blockRename(n => {
      if (n === 1) blocked.resolve();
      return ['EPERM', 'EACCES', 'EBUSY'][n - 1];
    });
    let changes = 0;
    const first = store.change(state => { changes++; delete state.discoveryStarted; });
    const second = store.change(state => {
      changes++;
      assert.equal(state.discoveryStarted, undefined);
      state.notifications = [];
    });
    const done = Promise.all([first, second]);
    await Promise.race([blocked.promise, done]);
    assert.deepEqual(store.peek(), before);
    assert.equal(changes, 1);
    await done;
    assert.equal(changes, 2);
    assert.equal(attempts.length, 5);
    assert.equal(new Set(attempts.slice(0, 4)).size, 1);
    assert.notEqual(attempts[4], attempts[0]);
    assert.deepEqual(await disk(), store.peek());
    assert.deepEqual(await new AssistantEventStore(path).read(), store.peek());
    assert.deepEqual(await fs.readdir(root), ['events.json']);
  });

for (const code of ['EPERM', 'EIO']) {
  test(`persistent ${code} preserves the last event snapshot and lets the next change commit`, async t => {
    const { store, root, disk, blockRename, attempts } = await fixture(t);
    const before = await disk();
    let blocked = true;
    blockRename(n => {
      assert.ok(n <= 10, 'bounded retries');
      return blocked && code;
    });
    await assert.rejects(store.change(state => { delete state.discoveryStarted; }), { code });
    if (process.platform !== 'win32' || code === 'EIO') assert.equal(attempts.length, 1);
    else assert.ok(attempts.length > 1);
    assert.deepEqual(await disk(), before);
    assert.deepEqual(await store.read(), before);
    assert.deepEqual(await fs.readdir(root), ['events.json']);
    blocked = false;
    await store.change(state => { state.notifications = []; });
    assert.deepEqual(await disk(), { ...before, notifications: [] });
  });
}
