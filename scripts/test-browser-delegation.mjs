import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import ts from 'typescript';

function load(file) {
  const exports = {}, require = createRequire(import.meta.url);
  const code = ts.transpileModule(readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  new Function('exports', 'require', code)(exports, name =>
    name.startsWith('./') ? load('electron/' + name.slice(2) + '.ts') : require(name));
  return exports;
}
const { IntegratedBrowser } = load('electron/integratedBrowser.ts');

function fixture({ autoAck = true, actionTimeoutMs, ownerVisible, presentation = page => page } = {}) {
  const owners = [11, 22].map(id => ({ id, isDestroyed: () => false })), guests = new Map();
  const actions = [];
  let nextId = 100;
  function register(tabId, owner = owners[0], url = 'https://example.com/') {
    const guest = Object.assign(new EventEmitter(), { id: ++nextId, tabId, hostWebContents: owner, closed: false,
      isDestroyed() { return this.closed; }, getType: () => 'webview', getURL: () => url, getTitle: () => 'Same URL',
      loading: false, stops: 0, isLoadingMainFrame() { return this.loading; },
      start(next) { this.loading = true; this.emit('did-start-navigation', { url: next, isMainFrame: true }); },
      commit(next) { url = next; this.emit('did-navigate', {}, next); },
      finish() { this.loading = false; this.emit('did-finish-load'); },
      async loadURL(next) { this.start(next); this.commit(next); this.emit('dom-ready'); this.finish(); },
      stop() { this.stops++; },
      debugger: { isAttached: () => false },
      destroy() { this.closed = true; this.emit('destroyed'); } });
    guests.set(guest.id, guest);
    browser.register(owner, { tabId, guestWebContentsId: guest.id });
    return { tabId, id: guest.id, guest };
  }
  const response = action => ({ requestId: action.requestId, pages: (action.tabIds ?? [action.tabId]).map(tabId => {
    const guest = [...guests.values()].find(guest => guest.tabId === tabId && !guest.closed);
    return presentation({ tabId, guestWebContentsId: action.action === 'close' ? null : guest?.id ?? null,
      inWorkspace: Boolean(guest), open: true, active: true, visible: true });
  }) });
  const browser = new IntegratedBrowser({ defaultOwner: () => owners[0], getContents: id => guests.get(id), actionTimeoutMs, ownerVisible,
    action(ownerId, action) {
      actions.push(action);
      if (action.action === 'open') register(action.tabId, owners.find(owner => owner.id === ownerId), action.url);
      if (action.requestId && autoAck) browser.acknowledge(ownerId, response(action));
    } });
  const call = (scopeId, method, params = {}) => browser.request(method, { ...params, scopeId });
  const create = scopeId => { browser.select(scopeId); return call(scopeId, 'tabs.create', { url: 'https://example.com/' }); };
  const list = async scopeId => (await call(scopeId, 'tabs.list')).pages;
  const bind = (scopeId, page, owner = owners[0]) => browser.bind(owner, scopeId, [{ tabId: page.tabId, pageId: String(page.id) }]);
  return { browser, owners, guests, register, call, create, list, bind, actions, response };
}

test('tab binding waits for the owning window to acknowledge the exact referenced guest', async () => {
  const f = fixture({ autoAck: false }), page = f.register('original');
  let settled = false;
  const pending = f.bind('conversation', page).then(result => { settled = true; return result; });
  const receipt = f.response(f.actions.at(-1));
  f.browser.acknowledge(f.owners[1].id, receipt);
  f.browser.acknowledge(f.owners[0].id, { ...receipt, requestId: 'unrelated' });
  f.browser.acknowledge(f.owners[0].id, { ...receipt, pages: [null] });
  f.browser.acknowledge(f.owners[0].id, { ...receipt, pages: [{ ...receipt.pages[0], tabId: 'another-tab' }] });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false, 'foreign, stale or malformed receipts cannot report success');
  f.browser.acknowledge(f.owners[0].id, receipt);
  assert.equal((await pending)[0].id, page.id);
});

