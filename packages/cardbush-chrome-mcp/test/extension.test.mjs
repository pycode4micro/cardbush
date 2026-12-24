import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';

const SCOPE_A = { scopeId: 'session-a', scopeTitle: 'Login check' };
const SCOPE_B = { scopeId: 'session-b', scopeTitle: 'Billing check' };

test('MV3 worker isolates sessions and recovers screenshot timeouts without overlapping captures', async (t) => {
  const workerPath = path.resolve(
    import.meta.dirname,
    '../../../assets/plugins/browser/extension/background.js',
  );
  const source = (await Promise.all(['downloads.js', 'consent-window.js', 'i18n.js', 'background.js'].map(file => readFile(path.join(path.dirname(workerPath), file), 'utf8')))).join('\n');
  const nativeMessages = event();
  const nativeDisconnects = event();
  const runtimeMessages = event();
  const posted = [];
  const alarms = [];
  const stored = { cardbushConnectorEnabled: true, cardbushConnectorPairingV2: 'saved-pairing' };
  const sessionStored = { cardbushConnectorEnabled: true };
  const attached = new Set();
  const focusedWindows = [], debuggerCommands = [];
  const consentWindows = [];
  const screenshotTimers = new Set();
  const groups = new Map();
  const tabs = [
    tab(11, 1, false, 'Other window', 'https://other.example/'),
    tab(22, 2, true, 'Personal tab', 'https://focused.example/path'),
  ];
  let activeTabId = 22;
  let nextTabId = 33;
  let nextGroupId = 100;
  let nativeDisconnectCalled = false;
  const nativePort = {
    onMessage: nativeMessages,
    onDisconnect: nativeDisconnects,
    postMessage: (message) => posted.push(structuredClone(message)),
    disconnect: () => { nativeDisconnectCalled = true; },
  };

  const chrome = {
    runtime: {
      id: 'fixture', getURL: file => `chrome-extension://fixture/${file}`,
      lastError: undefined,
      connectNative: (name) => {
        assert.equal(name, 'com.cardbush.browser_connector');
        return nativePort;
      },
      getManifest: () => ({ version: 'test-version' }),
      onInstalled: event(),
      onStartup: event(),
      onMessage: runtimeMessages,
    },
    alarms: {
      onAlarm: event(),
      clear: async () => true,
      create: (name, options) => alarms.push({ name, options }),
    },
    tabs: {
      onRemoved: event(),
      query: async (query) => query?.active && (query.lastFocusedWindow || query.currentWindow)
        ? tabs.filter((candidate) => candidate.id === activeTabId)
        : query?.groupId != null ? tabs.filter(candidate => candidate.groupId === query.groupId) : tabs,
      get: async (tabId) => requiredTab(tabs, tabId),
      update: async (tabId, update) => {
        const candidate = requiredTab(tabs, tabId);
        if (update.active) setActiveTab(tabs, candidate, (value) => { activeTabId = value; });
        Object.assign(candidate, update);
        return candidate;
      },
      create: async ({ url, active = true }) => {
        const candidate = tab(nextTabId++, 2, active, '', url);
        tabs.push(candidate);
        if (active) setActiveTab(tabs, candidate, (value) => { activeTabId = value; });
        return candidate;
      },
      duplicate: async (tabId) => {
        const sourceTab = requiredTab(tabs, tabId);
        const candidate = {
          ...sourceTab,
          id: nextTabId++,
          active: true,
          groupId: -1,
          title: `${sourceTab.title} copy`,
        };
        tabs.push(candidate);
        setActiveTab(tabs, candidate, (value) => { activeTabId = value; });
        return candidate;
      },
      group: async ({ groupId, tabIds }) => {
        const ids = Array.isArray(tabIds) ? tabIds : [tabIds];
        const candidates = ids.map((tabId) => requiredTab(tabs, tabId));
        const targetGroupId = groupId ?? nextGroupId++;
        const windowId = candidates[0].windowId;
        if (!groups.has(targetGroupId)) {
          groups.set(targetGroupId, {
            id: targetGroupId,
            windowId,
            title: '',
            color: 'grey',
            collapsed: false,
          });
        }
        for (const candidate of candidates) {
          assert.equal(candidate.windowId, windowId);
          candidate.groupId = targetGroupId;
        }
        return targetGroupId;
      },
      remove: async (tabId) => {
        const index = tabs.findIndex((candidate) => candidate.id === tabId);
        if (index >= 0) tabs.splice(index, 1);
      },
      goBack: async () => undefined,
      goForward: async () => undefined,
      reload: async () => undefined,
    },
    tabGroups: {
      onRemoved: event(),
      get: async (groupId) => requiredGroup(groups, groupId),
      update: async (groupId, update) => Object.assign(requiredGroup(groups, groupId), update),
    },
    i18n: { getUILanguage: () => 'en' },
    windows: { onRemoved: event(), remove: async () => {}, create: async options => {
      consentWindows.push(options); return { id: 9, tabs: [{ id: 9000 + consentWindows.length }] };
    }, update: async (id, update) => { focusedWindows.push({ id, ...update }); } },
    debugger: {
      onEvent: event(),
      onDetach: event(),
      attach: async ({ tabId }) => { attached.add(tabId); },
      detach: async ({ tabId }) => { attached.delete(tabId); },
      sendCommand: async (target, command, params) => { debuggerCommands.push({ ...target, command, params }); return { command, accepted: true }; },
    },
    storage: {
      local: storageArea(stored),
      session: storageArea(sessionStored),
    },
  };

  vm.runInNewContext(source, {
    importScripts: () => {},
    connectorHex: bytes => Buffer.from(bytes).toString('hex'),
    connectorProfileKeys: async () => ({ publicKey: 'fixture-key', privateKey: {} }),
    parseConnectorPairing: () => ({ port: 12345, id: 'fixture', secret: 'fixture' }),
    createConnectorPort: () => nativePort,
    chrome,
    URL,
    crypto: webcrypto,
    setTimeout: (callback, ms) => {
      if (ms !== 25_000) return setTimeout(callback, ms);
      const timer = { callback };
      screenshotTimers.add(timer);
      return timer;
    },
    clearTimeout: timer => { if (!screenshotTimers.delete(timer)) clearTimeout(timer); },
    structuredClone,
    console,
  }, { filename: workerPath });
  t.after(() => { nativeMessages.emit({ type: 'control', method: 'debugger.detachAll' }); });
  await flush();

  const connecting = await popupRequest(runtimeMessages, 'status');
  assert.equal(connecting.nativeConnected, false, 'allocating a native port is not a completed handshake');
  assert.equal(connecting.nativeConnecting, true, JSON.stringify(connecting));
  assert.equal(posted.length, 0, 'status must wait for the broker handshake');
  nativeMessages.emit({ type: 'connector_ready', protocol: 'wrong-protocol' });
  assert.equal((await popupRequest(runtimeMessages, 'status')).nativeConnected, false);
  nativeMessages.emit({ type: 'connector_ready', protocol: 'cardbush.chrome_connector.v1' });
  assert.equal((await popupRequest(runtimeMessages, 'status')).nativeConnected, true);
  await eventually(() => posted.some(message => message.type === 'status'));
  for (const message of posted.filter(message => message.type === 'status')) {
    assert.equal(message.activeTabId, undefined);
    assert.equal(message.activeTabTitle, ''); assert.equal(message.activeTabUrl, '');
    assert.ok(!JSON.stringify(message).includes('focused.example'), 'connection health does not leak private foreground tabs');
  }

  const missingScope = await nativeRequest(nativeMessages, posted, 'tabs.list', {});
  assert.equal(missingScope.error.code, 'browser_scope_missing');

  const initiallyListed = await nativeRequest(nativeMessages, posted, 'tabs.list', SCOPE_A);
  assert.deepEqual(initiallyListed.result, []);

  stored.allowAllSites = true;
  const unmanagedDespiteGlobalGrant = await nativeRequest(nativeMessages, posted, 'debugger.command', {
    ...SCOPE_A,
    tabId: 22,
    command: 'Runtime.evaluate',
  });
  assert.equal(unmanagedDespiteGlobalGrant.error.code, 'unmanaged_tab');
  assert.equal(attached.size, 0);
  stored.allowAllSites = false;

  const blank = await nativeRequest(nativeMessages, posted, 'tabs.create', { ...SCOPE_A, url: 'about:blank' });
  assert.equal((await debug(nativeMessages, posted, SCOPE_A, blank.result.id)).result.accepted, true);
  assert.equal((await nativeRequest(nativeMessages, posted, 'tabs.navigate', { ...SCOPE_A, tabId: blank.result.id, url: 'https://first.example/' })).result.url, 'https://first.example/');
  await nativeRequest(nativeMessages, posted, 'tabs.close', { ...SCOPE_A, tabId: blank.result.id });

  const createdA = await nativeRequest(nativeMessages, posted, 'tabs.create', {
    ...SCOPE_A,
    url: 'https://a.example/',
  });
  const tabA = requiredTab(tabs, createdA.result.id);
  const groupA = requiredGroup(groups, tabA.groupId);
  assert.equal(groupA.color, 'cyan');
  assert.match(groupA.title, /^CardBush · Login check · sion-a$/);
  assert.equal(activeTabId, 22, 'default tab creation preserves the personal tab');
  assert.equal(createdA.result.active, false);
  assert.equal(focusedWindows.length, 0);
  await nativeRequest(nativeMessages, posted, 'tabs.activate', { ...SCOPE_A, tabId: tabA.id });
  assert.equal(activeTabId, 22, 'selecting the Agent target does not activate it');
  assert.equal(focusedWindows.length, 0);
  groupA.collapsed = true;
  const second = await nativeRequest(nativeMessages, posted, 'tabs.create', { ...SCOPE_A, url: 'https://a.example/second' });
  const opened = requiredTab(tabs, second.result.id);
  opened.openerTabId = tabA.id;
  const listOpened = async () => (await nativeRequest(nativeMessages, posted, 'tabs.list', SCOPE_A)).result.find(t => t.id === opened.id);
  assert.equal((await listOpened()).openerPageId,tabA.id);
  opened.openerTabId = 22;
  assert.equal((await listOpened()).openerPageId,undefined,'an unmanaged opener is not disclosed');
  assert.equal(groupA.collapsed, true, 'background additions preserve collapsed groups');
  await nativeRequest(nativeMessages, posted, 'tabs.close', { ...SCOPE_A, tabId: second.result.id });
  await nativeRequest(nativeMessages, posted, 'tabs.activate', { ...SCOPE_A, tabId: tabA.id, bringToFront: true });
  assert.equal(activeTabId, tabA.id);
  assert.equal(groupA.collapsed, false);
  assert.equal(focusedWindows.length, 1, 'foreground presentation is explicit');
  await nativeRequest(nativeMessages, posted, 'debugger.suspendScope', SCOPE_A);
  assert.equal(groupA.collapsed, false, 'suspending never collapses a group the user is viewing');
  setActiveTab(tabs, requiredTab(tabs, 22), value => { activeTabId = value; });

  const originalCommand = chrome.debugger.sendCommand;
  let completeAttachment, initializationCalls = 0;
  chrome.debugger.sendCommand = (target, command, params) => {
    if (command === 'Emulation.setFocusEmulationEnabled') {
      initializationCalls++;
      return new Promise(resolve => { completeAttachment = resolve; });
    }
    return originalCommand(target, command, params);
  };
  const commandsBeforeConcurrentReads = debuggerCommands.length;
  const firstRead = debug(nativeMessages, posted, SCOPE_A, tabA.id);
  await eventually(() => Boolean(completeAttachment));
  const secondRead = debug(nativeMessages, posted, SCOPE_A, tabA.id);
  await flush();
  assert.equal(initializationCalls, 1);
  assert.equal(debuggerCommands.length, commandsBeforeConcurrentReads, 'concurrent reads wait for background control initialization');
  completeAttachment({});
  assert.ok((await Promise.all([firstRead, secondRead])).every(reply => reply.result.accepted));
  chrome.debugger.sendCommand = originalCommand;
  const press = { ...SCOPE_A, tabId:tabA.id, commandParams:{type:'mousePressed',button:'left',x:12,y:18,clickCount:1} };
  const presses = () => debuggerCommands.filter(item=>item.command==='Input.dispatchMouseEvent').length;
  const before = presses();
  assert.equal((await nativeRequest(nativeMessages,posted,'downloads.press',{...press,tabId:22})).error.code,'unmanaged_tab');
  assert.equal((await nativeRequest(nativeMessages,posted,'downloads.press',{...press,commandParams:{type:'mouseReleased'}})).error.code,'invalid_download_press');
  const watched = (await nativeRequest(nativeMessages,posted,'downloads.press',press)).result;
  assert.equal((await nativeRequest(nativeMessages,posted,'downloads.press',press)).error.code,'download_observation_busy');
  assert.equal(presses(),before+1);
  const eventForTab = (method,params) => chrome.debugger.onEvent.emit({tabId:tabA.id},'Page.'+method,params);
  const status = scope => nativeRequest(nativeMessages,posted,'downloads.status',{...scope,taskId:watched.taskId});
  chrome.debugger.onEvent.emit({tabId:tabA.id,sessionId:'unrelated'},'Page.downloadWillBegin',{guid:'foreign'});
  eventForTab('downloadWillBegin',{guid:'local',url:'https://fixture.invalid/private'});
  eventForTab('downloadProgress',{guid:'local',state:'completed',receivedBytes:9,totalBytes:9});
  assert.equal((await status(SCOPE_B)).error.code,'download_task_missing');
  const report = (await status(SCOPE_A)).result;
  assert.equal(report.state,'complete');
  assert.doesNotMatch(JSON.stringify(report),/private|filename|fixture.invalid/);
  // Chromium withholds the acknowledgement until the user resolves a modal.
  let release;
  chrome.debugger.sendCommand = (target,command,params) => {
    if (command !== 'Input.dispatchMouseEvent') return originalCommand(target,command,params);
    return new Promise(resolve=>{release=resolve;eventForTab('javascriptDialogOpening',{type:'confirm',message:'private'});});
  };
  const blockedByDialog = await nativeRequest(nativeMessages,posted,'debugger.command',{
    ...SCOPE_A,tabId:tabA.id,command:'Input.dispatchMouseEvent',commandParams:{type:'mouseReleased'}});
  assert.equal(blockedByDialog.error.code,'browser_dialog_open');
  assert.equal(blockedByDialog.error.details.dialogType,'confirm');
  assert.doesNotMatch(JSON.stringify(blockedByDialog),/private/);
  assert.equal((await debug(nativeMessages,posted,SCOPE_A,tabA.id)).error.code,'browser_dialog_open');
  const dismiss = { ...SCOPE_A,tabId:tabA.id,command:'Page.handleJavaScriptDialog',commandParams:{accept:false} };
  assert.equal((await nativeRequest(nativeMessages,posted,'debugger.command',{...dismiss,tabId:22})).error.code,'unmanaged_tab');
  assert.equal((await nativeRequest(nativeMessages,posted,'debugger.command',dismiss)).result.accepted,true);
  eventForTab('javascriptDialogClosed',{});
  release({});
  chrome.debugger.sendCommand = originalCommand;
  assert.equal((await debug(nativeMessages,posted,SCOPE_A,tabA.id)).result.accepted,true);
  await nativeRequest(nativeMessages, posted, 'debugger.detach', { ...SCOPE_A, tabId: tabA.id });
  let captures = 0;
  let completeCapture;
  chrome.debugger.sendCommand = (_target, command) => {
    if (command !== 'Page.captureScreenshot') return originalCommand(_target, command, { enabled: true });
    assert.equal(command, 'Page.captureScreenshot');
    captures++;
    return new Promise(resolve => { completeCapture = resolve; });
  };
  const screenshotParams = { ...SCOPE_A, tabId: tabA.id, command: 'Page.captureScreenshot' };
  const firstCapture = nativeRequest(nativeMessages, posted, 'debugger.command', screenshotParams);
  await eventually(() => captures === 1);
  const overlapping = await nativeRequest(nativeMessages, posted, 'debugger.command', screenshotParams);
  assert.equal(overlapping.error.code, 'screenshot_in_progress');
  assert.equal(captures, 1);
  assert.equal(screenshotTimers.size, 1);
  [...screenshotTimers][0].callback();
  const timedOut = await firstCapture;
  assert.equal(timedOut.error.code, 'screenshot_timeout');
  assert.equal(screenshotTimers.size, 0);
  assert.deepEqual(posted.filter(message => message.id === timedOut.id && message.type === 'progress').map(message => message.stage),
    ['extension_received', 'scope_ready', 'checking_access', 'attaching_debugger', 'debugger_ready', 'command_pending']);
  assert.equal((await nativeRequest(nativeMessages, posted, 'debugger.command', screenshotParams)).error.code, 'screenshot_in_progress');
  assert.equal(captures, 1);
  completeCapture({ data: 'late-image' });
  await flush();

  const interrupted = nativeRequest(nativeMessages, posted, 'debugger.command', screenshotParams);
  await eventually(() => captures === 2);
  const oldCapture = completeCapture;
  await nativeRequest(nativeMessages, posted, 'debugger.detach', { ...SCOPE_A, tabId: tabA.id });
  assert.equal((await interrupted).error.code, 'screenshot_interrupted');
  const replacement = nativeRequest(nativeMessages, posted, 'debugger.command', screenshotParams);
  await eventually(() => captures === 3);
  oldCapture({ data: 'old-generation-image' });
  await flush();
  assert.equal((await nativeRequest(nativeMessages, posted, 'debugger.command', screenshotParams)).error.code, 'screenshot_in_progress');
  assert.equal(captures, 3);
  completeCapture({ data: 'replacement-image' });
  assert.equal((await replacement).result.data, 'replacement-image');
  assert.equal(screenshotTimers.size, 0);
  chrome.debugger.sendCommand = originalCommand;
  assert.ok(debuggerCommands.some(entry => entry.tabId === tabA.id && entry.command === 'Emulation.setFocusEmulationEnabled' && entry.params.enabled));

  nativeMessages.emit({ type: 'control', method: 'debugger.suspendAll' });
  await eventually(() => groupA.collapsed);
  const continuedA = await nativeRequest(nativeMessages, posted, 'tabs.navigate', {
    ...SCOPE_A,
    tabId: tabA.id,
    action: 'url',
    url: 'https://a.example/continued',
  });
  assert.equal(continuedA.result.url, 'https://a.example/continued');
  const crossOriginA = await nativeRequest(nativeMessages, posted, 'tabs.navigate', {
    ...SCOPE_A,
    tabId: tabA.id,
    expectedTargetKey: continuedA.result.targetKey,
    expectedUrl: continuedA.result.url,
    action: 'url',
    url: 'https://different.example/',
  });
  assert.equal(crossOriginA.result.url, 'https://different.example/');
  const staleTarget = { ...SCOPE_A, tabId: tabA.id, expectedTargetKey: continuedA.result.targetKey, expectedUrl: continuedA.result.url };
  const staleNavigation = await nativeRequest(nativeMessages, posted, 'tabs.navigate', { ...staleTarget, url: 'https://a.example/' });
  assert.equal(staleNavigation.error.code, 'browser_target_changed');
  assert.equal(staleNavigation.error.details.execution, 'not_dispatched');
  const staleRead = await nativeRequest(nativeMessages, posted, 'debugger.command', { ...staleTarget, command: 'Page.getFrameTree' });
  assert.equal(staleRead.error.code, 'browser_target_changed');
  const replacedRead = await nativeRequest(nativeMessages, posted, 'debugger.command', {
    ...staleTarget, expectedUrl: crossOriginA.result.url, expectedTargetKey: 'external:old-reference', command: 'Page.getFrameTree',
  });
  assert.equal(replacedRead.error.code, 'browser_target_changed');
  assert.equal(tabA.url, 'https://different.example/');
  await flush();
  assert.equal(consentWindows.length, 0, 'connection consent covers cross-site navigation without another dialog');
  const popupMessage = (message, sender) => new Promise(resolve => runtimeMessages.emit(message, sender, resolve));
  assert.equal((await popupMessage({ action: 'copy_tab', scopeId: SCOPE_A.scopeId }, { id: 'fixture', url: 'https://evil.example/' })).ok, false);
  for (const action of ['allow_once', 'allow_site', 'allow_all', 'revoke']) {
    assert.equal((await popupRequest(runtimeMessages, action)).error.code, 'unsupported_popup_action');
  }
  for (const command of ['Target.getTargets', 'Target.attachToTarget', 'Network.getAllCookies', 'Storage.getCookies', 'Browser.close', 'Page.navigate']) {
    const result = await nativeRequest(nativeMessages, posted, 'debugger.command', { ...SCOPE_A, tabId: tabA.id, command });
    assert.equal(result.error.code, 'unsupported_debugger_command');
    assert.ok(!debuggerCommands.some(item => item.command === command));
  }

  const createdB = await nativeRequest(nativeMessages, posted, 'tabs.create', {
    ...SCOPE_B,
    url: 'https://b.example/',
    background: false,
  });
  const tabB = requiredTab(tabs, createdB.result.id);
  const groupB = requiredGroup(groups, tabB.groupId);
  assert.notEqual(groupA.id, groupB.id);
  assert.match(groupB.title, /^CardBush · Billing check · sion-b$/);
  assert.equal(activeTabId, tabB.id, 'explicit foreground creation still shows the page');
  setActiveTab(tabs, requiredTab(tabs, 22), value => { activeTabId = value; });

  const listA = await nativeRequest(nativeMessages, posted, 'tabs.list', SCOPE_A);
  assert.deepEqual(listA.result.map((candidate) => candidate.id), [tabA.id]);
  const listB = await nativeRequest(nativeMessages, posted, 'tabs.list', SCOPE_B);
  assert.deepEqual(listB.result.map((candidate) => candidate.id), [tabB.id]);

  const crossScopeActivate = await nativeRequest(nativeMessages, posted, 'tabs.activate', {
    ...SCOPE_B,
    tabId: tabA.id,
  });
  assert.equal(crossScopeActivate.error.code, 'unmanaged_tab');

  const forbiddenGlobalRelease = await nativeRequest(
    nativeMessages,
    posted,
    'debugger.detachAll',
    SCOPE_A,
  );
  assert.equal(forbiddenGlobalRelease.error.code, 'unsupported_method');

  assert.equal((await debug(nativeMessages, posted, SCOPE_A, tabA.id)).result.accepted, true);
  assert.equal((await debug(nativeMessages, posted, SCOPE_B, tabB.id)).result.accepted, true);
  assert.deepEqual([...attached].sort((left, right) => left - right), [tabA.id, tabB.id]);

  const titleBeforeSuspend = groupA.title;
  assert.equal((await nativeRequest(nativeMessages, posted, 'debugger.suspendScope', { scopeId: SCOPE_A.scopeId })).result.suspended, true);
  assert.equal(groupA.title, titleBeforeSuspend, 'turn completion does not rename a group without a scope title');
  assert.deepEqual([...attached], [tabB.id], 'finishing an App turn preserves the CLI conversation control');
  assert.equal((await debug(nativeMessages, posted, SCOPE_A, tabA.id)).result.accepted, true, 'suspension preserves page authorization');

  const releasedA = await nativeRequest(nativeMessages, posted, 'debugger.detachScope', SCOPE_A);
  assert.equal(releasedA.result.scopeId, SCOPE_A.scopeId);
  assert.deepEqual([...attached], [tabB.id]);
  assert.equal(groupA.collapsed, true);
  assert.equal(groupB.collapsed, false);
  const expiredA = await debug(nativeMessages, posted, SCOPE_A, tabA.id);
  assert.equal(expiredA.result.accepted, true, 'stopping control does not revoke connection consent');

  nativeMessages.emit({ type: 'control', method: 'debugger.suspendAll' });
  await eventually(() => attached.size === 0 && groupA.collapsed && groupB.collapsed);
  setActiveTab(tabs, tabA, (value) => { activeTabId = value; });
  const pendingAfterTurn = await popupRequest(runtimeMessages, 'status');
  assert.equal(pendingAfterTurn.activeScope.id, SCOPE_A.scopeId);
  assert.ok(pendingAfterTurn.scopeCandidates.some((candidate) => candidate.id === SCOPE_B.scopeId));
  const reauthorizedA = await popupRequest(runtimeMessages, 'copy_tab');
  assert.equal(reauthorizedA.ok, true);
  assert.equal((await debug(nativeMessages, posted, SCOPE_A, tabA.id)).result.accepted, true);

  await nativeRequest(nativeMessages, posted, 'tabs.list', SCOPE_A);
  setActiveTab(tabs, requiredTab(tabs, 22), (value) => { activeTabId = value; });
  const ambiguousScope = await popupRequest(runtimeMessages, 'status');
  assert.equal(ambiguousScope.activeScope, null);
  assert.equal(ambiguousScope.scopeCandidates.length, 2);
  const copied = await popupRequest(runtimeMessages, {
    action: 'copy_tab',
    scopeId: SCOPE_A.scopeId,
  });
  assert.equal(copied.ok, true);
  assert.equal(copied.allowAllSites, true);
  assert.equal(requiredTab(tabs, 22).groupId, -1);
  const copiedTab = requiredTab(tabs, copied.copiedTabId);
  assert.equal(copiedTab.groupId, groupA.id);
  assert.equal(groupA.collapsed, false);
  assert.equal((await debug(nativeMessages, posted, SCOPE_A, copiedTab.id)).result.accepted, true);

  const listAfterCopy = await nativeRequest(nativeMessages, posted, 'tabs.list', SCOPE_A);
  assert.deepEqual(
    listAfterCopy.result.map((candidate) => candidate.id).sort((left, right) => left - right),
    [tabA.id, copiedTab.id].sort((left, right) => left - right),
  );
  assert.ok(!listAfterCopy.result.some((candidate) => candidate.id === 22));

  nativeMessages.emit({ type: 'control', method: 'debugger.suspendAll' });
  await eventually(() => attached.size === 0 && groupB.collapsed);
  assert.equal(groupA.collapsed, false, 'the user is viewing the explicitly copied tab');
  assert.equal(activeTabId, copiedTab.id);
  assert.equal(groupB.collapsed, true);
  assert.ok(Array.isArray(sessionStored.cardbushManagedScopes));
  assert.ok(Array.isArray(sessionStored.cardbushScopeLeases));
  const suspendedState = await popupRequest(runtimeMessages, {
    action: 'status',
    scopeId: SCOPE_A.scopeId,
  });
  assert.equal(suspendedState.activeScope.id, SCOPE_A.scopeId);
  assert.equal(suspendedState.allowAllSites, true);
  assert.equal((await debug(nativeMessages, posted, SCOPE_A, copiedTab.id)).result.accepted, true);

  nativeMessages.emit({ type: 'control', method: 'debugger.detachAll' });
  await eventually(() => attached.size === 0 && sessionStored.cardbushScopeLeases.length === 0);
  const releasedState = await popupRequest(runtimeMessages, 'status');
  assert.equal(releasedState.activeScope, null);
  assert.equal(releasedState.scopeCandidates.length, 0);

  const stopped = await popupRequest(runtimeMessages, 'disconnect');
  assert.equal(stopped.nativeConnected, true);
  assert.equal(stopped.controlledTabCount, 0);
  assert.equal(nativeDisconnectCalled, false);

  nativeMessages.emit({ type: 'connector_error', code: 'cardbush_command_too_large', message: 'Command is too large.' });
  assert.equal((await popupRequest(runtimeMessages, 'status')).nativeConnected, true, 'a rejected command must not strand the connection');
  nativeMessages.emit({ type: 'connector_error', message: 'The bridge configuration is missing.' });
  const failed = await popupRequest(runtimeMessages, 'status');
  assert.equal(failed.nativeConnected, false);
  assert.equal(failed.lastError, 'The bridge configuration is missing.');
  nativeDisconnects.emit();
  await eventually(() => alarms.length > 0);
  const disconnected = await popupRequest(runtimeMessages, 'status');
  assert.equal(disconnected.nativeConnected, false);
  assert.equal(disconnected.nativeConnecting, false);
  assert.equal(disconnected.lastError, failed.lastError, 'disconnect must preserve the useful bridge error');
  assert.equal(alarms.at(-1).name, 'cardbush-native-reconnect');
  assert.ok(Math.abs(alarms.at(-1).options.when - Date.now() - 30000) < 1000);
  await popupRequest(runtimeMessages, 'disable_connector');
});

