import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { installProductPlugin, loadProductPluginCatalog, removeProductPlugin } from '../dist-electron/productPlugins.js';
const require = createRequire(import.meta.url);
const fs = require('node:fs/promises');
const root = await fs.mkdtemp(join(tmpdir(), 'cardbush-plugin-transaction-'));
const source = join(root, 'source', 'fixture-plugin-1.0.0');
const installedRoot = join(root, 'installed');
const target = join(installedRoot, 'fixture-plugin');
const originalRename = fs.rename;
const originalRm = fs.rm;
const originalCp = fs.cp;
function fileFailure(stage, code, message) {
  return error => error.code === code && error.cause?.code === code && error.cause.message === message &&
    error.details?.stage === stage && error.details.plugin === 'fixture-plugin' && error.details.attempts === 5 &&
    error.message.includes('fixture-plugin') && error.message.includes(code);
}
try {
  await fs.mkdir(join(source,'.codex-plugin'),{recursive:true});
  await fs.writeFile(join(source,'.codex-plugin','plugin.json'),JSON.stringify({name:'fixture-plugin',version:'1.0.0',description:'Fixture',author:{name:'Fixture'},
    interface:{displayName:'Fixture',category:'Tests',logo:'logo.svg'}}));
  await fs.writeFile(join(source,'logo.svg'),'<svg xmlns="http://www.w3.org/2000/svg"/>');
  await fs.writeFile(join(source,'payload.txt'),'old');
  const installed = await installProductPlugin(source,installedRoot);
  assert.equal(installed.id, 'fixture-plugin');
  assert.equal(installed.manifestPath, join(target, '.codex-plugin', 'plugin.json'));
  assert.equal((await fs.readdir(installedRoot)).includes('fixture-plugin-1.0.0'), false);
  await fs.writeFile(join(source,'payload.txt'),'new');
  let failCommit=true;
  fs.rename=async(from,to)=>{
    if (failCommit && resolve(to)===resolve(target) && String(from).includes(`${require('node:path').sep}staged${require('node:path').sep}`)) {
      failCommit=false;
      throw Object.assign(new Error('Injected commit failure'),{code:'EACCES'});
    }
    return originalRename(from,to);
  };
  await assert.rejects(installProductPlugin(source,installedRoot),/Injected commit failure/);
  assert.equal(await fs.readFile(join(target,'payload.txt'),'utf8'),'old','failed replacement restores previous plugin');
  fs.rename=originalRename;
  let prepared = 0;
  fs.rename = async (from, to) => {
    if (resolve(from) === resolve(target) && !prepared) throw Object.assign(new Error('Old MCP is running'), { code: 'EBUSY' });
    return originalRename(from, to);
  };
  await assert.rejects(installProductPlugin(source, installedRoot), fileFailure('retire', 'EBUSY', 'Old MCP is running'));
  assert.equal(await fs.readFile(join(target, 'payload.txt'), 'utf8'), 'old');
  await installProductPlugin(source, installedRoot, async (id, replace) => {
    assert.equal(id, 'fixture-plugin');
    assert.equal((await loadProductPluginCatalog([{ path: installedRoot, source: 'user' }])).length, 1,
      'runtime teardown can read the catalog without deadlocking the file queue');
    prepared++;
    return replace();
  });
  assert.equal(prepared, 1);
  fs.rename=originalRename;
  let transientLocks = 2, commitAttempts = 0;
  fs.rename = async (from, to) => {
    if (resolve(to) === resolve(target) && String(from).includes(`${sep}staged${sep}`)) {
      commitAttempts++;
      if (transientLocks-- > 0) throw Object.assign(new Error('Temporary scanner lock'), { code: 'EPERM' });
    }
    return originalRename(from, to);
  };
  await installProductPlugin(source, installedRoot);
  assert.equal(commitAttempts, 3, 'transient rename locks retry only the atomic commit');
  assert.equal(await fs.readFile(join(target, 'payload.txt'), 'utf8'), 'new');
  let lockedAttempts = 0;
  fs.rename = async (from, to) => {
    if (resolve(to) === resolve(target) && String(from).includes(`${sep}staged${sep}`)) {
      lockedAttempts++;
      throw Object.assign(new Error('Persistent scanner lock'), { code: 'EPERM' });
    }
    return originalRename(from, to);
  };
  await assert.rejects(installProductPlugin(source, installedRoot), fileFailure('publish', 'EPERM', 'Persistent scanner lock'));
  assert.equal(lockedAttempts, 5, 'persistent locks have a bounded retry budget');
  assert.equal(await fs.readFile(join(target, 'payload.txt'), 'utf8'), 'new', 'persistent lock rolls back to the previous plugin');
  fs.rename = originalRename;
  const originalManifest = await fs.readFile(join(source, '.codex-plugin', 'plugin.json'), 'utf8');
  // A blocked update must neither retire the running version nor block another
  // plugin or a catalog read. A second update of A must still wait for A.
  const parallel = join(root, 'parallel'), second = join(root, 'second');
  await originalCp(source, second, { recursive: true });
  await fs.writeFile(join(second, '.codex-plugin', 'plugin.json'),
    JSON.stringify({ ...JSON.parse(originalManifest), name: 'second-plugin' }));
  await installProductPlugin(source, parallel);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  let copies = 0, stops = 0, deadline;
  fs.cp = async (from, to, options) => {
    if (resolve(from) === resolve(source) && ++copies === 1) {
      entered.resolve();
      await release.promise;
    }
    return originalCp(from, to, options);
  };
  const update = () => installProductPlugin(source, parallel, (_id, publish) => { stops++; return publish(); });
  const first = update();
  const timeout = new Promise((_, reject) => {
    deadline = setTimeout(() => reject(new Error('Independent plugin work was blocked by staging')), 5000);
  });
  let queued, independent;
  try {
    await Promise.race([entered.promise, first, timeout]);
    queued = update();
    independent = installProductPlugin(second, parallel);
    const [, catalog] = await Promise.race([Promise.all([independent,
      loadProductPluginCatalog([{ path: parallel, source: 'user' }])]), timeout]);
    assert.ok(catalog.some(plugin => plugin.id === 'fixture-plugin'));
    assert.equal(await fs.readFile(join(parallel, 'second-plugin', 'payload.txt'), 'utf8'), 'new');
    assert.equal(copies, 1);
    assert.equal(stops, 0);
  } finally {
    clearTimeout(deadline);
    release.resolve();
    try { await Promise.all([first, queued, independent]); } finally { fs.cp = originalCp; }
  }
  assert.equal(copies, 2);
  assert.equal(stops, 2);
  // Commit a new plugin between reading the directory and reading its manifests.
  const originalReaddir = fs.readdir;
  const racing = join(root, 'racing');
  await installProductPlugin(source, racing);
  let reads = 0;
  fs.readdir = async (path, options) => {
    const entries = await originalReaddir(path, options);
    if (path === racing && ++reads === 1) await installProductPlugin(second, racing);
    return entries;
  };
  try {
    const catalog = await loadProductPluginCatalog([{ path: racing, source: 'user' }]);
    assert.deepEqual(catalog.map(item => item.id).sort(), ['fixture-plugin', 'second-plugin']);
    assert.equal(reads, 2);
  } finally { fs.readdir = originalReaddir; }
  let checks = 0;
  await assert.rejects(installProductPlugin(source, parallel, () => assert.fail('stale update suspended the plugin'), {
    expectedId: 'fixture-plugin', expectedVersion: '1.0.0', checkNewPackage: async () => ++checks === 1,
  }), /installed package changed/);
  const cancelled = new AbortController();
  fs.cp = async (...args) => {
    await originalCp(...args);
    cancelled.abort(new Error('Interrupted staging'));
  };
  try {
    await assert.rejects(installProductPlugin(source, parallel, () => assert.fail('old plugin was stopped'), {
      expectedId: 'fixture-plugin', expectedVersion: '1.0.0', signal: cancelled.signal, checkNewPackage: async () => true,
    }), /Interrupted staging/);
  } finally { fs.cp = originalCp; }
  assert.equal(await fs.readFile(join(parallel, 'fixture-plugin', 'payload.txt'), 'utf8'), 'new');

  await assert.rejects(installProductPlugin(source, installedRoot, async (_id, replace) => {
    await fs.writeFile(join(source, '.codex-plugin', 'plugin.json'), JSON.stringify({ ...JSON.parse(originalManifest), name: 'other-plugin' }));
    return replace();
  }), /manifest name changed/);
  await fs.writeFile(join(source, '.codex-plugin', 'plugin.json'), originalManifest);
  assert.deepEqual(await fs.readdir(installedRoot), ['fixture-plugin'], 'an identity change cannot replace an unprepared plugin');
  await Promise.all([installProductPlugin(source,installedRoot),installProductPlugin(source,installedRoot)]);
  assert.equal(await fs.readFile(join(target,'payload.txt'),'utf8'),'new');
  assert.deepEqual((await loadProductPluginCatalog([{path:installedRoot,source:'user'}])).map(p=>p.id),['fixture-plugin']);
  assert.equal((await fs.readdir(root)).some(name=>name.startsWith('.cardbush-plugin-install-')),false,'successful rollback/commit cleans staging');
  await assert.rejects(installProductPlugin(source,join(source,'nested')),/inside its source/);
  fs.cp = async (from, to, options) => {
    await originalCp(from, to, options);
    const manifestPath = join(to, '.codex-plugin', 'plugin.json');
    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
    await fs.writeFile(manifestPath, JSON.stringify({ ...manifest, name: 'changed-during-copy' }));
  };
  await assert.rejects(installProductPlugin(source, installedRoot), /manifest.*changed/i);
  fs.cp = originalCp;
  assert.deepEqual((await loadProductPluginCatalog([{path:installedRoot,source:'user'}])).map(p=>p.id),['fixture-plugin']);
  fs.rm=async(candidate,options)=>{
    if(String(candidate).includes('.cardbush-plugin-install-')) throw Object.assign(new Error('Injected old file lock'),{code:'EBUSY'});
    return originalRm(candidate,options);
  };
  await installProductPlugin(source,installedRoot);
  assert.equal(await fs.readFile(join(target,'payload.txt'),'utf8'),'new','cleanup failure must not report the committed update as failed');
  fs.rm=originalRm;
  const data = join(root, 'private-data');
  await fs.mkdir(join(data, installed.id), { recursive: true });
  let commits = 0, dataRemovals = 0, attempts = 0;
  const remove = () => removeProductPlugin({ ...installed, source: 'user' }, installedRoot,
    [{ root: data, name: installed.id }], async () => { commits++; });
  fs.rm = async (path, options) => {
    if (path === join(data, installed.id)) dataRemovals++;
    if (path === target) {
      attempts++;
      throw Object.assign(new Error('Held directory'), { code: 'EBUSY' });
    }
    return originalRm(path, options);
  };
  await assert.rejects(remove(), fileFailure('uninstall', 'EBUSY', 'Held directory'));
  assert.equal(attempts, 5, 'persistent locks stop after the bounded directory retry budget');
  assert.equal(commits, 0);
  assert.equal(await fs.readFile(join(target, 'payload.txt'), 'utf8'), 'new');
  const held = join(root, 'held-package');
  fs.rm = async (path, options) => {
    if (path !== target) return originalRm(path, options);
    await originalRename(target, held);
    await fs.symlink(source, target, process.platform === 'win32' ? 'junction' : 'dir');
    throw Object.assign(new Error('Directory changed while busy'), { code: 'EBUSY' });
  };
  await assert.rejects(remove(), /owned installation directory/);
  assert.equal(commits, 0);
  assert.equal(await fs.readFile(join(source, 'payload.txt'), 'utf8'), 'new');
  await fs.unlink(target);
  await originalRename(held, target);
  attempts = 0;
  fs.rm = async (path, options) => {
    if (path === join(data, installed.id)) dataRemovals++;
    if (path === target && ++attempts <= 3) throw Object.assign(new Error('Temporary lock'), { code: 'EPERM' });
    return originalRm(path, options);
  };
  await remove();
  assert.equal(attempts, 4);
  assert.equal(commits, 1, 'commit only after the last directory is gone');
  assert.equal(dataRemovals, 1, 'no replay of an earlier successful deletion');
  assert.deepEqual(await fs.readdir(installedRoot), []);
  fs.rm = originalRm;
  console.log('Plugin installation: versioned source folders, manifest identity, rollback, concurrent replacement, catalog integrity, staging cleanup and recursive-copy rejection passed.');
} finally {
  fs.rename=originalRename;
  fs.rm=originalRm;
  fs.cp=originalCp;
  assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep + 'cardbush-plugin-transaction-'));
  await fs.rm(root,{recursive:true,force:true});
}
