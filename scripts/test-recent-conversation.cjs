// @desktop-test {"layer":"application","feature":["","--sidebar-material","--conversation-titlebars","--scroll-input","--notifications","--pdf-navigation","--home-components","--workspace-headings","--workspace-selection","--personal-tab-isolation","--quick-access","--conversation-title"]}
// Production window and real paged Runtime history, using an isolated desktop profile.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const electron = require('electron');
const project = path.resolve(__dirname, '..');

if (typeof electron === 'string') {
  const base = path.join(project, 'tmp');
  fs.mkdirSync(base, { recursive: true });
  const root = fs.mkdtempSync(path.join(base, 'recent-conversation-'));
  const env = { ...process.env, APPDATA: root, LOCALAPPDATA: root, USERPROFILE: root, HOME: root,
    CARDBUSH_DEVELOPMENT_RUNTIME: '1', CARDBUSH_ELECTRON_DEV_SERVER_URL: '' };
  delete env.ELECTRON_RUN_AS_NODE; delete env.NODE_OPTIONS;
  // Match the desktop launcher: Windows may suppress the first show of a child started with SW_HIDE.
  const result = require('node:child_process').spawnSync(electron, [__filename, root, ...process.argv.slice(2)], { cwd: project, env, windowsHide: false, stdio: 'inherit', timeout: 100000 });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} else {
  run().catch(error => { console.error(error); electron.app.exit(1); });
}

