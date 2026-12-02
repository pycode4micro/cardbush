import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';
import { browserTabReferenceHref } from '@cardbush/bush-protocol';
import { BrowserUseRouter } from '../dist-electron/browserUseHost.mjs';
import { IntegratedBrowser } from '../dist-electron/integratedBrowser.js';

const event = () => ({ listeners: [], addListener(fn) { this.listeners.push(fn); }, emit(value) { this.listeners.forEach(fn => fn(value)); } });
function worker(session, tabs) {
  const calls = [], root = path.resolve('assets/plugins/browser/extension');
  const storage = data => ({
    get: async keys => Object.fromEntries(keys.map(key => [key, data[key]])),
    set: async values => Object.assign(data, structuredClone(values)),
    remove: async keys => { for (const key of keys) delete data[key]; },
    setAccessLevel: async ({ accessLevel }) => assert.equal(accessLevel, 'TRUSTED_CONTEXTS'),
  });
  const chrome = {
    runtime: { onInstalled: event(), onStartup: event(), onMessage: event(), getManifest: () => ({ version: 'test' }) },
    storage: { local: storage({ cardbushCredentialCacheVersion: 1 }), session: storage(session) }, alarms: { onAlarm: event(), clear: async () => {}, create: async () => {} },
    tabs: { onRemoved: event(), query: async () => [...tabs.values()],
      get: async id => { if (!tabs.has(id)) throw Error('Closed'); return { ...tabs.get(id) }; },
      update: async (id, patch) => { calls.push(['activate', id, patch]); if (!tabs.has(id)) throw Error('Closed'); return Object.assign(tabs.get(id), patch); },
      create: async options => { calls.push(['create', options]); const tab = { id: 100 + tabs.size, windowId: 5, groupId: -1, title: '', ...options }; tabs.set(tab.id, tab); return tab; } },
    windows: { update: async (id, patch) => { calls.push(['window', id, patch]); } },
    tabGroups: { onRemoved: event(), update: async (id, patch) => { calls.push(['group', id, patch]); } },
    debugger: { onDetach: event() },
  };
  const context = vm.createContext({ chrome, console, URL, TextEncoder, crypto: webcrypto, structuredClone,
    navigator: { userAgentData: { brands: [{ brand: 'Google Chrome' }] } },
    setTimeout: () => 1, clearTimeout() {}, setInterval: () => 1, clearInterval() {},
    importScripts: (...names) => names.forEach(name => vm.runInContext(fs.readFileSync(path.join(root, name), 'utf8'), context)),
  });
  vm.runInContext(fs.readFileSync(path.join(root, 'background.js'), 'utf8'), context);
  return { chrome, calls, run: source => vm.runInContext(source, context) };
}

test('extension references preserve the worker identity, focus without control, and reject removed/reused tabs', async () => {
  const session = {}, tabs = new Map([[42, { id: 42, windowId: 9, groupId: 7, title: 'AA', url: 'https://example.test/current' }]]);
  const first = worker(session, tabs);
  await first.run('managedScopesReady');
  const page = first.run('publicTab({id:42,title:"AA",url:"https://example.test"})');
  await first.run('persistTabReferenceKeys()');
  const restarted = worker(session, tabs);
  await restarted.run('managedScopesReady');
  await restarted.run(`activeScope={id:'still-running'};dispatch('tabs.reveal',{tabId:42,expectedTargetKey:${JSON.stringify(page.targetKey)}})`);
  assert.equal(restarted.run('activeScope.id'), 'still-running');
  assert.equal(restarted.run('attachedTabs.size'), 0);
  assert.equal(restarted.run('managedScopes.size'), 0);
  assert.equal(restarted.run('scopeLeases.size'), 0);
  assert.equal(restarted.run('nativeReady'), false, 'revealing a reference does not establish an authorized connection');
  assert.deepEqual(restarted.calls.map(call => call[0]), ['group', 'activate', 'window']);
  assert.equal(tabs.get(42).url, 'https://example.test/current');
  restarted.chrome.tabs.onRemoved.emit(42);
  await restarted.run('managedScopesReady');
  await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(restarted.run(`dispatch('tabs.reveal',{tabId:42,expectedTargetKey:${JSON.stringify(page.targetKey)}})`), error => error.code === 'browser_tab_missing');
  assert.equal(restarted.calls.length, 3);
  const replacement = restarted.run('publicTab({id:42,title:"new"})');
  assert.notEqual(replacement.targetKey, page.targetKey);
  await restarted.run("dispatch('tabs.reopen',{url:'https://example.test/original'})");
  assert.equal(restarted.calls.filter(call => call[0] === 'create').length, 1);
  assert.equal(restarted.run('activeScope.id'), 'still-running');
});