test('missing UI acknowledgement fails without opening a replacement', async () => {
  const f = fixture({ autoAck: false, actionTimeoutMs: 20 });
  await assert.rejects(f.bind('conversation', f.register('original')), { code: 'cardbush_presentation_timeout' });
  assert.deepEqual(f.actions.map(action => action.action), ['bind']);
});

test('a pending navigation ignores old DOM notifications, subframes and the commit alone', async () => {
  const f = fixture(), page = await f.create('main'), guest = f.guests.get(page.id);
  const next = 'https://example.com/next';
  let lateFailure, settled = false;
  guest.loadURL = url => {
    guest.start(url);
    return new Promise((_, reject) => { lateFailure = reject; });
  };
  const controller = new AbortController();
  const pending = f.browser.request('tabs.navigate', { scopeId: 'main', tabId: page.id, action: 'url', url: next }, controller.signal)
    .then(result => { settled = true; return result; });
  guest.emit('dom-ready');
  guest.emit('did-start-navigation', { url: next, isMainFrame: false });
  guest.emit('did-frame-navigate', {}, next, 200, 'OK', false);
  guest.emit('did-fail-load', {}, -2, 'failed', next, false);
  guest.emit('did-navigate-in-page', {}, next, false);
  guest.emit('did-finish-load');
  guest.commit(next);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false);
  guest.emit('dom-ready');
  assert.equal((await pending).phase, 'dom_ready');
  controller.abort();
  assert.equal(guest.stops, 0, 'the completed call no longer owns the loading resources');
  lateFailure(Error('interrupted after DOM ready'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await f.list('main'))[0].url, next);
});

test('same-URL replacement before DOM or during presentation never confirms the first document', async () => {
  for (const duringPresentation of [false, true]) {
    const f = fixture({ autoAck: false }), page = f.register('shared'), guest = page.guest;
    const bound = f.bind('main', page);
    f.browser.acknowledge(f.owners[0].id, f.response(f.actions.at(-1)));
    await bound;
    const url = 'https://example.com/article';
    guest.loadURL = next => { guest.start(next); guest.commit(next); return new Promise(() => {}); };
    const pending = f.call('main', 'tabs.navigate', { tabId: page.id, action: 'url', url });
    if (duringPresentation) {
      guest.emit('dom-ready');
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(f.actions.at(-1).action, 'inspect');
    }
    guest.start(url); guest.commit(url); guest.emit('dom-ready');
    if (duringPresentation) f.browser.acknowledge(f.owners[0].id, f.response(f.actions.at(-1)));
    await assert.rejects(pending, { code: 'browser_target_changed' });
    assert.equal(guest.stops, 0);
  }
});

test('in-page history edits during parsing cannot turn a commit into DOM readiness', async () => {
  const f = fixture(), page = await f.create('main'), guest = f.guests.get(page.id);
  const requested = 'https://example.com/article', canonical = requested + '#canonical';
  guest.loadURL = url => { guest.start(url); guest.commit(url); return new Promise(() => {}); };
  const pending = f.call('main', 'tabs.navigate', { tabId: page.id, action: 'url', url: requested });
  const actionsBefore = f.actions.length;
  guest.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true, url: canonical });
  guest.getURL = () => canonical;
  guest.emit('did-navigate-in-page', {}, canonical, true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.actions.length, actionsBefore, 'no presentation request until the main DOM is ready');
  guest.emit('dom-ready');
  const result = await pending;
  assert.equal(result.phase, 'dom_ready');
  assert.equal(result.currentUrl, canonical);
  assert.equal(result.requestedUrl, requested);
});

test('main-frame failure, close and cancellation before DOM never advertise a readable page', async () => {
  for (const cause of ['failed', 'destroyed', 'abort']) {
    const f = fixture(), page = await f.create('main'), guest = f.guests.get(page.id);
    const controller = new AbortController(), url = 'https://example.com/pending';
    guest.loadURL = next => { guest.start(next); guest.commit(next); return new Promise(() => {}); };
    const pending = f.browser.request('tabs.navigate', { scopeId: 'main', tabId: page.id, action: 'url', url }, controller.signal);
    if (cause === 'failed') guest.emit('did-fail-load', {}, -2, 'failed', url, true);
    else if (cause === 'destroyed') guest.destroy();
    else controller.abort();
    guest.emit('dom-ready');
    await assert.rejects(pending, cause === 'abort' ? { name: 'AbortError' } : { code: 'cardbush_navigation_failed' });
    assert.equal(guest.stops, cause === 'abort' ? 1 : 0);
  }
});