test('MV3 worker restores isolated groups without depending on legacy site grants', async () => {
  const workerPath = path.resolve(
    import.meta.dirname,
    '../../../assets/plugins/browser/extension/background.js',
  );
  const source = (await Promise.all(['downloads.js', 'consent-window.js', 'i18n.js', 'background.js'].map(file => readFile(path.join(path.dirname(workerPath), file), 'utf8')))).join('\n');
  const nativeMessages = event();
  const runtimeMessages = event();
  const posted = [];
  const attached = new Set();
  const groups = new Map([[100, {
    id: 100,
    windowId: 2,
    title: 'CardBush · Login check · sion-a',
    color: 'cyan',
    collapsed: true,
  }]]);
  const tabs = [tab(22, 2, true, 'Restored tab', 'https://focused.example/path')];
  tabs[0].groupId = 100;
  const now = Date.now();
  const stored = { cardbushConnectorEnabled: true, cardbushConnectorPairingV2: 'saved-pairing' };
  const sessionStored = {
    cardbushConnectorEnabled: true,
    cardbushManagedScopes: [{
      id: SCOPE_A.scopeId,
      title: SCOPE_A.scopeTitle,
      groups: [[2, 100]],
    }],
    cardbushActiveScope: SCOPE_A.scopeId,
    cardbushSessionGrants: [{
      tabId: 22,
      scopeId: SCOPE_A.scopeId,
      origins: ['https://focused.example'],
      source: 'copied',
    }],
    cardbushScopeLeases: [{
      id: SCOPE_A.scopeId,
      title: SCOPE_A.scopeTitle,
      lastRequestedAt: now,
      expiresAt: now + 60_000,
    }],
    cardbushPendingAuthorizations: [],
  };
  const nativePort = {
    onMessage: nativeMessages,
    onDisconnect: event(),
    postMessage: (message) => posted.push(structuredClone(message)),
  };
  const chrome = {
    runtime: {
      id: 'fixture', getURL: file => `chrome-extension://fixture/${file}`,
      lastError: undefined,
      connectNative: () => nativePort,
      getManifest: () => ({ version: 'restart-test' }),
      onInstalled: event(),
      onStartup: event(),
      onMessage: runtimeMessages,
    },
    alarms: { onAlarm: event(), clear: async () => true, create: () => undefined },
    tabs: {
      onRemoved: event(),
      query: async () => tabs,
      get: async (tabId) => requiredTab(tabs, tabId),
    },
    tabGroups: {
      onRemoved: event(),
      get: async (groupId) => requiredGroup(groups, groupId),
      update: async (groupId, update) => Object.assign(requiredGroup(groups, groupId), update),
    },
    debugger: {
      onDetach: event(),
      attach: async ({ tabId }) => { attached.add(tabId); },
      detach: async ({ tabId }) => { attached.delete(tabId); },
      sendCommand: async () => ({ restored: true }),
    },
    storage: {
      local: storageArea(stored),
      session: storageArea(sessionStored),
    },
  };

  vm.runInNewContext(source, {
    importScripts: () => {},
    connectorProfileKeys: async () => ({ publicKey: 'fixture-key', privateKey: {} }),
    parseConnectorPairing: () => ({ port: 12345, id: 'fixture', secret: 'fixture' }),
    createConnectorPort: () => nativePort,
    chrome,
    URL,
    crypto: webcrypto,
    setTimeout,
    clearTimeout,
    structuredClone,
    console,
  }, { filename: workerPath });
  await flush();

  const restoredState = await popupRequest(runtimeMessages, 'status');
  assert.equal(restoredState.nativeConnected, false);
  nativeMessages.emit({ type: 'connector_ready', protocol: 'cardbush.chrome_connector.v1' });
  assert.equal((await popupRequest(runtimeMessages, 'status')).nativeConnected, true);
  assert.equal(restoredState.activeScope.id, SCOPE_A.scopeId);
  assert.equal(restoredState.allowAllSites, true);
  const restoredDebug = await debug(nativeMessages, posted, SCOPE_A, 22);
  assert.equal(restoredDebug.result.restored, true);
  assert.deepEqual([...attached], [22]);
  nativeMessages.emit({ type: 'control', method: 'debugger.detachAll' });
  await eventually(() => attached.size === 0);
});