test('desktop reference actions use the cited connection and never enter agent routing or implicit reopen', async () => {
  const calls = [];
  const router = new BrowserUseRouter({}, { external: async (method, params) => {
    calls.push({ method, params });
    if (method === 'tabs.reveal') throw Object.assign(Error('Closed'), { code: 'browser_tab_missing' });
    return {};
  } });
  const href = browserTabReferenceHref({ connectionId: 'b'.repeat(32), tabId: '42', targetKey: 'external:11111111-1111-4111-8111-111111111111:42', url: 'https://example.test', title: 'AA' });
  assert.equal((await router.openReference(href)).status, 'missing');
  assert.deepEqual(calls.map(call => call.method), ['tabs.reveal']);
  assert.equal(calls[0].params.connectionId, 'b'.repeat(32));
  assert.equal((await router.openReference(href, true)).status, 'opened');
  assert.deepEqual(calls.map(call => call.method), ['tabs.reveal', 'tabs.reopen']);
  assert.equal((await router.openReference('https://example.test', true)).status, 'unavailable');
  assert.equal(calls.length, 2);
});

async function routeFixture(t, external = async () => assert.fail('No external browser should be called')) {
  const root = await fs.promises.mkdtemp(path.join(tmpdir(), 'cardbush-browser-routes-'));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const routesPath = path.join(root, 'routes.json');
  const owner = { id: 1, isDestroyed: () => false };
  const createBrowser = () => new IntegratedBrowser({ defaultOwner: () => owner, getContents: () => undefined, action: () => {} });
  const restart = (browser = createBrowser()) => new BrowserUseRouter(browser, { routesPath, external });
  const browser = createBrowser(), router = restart(browser);
  return { root, routesPath, browser, router, restart,
    select: (scopeId, connectionId = 'cardbush') => router.request('browser.select', { scopeId, connectionId }),
    read: async () => JSON.parse(await fs.promises.readFile(routesPath, 'utf8')) };
}

test('transient route replacement failure preserves both concurrent browser selections across restart', async t => {
  const f = await routeFixture(t);
  const rename = fs.promises.rename, attempts = [];
  t.mock.method(fs.promises, 'rename', async (source, target) => {
    assert.equal(target, f.routesPath);
    attempts.push(JSON.parse(await fs.promises.readFile(source, 'utf8')).routes);
    if (attempts.length === 1) {
      assert.equal(f.router.environment('first').selected, null);
      assert.equal(f.router.environment('second').selected, null);
      throw Object.assign(new Error('Temporary Windows sharing violation'), { code: 'EPERM' });
    }
    await rename(source, target);
  });

  assert.deepEqual(await Promise.all([f.select('first'), f.select('second')]), [
    { connectionId: 'cardbush' }, { connectionId: 'cardbush' },
  ]);
  const first = ['first', 'cardbush'], second = ['second', 'cardbush'];
  assert.deepEqual(attempts, [[first], [first], [first, second]]);
  assert.deepEqual(await f.select('first'), { connectionId: 'cardbush' });
  assert.equal(attempts.length, 3, 'reselecting the same browser does not rewrite a saved route');
  assert.deepEqual(await f.read(), { version: 1, routes: [first, second] });
  assert.deepEqual(await fs.promises.readdir(f.root), ['routes.json']);
  const restarted = f.restart();
  for (const scope of ['first', 'second']) assert.equal(restarted.environment(scope).selected, 'cardbush');
  assert.equal(restarted.environment('unrelated').selected, null);
});

test('a failed route write preserves the active browser and leaves subsequent selections usable', async t => {
  const externalCalls = [];
  const f = await routeFixture(t, async (method, params) => {
    externalCalls.push([method, params]);
    return { connectionId: params.connectionId };
  });
  await f.select('saved');
  const release = t.mock.method(f.browser, 'release');
  const replace = t.mock.method(fs.promises, 'rename', async () => {
    throw Object.assign(new Error('Persistent filesystem error'), { code: 'EIO' });
  });
  await assert.rejects(f.select('new'), { code: 'EIO' });
  await assert.rejects(f.select('saved', 'chrome'), { code: 'EIO' });
  assert.equal(f.router.environment('new').selected, null);
  assert.equal(f.router.environment('saved').selected, 'cardbush');
  assert.equal(release.mock.callCount(), 0);
  assert.deepEqual(externalCalls, [['browser.select', { scopeId: 'saved', connectionId: 'chrome' }]]);
  assert.deepEqual(await f.read(), { version: 1, routes: [['saved', 'cardbush']] });
  assert.deepEqual(await fs.promises.readdir(f.root), ['routes.json']);

  replace.mock.restore();
  assert.deepEqual(await f.select('new'), { connectionId: 'cardbush' });
  assert.deepEqual(await f.select('saved', 'chrome'), { connectionId: 'chrome' });
  assert.equal(release.mock.callCount(), 1);
  assert.deepEqual(await f.read(), { version: 1, routes: [['saved', 'external'], ['new', 'cardbush']] });
});
