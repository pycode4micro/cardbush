import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import ts from 'typescript';
import * as bushProtocol from '@cardbush/bush-protocol';

const cache = new Map();
function load(file) {
  file = resolve(file); if (cache.has(file)) return cache.get(file);
  const exports = {}; cache.set(file, exports);
  const code = ts.transpileModule(readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  new Function('exports', 'require', code)(exports, spec => {
    if (spec === '@cardbush/bush-protocol') return bushProtocol;
    if (!spec.startsWith('.')) return createRequire(file)(spec);
    const target = resolve(dirname(file), spec);
    return load(existsSync(target + '.ts') ? target + '.ts' : resolve(target, 'index.ts'));
  });
  return exports;
}
const { emptyInspectorSessions, inspectorSessionsReducer: reduce, inspectorSession: view, retainedInspectorTabs: retained,
  inspectorTabOwner: owner, localInspectorWorkspace: local, agentInspectorWorkspace: remote,
  PERSONAL_TAB_WORKSPACE: personal } = load('src/features/inspector/inspectorSessions.ts');
const resource = id => ({ id, kind: 'resource', detail: { target: 'https://example.com/' + id } });
const open = (state, workspaceId, id) => reduce(reduce(state, { type: 'tabs', workspaceId, action: { type: 'open', tab: resource(id) } }), { type: 'open-state', workspaceId, update: true });
const act = (state, workspaceId, action) => reduce(state, { type: 'tabs', workspaceId, action });
const { inspectorResourceTab, unusedInspectorStart } = load('src/features/inspector/inspectorTargets.ts');
const { newBrowserTab } = load('src/features/browser/browserStartPage.ts');

test('a collapsed default tab accepts one file, preserves history and handles batched clicks', () => {
  const workspaceId = local('files');
  const start = { ...inspectorResourceTab(newBrowserTab('zh'), workspaceId), defaultStart: true };
  let state = act(emptyInspectorSessions, workspaceId, { type: 'open', tab: start });
  const setOpen = update => { state = reduce(state, { type: 'open-state', workspaceId, update }); };
  const snapshot = () => view(state, workspaceId);
  setOpen(true);
  setOpen(false);
  const reuseStartId = unusedInspectorStart(snapshot().tabs, {});
  assert.equal(reuseStartId, start.id);
  const first = inspectorResourceTab({ target: 'D:/reports/cases.xlsx' }, workspaceId);
  const second = inspectorResourceTab({ target: 'D:/reports/notes.md' }, workspaceId);
  const click = tab => {
    state = reduce(state, { type: 'tabs', workspaceId, action: { type: 'open', tab }, reuseStartId });
    setOpen(true);
  };
  click(first);
  assert.deepEqual(snapshot().tabs.map(tab => tab.id), [start.id]);
  assert.equal(snapshot().tabs[0].pageId, first.id);
  assert.equal(snapshot().tabs[0].detail.target, first.detail.target);
  assert.equal(snapshot().open, true);
  click(second);
  assert.deepEqual(snapshot().tabs.map(tab => tab.detail.target), [first.detail.target, second.detail.target]);
  assert.equal(snapshot().activeId, second.id);
  click(first);
  assert.equal(snapshot().activeId, start.id);
  assert.equal(snapshot().tabs.length, 2);
  state = act(state, workspaceId, { type: 'close', ids: new Set([second.id]) });
  state = reduce(state, { type: 'start-history', tabId: start.id, step: 'back' });
  assert.equal(snapshot().tabs[0].detail.target, 'about:blank');
  assert.equal(unusedInspectorStart(snapshot().tabs, {}), undefined, 'a forward entry is not a placeholder');
  state = reduce(state, { type: 'start-history', tabId: start.id, step: 'forward' });
  assert.equal(snapshot().tabs[0].detail.target, first.detail.target);
});

test('only an unused default start page is eligible, even when the original target remains blank', () => {
  const manual = inspectorResourceTab(newBrowserTab('en'), local('files'));
  const start = { ...manual, defaultStart: true };
  const candidate = navigation => unusedInspectorStart([start], { [start.id]: { url: 'about:blank', ...navigation } });
  assert.equal(candidate({}), start.id);
  assert.equal(candidate({ loading: true }), start.id, 'the initial guest may still be attaching');
  assert.equal(unusedInspectorStart([manual], {}), undefined);
  assert.equal(unusedInspectorStart([start, resource('other')], {}), undefined);
  for (const navigation of [{ url: 'https://example.org/' }, { canGoBack: true }, { canGoForward: true },
    { loading: true, guestWebContentsId: 12 }]) assert.equal(candidate(navigation), undefined);
});

test('an implicit file open leaves locks, neighbors, other sessions and non-file targets alone', () => {
  const workspaceId = local('a');
  const start = { ...inspectorResourceTab(newBrowserTab('en'), workspaceId), defaultStart: true };
  const state = act(emptyInspectorSessions, workspaceId, { type: 'open', tab: start });
  const locked = reduce(state, { type: 'toggle-lock', id: start.id });
  const file = inspectorResourceTab({ target: 'file:///C:/notes.md' }, workspaceId);
  const click = (current, tab, owner = workspaceId) => reduce(current, {
    type: 'tabs', workspaceId: owner, action: { type: 'open', tab }, reuseStartId: start.id,
  });
  for (const [current, tab] of [[locked, file], [open(state, workspaceId, 'other'), file], [state, resource('web')]]) {
    const before = view(current, workspaceId).tabs;
    assert.deepEqual(view(click(current, tab), workspaceId).tabs, [...before, tab]);
  }
  const other = local('b');
  const shared = click(locked, inspectorResourceTab(file.detail, other), other);
  assert.deepEqual(view(shared, workspaceId).tabs, [start]);
  assert.equal(view(shared, other).tabs.length, 2);
  assert.equal(view(click(state, file), workspaceId).tabs[0].pageId, file.id);
});

test('a stale start id cannot consume a new blank tab, a background open, or another workspace', () => {
  const workspaceId = local('a');
  const blank = () => ({ ...inspectorResourceTab(newBrowserTab('zh'), workspaceId), defaultStart: true });
  const start = blank(), replacement = blank();
  const initial = act(emptyInspectorSessions, workspaceId, { type: 'open', tab: start });
  const closed = act(initial, workspaceId, { type: 'close', ids: new Set([start.id]) });
  const reopened = act(closed, workspaceId, { type: 'open', tab: replacement });
  const click = (state, target, activate = true, owner = workspaceId) => reduce(state, {
    type: 'tabs', workspaceId: owner, reuseStartId: start.id,
    action: { type: 'open', activate, tab: inspectorResourceTab({ target }, owner) },
  });
  const path = 'ssh://worker-a/reports/quarter%201.xlsx';
  const other = remote('worker-b', 'a');
  const cross = click(initial, path, true, other);
  assert.deepEqual(view(cross, workspaceId).tabs, [start]);
  assert.equal(view(cross, other).tabs[0].detail.target, path);
  const background = view(click(initial, path, false), workspaceId);
  assert.deepEqual(background.tabs[0], start);
  assert.equal(background.activeId, start.id);
  assert.equal(background.tabs[1].detail.target, path);
  assert.deepEqual(view(click(reopened, path), workspaceId).tabs[0], replacement);
  for (const target of [path, '/tmp/notes #1.md', 'cardbush-file://office-preview/?path=C%3A%5Cwork%5Cnotes.xlsx']) {
    const [tab, extra] = view(click(initial, target), workspaceId).tabs;
    assert.equal(extra, undefined);
    assert.equal(tab.id, start.id);
    assert.equal(tab.detail.target, target);
  }
  for (const target of ['https://example.org/report.xlsx', 'about:blank', 'blob:local/preview.pdf']) {
    assert.deepEqual(view(click(initial, target), workspaceId).tabs[0], start);
  }
});

test('a personal tab never joins a conversation or inherits its locked tabs', () => {
  const assistant = local('personal-assistant'), draft = local(''), chat = local('chat');
  let state = open(open(open(emptyInspectorSessions, personal, 'user'), assistant, 'agent'), draft, 'draft');
  state = reduce(state, { type: 'toggle-lock', id: 'agent' });
  assert.deepEqual(view(state, personal).tabs.map(tab => tab.id), ['user']);
  assert.deepEqual(view(state, chat).tabs.map(tab => tab.id), ['agent']);
  assert.equal(reduce(state, { type: 'toggle-lock', id: 'user' }), state);
  assert.equal(reduce(state, { type: 'bind-browser', workspaceId: assistant, ids: ['user'] }), state);
  assert.equal(reduce(state, { type: 'bind-browser', workspaceId: personal, ids: ['agent'] }), state);
  assert.equal(act(state, assistant, { type: 'close', ids: new Set(['user']) }), state);
  assert.equal(act(state, personal, { type: 'close', ids: new Set(['agent']) }), state);
  const own = state.workspaces[personal];
  state = reduce(state, { type: 'adopt-draft', from: draft, to: chat });
  state = reduce(state, { type: 'delete-workspace', workspaceId: chat, draftId: draft });
  assert.equal(state.workspaces[personal], own);
  assert.equal(owner(state, 'user'), personal);
  assert.deepEqual(retained(state).map(tab => tab.id), ['user', 'agent']);
});

test('application splits share retained tabs but open independently of each other and the conversation', () => {
  const workspaceId = local('one');
  let state = act(emptyInspectorSessions, workspaceId, { type: 'open', tab: resource('example') });
  state = reduce(state, { type: 'open-state', workspaceId, page: 'explore', update: true });
  assert.equal(view(state, workspaceId, 'explore').open, true);
  assert.equal(view(state, workspaceId, 'plugins').open, false);
  assert.equal(view(state, workspaceId).open, false);
  assert.equal(view(state, workspaceId, 'explore').tabs, view(state, workspaceId).tabs);
  state = act(state, workspaceId, { type: 'close', ids: new Set(['example']) });
  assert.equal(view(state, workspaceId, 'explore').open, false, 'closing the last guest clears its page splits');
});

test('closing and binding pages preserve unaffected workspaces, including when locks are visible', () => {
  const ids = [local('first'), local('second'), remote('host', 'first')];
  let state = ids.reduce((current, id, index) => open(current, id, 'tab-' + index), emptyInspectorSessions);
  state = reduce(state, { type: 'toggle-lock', id: 'tab-0' });
  const moved = reduce(state, { type: 'bind-browser', workspaceId: ids[0], ids: ['tab-1', 'tab-1'] });
  assert.equal(moved.workspaces[ids[2]], state.workspaces[ids[2]]);
  assert.deepEqual(moved.workspaces[ids[0]].tabs.map(tab => tab.id), ['tab-0', 'tab-1']);
  const closed = act(moved, ids[1], { type: 'close', ids: new Set(['tab-0']) });
  assert.equal(closed.workspaces[ids[2]], state.workspaces[ids[2]]);
  assert.equal(view(closed, ids[1]).open, false, 'closing the last shared tab collapses the empty pane');
  assert.equal(view(closed, ids[0]).tabs, closed.workspaces[ids[0]].tabs);
});

test('deleting a conversation drops its private pages and keeps locks reachable on the same host', () => {
  const a = remote('first', 'conversation'), b = remote('second', 'conversation'), draft = remote('first', '');
  let state = open(open(open(emptyInspectorSessions, a, 'private'), a, 'keep'), b, 'unrelated');
  state = reduce(state, { type: 'toggle-lock', id: 'keep' });
  const next = reduce(state, { type: 'delete-workspace', workspaceId: a, draftId: draft });
  assert.equal(next.workspaces[a], undefined);
  assert.equal(owner(next, 'private'), undefined);
  assert.equal(owner(next, 'keep'), draft);
  assert.equal(next.workspaces[b], state.workspaces[b]);
  assert.ok(next.lockedIds.has('keep'));
});

test('start-page navigation preserves the source slot and opens additional files in the background', () => {
  const workspaceId = local('a'), tabId = 'blank';
  let state = open(open(open(emptyInspectorSessions, workspaceId, 'left'), workspaceId, tabId), workspaceId, 'right');
  state = act(state, workspaceId, { type: 'activate', id: tabId });
  const navigate = (current, pages) => reduce(current, { type: 'navigate-start', workspaceId, tabId, pages });
  const file = { id: 'file:notes', kind: 'resource', detail: { target: 'C:/notes.md' } };
  const extra = { id: 'file:more', kind: 'resource', detail: { target: 'C:/more.txt' } };
  assert.equal(navigate(state, []), state, 'cancelling the file picker preserves the start page');
  const closed = act(state, workspaceId, { type: 'close', ids: new Set([tabId]) });
  assert.equal(navigate(closed, [file, extra]), closed, 'a late file selection cannot resurrect a closed tab');
  state = navigate(state, [file, extra]);
  const result = view(state, workspaceId);
  assert.deepEqual(result.tabs.map(tab => tab.id), ['left', tabId, 'right', extra.id]);
  assert.equal(result.activeId, tabId);
  assert.deepEqual(result.tabs[1].detail, file.detail, 'the former start-page title is discarded');
  assert.equal(navigate(state, [extra]), state, 'a second picker cannot replace the newly opened file');
  state = act(state, workspaceId, { type: 'open', tab: file });
  assert.equal(view(state, workspaceId).activeId, tabId);
  assert.equal(view(state, workspaceId).tabs.length, 4, 'reopening the same file reuses its preview');
  state = open(state, workspaceId, 'another-start');
  const neighbor = view(state, workspaceId).tabs[1];
  state = reduce(state, { type: 'navigate-start', workspaceId, tabId: 'another-start', pages: [file] });
  assert.equal(view(state, workspaceId).activeId, 'another-start', 'an explicit click opens in this slot even with the same file alongside');
  assert.equal(view(state, workspaceId).tabs[1], neighbor, 'the already open preview is retained in its original slot');
});

test('history opens in the clicked shared tab and remains reachable through its ordinary history ID', () => {
  let state = open(open(emptyInspectorSessions, 'a', 'blank'), 'b', 'neighbor');
  state = reduce(state, { type: 'toggle-lock', id: 'blank' });
  const history = { id: 'history:b', kind: 'history', detail: { kind: 'turn-history', sessionId: 'b' }, title: 'History' };
  state = reduce(state, { type: 'navigate-start', workspaceId: 'b', tabId: 'blank', pages: [history] });
  assert.equal(owner(state, 'blank'), 'a');
  assert.deepEqual(view(state, 'b').tabs.map(tab => tab.id), ['neighbor', 'blank']);
  state = act(state, 'b', { type: 'open', tab: { ...history, detail: { ...history.detail, turnId: 'turn' } } });
  assert.equal(view(state, 'b').activeId, 'blank');
  assert.equal(view(state, 'a').tabs[0].detail.turnId, 'turn');
  assert.equal(retained(state).length, 2);
  const step = (current, direction) => reduce(current, { type: 'start-history', tabId: 'blank', step: direction });
  state = step(state, 'back');
  const start = view(state, 'b').tabs.find(tab => tab.id === 'blank');
  assert.equal(start.detail.target, 'about:blank');
  assert.equal(start.forwardPage.detail.turnId, 'turn', 'forward remembers the history detail last displayed');
  assert.equal(step(state, 'back'), state, 'no second local back entry at the start page');
  assert.equal(owner(state, 'blank'), 'a');
  state = step(state, 'forward');
  assert.equal(view(state, 'a').tabs[0].detail.turnId, 'turn');
  assert.equal(view(state, 'b').activeId, 'blank');
  assert.equal(retained(state).length, 2);
  state = step(state, 'back');
  const file = { id: 'notes', kind: 'resource', detail: { target: 'C:/notes.txt' } };
  state = reduce(state, { type: 'navigate-start', workspaceId: 'b', tabId: 'blank', pages: [file] });
  state = step(state, 'back');
  assert.equal(view(state, 'a').tabs[0].forwardPage.pageId, 'notes', 'choosing a different destination replaces the old forward entry');
  const closed = act(state, 'b', { type: 'close', ids: new Set(['blank']) });
  assert.equal(step(closed, 'forward'), closed, 'a closed tab cannot be restored by a stale forward action');
});

test('background browser tabs are retained without selecting a tab or opening the inspector', () => {
  let state = act(emptyInspectorSessions, 'one', {type:'open', tab:resource('background'), activate:false});
  assert.equal(state.workspaces.one.activeId, '');
  assert.equal(view(state, 'one').open, false);
  assert.deepEqual(retained(state).map(tab => tab.id), ['background']);
  state = open(state, 'one', 'personal');
  state = act(state, 'one', {type:'open', tab:resource('background'), activate:false});
  state = act(state, 'one', {type:'open', tab:resource('another'), activate:false});
  assert.equal(view(state, 'one').activeId, 'personal');
  assert.equal(view(state, 'one').open, true);
  state = act(state, 'one', {type:'activate', id:'background'});
  assert.equal(view(state, 'one').activeId, 'background');
  state = reduce(state, {type:'toggle-lock', id:'background'});
  state = act(state, 'two', {type:'open', tab:resource('quiet'), activate:false});
  assert.equal(view(state, 'two').activeId, 'background', 'a visible shared tab is preserved in a new workspace');
});

for (const collapsed of [false, true]) test(`first-send adoption retains draft tabs, selection and panel state (collapsed: ${collapsed})`, () => {
  const draft = local(''), session = local('created');
  let state = open(open(open(emptyInspectorSessions, draft, 'one'), draft, 'two'), local('other'), 'foreign');
  state = reduce(state, { type: 'toggle-lock', id: 'one' });
  state = act(state, draft, { type: 'activate', id: 'one' });
  state = reduce(state, { type: 'open-state', workspaceId: draft, update: !collapsed });
  state = open(state, session, 'early-background');
  const original = retained(state), other = state.workspaces[local('other')];
  state = reduce(state, { type: 'adopt-draft', from: draft, to: session });
  assert.deepEqual(view(state, session).tabs.map(tab => tab.id), ['one', 'two', 'early-background']);
  assert.equal(view(state, session).activeId, 'one');
  assert.equal(view(state, session).open, !collapsed);
  assert.equal(state.workspaces[draft], undefined, 'the next blank chat cannot inherit adopted pages');
  assert.equal(state.workspaces[local('other')], other);
  assert.equal(owner(state, 'one'), session, 'a draft-owned locked page also gets its real owner');
  for (const tab of original) assert.equal(retained(state).find(item => item.id === tab.id), tab, 'never recreate a guest');
  const repeated = reduce(state, { type: 'adopt-draft', from: draft, to: session });
  assert.equal(repeated, state, 'repeated preparation is a no-op once the draft was consumed');
});

test('draft adoption is scoped to its host and moves layout objects without copying them', () => {
  const { adoptInspectorSessionState } = load('src/features/inspector/inspectorSessions.ts');
  const draft = remote('host-a', ''), session = remote('host-a', 'created');
  let state = open(open(open(emptyInspectorSessions, local(''), 'local'), remote('host-b', ''), 'remote-b'), draft, 'remote-a');
  state = reduce(state, { type: 'adopt-draft', from: draft, to: session });
  assert.equal(owner(state, 'local'), local(''));
  assert.equal(owner(state, 'remote-b'), remote('host-b', ''));
  assert.equal(owner(state, 'remote-a'), session);
  const layout = { kind: 'page', id: 'remote-a' }, values = { [draft]: layout, [local('')]: null };
  const adopted = adoptInspectorSessionState(values, { from: draft, to: session });
  assert.equal(adopted[session], layout);
  assert.equal(Object.hasOwn(adopted, draft), false);
  assert.equal(adopted[local('')], null);
  assert.equal(values[draft], layout, 'state updates do not mutate earlier snapshots');
});

test('explicit browser references move original resources out of the draft and retain locked ownership', () => {
  let state = open(open(open(emptyInspectorSessions, local(''), 'referenced'), local(''), 'unrelated'), local('other'), 'locked');
  state = reduce(state, { type: 'toggle-lock', id: 'locked' });
  state = open(state, local('new-conversation'), 'blank');
  const original = retained(state).find(tab => tab.id === 'referenced');
  state = reduce(state, { type: 'bind-browser', workspaceId: local('new-conversation'), ids: ['referenced', 'locked'] });
  assert.equal(view(state, local('new-conversation')).activeId, 'referenced');
  assert.equal(view(state, local('new-conversation')).open, true);
  assert.equal(owner(state, 'referenced'), local('new-conversation'));
  assert.equal(retained(state).find(tab => tab.id === 'referenced'), original, 'same tab object, no recreated URL');
  assert.equal(owner(state, 'locked'), local('other'), 'locks retain their owner');
  assert.deepEqual(state.workspaces[local('')].tabs.map(tab => tab.id), ['unrelated']);
  assert.equal(retained(state).length, 4, 'binding creates no duplicate pages');
  state = reduce(state, { type: 'toggle-lock', id: 'locked' });
  assert.deepEqual(view(state, local('new-conversation')).tabs.map(tab => tab.id), ['blank', 'referenced']);
});

test('local, assistant and remote conversations keep independent tabs, selection and collapsed state', () => {
  const scopes = [local('a'), local('b'), local('personal-assistant'), remote('host-a', 'a'), remote('host-b', 'a')];
  assert.equal(new Set(scopes).size, scopes.length);
  let state = emptyInspectorSessions;
  scopes.forEach((scope, index) => { state = open(state, scope, 'page-' + index); });
  state = open(state, scopes[0], 'a-second');
  state = act(state, scopes[0], { type: 'activate', id: 'page-0' });
  state = reduce(state, { type: 'open-state', workspaceId: scopes[1], update: false });
  for (const [index, scope] of scopes.entries()) {
    assert.equal(view(state, scope).activeId, 'page-' + index);
    assert.equal(view(state, scope).open, index !== 1);
  }
  assert.equal(retained(state).length, 6);
  assert.equal(view(state, local('fresh')).tabs.length, 0);
});

test('locked pages cross conversations without moving ownership or duplicating their instance', () => {
  let state = open(emptyInspectorSessions, 'a', 'shared');
  state = reduce(state, { type: 'toggle-lock', id: 'shared' });
  assert.deepEqual(view(state, 'fresh').tabs.map(tab => tab.id), ['shared']);
  assert.equal(view(state, 'fresh').open, true);
  state = open(state, 'b', 'b-only');
  state = act(state, 'b', { type: 'open', tab: resource('shared') });
  assert.equal(owner(state, 'shared'), 'a');
  assert.equal(retained(state).length, 2);
  assert.equal(view(state, 'b').activeId, 'shared');
  state = reduce(state, { type: 'toggle-lock', id: 'shared' });
  assert.deepEqual(view(state, 'b').tabs.map(tab => tab.id), ['b-only']);
  assert.equal(view(state, 'b').activeId, 'b-only');
  assert.equal(view(state, 'a').activeId, 'shared');
  assert.equal(retained(state).length, 2, 'unlocking never disposes the original page');
});

test('background actions update their own workspace; close-all keeps other conversations alive', () => {
  let state = open(open(emptyInspectorSessions, 'a', 'a-only'), 'b', 'b-only');
  state = open(state, 'a', 'background');
  assert.equal(view(state, 'b').activeId, 'b-only');
  state = act(state, 'b', { type: 'close', ids: new Set(view(state, 'b').tabs.map(tab => tab.id)) });
  assert.equal(view(state, 'b').open, false);
  assert.deepEqual(view(state, 'a').tabs.map(tab => tab.id), ['a-only', 'background']);
  state = reduce(state, { type: 'toggle-lock', id: 'background' });
  assert.equal(view(state, 'b').open, false, 'an explicit collapse survives lock changes elsewhere');
  state = act(state, 'b', { type: 'close', ids: new Set(['background']) });
  assert.deepEqual(view(state, 'a').tabs.map(tab => tab.id), ['a-only']);
  assert.equal(state.lockedIds.size, 0);
});

test('a globally saved preset creates separate live panes per conversation and reuses locks', () => {
  const { restoreInspectorLayout } = load('src/features/inspector/savedInspectorLayouts.ts');
  const saved = { id: 'preset', name: 'Research', pages: ['one', 'two'].map(id => ({ id, detail: resource(id).detail })),
    layout: { kind: 'split', axis: 'x', ratio: .6, first: { kind: 'page', id: 'one' }, second: { kind: 'page', id: 'two' } } };
  const a = restoreInspectorLayout(saved, [], {}, local('a')), b = restoreInspectorLayout(saved, [], {}, local('b'));
  assert.equal(new Set([...a.tabs, ...b.tabs].map(tab => tab.id)).size, 4);
  const repeat = restoreInspectorLayout(saved, a.tabs, {}, local('a'));
  assert.equal(repeat.tabs[0], a.tabs[0]);
  const withLock = restoreInspectorLayout(saved, [a.tabs[0]], {}, local('b'));
  assert.equal(withLock.tabs[0], a.tabs[0], 'an explicitly shared page keeps its original live instance');
});

test('an explicitly opened host portal can be viewed from either conversation without duplicate mounts', () => {
  const portal = { id: 'ssh-desktop:host-a', kind: 'conversation', title: 'Desktop' };
  let state = act(emptyInspectorSessions, 'a', { type: 'open', tab: portal });
  assert.equal(view(state, 'b').tabs.length, 0, 'portals do not appear in other conversations automatically');
  state = act(state, 'b', { type: 'open', tab: portal });
  assert.equal(view(state, 'b').activeId, portal.id);
  assert.equal(retained(state).length, 1, 'the same context portal has a single DOM outlet');
  state = act(state, 'b', { type: 'close', ids: new Set([portal.id]) });
  assert.equal(view(state, 'a').activeId, portal.id);
  assert.equal(retained(state).length, 1);
  state = act(state, 'b', { type: 'open', tab: portal });
  state = reduce(state, { type: 'dispose', ids: new Set([portal.id]) });
  assert.equal(retained(state).length, 0, 'host teardown removes its portal from every referencing conversation');
});

for (const parentSelected of [true, false]) test(`browser actions belong to the root conversation when the ${parentSelected ? 'parent' : 'child'} first selects a browser`, async () => {
  const { IntegratedBrowser } = load('electron/integratedBrowser.ts');
  const actions = [], guests = new Map();
  let state = open(emptyInspectorSessions, local('unrelated'), 'unrelated-page');
  const owner = { id: 11, isDestroyed: () => false };
  let nextId = 30;
  const browser = new IntegratedBrowser({ defaultOwner: () => owner, getContents: id => guests.get(id), action: (_ownerId, action) => {
    actions.push(action);
    const workspace = local(action.sessionId);
    if (action.action === 'open') state = open(state, workspace, action.tabId);
    else if (action.action !== 'inspect') state = act(state, workspace, action.action === 'close'
      ? { type: 'close', ids: new Set([action.tabId]) } : { type: 'activate', id: action.tabId });
    if (action.action === 'open') {
      let currentUrl = action.url;
      const guest = Object.assign(new EventEmitter(), { id: ++nextId, tabId: action.tabId, hostWebContents: owner, isDestroyed: () => false, getType: () => 'webview', getURL: () => currentUrl,
        async loadURL(url) {
          this.emit('did-start-navigation', { url, isMainFrame: true });
          currentUrl = url; this.emit('did-navigate', {}, url); this.emit('dom-ready'); this.emit('did-finish-load');
        },
        getTitle: () => 'Background', isLoadingMainFrame: () => false, debugger: { isAttached: () => false } });
      guests.set(guest.id, guest); browser.register(owner, { tabId: action.tabId, guestWebContentsId: guest.id });
    }
    if (action.requestId) browser.acknowledge(owner.id, { requestId: action.requestId, pages: (action.tabIds ?? [action.tabId]).map(tabId => {
      const exists = retained(state).some(tab => tab.id === tabId);
      return { tabId, guestWebContentsId: exists ? [...guests.values()].find(guest => guest.tabId === tabId)?.id ?? null : null,
        inWorkspace: view(state, workspace).tabs.some(tab => tab.id === tabId), open: false, active: view(state, workspace).activeId === tabId, visible: false };
    }) });
  } });
  if (parentSelected) browser.select('parent');
  assert.equal(browser.inheritScope('parent', 'child'), parentSelected);
  assert.equal(browser.inheritScope('child', 'grandchild'), parentSelected);
  browser.select('grandchild');
  assert.equal(browser.hasScope('parent'), parentSelected, 'UI ownership never creates parent browser grants');
  const page = await browser.request('tabs.create', { scopeId: 'grandchild', url: 'https://example.com/' });
  for (const scopeId of ['parent', 'child', 'grandchild']) {
    assert.deepEqual((await browser.request('tabs.list', { scopeId })).pages.map(page => page.id), [page.id], 'created pages return to every trusted ancestor');
  }
  assert.equal(view(state, local('parent')).activeId, page.tabId, 'the page appears in the root inspector');
  assert.equal(view(state, local('grandchild')).tabs.length, 0, 'no hidden child workspace is created');
  assert.equal(view(state, local('unrelated')).activeId, 'unrelated-page', 'background work does not take over another conversation');
  await browser.request('tabs.activate', { scopeId: 'grandchild', tabId: page.id, bringToFront: true });
  await browser.request('tabs.close', { scopeId: 'grandchild', tabId: page.id });
  for (const scopeId of ['parent', 'child', 'grandchild']) {
    assert.deepEqual((await browser.request('tabs.list', { scopeId })).pages, [], 'explicit close removes the shared page from all granted scopes');
  }
  assert.deepEqual(actions.filter(action => action.action !== 'inspect').map(action => [action.action, action.sessionId]), [['open', 'parent'], ['activate', 'parent'], ['close', 'parent']]);
  assert.equal(view(state, local('parent')).tabs.length, 0);
});

test('trusted browser delegation rejects reparenting and cycles without granting pages', () => {
  const { IntegratedBrowser } = load('electron/integratedBrowser.ts');
  const browser = new IntegratedBrowser({ defaultOwner: () => null, getContents: () => undefined, action() {} });
  browser.registerDelegation('parent', 'child');
  browser.registerDelegation('parent', 'child');
  browser.registerDelegation('child', 'grandchild');
  assert.throws(() => browser.registerDelegation('other', 'child'), { code: 'cardbush_scope_parent_changed' });
  assert.throws(() => browser.registerDelegation('grandchild', 'parent'), { code: 'cardbush_scope_cycle' });
  assert.throws(() => browser.registerDelegation('parent', 'parent'), /Invalid browser delegation/);
  for (const id of ['parent', 'child', 'grandchild', 'other']) assert.equal(browser.hasScope(id), false);
});

test('locking remote and task portals shares the same page and disposal removes all references', () => {
  const portal = { id: 'agent-review:host-a:session-a', kind: 'conversation', title: 'Remote review' };
  let state = act(emptyInspectorSessions, remote('host-a', 'session-a'), { type: 'open', tab: portal });
  state = reduce(state, { type: 'toggle-lock', id: portal.id });
  assert.equal(view(state, local('a')).activeId, portal.id);
  assert.equal(view(state, remote('host-b', 'session-a')).activeId, portal.id);
  assert.equal(retained(state).length, 1);
  state = act(state, local('a'), { type: 'open', tab: { ...portal, title: 'Updated remote review' } });
  assert.equal(retained(state)[0].title, 'Updated remote review');
  assert.equal(state.workspaces[local('a')].tabs.length, 0, 'selecting a lock never adopts the remote portal');
  state = reduce(state, { type: 'toggle-lock', id: portal.id });
  assert.equal(view(state, local('a')).tabs.length, 0);
  assert.equal(retained(state).length, 1, 'unlock retains the original remote portal');
  state = reduce(state, { type: 'toggle-lock', id: portal.id });
  state = act(state, local('a'), { type: 'close', ids: new Set([portal.id]) });
  assert.equal(retained(state).length, 0, 'closing a locked portal releases it everywhere');
  assert.equal(state.lockedIds.size, 0);
});