test('binding rejects a replacement guest or an unattached page', async () => {
  for (const change of [{ guestWebContentsId: 9000 }, { inWorkspace: false }]) {
    const f = fixture({ presentation: page => ({ ...page, ...change }) });
    await assert.rejects(f.bind('conversation', f.register('original')), { code: 'cardbush_page_not_presented' });
  }
});

test('selected background pages and minimized windows never dispatch a screenshot', async () => {
  for (const options of [{ presentation: page => ({ ...page, active: false, visible: false }) }, { ownerVisible: () => false }]) {
    const f = fixture(options), page = await f.create('conversation');
    assert.equal(page.selected, true);
    assert.equal(page.visible, false);
    await assert.rejects(f.call('conversation', 'debugger.command', { tabId: page.id, command: 'Page.captureScreenshot' }), error =>
      error.code === 'cardbush_page_not_visible' && error.details.inputDispatched === false);
    for (const command of ['Input.dispatchMouseEvent', 'Input.dispatchKeyEvent', 'Input.insertText']) {
      await assert.rejects(f.call('conversation', 'debugger.command', {tabId:page.id, command}), error =>
        error.code === 'cardbush_page_not_interactive' && error.details.inputDispatched === false);
    }
  }
});

test('background creation and selection do not request inspector activation', async () => {
  const f = fixture({ presentation: page => ({ ...page, active: false, visible: false }) });
  const a = await f.create('conversation'), b = await f.create('conversation');
  assert.ok(f.actions.filter(action => action.action === 'open').every(action => action.background === true));
  const selected = await f.call('conversation', 'tabs.activate', {tabId:a.id});
  assert.equal(selected.selected, true);
  assert.equal(selected.active, false);
  assert.equal(selected.visible, false);
  assert.equal(f.actions.at(-1).action, 'inspect');
  await f.call('conversation', 'tabs.activate', {tabId:b.id, bringToFront:true});
  assert.equal(f.actions.at(-1).action, 'activate');
  await f.call('conversation', 'tabs.create', {url:'https://example.com/show', background:false});
  assert.equal(f.actions.findLast(action => action.action === 'open').background, false);
});

test('45 sequential lookups reuse only the same Agent background guest in Assistant and ordinary conversations', async () => {
  const f = fixture({ presentation: page => ({ ...page, active: page.tabId === 'user-tab', visible: page.tabId === 'user-tab' }) });
  const personal = f.register('user-tab', f.owners[0], 'https://example.com/personal');
  for (const parent of ['personal-assistant', 'ordinary-conversation']) {
    await f.bind(parent, personal);
    const child = `${parent}-child`;
    f.browser.inheritScope(parent, child);
    const first = await f.create(child);
    for (let index = 1; index < 45; index++) {
      const result = await f.call(child, 'tabs.create', { url: `https://example.com/research/${index}` });
      assert.equal(result.id, first.id);
      assert.equal(result.reused, true);
      assert.equal(result.visible, false);
      assert.notEqual(result.targetKey, first.targetKey);
    }
    assert.equal((await f.list(parent)).find(page => page.selected).id, personal.id);
    assert.equal((await f.list(child)).length, 2);
    assert.equal(f.browser.matchesReference(f.owners[0].id, first.tabId, first.targetKey), false);
    await assert.rejects(f.call(child, 'tabs.activate', { tabId: first.id, expectedTargetKey: first.targetKey }), { code: 'browser_target_changed' });
  }
  assert.equal(personal.guest.getURL(), 'https://example.com/personal');
  assert.equal(f.actions.filter(action => action.action === 'open').length, 2);
  assert.equal(f.actions.filter(action => action.action === 'activate' || action.action === 'close').length, 0);
});

