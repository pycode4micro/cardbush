import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { WorkspaceObservationStore } from '../dist/index.js';
import { withWorkspaceFileAccess, openWorkspaceFile } from '../dist/workspaceFileAccess.js';
import { WorkspacePathGuard } from '../dist/workspacePathGuard.js';

async function fixture(t) {
  const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'cardbush-observation-persist-')));
  t.after(async () => {
    t.mock.restoreAll(); syncBuiltinESMExports();
    assert.equal(dirname(root), await fs.realpath(tmpdir()));
    assert.ok(basename(root).startsWith('cardbush-observation-persist-'));
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const path = join(root, 'project-cognition.json');
  const store = new WorkspaceObservationStore({ persistencePath: path });
  return { root, path, store };
}

test('overlapping workspace and state directory persist only after sandbox pins close, including failed tools', async t => {
  const { root, path, store } = await fixture(t);
  const source = join(root, 'source.txt'); await fs.writeFile(source, 'verified');
  await store.record('previous', source, 'old', root);
  const before = await fs.readFile(path, 'utf8');
  const failure = new Error('tool failed after its completed read');
  await assert.rejects(withWorkspaceFileAccess([source], false, async () => {
    const handle = await openWorkspaceFile(source);
    try {
      const buffer = Buffer.alloc(8);
      assert.equal((await handle.read(buffer, 0, buffer.length, 0)).bytesRead, 8);
      assert.equal(buffer.toString(), 'verified');
    }
    finally { await handle.close(); }
    await store.record('reader', source, 'new', root);
    assert.equal(await fs.readFile(path, 'utf8'), before, 'no state rename while this scope pins the parent');
    throw failure;
  }), error => error === failure);
  const restored = new WorkspaceObservationStore({ persistencePath: path });
  assert.equal(restored.matches('resumed', source, 'new', undefined, root), true);
  assert.equal(restored.matches('resumed', source, 'old', undefined, root), false);
  assert.ok(!(await fs.readdir(root)).some(name => name.includes('.tmp-')));
});

test('concurrent file scopes and sessions keep every completed observation on restart', async t => {
  const { root, path, store } = await fixture(t);
  const files = Array.from({ length: 6 }, (_, i) => join(root, `file-${i}.txt`));
  await Promise.all(files.map(file => fs.writeFile(file, 'source')));
  const results = await Promise.allSettled(files.map((file, i) => withWorkspaceFileAccess([file], false,
    () => store.record(`session-${i}`, file, `hash-${i}`, root))));
  assert.deepEqual(results.map(result => result.status), files.map(() => 'fulfilled'), JSON.stringify(results));
  const restored = new WorkspaceObservationStore({ persistencePath: path });
  files.forEach((file, i) => assert.equal(restored.matches('new-session', file, `hash-${i}`, undefined, root), true));
  assert.ok(!(await fs.readdir(root)).some(name => name.includes('.tmp-')));
});

test('a Windows observation rename holds back only overlapping admissions, including cancelled readers', { skip: process.platform !== 'win32' }, async t => {
  const { root } = await fixture(t);
  const directory = join(root, 'state'), other = join(root, 'state-sibling.txt');
  const nested = join(directory, 'nested');
  await fs.mkdir(nested, { recursive: true });
  const path = join(directory, 'project-cognition.json');
  const store = new WorkspaceObservationStore({ persistencePath: path });
  const files = Array.from({ length: 6 }, (_, i) => join(i % 2 ? directory : nested, `file-${i}.txt`));
  await Promise.all([...files, other].map((file, i) => fs.writeFile(file, String(i))));

  const renaming = Promise.withResolvers(), release = Promise.withResolvers();
  const originalRename = fs.rename;
  let publishes = 0, holdingRename = false;
  t.mock.method(fs, 'rename', async (from, to) => {
    if (to === path && ++publishes === 1) {
      holdingRename = true;
      renaming.resolve();
      await release.promise;
      try { return await originalRename(from, to); }
      finally { holdingRename = false; }
    }
    return originalRename(from, to);
  });
  const pin = WorkspacePathGuard.prototype.pin;
  t.mock.method(WorkspacePathGuard.prototype, 'pin', function (dir) {
    if (dir === directory || dir === nested) assert.equal(holdingRename, false, 'reader attempted to pin during publication');
    return pin.call(this, dir);
  });
  syncBuiltinESMExports();
  const publishing = store.record('first', other, 'first-hash', root);
  await Promise.race([renaming.promise, publishing.then(() => assert.fail('publication skipped rename'))]);
  const reads = files.map((file, i) => withWorkspaceFileAccess([file], false, async () => {
    const handle = await openWorkspaceFile(file), buffer = Buffer.alloc(1);
    try { assert.equal((await handle.read(buffer, 0, 1, 0)).bytesRead, 1); }
    finally { await handle.close(); }
    assert.equal(buffer.toString(), String(i));
    await store.record(`reader-${i}`, file, `hash-${i}`, root);
  }));
  const finished = Promise.allSettled([publishing, ...reads]);
  try {
    const controller = new AbortController(), reason = new Error('reader stopped');
    const stopped = assert.rejects(withWorkspaceFileAccess([files[0]], false, async () => assert.fail('cancelled read was dispatched'),
      { signal: controller.signal }), error => error === reason);
    const independent = withWorkspaceFileAccess([other], false,
      async () => assert.ok(holdingRename, 'sibling read remained independent'));
    await Promise.all([stopped, independent.finally(() => controller.abort(reason))]);
  } finally { release.resolve(); await finished; }
  await Promise.all([publishing, ...reads]);
  assert.equal(publishes, 7, 'one successful rename per save, without a sharing retry');
  const restored = new WorkspaceObservationStore({ persistencePath: path });
  for (const [i, file] of files.entries()) assert.ok(restored.matches('resumed', file, `hash-${i}`, undefined, root));
  assert.ok(!(await fs.readdir(directory)).some(name => name.includes('.tmp-')));
});

test('Windows observation publication waits for the last overlapping scope to close', { skip: process.platform !== 'win32' }, async t => {
  const { root, path, store } = await fixture(t);
  const files = [join(root, 'a.txt'), join(root, 'b.txt')];
  await Promise.all(files.map(file => fs.writeFile(file, 'verified')));
  const entered = files.map(() => Promise.withResolvers()), released = files.map(() => Promise.withResolvers());
  const readers = files.map((file, i) => withWorkspaceFileAccess([file], false, async () => {
    entered[i].resolve();
    await released[i].promise;
  }));
  const staged = Promise.withResolvers();
  const write = fs.writeFile, rename = fs.rename;
  let closed = 0, attempts = 0;
  t.mock.method(fs, 'writeFile', async (...args) => {
    const result = await write(...args);
    if (String(args[0]).startsWith(path + '.tmp-')) staged.resolve();
    return result;
  });
  t.mock.method(fs, 'rename', async (from, to) => {
    if (to === path) { attempts++; assert.equal(closed, 2, 'tried publishing while a reader still pinned the directory'); }
    return rename(from, to);
  });
  syncBuiltinESMExports();
  let publication;
  try {
    await Promise.all(entered.map((entry, i) => Promise.race([entry.promise, readers[i]])));
    publication = store.record('writer', files[0], 'saved', root);
    await Promise.race([staged.promise, publication]);
    released[0].resolve();
    await readers[0];
    closed++;
    assert.equal(attempts, 0);
  } finally {
    closed = 2;
    for (const release of released) release.resolve();
    await Promise.allSettled(readers);
  }
  await Promise.all([...readers, publication]);
  assert.equal(attempts, 1);
  assert.ok(new WorkspaceObservationStore({ persistencePath: path }).matches('restored', files[0], 'saved', undefined, root));
});

test('failed atomic publication preserves the old state and does not poison the next save', async t => {
  const { root, path, store } = await fixture(t);
  const source = join(root, 'source.txt');
  await store.record('first', source, 'old', root);
  const before = await fs.readFile(path, 'utf8');
  const original = fs.rename;
  t.mock.method(fs, 'rename', async (from, to) => {
    if (to === path) throw Object.assign(new Error('simulated storage failure'), { code: 'EIO' });
    return original(from, to);
  }); syncBuiltinESMExports();
  await assert.rejects(store.record('second', source, 'new', root), { code: 'EIO' });
  assert.equal(await fs.readFile(path, 'utf8'), before);
  assert.ok(!(await fs.readdir(root)).some(name => name.includes('.tmp-')));
  t.mock.restoreAll(); syncBuiltinESMExports();
  await store.record('third', source, 'latest', root);
  assert.equal(new WorkspaceObservationStore({ persistencePath: path }).matches('resume', source, 'latest', undefined, root), true);
});

test('a different Windows path pin delays only state publication, without weakening the guard', { skip: process.platform !== 'win32' }, async t => {
  const { root, path, store } = await fixture(t);
  const guard = new WorkspacePathGuard(); t.after(() => guard.close());
  await guard.pin(root);
  let blocked = 0, attempts = 0;
  const original = fs.rename;
  t.mock.method(fs, 'rename', async (from, to) => {
    if (to !== path) return original(from, to);
    attempts++;
    try { return await original(from, to); }
    catch (error) {
      assert.equal(error.code, 'EBUSY'); blocked++;
      await guard.close();
      throw error;
    }
  }); syncBuiltinESMExports();
  await store.record('reader', join(root, 'source.txt'), 'verified', root);
  assert.equal(blocked, 1); assert.equal(attempts, 2);
  assert.equal(new WorkspaceObservationStore({ persistencePath: path }).matches('resumed', join(root, 'source.txt'), 'verified', undefined, root), true);
});