function tab(id, windowId, active, title, url) {
  return { id, windowId, groupId: -1, active, title, url, status: 'complete' };
}

function setActiveTab(tabs, activeTab, onActive) {
  for (const candidate of tabs) {
    if (candidate.windowId === activeTab.windowId) candidate.active = candidate.id === activeTab.id;
  }
  activeTab.active = true;
  onActive(activeTab.id);
}

function storageArea(values) {
  values.cardbushCredentialCacheVersion ??= 1;
  return {
    setAccessLevel: async ({ accessLevel }) => assert.equal(accessLevel, 'TRUSTED_CONTEXTS'),
    remove: async keys => { for (const key of [].concat(keys)) delete values[key]; },
    get: async (keys) => Object.fromEntries(
      keys.filter((key) => key in values).map((key) => [key, values[key]]),
    ),
    set: async (updates) => Object.assign(values, structuredClone(updates)),
  };
}

function event() {
  const listeners = [];
  return {
    addListener(listener) { listeners.push(listener); },
    removeListener(listener) { const index = listeners.indexOf(listener); if (index >= 0) listeners.splice(index, 1); },
    emit(...args) { return [...listeners].map((listener) => listener(...args)); },
  };
}

function requiredTab(tabs, tabId) {
  const candidate = tabs.find((tab) => tab.id === tabId);
  if (!candidate) throw new Error(`Missing test tab ${tabId}`);
  return candidate;
}

function requiredGroup(groups, groupId) {
  const group = groups.get(groupId);
  if (!group) throw new Error(`Missing test group ${groupId}`);
  return group;
}

async function debug(eventTarget, posted, scope, tabId) {
  return await nativeRequest(eventTarget, posted, 'debugger.command', {
    ...scope,
    tabId,
    command: 'Runtime.evaluate',
  });
}

async function nativeRequest(eventTarget, posted, method, params) {
  const id = `request-${posted.length}-${method}`;
  eventTarget.emit({ type: 'request', id, clientId: 'runtime-test', method, params });
  await eventually(() => posted.some((message) => message.id === id && message.type === 'response'));
  return posted.find((message) => message.id === id && message.type === 'response');
}

async function popupRequest(eventTarget, action) {
  return await new Promise((resolve) => {
    const message = typeof action === 'string' ? { action } : action;
    const results = eventTarget.emit(message, { id: 'fixture', url: 'chrome-extension://fixture/popup.html' }, resolve);
    assert.equal(results.length, 1);
    assert.equal(results[0], true);
  });
}

async function eventually(predicate) {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await flush();
  }
  assert.fail('Timed out waiting for the MV3 worker.');
}

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}
