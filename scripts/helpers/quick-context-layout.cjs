// Exercise the actual rail inside ChatPanel, including its measured composer boundary.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

module.exports = async function testQuickContextLayout({ run, until, pause, window, root }) {
  await window.webContents.insertCSS(
    fs.readFileSync(path.join(root, 'src/styles/appearance.css'), 'utf8') + '\n' +
    fs.readFileSync(path.join(root, 'src/components/global-tooltip.css'), 'utf8') + '\n' + [
      fs.readFileSync(path.join(root, 'src/components/hover-preview.css'), 'utf8'),
      'body[data-context-layout-test] .app { position: fixed; inset: 0; display: block; width: 100vw !important; height: 100vh !important; --chat-track-width: 780px; --chat-inline-gutter: clamp(18px, calc(3vw + 10px), 46px); }',
      '@media (max-width: 760px) { body[data-context-layout-test] .app { --chat-inline-gutter: 12px; } }',
      'body[data-context-layout-test] .chat-panel { position: absolute; left: var(--test-chat-left); top: 30px; width: var(--test-chat-width); height: calc(100% - 30px); min-width: 0; }',
      '.context-layout-inspector { position: fixed; top: 30px; bottom: 0; left: calc(var(--test-chat-left) + var(--test-chat-width)); right: 0; z-index: 9; padding: 30px; background: #252a2e; color: #b9c0c5; font-size: 18px; border-left: 1px solid #666; }',
    ].join('\n'),
  );
  await run(`
    document.body.dataset.contextLayoutTest = '';
    document.body.style.setProperty('--test-chat-left', '120px');
    document.body.style.setProperty('--test-chat-width', '960px');
    const contextMessages = Array.from({ length: 65 }, (_, index) => [
      { id: 'context-user-' + index, role: 'user', turnId: 'context-turn-' + index, createdAt: '2026-09-05T00:00:00Z',
        content: '检查项目缺口与截图问题，这是第 ' + (index + 1) + ' 轮请求。' + 'very-long-unbroken-filename-'.repeat(8) },
      { id: 'context-assistant-' + index, role: 'assistant', turnId: 'context-turn-' + index, createdAt: '2026-09-05T00:00:01Z',
        content: '我先全面盘点项目现状，找出所有缺口再补。\\n\\n' +
          ('项目文档挺完整。检查代码里是否有未完成部分，以及最近一次改动是什么。继续读取后台、数据结构和实际页面，验证后再更新结论。\\n\\n').repeat(24) },
    ]).flat();
    updateChat({ language: 'zh', activeConversationId: 'session-context-layout',
      loading: false, historyLoading: false, messages: contextMessages, draft: '' });
    const inspector = document.createElement('div');
    inspector.className = 'context-layout-inspector';
    inspector.textContent = '右侧浏览器区域';
    document.body.append(inspector);
    window.turnJumpOffset = id => {
      const list = document.querySelector('.message-list');
      const item = list.querySelector('[data-message-id="' + id + '"]');
      return item.getBoundingClientRect().top - list.getBoundingClientRect().top;
    };
    window.noTurnOverlay = () => !document.querySelector('.quick-context-panel, .quick-context-popovers, .turn-hover-preview, .turn-hover-skeleton, .quick-context-rail [role=dialog]');
    undefined;
  `);
  await until("document.querySelectorAll('.quick-context-tick').length > 3", 'context rail fixture');
  await run(`
    window.contextTooltipHost=document.createElement('div');
    document.querySelector('.app').append(contextTooltipHost);
    window.contextTooltipRoot=require(${JSON.stringify(require.resolve('react-dom/client'))}).createRoot(contextTooltipHost);
    contextTooltipRoot.render(h(views.GlobalTooltip));
  `);
  const checkRail = async label => {
    assert.equal(await run("noTurnOverlay()"), true, label + ': no turn overlay');
    assert.ok(await run(`(() => {
      const area = document.querySelector('.chat-body').getBoundingClientRect();
      const ticks = document.querySelector('.quick-context-ticks').getBoundingClientRect();
      return ticks.height > 0 && ticks.left >= area.left && ticks.right <= area.right && ticks.top >= area.top && ticks.bottom <= area.bottom;
    })()`), label + ': visible rail stays inside the chat');
  };
  await run("updateChat({ draft: '保留这条草稿' })");
  await run(`updateChat({ messages: [...chatProps.messages,
    { id: 'context-new-user', role: 'user', content: '追加一个新的问题', createdAt: '2026-09-05T00:01:00Z' }] });`);
  await until("document.querySelector('.message-list')?.textContent.includes('追加一个新的问题')", 'new user turn');
  await until("document.querySelector('[data-turn-message-id=context-new-user]') !== null", 'new turn appears on the rail');

  for (const [width, height, chatWidth, left] of [
    [1200, 800, 960, 120],
    [1200, 800, 959, 120],
    [1024, 700, 760, 240],
    [720, 650, 680, 10],
    [680, 520, 640, 10],
    [680, 520, 639, 10],
    [1200, 800, 440, 256],
    [980, 700, 330, 256],
    [780, 500, 300, 120],
    [1200, 800, 820, 10],
    [1200, 800, 1160, 10],
  ]) {
    window.setContentSize(width, height);
    await run("document.body.style.setProperty('--test-chat-width', '" + chatWidth + "px'); document.body.style.setProperty('--test-chat-left', '" + left + "px')");
    if (chatWidth < 640) {
      await until("getComputedStyle(document.querySelector('.quick-context-handle')).display === 'none'", 'narrow conversation hides rail');
      assert.ok(await run('noTurnOverlay()'), 'narrow conversation has no overlay');
      assert.equal(await run("document.querySelector('.quick-context-tick').getClientRects().length"), 0, 'hidden ticks cannot overlap or intercept the transcript');
    } else {
      await until("getComputedStyle(document.querySelector('.quick-context-handle')).display !== 'none'", 'wide conversation restores rail');
      assert.ok(await run("document.querySelector('.quick-context-handle').getBoundingClientRect().left - document.querySelector('.chat-body').getBoundingClientRect().left >= 20"), 'rail keeps a visible inset from the conversation edge');
      await until("document.querySelector('.quick-context-handle').getBoundingClientRect().right + 2 <= document.querySelector('.message-row').getBoundingClientRect().left", 'rail hit area stays clear of message text');
      await until("(() => {const message=document.querySelector('.message-row').getBoundingClientRect(),composer=document.querySelector('.composer-surface').getBoundingClientRect();return Math.abs(message.left-composer.left)<2&&Math.abs(message.right-composer.right)<2})()", 'composer and transcript restore the same reading column after resize');
      await checkRail('viewport ' + width + ' / pane ' + chatWidth);
    }
    assert.equal(await run('chatProps.draft'), '保留这条草稿', 'resizing preserves the draft');
  }
  await run("document.body.style.setProperty('--test-chat-width', '960px');document.querySelector('[data-work-summary-toggle]').click()");
  await until("!!document.querySelector('.conversation-work-summary')", 'open title summary');
  await checkRail('the title summary does not reduce conversation width');
  await run("document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))");
  await until("!document.querySelector('.conversation-work-summary')", 'dismiss summary without a window resize');
  await run("document.querySelector('.composer-surface').style.minHeight = '260px'");
  await checkRail('expanded composer');
  await run("document.querySelector('.composer-surface').style.minHeight = ''");
  for (const theme of ['theme-light', 'theme-dark']) {
    await run("document.querySelector('.app').className = 'app " + theme + "'");
    await checkRail(theme);
  }
  if (process.env.CARDBUSH_QUICK_CONTEXT_SCREENSHOT) {
    fs.writeFileSync(process.env.CARDBUSH_QUICK_CONTEXT_SCREENSHOT, (await window.webContents.capturePage()).toPNG());
  }
  // Hidden test windows need Chromium focus without taking over the desktop.
  const ownsDebugger = !window.webContents.debugger.isAttached();
  if (ownsDebugger) window.webContents.debugger.attach('1.3');
  try {
    await window.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
    await until('document.hasFocus()', 'tooltip window focus');
    window.webContents.sendInputEvent({ type: 'mouseMove', x: 10, y: 10 });
    await pause(80);
    await require('./quick-context-motion.cjs')({ run, until, window });
    const point = await run(`(() => {
      const tick = document.querySelector('[data-turn-message-id=context-user-3]');
      const r = tick.getBoundingClientRect();
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    })()`);
    window.webContents.sendInputEvent({ type: 'mouseMove', ...point });
    await pause(450);
    await until("document.querySelector('.turn-hover-preview-reply')?.textContent.includes('全面盘点项目现状')", 'hover reads the matching local answer');
    assert.ok(await run(`(() => {
      const trigger = document.querySelector('[data-turn-message-id=context-user-3]');
      const card = document.getElementById(trigger.getAttribute('aria-describedby'));
      const chat = trigger.closest('.chat-body').getBoundingClientRect(), rect = card.getBoundingClientRect();
      return card.querySelector('strong').textContent.includes('第 4 轮') && card.getAttribute('role') === 'tooltip' &&
        rect.left >= chat.left && rect.right <= chat.right && rect.bottom <= chat.bottom &&
        !document.querySelector('.quick-context-panel,.global-tooltip,.turn-hover-preview button');
    })()`), 'one bounded excerpt follows the new tick and does not open the retired click panel');
    for (const type of ['mouseDown', 'mouseUp']) window.webContents.sendInputEvent({ type, ...point, button:'left', clickCount:1 });
    await until("Math.abs(turnJumpOffset('context-user-3') - 16) < 2", 'one click moves to the exact prompt');
    await until("document.querySelector('.quick-context-tick.current')?.dataset.turnMessageId === 'context-user-3'", 'reading indicator follows the jump');
    assert.ok(await run("noTurnOverlay() && !document.querySelector('.quick-context-tick:is([aria-haspopup],[title],[aria-expanded])')"));
    assert.equal(await run("chatProps.draft"), '保留这条草稿');
    window.webContents.sendInputEvent({type:'mouseMove',x:10,y:10});
    await run("document.querySelector('[data-turn-message-id=context-user-6]').focus({preventScroll:true})");
    // Electron sends the native Enter keypress separately from raw key down/up.
    window.webContents.sendInputEvent({type:'keyDown',keyCode:'Return'});
    window.webContents.sendInputEvent({type:'char',keyCode:'\r'});
    window.webContents.sendInputEvent({type:'keyUp',keyCode:'Return'});
    await until("Math.abs(turnJumpOffset('context-user-6') - 16) < 2", 'Enter jumps without a second step');
    assert.ok(await run("noTurnOverlay() && document.activeElement.dataset.turnMessageId === 'context-user-6'"));
    await run(`updateChat({ messages: [...chatProps.messages, {id:'new-answer',role:'assistant',content:'新回复',createdAt:'2026-09-05T00:01:01Z'}] })`);
    await until("document.querySelector('.message-list')?.textContent.includes('新回复')", 'appended reply');
    await pause(160);
    assert.ok(await run("Math.abs(turnJumpOffset('context-user-6') - 16) < 2"), 'new replies do not pull a reader back to the bottom');
    await run("updateChat({ activeConversationId:'session-context-other', messages:[{id:'other-user',role:'user',content:'其它会话',createdAt:'2026-09-05T00:02:00Z'}] })");
    await until("!!document.querySelector('[data-turn-message-id=other-user]') && document.querySelectorAll('.quick-context-tick').length === 1", 'new session has only its own turns');
    assert.ok(await run('noTurnOverlay()'));
  } finally {
    try {
      await window.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: false });
    } finally {
      if (ownsDebugger) window.webContents.debugger.detach();
    }
  }
  await require('./quick-context-stress.cjs')({run,until,pause,window,root});
  await run(`contextTooltipRoot.unmount(); contextTooltipHost.remove();
    document.querySelector('.context-layout-inspector').remove(); delete document.body.dataset.contextLayoutTest;
    void 0;`);
  await require('./quick-context-visual.cjs')({run, until, pause, window, root});
  console.log('Quick context layout passed: direct click and Enter, draft retention, session isolation, split-pane widths, live resize, short window, expanded composer, themes, scroll isolation and async hover.');
};