test('distinct tabs are bounded across siblings; explicit references and the user tab stay intact', async () => {
  const f = fixture({ presentation: page => ({ ...page, active: page.tabId === 'user-tab', visible: page.tabId === 'user-tab' }) });
  const user = f.register('user-tab');
  await f.bind('parent', user);
  const a = 'child-a', b = 'child-b';
  for (const scope of [a, b]) f.browser.inheritScope('parent', scope);
  const first = await f.create(a);
  // Opening a citation protects the original guest from automatic navigation.
  assert.equal(f.browser.matchesReference(f.owners[0].id, first.tabId, first.targetKey), true);
  const outcomes = await Promise.allSettled(Array.from({length: 12}, (_, i) => f.call(i % 2 ? a : b,
    'tabs.create', {url: `https://example.com/compare/${i}`, reuseExisting: false})));
  const added = outcomes.filter(result => result.status === 'fulfilled');
  const rejected = outcomes.filter(result => result.status === 'rejected');
  assert.equal(added.length, 7);
  assert.equal(rejected.length, 5);
  rejected.forEach(result => assert.equal(result.reason.code, 'cardbush_agent_tab_limit'));
  await assert.rejects(f.create(a), { code: 'cardbush_agent_tab_limit' });
  assert.equal((await f.list('parent')).length, 9);
  await f.call('parent', 'tabs.close', { tabId: added[0].value.id });
  assert.notEqual((await f.create(a)).id, first.id);
  assert.equal(f.guests.get(first.id).getURL(), 'https://example.com/');
  assert.equal(f.guests.get(user.id).getURL(), 'https://example.com/');
});

test('concurrent integrated commands wait for background renderer initialization and detach clears control', async () => {
  const f = fixture(), page = await f.create('conversation'), calls = [];
  let attached = false, ready;
  const transport = f.guests.get(page.id).debugger = Object.assign(new EventEmitter(), {
    isAttached: () => attached, attach() { attached = true; },
    detach() { attached = false; this.emit('detach'); },
    sendCommand(command) {
      calls.push(command);
      return command === 'Emulation.setFocusEmulationEnabled' ? new Promise(resolve => { ready = resolve; }) : Promise.resolve({value:'read'});
    },
  });
  const first = f.call('conversation', 'debugger.command', {tabId:page.id, command:'Runtime.evaluate'});
  const second = f.call('conversation', 'debugger.command', {tabId:page.id, command:'Runtime.evaluate'});
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ['Emulation.setFocusEmulationEnabled']);
  ready({});
  await Promise.all([first,second]);
  assert.deepEqual(calls, ['Emulation.setFocusEmulationEnabled','Page.enable','Runtime.evaluate','Runtime.evaluate']);
  assert.equal(transport.listenerCount('message'),1);
  await f.call('conversation','debugger.detachScope');
  assert.equal(attached,false);
  assert.equal(transport.listenerCount('message'),0);
});

test('cancelling a presentation wait ignores a late reply and allows the next request', async () => {
  const f = fixture({ autoAck: false }), page = f.register('original');
  const binding = f.bind('conversation', page);
  f.browser.acknowledge(f.owners[0].id, f.response(f.actions.at(-1)));
  await binding;
  const abort = new AbortController();
  const pending = f.browser.request('tabs.activate', { scopeId: 'conversation', tabId: page.id }, abort.signal);
  const late = f.response(f.actions.at(-1));
  abort.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  f.browser.acknowledge(f.owners[0].id, late);
  const next = f.list('conversation');
  f.browser.acknowledge(f.owners[0].id, f.response(f.actions.at(-1)));
  assert.equal((await next)[0].id, page.id);
});

test('returned pages preserve independent parent and sibling selections during continuations', async () => {
  const f = fixture(), original = await f.create('parent');
  for (const child of ['child-a', 'child-b']) f.browser.inheritScope('parent', child);
  const a = await f.create('child-a'), b = await f.create('child-b');
  assert.equal((await f.list('parent')).find(page => page.selected).id, original.id);
  for (const [child, selected] of [['child-a', a], ['child-b', b]]) {
    f.browser.inheritScope('parent', child);
    const pages = await f.list(child);
    assert.deepEqual(pages.map(page => page.id).sort(), [original.id, a.id, b.id].sort());
    assert.equal(pages.find(page => page.selected).id, selected.id);
  }
  // A new explicit parent @ reference still reaches an existing child.
  await f.bind('parent', original);
  f.browser.inheritScope('parent', 'child-a');
  assert.equal((await f.list('child-a')).find(page => page.selected).id, original.id);
});