async function run() {
  const { app, BrowserWindow } = electron;
  const root = process.argv[2];
  app.setPath('appData', root); app.setPath('userData', root); app.setAppPath(project);
  const { FileSessionEventPersistence, SessionStore } = await import('@cardbush/bush-runtime');
  const materialTest = process.argv.includes('--sidebar-material');
  let appearanceEndpoint;
  if (materialTest) {
    require('./helpers/sidebar-material.cjs').seedWallpaper(root);
    const original = electron.utilityProcess.fork;
    electron.utilityProcess.fork = function(entry, args, options) {
      const env = options?.env;
      if (env?.CARDBUSH_MCP_MANAGEMENT_URL) {
        appearanceEndpoint = { url: env.CARDBUSH_MCP_MANAGEMENT_URL, token: env.CARDBUSH_MCP_MANAGEMENT_TOKEN };
        electron.utilityProcess.fork = original;
      }
      return original.call(this, entry, args, options);
    };
  }
  const journal = new FileSessionEventPersistence({ root: path.join(root, 'runtime-state', 'sessions') });
  const store = new SessionStore({ persistence: journal });
  const { ConversationJournal } = await import('../packages/bush-runtime/dist/conversationJournal.js');
  const { ASSISTANT_CONVERSATION_COMMAND, PERSONAL_ASSISTANT_SESSION, BUSH_RUNTIME_IPC_PROTOCOL } = await import('@cardbush/bush-protocol');
  const titlebarTest = process.argv.includes('--conversation-titlebars');
  const scrollInputTest = process.argv.includes('--scroll-input');
  let assistantActivity = 'idle';
  const { taskFixture, verifyTaskTabs } = require('./helpers/title-task-tabs.cjs');
  const finished = new Set();
  const assistantJournal = new ConversationJournal(path.join(root, 'runtime-state', 'conversation-journal'));
  for (const [id, role, source, visibility] of [
    ['assistant-question', 'user', 'page', 'conversation'],
    ['assistant-answer', 'assistant', 'text', 'conversation'],
    ['assistant-private', 'user', 'text', 'internal'],
    ['assistant-call', 'user', 'voice', 'conversation'],
  ]) assistantJournal.append(PERSONAL_ASSISTANT_SESSION, {
    id, content: role === 'assistant' ? Array(90).fill(id).join('\n\n') : id, role, source, visibility, createdAt: new Date().toISOString(),
  });
  const sessionId = 'local-navigation-test';
  const createdAt = new Date().toISOString();
  if (titlebarTest) for (const parent of [sessionId, PERSONAL_ASSISTANT_SESSION]) store.ensureSession('child-' + parent, { title: '手柄适配' });
  store.ensureSession('local-empty', { title: 'Empty conversation' });
  store.ensureSession('local-earlier', { title: 'Earlier conversation' });
  const earlierStamp = new Date(Date.now() - 86400000).toISOString();
  store.commitTurn('local-earlier', { turnId: 'other-turn', turnSequence: 1, createdAt: earlierStamp, completedAt: earlierStamp,
    status: 'completed', reason: 'stop', usage: {}, messages: [{ messageId: 'other-user', turnId: 'other-turn', turnSequence: 1,
      messageIndex: 0, createdAt: earlierStamp, message: { role: 'user', content: '另一份评审' } }] });
  store.ensureSession(sessionId, { title: '设计评审记录' });
  const examples = new Map([
    [45, ['这张封面放在首页效果怎么样？','可以放在首屏，标题留在左下角。','tide.jpg']],
    [44, ['整理本周的评审结论','三项已确认，两项留到周五复查。']],
    [43, ['看一下这个配色','绿色和深色背景的层次比较清楚。','fern.jpg']],
    [42, ['把讨论整理成一页清单','清单已按负责人和截止日期整理。']],
    [41, ['对比一下这张参考图','这版主体更突出，适合窄窗口。','fold.jpg']],
    [40, ['还有哪些细节要确认？','需要确认字号和图片裁切范围。']],
  ]);
  if (materialTest) examples.set(45, ['现在库里已经有数据了么', [
    '是的，11 月和 12 月的数据已经补齐。以下是本次核对的结果。',
    '',
    '- 讲解状态表 `public.live_room_status` 已更新，**全部为成功状态**。',
    '- 讲解明细表 `public.live_room_rows` 共 5,822 行，包含商品编号和直播间 ID。',
    '- 最近一次更新时间为 09:35，历史记录保留在 `run_history`。',
    '',
    '**注意**，历史任务的状态仍显示为 `failed`，可以在运行记录中查看详情。',
  ].join('\n')]);
  for (let i = 1; i <= 45; i++) {
    const stamp = new Date(Date.now() - (46 - i) * 60000).toISOString();
    const turnId = 'turn-' + i;
    const [prompt, reply, image] = examples.get(i) ?? ['评审方案 ' + i, '评审记录 '.repeat(90)];
    const messages = [
      { role: 'user', content: prompt },
      { role: 'assistant', content: reply, toolCalls: [] },
    ].map((message, index) => ({ messageId: turnId + '-' + index, turnId, turnSequence: i, messageIndex: index, createdAt: stamp, message,
      ...(index === 0 && image ? { metadata: { attachments: [{ id: 'cover-' + i, name: image, type: 'image',
        path: path.join(project, 'src/features/desktop/art', image) }] } } : {}) }));
    if (i === 45 && !materialTest) messages.push({messageId:'tool-call',turnId,turnSequence:i,messageIndex:2,createdAt:stamp,
      message:{role:'assistant',content:'',toolCalls:[{id:'receipt',name:'fixture',argumentsText:'{}'}]}},
      {messageId:'tool-receipt',turnId,turnSequence:i,messageIndex:3,createdAt:stamp,
      message:{role:'tool',name:'fixture',toolCallId:'receipt',content:'Internal tool receipt'}});
    store.commitTurn(sessionId, { turnId, turnSequence: i, createdAt: stamp, completedAt: stamp, status: 'completed', reason: 'stop', usage: {}, messages });
  }
  store.ensureSession('local-hidden', { title: 'Hidden session', hidden: true });
  const inboxTest = process.argv.includes('--notifications');
  if (inboxTest) require('./helpers/workspace-inbox.cjs').seed(root, sessionId);
  const voiceFile = id => path.join(root, 'voice-history', require('node:crypto').createHash('sha256').update(id).digest('hex') + '.jsonl');
  const expiredId = 'local-expired';
  store.ensureSession(expiredId, {title:'Expired'});
  fs.writeFileSync(path.join(root, 'runtime-state', 'session-trash.json'), JSON.stringify([{
    sessionId:expiredId, createdAt:store.snapshot(expiredId).createdAt, deletedAt:Date.now()-31*86400000, ticket:require('node:crypto').randomUUID(),
  }]));
  fs.mkdirSync(path.dirname(voiceFile(expiredId)), {recursive:true});
  for (const id of [expiredId, sessionId]) fs.writeFileSync(voiceFile(id), '');
  journal.close();
  const eventsDir = path.join(root, 'runtime-state', 'friends');
  fs.mkdirSync(eventsDir, {recursive:true});
  const at = new Date().toISOString();
  const events = Array.from({length:40}, (_, index) => ({
    id:'scroll-'+index, logicalKey:'scroll-'+index, origin:'agent', title:'Event '+index, intent:'Scroll fixture',
    status:'completed', archived:false, revision:1, createdAt:at, updatedAt:at, inputs:[],
  }));
  fs.writeFileSync(path.join(eventsDir, 'events.json'), JSON.stringify({version:1, events, signals:[], detections:[]}));
  // Hold real runtime replies until the workspace is mounted, including on fast machines.
  let releaseData;
  const dataGate = new Promise(resolve => { releaseData = resolve; });
  const { ipcMain } = electron;
  const register = ipcMain.handle;
  let requested = false, responses = 0;
  ipcMain.handle = function(channel, handler) {
    if (channel !== 'bush-runtime:command') return register.call(this, channel, handler);
    ipcMain.handle = register;
    return register.call(this, channel, async (...args) => {
      requested = true;
      await dataGate;
      const result = await handler(...args);
      responses++;
      const command = args[1]?.command;
      if (titlebarTest && result?.ok) {
        const payload = command?.payload;
        const parent = payload?.parentSessionId;
        if (parent === sessionId || parent === PERSONAL_ASSISTANT_SESSION) {
          const { task } = taskFixture(parent, createdAt, finished.has(parent));
          if (command.kind === 'runtime.list_subagent_tasks') return { ...result, result: [task] };
          if (command.kind === 'runtime.get_subagent_task') return { ...result, result: task };
        }
      }
      if (titlebarTest && command?.kind === ASSISTANT_CONVERSATION_COMMAND && result?.ok &&
          ['read', 'activity'].includes(command.payload?.action)) {
        return { ...result, result: { ...result.result, activity: assistantActivity } };
      }
      return result;
    });
  };
  require(path.join(project, 'dist-electron/bootstrap.js'));
  if (titlebarTest) {
    const { DefinitionStore } = await import('../packages/bush-runtime/dist/definitionStore.js');
    const { teamRunSchema } = await import('@cardbush/bush-protocol');
    const runs = new DefinitionStore(value => teamRunSchema.parse(value), path.join(root, 'runtime-state', 'teams', 'runs'));
    for (const parent of [sessionId, PERSONAL_ASSISTANT_SESSION]) {
      await runs.put(taskFixture(parent, createdAt).run, 0);
    }
  }
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  const wait = async (check, label) => {
    const deadline = Date.now() + 18000;
    while (Date.now() < deadline) { const result = await check(); if (result) return result; await pause(60); }
    throw Error('Timed out: ' + label);
  };
  const win = await wait(() => BrowserWindow.getAllWindows().find(w => !w.isDestroyed()), 'workspace');
  const read = code => win.webContents.executeJavaScript(code, true);
  const visible = selector => wait(() => read('Boolean(document.querySelector(' + JSON.stringify(selector) + ')?.checkVisibility())'), selector);
  const click = async selector => { await visible(selector); await read('document.querySelector(' + JSON.stringify(selector) + ').click();void 0'); };
  await visible('.desktop-shell[data-page=assistant]');
  const inbox = '.window-frame .conversation-inbox-trigger';
  const drawer = '.recent-turn-drawer:popover-open';
  const showQuickPanel = async () => {
    if (!await read("!!document.querySelector('.recent-turn-drawer:popover-open')")) await click(inbox);
    await visible(drawer);
    await wait(() => read("document.querySelector('.recent-turn-drawer:popover-open')?.getAnimations().length === 0"), 'inbox settles');
  };
  await visible(inbox);
  const showSidebarSessions = async () => {
    if (await read("!!document.querySelector('.recent-turn-drawer:popover-open')")) await click('.recent-panel-close');
    if (await read("!!document.querySelector('.desktop-shell.sidebar-is-collapsed')")) await click('.window-sidebar-toggle');
    await visible('.sidebar-session-groups');
  };
  const enterChatFromList = async id => {
    await showSidebarSessions();
    await click('.sidebar-session-groups .conversation-row[data-conversation-id="'+id+'"]');
  };
  await wait(() => requested, 'runtime request held');
  await read('document.fonts.ready.then(() => true)');
  await pause(300);
  const positions = () => read(`Array.from(document.querySelectorAll('.conversation-inbox-trigger,.sidebar-nav [data-nav-section=assistant]'), el => {
    const r=el.getBoundingClientRect();return [r.x,r.y,r.width,r.height].map(Math.round);
  })`);
  assert.ok(await read("!!document.querySelector('.window-frame .conversation-inbox-trigger:enabled') && !document.querySelector('.sidebar-nav .recent-bar-list,.sidebar-nav .conversation-inbox-trigger')"));
  assert.equal(await read("!!document.querySelector('[data-nav-section=home]')"), false);
  assert.ok(await read("document.querySelector('[data-page=assistant]')?.checkVisibility()"));
  await wait(() => win.isVisible(), 'native window visible before data arrives');
  assert.equal(await read("getComputedStyle(document.querySelector('#cardbush-startup-splash')).display"), 'none');
  const initialPositions = await positions();
  fs.writeFileSync(path.join(project, 'tmp/workspace-awaiting-data.png'), (await win.webContents.capturePage()).toPNG());
  releaseData();
  await wait(() => responses > 0, 'runtime resumed');
  assert.deepEqual(await positions(), initialPositions, 'the startup toolbar stays in place when runtime data arrives');
  await click('[data-nav-section=projects]');
  await visible('[data-desktop-page=projects]');
  // Measure cold start at the actual launch size. A resize also changes the
  // native caption and rail breakpoint, independently of runtime hydration.
  win.setContentSize(1400, 800);
  await visible('.desktop-shell[data-sidebar-layout=docked]');
  if (scrollInputTest) {
    const devtools = win.webContents.debugger;
    devtools.attach('1.3');
    try {
      const assertNativeScroll = async selector => {
        const target = JSON.stringify(selector);
        await wait(() => read(`(() => {
          const scroller = document.querySelector(${target});
          return scroller?.scrollHeight - scroller?.clientHeight > 80;
        })()`), 'scrollable ' + selector);
        const { result, exceptionDetails } = await devtools.sendCommand('Runtime.evaluate', {
          expression: `(() => {
            const blockers = [window, document].filter(target => getEventListeners(target).wheel?.some(listener => !listener.passive));
            for (let node = document.querySelector(${target}); node; node = node.parentElement) {
              if (getEventListeners(node).wheel?.some(listener => !listener.passive)) blockers.push(node);
            }
            return blockers.map(node => node.nodeName ?? 'window');
          })()`,
          includeCommandLineAPI: true, returnByValue: true,
        });
        assert.equal(exceptionDetails, undefined, 'read native wheel listeners for ' + selector);
        assert.deepEqual(result.value, [], `${selector} must allow compositor wheel scrolling`);
        const point = await read(`(() => {
          const scroller = document.querySelector(${target});
          scroller.scrollTop = 0;
          window.testWheel = null;
          window.addEventListener('wheel', event => {
            window.testWheel = { trusted: event.isTrusted, prevented: event.defaultPrevented };
          }, { passive: true, once: true });
          const rect = scroller.getBoundingClientRect();
          return { x: Math.round(rect.left + 12), y: Math.round(rect.top + rect.height * 0.4) };
        })()`);
        win.webContents.sendInputEvent({ type: 'mouseMove', ...point });
        win.webContents.sendInputEvent({ type: 'mouseWheel', ...point, deltaX: 0, deltaY: -100 });
        await wait(() => read(`window.testWheel && document.querySelector(${target}).scrollTop > 40`), 'native wheel moves ' + selector);
        assert.deepEqual(await read('window.testWheel'), { trusted: true, prevented: false }, selector);
      };
      await click('[data-nav-section=assistant]');
      await visible('.assistant-messages');
      await assertNativeScroll('.assistant-messages');
      await enterChatFromList(sessionId);
      await visible('[data-message-id="turn-45-0"]');
      await assertNativeScroll('.chat-panel:has([data-message-id="turn-45-0"]) .message-list');
      await click('[data-nav-section=tabs]');
      win.setContentSize(700, 400);
      await visible('.inspector-new-tab-page');
      await assertNativeScroll('.inspector-new-tab-page');
      console.log('Desktop wheel defaults retained in Assistant, regular conversation and Home.');
    } finally { devtools.detach(); }
    app.exit(0);
    return;
  }
  const summary = '.window-conversation-identity [data-work-summary-toggle]';
  const inspector = '.window-conversation-actions [data-inspector-toggle]';
  const titlebarFits = () => read(`(() => {
    const frame = document.querySelector('.window-frame');
    const name = frame.querySelector('.window-conversation-name')?.getBoundingClientRect();
    const summary = frame.querySelector('[data-work-summary-toggle]')?.getBoundingClientRect();
    const inspector = frame.querySelector('[data-inspector-toggle]')?.getBoundingClientRect();
    if (!name || !summary || !inspector) return false;
    const native = frame.dataset.nativeControls === 'true';
    const area = native ? navigator.windowControlsOverlay?.getTitlebarAreaRect() : frame.getBoundingClientRect();
    const center = rect => rect.y + rect.height / 2;
    // The CSS caption reserves at least 32 CSS px, even when zoom shrinks the native overlay.
    const frameCenter = center(frame.getBoundingClientRect());
    return !!area?.width && name.width > 0 && summary.width >= 24 && name.right <= summary.left &&
      summary.right <= inspector.left && inspector.right <= area.right &&
      Math.abs(center(summary) - frameCenter) <= 2 && Math.abs(center(inspector) - frameCenter) <= 2 &&
      (!native || !frame.querySelector('.window-button'));
  })()`);
  if (titlebarTest) {
    const chrome = () => read(`(() => {
      const bar = document.querySelector('.window-frame');
      const area = bar.dataset.nativeControls === 'true' ? navigator.windowControlsOverlay.getTitlebarAreaRect() : bar.getBoundingClientRect();
      const button = selector => {
        const rect = document.querySelector(selector)?.getBoundingClientRect();
        return rect ? [rect.x, rect.y + rect.height / 2] : [];
      };
      return {
        nativeArea: [area.x, area.y, area.width, area.height],
        frameBottom: [bar.getBoundingClientRect().bottom],
        back: button('[data-history-action=back]'),
        brand: button('.window-brand'),
        menu: button('.desktop-menu-toggle'),
        sidebarToggle: button('.window-sidebar-toggle'),
      };
    })()`);
    const dockedChrome = async () => {
      await wait(() => read(`Math.abs(innerWidth - 1400) <= 2 &&
        ['.window-navigation', '.sidebar'].every(selector => document.querySelector(selector)?.getAnimations()
          .every(animation => animation.playState !== 'running'))`), 'docked title bar settled');
      return chrome();
    };
    const expectSameChrome = async (home, page) => {
      const current = await dockedChrome();
      for (const [part, position] of Object.entries(home)) {
        assert.ok(position.length === current[part].length && position.every((value, index) => Math.abs(value - current[part][index]) <= 1),
          `${page} ${part} shifted from ${position} to ${current[part]}`);
      }
    };
    const restoreHomeWidth = async () => {
      win.setContentSize(1400, 800);
      await wait(() => read('Math.abs(innerWidth - 1400) <= 2'), 'workspace width restored');
    };
    const homeChrome = await dockedChrome();
    await click('[data-nav-section=assistant]');
    await visible('.window-frame h1.window-conversation-name');
    await visible(summary); await visible(inspector);
    await wait(async () => Math.abs((await chrome()).nativeArea[3] - 32) <= 1, 'Assistant caption height');
    await expectSameChrome(homeChrome, 'Assistant');
    assert.equal(await read("!!document.querySelector('.assistant-view > .topbar')"), false);
    assert.equal(await read("document.querySelector('.window-conversation-status').textContent"), '');
    const sameSurface = () => read(`(() => {
      const bar = document.querySelector('.window-frame');
      const view = document.querySelector('.assistant-view');
      const sample = document.createElement('span');
      sample.style.background = 'var(--header-glass)';
      bar.append(sample);
      const glass = getComputedStyle(sample).backgroundColor;
      sample.remove();
      return getComputedStyle(bar, '::before').backgroundColor === glass &&
        getComputedStyle(bar).getPropertyValue('--surface') === getComputedStyle(view).getPropertyValue('--surface') &&
        Math.abs(bar.getBoundingClientRect().bottom - view.getBoundingClientRect().top) <= 1;
    })()`);
    await wait(sameSurface, 'the title uses the conversation surface and meets the transcript');
    for (const [activity, label] of [['working', /执行中|Working/], ['waiting', /等待确认|Confirmation pending/]]) {
      assistantActivity = activity;
      const status = '.window-conversation-status[data-activity=' + activity + ']';
      await visible(status);
      assert.match(await read(`document.querySelector('${status}').textContent`), label);
    }
    const checkActions = async panel => {
      await verifyTaskTabs({ win, read, wait, click, visible, pause, summary, panel, root,
        finish: () => finished.add(panel === '.assistant-view' ? PERSONAL_ASSISTANT_SESSION : sessionId) });
      await click(summary);
      await visible('.conversation-summary-popup .conversation-work-summary');
      assert.equal(await read("document.querySelectorAll('.conversation-summary-popup .work-summary-section-title').length"), 4);
      assert.equal(await read("document.querySelectorAll('.window-conversation-actions [data-work-summary-toggle]').length"), 0);
      await click(summary);
      await wait(() => read(`!document.querySelector('.conversation-work-summary')`), 'summary closed');
      await visible(inspector + '[aria-expanded=false]');
      await click(inspector);
      await visible('.right-inspector');
      await visible(inspector + '[aria-expanded=true]');
      await click(inspector);
    };
    const checkWidths = async () => {
      for (const width of [1400, 480]) {
        win.webContents.setZoomFactor(1);
        win.setContentSize(width, 720);
        await wait(() => read(`Math.abs(innerWidth - ${width}) <= 2`), 'conversation width ' + width);
        for (const zoom of [1, 1.25]) {
          win.webContents.setZoomFactor(zoom);
          await wait(titlebarFits, 'caption and action spacing at ' + width + ' / ' + zoom);
        }
      }
      win.webContents.setZoomFactor(1);
      win.setContentSize(1120, 720);
      await wait(titlebarFits, 'the restored conversation viewport fits');
    };
    await checkActions('.assistant-view');
    await checkWidths();
    fs.writeFileSync(path.join(root, 'assistant-titlebar.png'), (await win.webContents.capturePage()).toPNG());
    assistantActivity = 'idle';
    await wait(() => read("document.querySelector('.window-conversation-status').textContent === ''"), 'idle caption clears the status');
    await restoreHomeWidth();
    await enterChatFromList(sessionId);
    await visible('[data-conversation-titlebar=chat] .window-conversation-name');
    await visible('[data-message-id="turn-45-0"]');
    assert.equal(await read("document.querySelector('.window-conversation-name').textContent"), '设计评审记录');
    assert.equal(await read("document.querySelector('.window-conversation-status').textContent"), '');
    assert.equal(await read("!!document.querySelector('.main-stage .chat-panel[role=region] > .topbar')"), false);
    await wait(async () => Math.abs((await chrome()).nativeArea[3] - 32) <= 1, 'ordinary conversation caption height');
    await expectSameChrome(homeChrome, 'Conversation');
    await checkActions('.main-stage .chat-panel:has([data-message-id="turn-45-0"])');
    await checkWidths();
    fs.writeFileSync(path.join(root, 'conversation-titlebar.png'), (await win.webContents.capturePage()).toPNG());
    await restoreHomeWidth();
    await click('[data-nav-section=projects]');
    await visible('[data-desktop-page=projects]');
    await expectSameChrome(homeChrome, 'Home');
    assert.equal(await read("!!document.querySelector('.window-conversation-identity,.window-conversation-actions')"), false);
    console.log('Conversation titlebars passed: shared native caption, live Assistant states, ordinary chat title, actions, narrow width, zoom and workspace restoration.');
    app.quit();
    return;
  }
  if (process.argv.includes('--pdf-navigation')) {
    win.setContentSize(1184, 756);
    const pdf = await require('pdf-lib').PDFDocument.create();
    for (let number = 1; number <= 200; number++) pdf.addPage().drawText('Navigation fixture page ' + number);
    const filename = path.join(root, 'navigation.pdf');
    fs.writeFileSync(filename, await pdf.save());
    await enterChatFromList(sessionId);
    await visible('[data-message-id="turn-45-0"]');
    await read(`window.dispatchEvent(new CustomEvent('cardbush:open-inspector', {detail:{target:${JSON.stringify(filename)}}}));void 0`);
    const pageText = '[data-region-page="1"]:not([data-region-loading]) .pdf-region-text span';
    await wait(() => read('!!document.querySelector(' + JSON.stringify(pageText) + ')'), 'PDF first page painted');
    await wait(() => read("!document.querySelector('.right-inspector').getAnimations().length"), 'manual sidebar entrance settled');
    const splitWidth = await read("document.querySelector('.right-inspector').offsetWidth");
    await read('window.originalPageText=document.querySelector(' + JSON.stringify(pageText) + ');void 0');
    {
      await click('.sidebar-nav [data-nav-section=assistant]');
      await visible('[data-page=assistant]');
      const switched = await read("!!document.querySelector('.desktop-shell.sidebar-is-collapsed')");
      if (switched) await click('.window-sidebar-toggle');
      const entry = '.sidebar-session-groups .conversation-row[data-conversation-id=local-navigation-test]';
      const firstFrame = await read(`new Promise(resolve => {
        document.querySelector(${JSON.stringify(entry)}).click();
        requestAnimationFrame(() => resolve({
          chat: !!document.querySelector('.chat-panel [data-message-id="turn-45-0"]'),
          width: document.querySelector('.right-inspector').offsetWidth,
          samePage: document.querySelector(${JSON.stringify(pageText)}) === originalPageText,
        }));
      })`);
      assert.deepEqual(firstFrame, {chat:true, width:splitWidth, samePage:true}, 'return paints chat and its existing PDF together');
      if (switched) await click('.window-sidebar-toggle');
    }
    assert.equal(await read("!!document.querySelector('[data-message-id=\"turn-41-0\"]')"), false);
    await click('.conversation-history-paging button');
    await visible('[data-message-id="turn-41-0"]');
    console.log('Sidebar conversations restore the PDF split on the first frame; earlier turns remain available.');
    app.quit(); return;
  }
  if (inboxTest) {
    await require('./helpers/workspace-inbox.cjs').verify({ win, read, wait, visible, click, sessionId, showQuickPanel });
    app.quit(); return;
  }
  if (process.argv.includes('--home-components')) {
    await require('./helpers/home-component-publish.cjs')({root,project,win,read,visible,click,wait});
    app.quit(); return;
  }
  if (process.argv.includes('--workspace-headings')) {
    win.setContentSize(1112, 760);
    const toggle = '.recent-panel-header [data-inspector-toggle]';
    for (const [key, selector] of [
      ['components', '.components-app > header h1'], ['plugins', '.plugin-catalog-heading h2'],
      ['team', '.team-flow-header h1'], ['md-presentation', '.canvas-toolbar input'],
    ]) {
      await read(`window.dispatchEvent(new CustomEvent('cardbush-open-application',{detail:{id:'builtin:${key}'}}));void 0`);
      await visible('.feature-panel ' + selector);
      assert.equal(await read("document.querySelector('.feature-panel .topbar') !== null"), false, key + ' has one content header');
      await showQuickPanel(); await visible(toggle);
      if (key === 'components') {
        await click(toggle);
        await showQuickPanel(); await visible(toggle + '[aria-expanded=true]');
        await click(toggle);
        await showQuickPanel(); await visible(toggle + '[aria-expanded=false]');
      }
      await click('.recent-panel-close'); await click('[data-history-action=back]:enabled');
    }
    await visible('[data-desktop-page=projects]');
    console.log('Workspace headings and title bar inspector passed for all built-in feature pages.');
    app.quit(); return;
  }
  if (materialTest) {
    // Reopen from the user's saved-default case, not just a pristine profile.
    const material = await read('document.documentElement.dataset.windowMaterial');
    assert.ok(['mica-alt', 'none'].includes(material));
    await read(`localStorage.setItem('cardbush_theme_mode', 'dark');
      localStorage.setItem('cardbush_appearance', JSON.stringify({shared:{background:'#1A1A1A'}}));`);
    const reloaded = new Promise(resolve => win.webContents.once('did-finish-load', resolve));
    win.webContents.reload();
    await reloaded;
    await visible('.desktop-shell[data-page=assistant]');
    await wait(async () => (await read('document.documentElement.dataset.windowMaterial')) === material, 'saved default keeps native material');
    assert.equal(await read("JSON.parse(localStorage.getItem('cardbush_appearance')).shared.background"), '#1A1A1A');
    await enterChatFromList(sessionId);
    await visible('.chat-panel[role=region] .message-list');
    await require('./helpers/sidebar-material.cjs').inspect({ win, read, click, wait, pause, project });
    await require('./helpers/sidebar-material.cjs').checkManagement({ read, win, visible, wait, material, endpoint: appearanceEndpoint });
    app.quit();
    return;
  }
  const checkWorkspaceNavigation = async () => {
    win.setContentSize(1400, 800);
    await visible('.desktop-shell[data-sidebar-layout=docked]');
    await click('[data-nav-section=projects]');
    await visible('[data-page=home]');
    if (await read("!document.querySelector('[data-desktop-page=projects]')?.checkVisibility()")) {
      await click('[data-nav-section=projects]');
    }
    await visible('[data-desktop-page=projects]');
    const selected = () => read("Array.from(document.querySelectorAll('.sidebar-nav .nav-row[aria-current=page]'), b => b.dataset.navSection)");
    const tabs = '.sidebar-nav [data-nav-section=tabs]';
    await click(tabs);
    await visible('[data-page=tabs] [role=region] .right-inspector-tab-page.active');
    assert.deepEqual(await selected(), ['tabs'], 'only the full-page workspace is selected');
    const tabId = () => read("document.querySelector('.right-inspector-tab-page.active')?.dataset.inspectorPageId");
    const originalTab = await tabId();
    await click('.sidebar-more-apps');
    await click('[data-sidebar-app="builtin:plugins"]');
    await wait(() => read("(() => {const h=document.querySelector('.plugin-catalog-heading h2'); if (!h) return false; const r=h.getBoundingClientRect(); return h.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));})()"), 'Plugins is the visible, hit-testable page without closing the inspector');
    await click('[data-history-action=back]:enabled');
    await visible(tabs + '[aria-current=page]');
    assert.equal(await tabId(), originalTab, 'Back restores the exact tab workspace');
    await click('[data-history-action=back]:enabled');
    await visible('[data-page=home] [data-desktop-page=projects]');
    await read("window.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',altKey:true,bubbles:true}));void 0");
    await visible('[data-page=tabs]');
    await click(tabs);
    await visible('[data-desktop-page=projects]');
    assert.deepEqual(await selected(), ['projects'], 'closing the workspace restores its source page');
    const toggleSplit = () => read("window.dispatchEvent(new KeyboardEvent('keydown',{key:'b',ctrlKey:true,altKey:true,bubbles:true}));void 0");
    await toggleSplit();
    await visible('.desktop-shell:not(.inspector-covered) .right-inspector-tab-page.active');
    const splitTab = await tabId();
    assert.notEqual(splitTab, originalTab, 'opening the right-side split starts its own tab');
    assert.deepEqual(await selected(), ['projects'], 'the right-side split keeps Projects selected');
    await click(tabs);
    await visible('[data-page=tabs]');
    assert.deepEqual(await selected(), ['tabs']);
    assert.equal(await tabId(), originalTab, 'the workspace restores its own tab instead of the split tab');
    await click('.right-inspector-new-tab');
    await wait(async () => (await tabId()) !== originalTab, 'created a second tab in the workspace');
    win.setContentSize(720, 700);
    await wait(() => read("innerWidth === 720 && !!document.querySelector('[data-page=tabs][data-sidebar-layout=drawer].sidebar-is-collapsed')"), 'narrow workspace and collapsed drawer');
    await click('.sidebar-more-apps');
    await click('[data-sidebar-app="builtin:components"]');
    await visible('[data-page=components] .components-app');
    assert.equal(await read("document.querySelector('#right-inspector').inert"), true, 'the previous split cannot overlay a different page in a narrow window');
    await click('[data-history-action=back]:enabled');
    await visible('[data-page=tabs]');
    await click(tabs);
    await visible('[data-page=home] .right-inspector.soft-panel-visible');
    assert.equal(await tabId(), splitTab, 'returning restores the previously selected split tab');
    win.setContentSize(1400, 800);
    await wait(() => read('innerWidth === 1400'), 'wide workspace restored');
    await click(tabs);
    await click('[data-nav-section=projects]');
    await visible('[data-desktop-page=projects]');
    assert.deepEqual(await selected(), ['projects'], 'navigating away from full-page tabs selects Projects');
    const assistant = '.sidebar-nav [data-nav-section=assistant]';
    await click(assistant);
    await visible(assistant + '[aria-current=page]');
    await click(tabs);
    await visible('[data-page=tabs]');
    assert.equal(await read("document.querySelector('[data-nav-section=assistant]').hasAttribute('aria-current')"), false);
    await click(assistant);
    await visible('.assistant-view:not([hidden])');
    await visible(assistant + '[aria-current=page]');
    assert.deepEqual(await selected(), [], 'returning to Assistant clears the workspace selection');
    console.log('Tab workspace navigation passed: plugin hit testing, page history, narrow applications, retained tabs, split restoration, Home and Assistant.');
  };
  const checkPersonalTabIsolation = async () => {
    win.setContentSize(1400, 800);
    await visible('.desktop-shell[data-sidebar-layout=docked]');
    const tabs = '.sidebar-nav [data-nav-section=tabs]';
    const assistant = '.sidebar-nav [data-nav-section=assistant]';
    const activePane = '.right-inspector-tab-page.active';
    const tabId = () => read("document.querySelector('.right-inspector-tab.active')?.dataset.inspectorTabId");
    await click(tabs);
    await visible('[data-page=tabs] ' + activePane);
    const selectedTabs = () => read("Array.from(document.querySelectorAll('.right-inspector-tab[data-inspector-tab-id]'), tab => tab.dataset.inspectorTabId)");
    const originalTab = await tabId();
    const beforeOpen = await selectedTabs();
    await click('.right-inspector-new-tab');
    await wait(async () => (await tabId()) !== originalTab, 'new personal tab selected');
    const expectedTabs = [...beforeOpen, await tabId()];
    assert.deepEqual(await selectedTabs(),expectedTabs,'opening a new tab appends exactly one personal tab');
    await click(assistant);
    await visible('[data-page=assistant] .assistant-view:not([hidden])');
    const http = require('node:http');
    const requests = [];
    const server = http.createServer((request, response) => {
      if (request.url === '/favicon.ico') { response.writeHead(204).end(); return; }
      requests.push(request.url);
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      response.end('<title>Browser fixture</title><button>0</button><script>const button = document.querySelector("button"); button.onclick = () => button.textContent = Number(button.textContent) + 1;</script>');
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const origin = 'http://127.0.0.1:' + server.address().port;
      const address = '.right-inspector-content > .right-inspector-navigation .right-inspector-address';
      const navigate = url => read(`(() => {
        const form = document.querySelector(${JSON.stringify(address)}), input = form.querySelector('input');
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(url)});
        input.dispatchEvent(new Event('input', { bubbles: true }));
        requestAnimationFrame(() => form.requestSubmit());
      })()`);
      const guest = async (id, url) => wait(async () => {
        const selector = `[data-inspector-page-id="${id}"] webview`;
        const guestId = await read(`(() => { try { return document.querySelector(${JSON.stringify(selector)})?.getWebContentsId() } catch { return null } })()`);
        const contents = guestId && electron.webContents.fromId(guestId);
        return contents && !contents.isDestroyed() && contents.getURL() === url && !contents.isLoading() && contents;
      }, url);
      const agentAction = (action, id, session, path) => win.webContents.send('inspector:browser-action', {
        action, tabId: id, sessionId: session, ...(path ? { url: origin + path, background: true } : {}),
      });

      await click(tabs);
      await visible('[data-page=tabs] ' + activePane);
      assert.deepEqual(await selectedTabs(),expectedTabs,'Assistant restores the exact personal tab strip');
      assert.ok(expectedTabs.includes(originalTab));
      const active = await tabId();
      await navigate(origin + '/personal');
      const personalGuest = await guest(active, origin + '/personal');
      assert.equal(await personalGuest.executeJavaScript('document.querySelector("button").click(); document.querySelector("button").textContent'), '1');
      assert.equal(await read(`window.cardbushDesktop.browser.page(${personalGuest.id}, {action:'status'}).then(result => result.zoom)`), 1, 'native browser controls are still available to the user');
      await assert.rejects(() => read(`window.cardbushDesktop.bindInspectorBrowserReferences('personal-assistant', [{tabId:${JSON.stringify(active)}}])`),
        /referenced CardBush tab was closed or replaced/, 'Browser Use cannot adopt a personal guest');

      const assistantTab = 'browser:assistant-fixture', chatTab = 'browser:chat-fixture';
      agentAction('open', assistantTab, PERSONAL_ASSISTANT_SESSION, '/assistant');
      agentAction('open', chatTab, sessionId, '/chat');
      const assistantGuest = await guest(assistantTab, origin + '/assistant');
      const chatGuest = await guest(chatTab, origin + '/chat');
      const bind = (session, id, contents) => read(`window.cardbushDesktop.bindInspectorBrowserReferences(${JSON.stringify(session)}, [{tabId:${JSON.stringify(id)}, pageId:${JSON.stringify(String(contents.id))}}])`);
      for (const [session, id, contents] of [[PERSONAL_ASSISTANT_SESSION, assistantTab, assistantGuest], [sessionId, chatTab, chatGuest]]) {
        const [page] = await bind(session, id, contents);
        assert.equal(page.id, contents.id, 'Browser Use can still bind the conversation guest');
        assert.equal(page.visible, false, 'binding a conversation tab does not bring it over the personal workspace');
      }
      agentAction('activate', assistantTab, PERSONAL_ASSISTANT_SESSION);
      assert.deepEqual(await selectedTabs(), expectedTabs, 'background Agent actions cannot add to or select the personal tab strip');
      assert.equal(await tabId(), active);
      await click(assistant);
      await visible('[data-page=assistant] ' + activePane);
      assert.deepEqual(await selectedTabs(), [assistantTab]);
      assert.equal((await guest(assistantTab, origin + '/assistant')).id, assistantGuest.id);
      await enterChatFromList(sessionId);
      await visible('[data-page=chat] .chat-panel[role=region]');
      agentAction('activate', chatTab, sessionId);
      await visible('[data-page=chat] ' + activePane);
      assert.ok((await selectedTabs()).includes(chatTab));
      assert.ok(!(await selectedTabs()).some(id => expectedTabs.includes(id) || id === assistantTab));
      assert.equal((await guest(chatTab, origin + '/chat')).id, chatGuest.id);
      await require('./helpers/sidebar-guest-preview.cjs')({ win, read, chatGuest, pause, wait });
      await click(tabs);
      await visible('[data-page=tabs] ' + activePane);
      agentAction('close', assistantTab, PERSONAL_ASSISTANT_SESSION);
      await wait(() => assistantGuest.isDestroyed(), 'Assistant closes only its guest');
      assert.deepEqual(await selectedTabs(), expectedTabs);
      assert.equal(await tabId(), active);
      assert.equal((await guest(active, origin + '/personal')).id, personalGuest.id, 'switching pages keeps the same Electron guest');
      assert.equal(await personalGuest.executeJavaScript('document.querySelector("button").textContent'), '1', 'the live page state survives both conversations');
      assert.equal(requests.filter(url => url === '/personal').length, 1, 'switching back does not reload the personal page');
      console.log('Personal browsing passed: independent tab strips, native guest retention, private Browser Use scope and background Agent open/activate/close.');
    } finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  };
  if (process.argv.includes('--workspace-selection')) {
    await checkWorkspaceNavigation();
    app.quit(); return;
  }
  if (process.argv.includes('--personal-tab-isolation')) {
    await checkPersonalTabIsolation();
    app.quit(); return;
  }
  assert.equal(await read("!!document.querySelector('.recent-chat-copy')"), false, 'idle Assistant has no activity title');
  assert.ok(await read("!!document.querySelector('.sidebar-nav .assistant-stage[data-state=idle] svg[data-icon=robot]') && !document.querySelector('.window-frame .recent-chat-copy')"), 'the Assistant entry shows its default identity and activity');
  assert.equal(await read("Boolean(document.querySelector('.recent-turn-scroll'))"), false);
  assert.equal(await read("!!document.querySelector('.window-frame .assistant-stage')"), false, 'the title bar leaves the character in the sidebar');
  assert.ok(await read("document.querySelectorAll('[data-nav-section=assistant]').length===1 && !!document.querySelector('.sidebar-nav > .sidebar-assistant:first-child')"), 'the Assistant leads the left navigation');
  assert.deepEqual(await read("Array.from(document.querySelectorAll('.sidebar :is([data-nav-section=chat],[data-nav-section=projects],[data-nav-section=assistant])'), b => b.dataset.navSection)"), ['assistant','chat','projects']);
  const bounds = () => read("(() => {const button=document.querySelector('.conversation-inbox-trigger'), r=button.getBoundingClientRect();return r.width>=24 && r.left>=0 && r.right<=innerWidth && button.closest('.window-frame')!==null;})()");
  assert.ok(await bounds(), 'inbox fits in title bar');
  const away = {x:820,y:135};
  const move = p => win.webContents.sendInputEvent({type:'mouseMove', ...p});
  const isOpen = () => read("document.querySelector('.recent-turn-drawer').matches(':popover-open')");
  win.focus(); win.webContents.focus();
  const point = await read("(() => {const r=document.querySelector('.conversation-inbox-trigger').getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}})()");
  move(point); await pause(400);
  assert.equal(await isOpen(), false, 'hovering the inbox does not open it');
  await showQuickPanel();
  assert.ok(await read("(() => {const p=document.querySelector('.recent-turn-drawer').getBoundingClientRect(), b=document.querySelector('.conversation-inbox-trigger').getBoundingClientRect();return p.top>=b.bottom && p.left>=0 && p.right<=innerWidth})()"), 'inbox opens below title bar and stays in the window');
  await click('.recent-panel-close');
  move(away);
  if (process.argv.includes('--quick-access')) {
    if (await read("!!document.querySelector('.desktop-shell.sidebar-is-collapsed')")) await click('.window-sidebar-toggle');
    const rows = '.sidebar-session-groups .conversation-row';
    await visible(rows);
    assert.equal(await read("!!document.querySelector('.sidebar-nav .recent-bar-list,.sidebar-nav .recent-inline-toggle,.sidebar-nav .conversation-inbox-trigger')"), false);
    await click(rows); await visible('[data-message-id="turn-45-0"]');
    await read("localStorage.setItem('cardbush_projects', JSON.stringify([{id:'position-test',title:'Position test',rootPath:" + JSON.stringify(root) + "}]));void 0");
    win.webContents.reload();
    await visible('[data-page=assistant]');
    await click('[data-nav-section=projects]');
    const projectRow = '.desktop-library .workspace-project-list .project-row';
    await visible(projectRow);
    const anchor = await read("(() => {const r=document.querySelector(" + JSON.stringify(projectRow) + ").getBoundingClientRect();return {x:Math.round(r.left+26),y:Math.round(r.top+r.height/2)};})()");
    move(anchor);
    await visible('.project-hover-preview:popover-open');
    assert.ok(await read("(() => {const row=document.querySelector(" + JSON.stringify(projectRow) + ").getBoundingClientRect(), card=document.querySelector('.project-hover-preview').getBoundingClientRect(), rail=document.querySelector('.sidebar').getBoundingClientRect();return card.left>=rail.right && Math.abs(card.left-row.left)<=1 && card.top>=row.bottom;})()"), 'the real Projects page card stays aligned to the project row and clear of the rail');
    await read("Promise.all(document.querySelector('.project-hover-preview').getAnimations().map(a => a.finished)).then(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))))");
    fs.writeFileSync(path.join(project, 'tmp/sidebar-project-hover.png'), (await win.webContents.capturePage()).toPNG());
    await click('[data-nav-section=chat]');
    await visible('.workspace-project-chip');
    const locale = await read("new Intl.Locale(document.documentElement.lang).language");
    assert.equal(await read("document.querySelector('.workspace-project-chip').textContent.trim()"), require('../src/i18n/locales/' + locale + '.json').messages['workspace.noProject']);
    console.log('Sidebar passed: direct groups, separate click-only inbox, project card positioning and standalone composer label.');
    app.quit(); return;
  }
  const titleColors = [];
  win.webContents.debugger.attach('1.3');
  try {
    for (const scheme of ['light','dark']) {
      await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:scheme}]});
      await visible('.app.theme-'+(scheme==='light'?'bright':'dark')+' .conversation-inbox-trigger');
      await visible('.assistant-stage-actor svg[data-icon=robot]');
      titleColors.push(await read("getComputedStyle(document.querySelector('.recent-turn-drawer')).color"));
      assert.ok(await read("['.assistant-stage','.window-spacer'].every(sel=>{const c=getComputedStyle(document.querySelector(sel));return c.backgroundImage==='none' && c.backgroundColor==='rgba(0, 0, 0, 0)'})"), 'the title bar spacer and sidebar robot have no opaque backing');
      const rect = await read("(()=>{const r=document.querySelector('.sidebar-assistant').getBoundingClientRect();return {x:Math.round(r.x),y:Math.round(r.y),width:Math.round(r.width),height:Math.round(r.height)};})()");
      fs.writeFileSync(path.join(project,'tmp','assistant-scene-'+scheme+'.png'),(await win.webContents.capturePage(rect)).toPNG());
    }
    assert.notEqual(...titleColors, 'identity and status follow the native theme');
  } finally { win.webContents.debugger.detach(); }
  fs.writeFileSync(path.join(project, 'tmp/conversation-glass-bar.png'), (await win.webContents.capturePage()).toPNG());
  win.setContentSize(1400, 600); await pause(180);
  await read("window.dispatchEvent(new KeyboardEvent('keydown',{key:'t',code:'KeyT',ctrlKey:true,altKey:true,bubbles:true}));void 0");
  await visible('[data-desktop-page=events]');
  await wait(()=>read("document.querySelector('.desktop-library').scrollHeight > innerHeight+300"), 'event list has overflow');
  const scrollbar = await read(`(() => {
    const page = document.querySelector('.desktop-library'), rect = page.getBoundingClientRect();
    const gutter = rect.width - page.clientWidth;
    const trackTop = parseFloat(getComputedStyle(page, '::-webkit-scrollbar-track').marginTop);
    return { x:Math.floor(rect.right - gutter/2), y:Math.floor(innerHeight/2), gutter,
      trackTop, caption:document.querySelector('.window-frame').getBoundingClientRect().bottom };
  })()`);
  assert.ok(scrollbar.gutter > 0 && scrollbar.gutter <= 10 && scrollbar.trackTop >= scrollbar.caption,
    'the slim native scrollbar track starts below the window controls: ' + JSON.stringify(scrollbar));
  move({x:scrollbar.x, y:scrollbar.y}); await pause(450);
  assert.equal(await isOpen(), false, 'resting on the scrollbar does not preview the drawer');
  await read("document.querySelector('.desktop-library').scrollTop=0;void 0");
  const grip = {x:scrollbar.x, y:Math.ceil(scrollbar.caption)+12};
  move(grip);
  win.webContents.sendInputEvent({type:'mouseDown', button:'left', clickCount:1, ...grip});
  move({x:grip.x, y:grip.y+80});
  win.webContents.sendInputEvent({type:'mouseUp', button:'left', clickCount:1, x:grip.x, y:grip.y+80});
  await wait(()=>read("document.querySelector('.desktop-library').scrollTop > 0"),'dragging the thumb scrolls the event list');
  await read("document.querySelector('.desktop-library').scrollTop=270;void 0");
  await pause(120);
  assert.ok(await read("document.querySelector('.window-frame').getBoundingClientRect().top===0 && document.querySelector('.desktop-library').getBoundingClientRect().top<2"));
  fs.writeFileSync(path.join(project, 'tmp/conversation-glass-scrolled.png'), (await win.webContents.capturePage()).toPNG());
  win.setContentSize(1160, 620);
  await visible('.desktop-shell[data-sidebar-layout=drawer].sidebar-is-collapsed');
  await read("document.querySelector('.desktop-library').scrollTop=260;void 0");
  await pause(350);
  const captureMaterial = async name => fs.writeFileSync(path.join(project, 'tmp', 'workspace-material-' + name + '.png'),
    (await win.webContents.capturePage()).toPNG());
  assert.ok(await read("document.querySelector('.sidebar-assistant svg[data-icon=robot]').getBoundingClientRect().width > 0"), 'the packaged Assistant icon is visible');
  assert.ok(await read(`(() => {
    const button = document.querySelector('.sidebar-assistant'), stage = button.querySelector('.assistant-stage');
    const bounds = button.getBoundingClientRect(), scene = stage.getBoundingClientRect(), actor = stage.querySelector('.assistant-stage-actor').getBoundingClientRect();
    const profile = document.querySelector('.profile-trigger').getBoundingClientRect();
    return scene.width > 0 && scene.left >= bounds.left && scene.right <= bounds.right && bounds.bottom <= profile.top &&
      actor.left >= scene.left && actor.right <= scene.right && actor.top >= scene.top && actor.bottom <= scene.bottom;
  })()`), 'the transparent stage contains the robot above the profile');
  await captureMaterial('toolbar');
  await click('.window-sidebar-toggle');
  await wait(() => read("document.querySelector('.sidebar').getBoundingClientRect().width>265"), 'expanded navigation is over the artwork');
  await pause(350);
  await captureMaterial('sidebar');
  const material = () => read("({bar:getComputedStyle(document.querySelector('.window-frame'),'::before').backdropFilter, drawer:getComputedStyle(document.querySelector('.sidebar')).backdropFilter})");
  if (!await read("matchMedia('(prefers-reduced-transparency: reduce), (forced-colors: active)').matches")) {
    const glass = await material();
    assert.match(glass.bar, /blur\(/);
    assert.match(glass.drawer, /blur\(/);
    const continuous = await read(`(() => {
      const color = selector => getComputedStyle(document.querySelector(selector)).backgroundColor;
      const stage = color('.main-stage'), library = color('.desktop-library');
      return {stage, library, shell:color('.desktop-shell'), material: document.documentElement.dataset.windowMaterial};
    })()`);
    const transparent = 'rgba(0, 0, 0, 0)';
    if (continuous.material === 'mica-alt') {
      assert.equal(continuous.shell, transparent, 'the native Mica backdrop extends under the entire rail');
      assert.notEqual(continuous.stage, transparent, 'page content has a solid reading surface');
    } else {
      assert.equal(continuous.shell, continuous.stage, 'solid drawers have continuous backing across the rail');
    }
    assert.ok([transparent, continuous.stage].includes(continuous.library), 'page backing matches the stage ' + JSON.stringify(continuous));
    assert.equal(await read("!!document.querySelector('.recent-art-tint')"), false, 'only page content contributes to the header backdrop');
  }
  win.webContents.debugger.attach('1.3');
  try {
    await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', {
      features: [{name:'prefers-reduced-transparency',value:'reduce'}],
    });
    await wait(() => read("matchMedia('(prefers-reduced-transparency: reduce)').matches"), 'reduced transparency');
    assert.deepEqual(await material(), {bar:'none',drawer:'none'});
  } finally { win.webContents.debugger.detach(); }
  await click('.window-sidebar-toggle');
  win.setContentSize(1180, 760);
  await read("document.querySelector('.desktop-library').scrollTop=0;void 0");
  win.setContentSize(1400, 800);
  await click('[data-nav-section=projects]'); await visible('[data-desktop-page=projects]');
  await showQuickPanel();
  await visible('.recent-turn-drawer:popover-open .recent-notifications');
  assert.equal(await read("document.querySelector('.recent-turn-drawer [role=tablist], .recent-turn-drawer .conversation-row')"), null);
  await visible('[data-desktop-page=projects]');
  fs.writeFileSync(path.join(project, 'tmp/recent-conversation-drawer.png'), (await win.webContents.capturePage()).toPNG());
  await enterChatFromList(sessionId);
  const targetId = 'turn-45-0';
  await visible('[data-message-id="' + targetId + '"]');
  await wait(() => read("!document.querySelector('.recent-turn-drawer:popover-open')"), 'one click enters the chat');
  await visible('.main-stage .chat-panel[role=region]');
  await visible('[data-conversation-titlebar=chat] .window-conversation-name');
  const toggleTool = click;
  const toolbarFits = titlebarFits;
  assert.ok(await toolbarFits(), 'summary and inspector are grouped at the right of the conversation title');
  const summaryPoint = await read(`(() => {const r=document.querySelector('${summary}').getBoundingClientRect();
    return {x:Math.round(r.x+r.width/2), y:Math.round(r.y+r.height/2)};})()`);
  move(summaryPoint);
  const preview = '.conversation-summary-popup .conversation-work-summary';
  await pause(400);
  assert.equal(await read(`!!document.querySelector('${preview}')`), false, 'hover alone keeps the task manager closed');
  await toggleTool(summary);
  await visible(preview);
  await wait(()=>read(`!document.querySelector('${preview}')?.getAnimations().length`),'work summary reveal settles');
  const previewPoint = await read(`(() => {
    const el=document.querySelector('${preview}'), r=el.getBoundingClientRect(), panel=document.body.getBoundingClientRect();
    const y=Math.round(r.top+25);
    return {x:Math.round(r.x+r.width/2), y, rect:r.toJSON(), panel:panel.toJSON(),
      hits:[r.left+4,r.right-4].map(x=>document.elementFromPoint(x,y)?.className), fits:r.left>=panel.left && r.right<=panel.right && r.bottom<=panel.bottom &&
      [r.left+4,r.right-4].every(x=>el.contains(document.elementFromPoint(x,y)))};
  })()`);
  assert.ok(previewPoint.fits, 'the summary is visible and reachable inside the conversation: '+JSON.stringify(previewPoint));
  move({x:previewPoint.x,y:previewPoint.y}); await pause(440);
  await visible(preview);
  await toggleTool(summary); await wait(() => read("!document.querySelector('.conversation-work-summary')"), 'close from title');
  await toggleTool(summary); await visible('.conversation-work-summary');
  await toggleTool(summary); await wait(() => read("!document.querySelector('.conversation-work-summary')"), 'summary closes from the same group');
  await toggleTool(inspector); await visible('.right-inspector');
  await visible(inspector + '[aria-expanded=true]');
  await toggleTool(inspector);
  win.maximize();
  await wait(() => win.isMaximized() && read('innerWidth === ' + win.getContentSize()[0]), 'native window maximized');
  await wait(toolbarFits, 'title and action spacing and stacked rail shortcuts when maximized');
  win.unmaximize();
  await wait(() => !win.isMaximized() && read('innerWidth === ' + win.getContentSize()[0]), 'native window restored');
  await wait(toolbarFits, 'matching title and icon spacing after restoring the window');
  for (const width of [1180, 900, 640, 480]) {
    win.setContentSize(width, 720);
    // Windows can round the minimum content width to a neighboring CSS pixel at non-integer DPI scales.
    await wait(() => read(`Math.abs(innerWidth - ${width}) <= 2`), 'chat window resized to ' + width)
      .catch(async error => { throw Error(`${error.message} (actual ${await read('innerWidth')}, native ${win.getContentSize()[0]})`, { cause: error }); });
    await wait(toolbarFits, 'chat controls fit at ' + width + ' pixels');
  }
  const checkChatMargins = async (label, selector) => {
    const chat = '.main-stage .chat-panel[role=region]';
    await visible(chat + ' .composer-surface');
    await wait(() => read("document.querySelector('.sidebar').getAnimations().every(animation => animation.playState !== 'running')"), 'sidebar settles');
    const sample = () => read(`(() => {
      const rail = document.querySelector('.sidebar').getBoundingClientRect();
      const stage = document.querySelector('.main-stage').getBoundingClientRect();
      return Array.from(document.querySelector(${JSON.stringify(chat)}).querySelectorAll(${JSON.stringify(selector)}), el => {
        const rect = el.getBoundingClientRect();
        return {element: el.className, width: rect.width, left: rect.left - rail.right, right: stage.right - rect.right};
      }).filter(box => box.width > 0);
    })()`);
    const centered = boxes => boxes.every(box => box.left >= 0 && Math.abs(box.left - box.right) < 2);
    const margins = await wait(async () => {
      const boxes = await sample();
      return boxes.length && centered(boxes) && boxes[0];
    }, label).catch(async error => { throw Error(label + ': ' + JSON.stringify((await sample()).slice(-5)), {cause: error}); });
    console.log(label, margins);
  };
  win.setContentSize(1180, 760);
  await visible('.desktop-shell[data-sidebar-layout=drawer].sidebar-is-collapsed');
  await checkChatMargins('Transcript centers beside the rail', '.composer-surface,.message-row');
  await click('.window-sidebar-toggle');
  await wait(() => read("document.querySelector('.sidebar').getBoundingClientRect().width > 240"), 'chat drawer opens');
  await checkChatMargins('Transcript centers beside the expanded drawer', '.composer-surface,.message-row');
  await click('.window-sidebar-toggle');
  win.setContentSize(1160, 740);
  await pause(400);
  fs.writeFileSync(path.join(project, 'tmp/chat-titlebar-actions.png'), (await win.webContents.capturePage()).toPNG());
  win.setContentSize(1400, 800);
  await click('[data-nav-section=assistant]');
  await visible('.assistant-view:not([hidden]) [data-message-id=assistant-question]');
  assert.equal(await read("document.querySelector('.sidebar-nav [data-nav-section=assistant]').getAttribute('aria-current')"), 'page');
  const titleText = () => read("document.querySelector('.window-conversation-name')?.textContent ?? null");
  const titleStatus = () => read("document.querySelector('.window-conversation-status > span,.recent-chat-copy small')?.textContent ?? null");
  const sidebarName = () => read("document.querySelector('.sidebar-assistant-name').textContent");
  assert.equal(await titleText(), await sidebarName());
  assert.equal(await titleStatus(), null, 'an idle Assistant only shows its name');
  await visible(summary);
  assert.deepEqual(await read("Array.from(document.querySelectorAll('.window-conversation-actions button'), button => [button.hasAttribute('data-work-summary-toggle'),button.hasAttribute('data-inspector-toggle')])"),
    [[false,true]], 'Assistant keeps only inspector in the action group');
  await toggleTool(summary); await visible('.conversation-summary-popup .conversation-work-summary');
  await toggleTool(summary);
  await toggleTool(inspector); await visible('.right-inspector'); await toggleTool(inspector);
  await read("document.querySelector('[data-nav-section=assistant]').dispatchEvent(new MouseEvent('contextmenu', {bubbles:true, cancelable:true, clientX:72, clientY:120}));void 0");
  await click('[data-sidebar-menu-item=assistant-rename]');
  await visible('.assistant-rename-dialog:modal');
  const customName = 'Nova · Atlas '.repeat(4).trim();
  await win.webContents.insertText(customName);
  await click('.assistant-rename-dialog button[type=submit]');
  await wait(async () => await sidebarName() === customName, 'rename updates the Assistant identity immediately and preserves the full name');
  assert.equal(await titleText(), customName);
  win.setContentSize(480, 720);
  await wait(titlebarFits, 'Assistant title actions fit in a narrow window');
  await visible('.assistant-view:not([hidden])');
  await click('[data-nav-section=assistant]');
  await visible('.assistant-view [data-message-id=assistant-answer]');
  assert.equal(await read("!!document.querySelector('.recent-turn-drawer:popover-open,[data-turn-message]')"), false);
  win.setContentSize(1400, 800);
  await click('[data-nav-section=projects]');
  assert.equal(await read("!!document.querySelector('.window-chat-actions')"), false, 'chat-only controls leave with the conversation');
  assert.equal(await titleText(), null, 'the conversation title leaves with the idle Assistant');
  await showQuickPanel();
  await visible('[data-desktop-page=projects]');
  await visible('.recent-turn-drawer:popover-open .recent-notifications');
  win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
  win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
  await wait(() => read("!document.querySelector('.recent-turn-drawer:popover-open')"), 'dismiss with Escape');
  await click('[data-nav-section=assistant]'); await visible('.assistant-view:not([hidden])');
  await enterChatFromList(sessionId);
  await visible('[data-message-id="' + targetId + '"]');
  assert.equal(await titleText(), '设计评审记录');
  assert.equal(await titleStatus(), null, 'a completed reply leaves the conversation title without a running status');
  assert.equal(await read("document.querySelector('.main-stage .chat-panel[role=region]').getAttribute('aria-label')"), '设计评审记录', 'the chat retains its own accessible title');
  // Recent rows open even an empty conversation in one step.
  await click('[data-nav-section=projects]');
  await visible('.sidebar .sidebar-session-groups .conversation-row');
  await showSidebarSessions();
  await visible('.conversation-row[data-conversation-id=local-earlier]');
  assert.equal(await read("document.querySelectorAll('.sidebar-session-groups .conversation-row[data-conversation-id]').length"), 3);
  await click('.conversation-row[data-conversation-id=local-empty]');
  await wait(() => read("document.querySelector('.main-stage .chat-panel[role=region]')?.getAttribute('aria-label')==='Empty conversation' && !document.querySelector('.recent-turn-drawer:popover-open')"), 'empty chat opens directly');
  assert.equal(await titleText(), 'Empty conversation');
  if (process.argv.includes('--conversation-title')) {
    console.log('Conversation titles passed: Assistant naming, grouped summary and inspector, keyboard dismissal, narrow windows, and recent chat navigation.');
    app.quit();
    return;
  }
  await click('[data-nav-section=projects]'); await showSidebarSessions();
  const earlierRow = '.conversation-row[data-conversation-id=local-earlier]';
  await visible(earlierRow);
  await require('./helpers/recent-session-menu.cjs')({win, read, wait, visible, click, showSidebarSessions, row: earlierRow});
  await visible('[data-workspace-drop=recent] ' + earlierRow);
  await visible('[data-workspace-drop=recent] .conversation-row[data-conversation-id=local-navigation-test]');
  assert.equal(await read("document.querySelectorAll('.conversation-row[data-conversation-id=local-earlier]').length"), 1);
  assert.equal(await read("[...document.querySelectorAll('.sidebar .conversation-row')].every(row => row.closest('.sidebar-session-groups'))"), true);
  const latestTitle = await read("document.querySelector('.sidebar-session-groups [data-workspace-drop=recent] .conversation-title-text').textContent");
  assert.notEqual(latestTitle, 'Earlier conversation');
  await wait(() => read("innerWidth === 1400 && document.querySelector('.desktop-shell').dataset.sidebarLayout === 'docked' && !document.querySelector('.sidebar').getAnimations().length"), 'inbox settles after resizing');
  await click('.sidebar-session-groups [data-workspace-drop=recent] .conversation-row[data-conversation-id=local-navigation-test]');
  await wait(async () => await titleText() === latestTitle && !await isOpen(), 'the recent list opens its newest chat');
  move(away);
  await showSidebarSessions();
  await click(earlierRow);
  await visible('[data-message-id=other-user]');
  assert.equal(await titleText(), 'Earlier conversation', 'the title follows the selected chat');
  assert.equal(await titleStatus(), null);
  assert.equal(await read("document.querySelector('.sidebar-assistant-name').textContent"), customName);
  await click('[data-nav-section=projects]');
  assert.equal(await titleText(), null);
  await enterChatFromList('local-earlier');
  await visible('[data-page=chat] [data-message-id=other-user]');
  await click('[data-nav-section=projects]');
  await read("localStorage.setItem('cardbush_projects',JSON.stringify([{id:'fixture-project', rootPath:"+JSON.stringify(root)+",title:'Pinned project',pinned:true}]));void 0");
  await read("localStorage.setItem('cardbush_archived_conversation_ids',JSON.stringify(['local-earlier']));void 0");
  win.webContents.reload();
  await visible('[data-page=assistant]');
  await click('[data-nav-section=projects]');
  await visible('[data-desktop-page=projects]');
  await wait(async () => await sidebarName() === customName, 'the Assistant identity survives reload');
  await showSidebarSessions();
  await visible('.recent-session-rows [data-workspace-drop=fixture-project]');
  await click('.conversation-row[data-conversation-id=local-earlier]');
  await visible('[data-message-id=other-user]');
  await click('[data-nav-section=projects]');
  win.setSize(480, 650); await pause(200); assert.ok(await bounds(), 'toolbar controls fit at minimum width');
  win.setSize(590, 650);
  await showQuickPanel();
  await wait(() => read("(() => {const p=document.querySelector('.recent-turn-drawer').getBoundingClientRect();const close=document.querySelector('.recent-panel-close').getBoundingClientRect();return p.left>=0 && p.right<=innerWidth && close.width>0 && close.right<=p.right})()"), 'the open drawer settles within the narrow viewport');
  await enterChatFromList('local-earlier'); await visible('[data-message-id=other-user]');
  await click('[data-nav-section=projects]');
  await showSidebarSessions();
  await wait(() => read("!!document.querySelector('.conversation-row[data-conversation-id=local-navigation-test]') && !!document.querySelector('.conversation-row[data-conversation-id=local-earlier]') && !document.querySelector('.conversation-row[data-conversation-id=local-hidden]')"), 'retired archive preferences do not hide chats and internal sessions stay hidden');
  win.setContentSize(1084, 760);
  await pause(300);
  await read("window.pageEntrances=[];document.addEventListener('animationstart',event=>{if(event.animationName==='workspace-page-entrance') pageEntrances.push(event.target.className)});void 0");
  await click('[data-nav-section=assistant]');
  await visible('.window-frame .window-conversation-name');
  await wait(()=>read("pageEntrances.includes('main-stage')"),'Assistant enters with the Windows page transition');
  assert.equal(await read("!!document.querySelector('[data-nav-section=explore]')"), false);
  assert.equal(await read("!!document.querySelector('.desktop-menu-toggle')"),false);
  assert.ok(await bounds(), 'the inbox remains accessible with the compact sidebar');
  await click('.window-sidebar-toggle'); await visible('.desktop-menu-toggle');
  await pause(300);
  assert.ok(await read("document.querySelector('.desktop-menu-toggle').getBoundingClientRect().right <= document.querySelector('.sidebar').getBoundingClientRect().right+1"),'menu remains within the expanded sidebar');
  await click('.desktop-menu-toggle');
  await click('[data-menu-item=file]');
  assert.equal(await read("!!document.querySelector('[data-menu-item=openAppCenter]')"), false);
  await read("document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));void 0");
  await read("document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));void 0");
  await click('.window-sidebar-toggle'); await pause(300);
  fs.writeFileSync(path.join(project,'tmp','assistant-titlebar-alignment.png'),(await win.webContents.capturePage()).toPNG());
  await click('.sidebar-footer .profile-trigger');
  await click('.profile-popover:popover-open [data-profile-action=settings]');
  await visible('.settings-directory');
  await wait(()=>read("pageEntrances.includes('settings-track')"),'opening settings animates the retained page');
  await read('pageEntrances.length=0;void 0');
  await click('[data-settings-target=preferences]');
  await wait(()=>read("pageEntrances.includes('settings-track')"),'entering a category animates its contents');
  await pause(300); await read('pageEntrances.length=0;void 0');
  await click('[data-settings-section=notifications]'); await pause(100);
  assert.deepEqual(await read("Array.from(document.querySelectorAll('[data-settings-section][aria-expanded=true]'), node=>node.dataset.settingsSection)"), ['notifications']);
  assert.deepEqual(await read('pageEntrances'),[],'editing or disclosing settings does not replay navigation');
  win.webContents.debugger.attach('1.3');
  try {
    await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'reduce'}]});
    assert.ok(await read("!!document.querySelector('.assistant-stage svg[data-icon=robot]') && document.querySelector('.assistant-stage').getAnimations({subtree:true}).length===0"), 'reduced motion shows still frames across the stage');
    await click('[data-nav-section=projects]'); await visible('[data-desktop-page=projects]'); await pause(300);
    assert.deepEqual(await read('pageEntrances'),[], 'reduced motion skips the transition');
  } finally { win.webContents.debugger.detach(); }
  for (const id of ['local-navigation-test','local-earlier','local-empty']) {
    await showSidebarSessions();
    const selector = '.conversation-row[data-conversation-id="' + id + '"]';
    await visible(selector);
    await read(`document.querySelector('${selector}').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:60,clientY:360}));void 0`);
    await click('[data-sidebar-menu-item=delete]');
    await visible('.confirm-action-dialog input[type=checkbox]:checked');
    await click('.confirm-action-dialog .danger');
    await wait(() => read(`!document.querySelector('${selector}')`), 'moved to trash: ' + id);
  }
  await click('[data-nav-section=chat]');
  await visible(inspector);
  assert.equal(await titleStatus(), null, 'empty history has no running status and the inspector remains available');
  await toggleTool(inspector); await visible('.right-inspector'); await toggleTool(inspector);
  win.setContentSize(1180, 760);
  await visible('.new-chat-input .composer-surface');
  assert.equal(await titleStatus(), null, 'an unsent draft does not advertise running work');
  await visible('.desktop-shell[data-sidebar-layout=drawer].sidebar-is-collapsed');
  await checkChatMargins('Welcome input centers beside the rail', '.new-chat-input .composer-surface');
  await click('.window-sidebar-toggle');
  await wait(() => read("document.querySelector('.sidebar').getBoundingClientRect().width > 240"), 'welcome drawer opens');
  await checkChatMargins('Welcome input centers beside the expanded drawer', '.new-chat-input .composer-surface');
  await click('[data-nav-section=assistant]');
  await visible('.desktop-shell[data-page=assistant] .assistant-view:not([hidden])');
  await visible(inbox);
  assert.equal(await sidebarName(), customName, 'Assistant keeps its saved name after reload even with no ordinary chats');
  await click('[data-nav-section=assistant]'); await visible('.assistant-view [data-message-id=assistant-answer]');
  win.setContentSize(480, 700);
  await wait(() => read('Math.abs(innerWidth - 480) <= 2'), 'narrow workspace');
  await click('.window-sidebar-toggle');
  await visible('.desktop-shell[data-sidebar-layout=drawer]:not(.sidebar-is-collapsed)');
  await wait(() => read("['chat','projects'].every(section => { const b = document.querySelector('.sidebar [data-nav-section='+section+']'); const r = b.getBoundingClientRect(); return b.lastElementChild.checkVisibility() && r.width>=24 && b.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)); })"), 'both expanded rail rows show labels and accept clicks');
  await click('.sidebar [data-nav-section=chat]');
  await visible('.desktop-shell.sidebar-is-collapsed .new-chat-input .composer-surface');
  await wait(() => read("['chat','projects'].every(section => !document.querySelector('.sidebar [data-nav-section='+section+']').lastElementChild.checkVisibility())"), 'collapsed navigation shows only icons');
  await click('.sidebar [data-nav-section=projects]');
  await visible('[data-desktop-page=projects] .project-list-actions');
  await visible('[data-desktop-page=projects] [data-workspace-drop=fixture-project] .project-row');
  assert.deepEqual(await read("Array.from(document.querySelectorAll('.sidebar [data-nav-section][aria-current=page]'), b => b.dataset.navSection)"), ['projects'], 'projects is the only selected sidebar page');
  await click('.sidebar [data-nav-section=tabs]');
  await visible('[data-page=tabs] .right-inspector-tab-page.active');
  assert.deepEqual(await read("Array.from(document.querySelectorAll('[data-nav-section][aria-current=page]'), b => b.dataset.navSection)"), ['tabs'], 'the covered projects page and its sidebar shortcut are inactive');
  const tab = await read("document.querySelector('.right-inspector-tab-page.active').getAttribute('data-inspector-page-id')");
  await click('.sidebar [data-nav-section=tabs]');
  await wait(() => read("!document.querySelector('[data-page=tabs]')"), 'return from tab workspace');
  await visible('[data-desktop-page=projects]');
  assert.ok(tab);
  await click('.sidebar [data-nav-section=tabs]');
  await visible('[data-page=tabs] .right-inspector-tab-page.active');
  assert.equal(await read("document.querySelector('.right-inspector-tab-page.active').getAttribute('data-inspector-page-id')"), tab);
  console.log('Workspace navigation passed: compact rail, local conversation title actions, section/category entrance and reduced motion.');
  console.log('Recent conversation navigation passed: hover categories, direct chat entry, resume, Escape, reload, empty state, trash and narrow layout.');
  await checkWorkspaceNavigation();
  const maintenance = await read(`window.cardbushDesktop.runtime.command({
    protocol:${JSON.stringify(BUSH_RUNTIME_IPC_PROTOCOL)},type:'command',operationId:crypto.randomUUID(),
    command:{kind:'runtime.collect_cache',payload:{}}
  })`);
  assert.ok(maintenance.ok, JSON.stringify(maintenance.error));
  assert.equal(fs.existsSync(voiceFile(expiredId)), false, 'expiry removes the companion voice history');
  assert.equal(fs.existsSync(voiceFile(sessionId)), true, 'recoverable chats keep their companion voice history');
  // Reload with the three conversations in trash, then restore the original through Settings.
  win.webContents.reload();
  await visible('[data-page=assistant]');
  if (await read("!!document.querySelector('.desktop-shell.sidebar-is-collapsed')")) await click('.window-sidebar-toggle');
  await click('.sidebar-footer .profile-trigger');
  await click('.profile-popover:popover-open [data-profile-action=settings]');
  await click('[data-settings-target=data]');
  await click('[data-settings-section=cache]');
  await wait(() => read("document.querySelectorAll('.archive-manager-row').length === 3"), 'all three sessions retained after reload');
  await click('[data-archive-id=local-navigation-test] .secondary-button');
  await wait(() => read("document.querySelectorAll('.archive-manager-row').length === 2"), 'one conversation restored');
  await click('.sidebar-nav [data-nav-section=projects]');
  await enterChatFromList(sessionId);
  await visible('[data-message-id=turn-45-0]');
  assert.equal(await read("!!document.querySelector('.conversation-row[data-conversation-id=local-earlier]')"), false);
  await click('.sidebar-nav [data-nav-section=assistant]');
  await checkPersonalTabIsolation();
  app.quit();
}