test('delegation returns only pages created after the trusted relation, not prior pages or child references', async () => {
  const f = fixture(), prior = await f.create('child'), referenced = f.register('private-reference');
  f.browser.registerDelegation('parent', 'child');
  await f.bind('child', referenced);
  assert.equal(f.browser.hasScope('parent'), false);
  const created = await f.create('child');
  assert.deepEqual((await f.list('parent')).map(page => page.id), [created.id]);
  for (const page of [prior, referenced]) {
    await assert.rejects(f.call('parent', 'tabs.activate', { tabId: page.id }), { code: 'cardbush_page_not_authorized' });
  }
  f.browser.select('unrelated');
  await assert.rejects(f.call('unrelated', 'tabs.activate', { tabId: created.id }), { code: 'cardbush_page_not_authorized' });
});

test('a parent bound in another window stops upward grants at that boundary', async () => {
  const f = fixture(), rootPage = await f.create('root'), otherWindow = f.register('window-two', f.owners[1]);
  f.browser.registerDelegation('root', 'parent');
  await f.bind('parent', otherWindow, f.owners[1]);
  f.browser.registerDelegation('parent', 'child');
  const created = await f.create('child');
  assert.deepEqual((await f.list('parent')).map(page => page.id), [otherWindow.id]);
  assert.deepEqual((await f.list('root')).map(page => page.id), [rootPage.id]);
  assert.deepEqual((await f.list('child')).map(page => page.id), [created.id]);
  await assert.rejects(f.call('parent', 'tabs.activate', { tabId: created.id }), { code: 'cardbush_page_not_authorized' });
});

test('closing a returned page clears grants while keeping other selected pages', async () => {
  const f = fixture(), original = await f.create('parent');
  f.browser.inheritScope('parent', 'child');
  f.browser.inheritScope('child', 'grandchild');
  const created = await f.create('grandchild');
  await f.call('parent', 'tabs.close', { tabId: created.id });
  for (const scope of ['parent', 'child', 'grandchild']) {
    assert.deepEqual((await f.list(scope)).map(page => page.id), [original.id]);
    await assert.rejects(f.call(scope, 'tabs.activate', { tabId: created.id }), {
      code: scope === 'grandchild' ? 'cardbush_page_unavailable' : 'cardbush_page_not_authorized',
    });
  }
  assert.equal((await f.list('parent')).find(page => page.selected).id, original.id);
});

test('UI closure and replacement never retarget returned grants to a new guest at the same URL', async () => {
  const f = fixture();
  f.browser.registerDelegation('parent', 'child');
  const created = await f.create('child');
  f.guests.get(created.id).destroy();
  const replacement = f.register(created.tabId);
  for (const scope of ['parent', 'child']) {
    const snapshot = await f.call(scope, 'tabs.list');
    assert.deepEqual(snapshot.pages, []);
    assert.equal(snapshot.selectedPageId, created.id);
    assert.equal(snapshot.selectionState, 'missing');
    await assert.rejects(f.call(scope, 'tabs.activate', { tabId: created.id }), { code: 'cardbush_page_unavailable' });
    await assert.rejects(f.call(scope, 'tabs.activate', { tabId: replacement.id }), { code: 'cardbush_page_not_authorized' });
  }
});


test('environment observes authorized tabs without binding, presentation or debugger actions', async () => {
  const f = fixture(), a = f.register('mine'), b = f.register('unrelated');
  await f.bind('owner', a);
  await f.bind('other', b);
  const before = f.actions.length;
  const state = f.browser.environment('owner');
  assert.equal(state.bound, true);
  assert.deepEqual(state.tabs.map(tab => tab.tabId), ['mine']);
  assert.equal(state.tabs[0].authorized, true);
  assert.equal(f.actions.length, before);
  assert.deepEqual(f.browser.environment('fresh').tabs, []);
  assert.equal(f.browser.hasScope('fresh'), false);
  assert.doesNotMatch(JSON.stringify(state), /https:|targetKey|guestId/);
});
