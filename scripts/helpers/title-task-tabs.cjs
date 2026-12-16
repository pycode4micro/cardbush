const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');

// Exercise the real desktop tab strip with deterministic Runtime replies. No model or live project required.
function taskFixture(parentSessionId, createdAt, finished) {
  const task = { protocol: 'bush.subagent_task.v1', taskId: 'task-' + parentSessionId, parentSessionId,
    parentTurnId: 'turn-45', childSessionId: 'child-' + parentSessionId, childTurnId: 'thread-turn', agentName: '手柄适配',
    prompt: '测试蓝牙断开后的自动重连', inheritContext: false, inheritedMessageCount: 0, origin: 'subagent',
    status: finished ? 'completed' : 'running', finalResponse: finished ? '重连测试完成' : '', errorMessage: '',
    usage: {}, revision: finished ? 2 : 1, createdAt, updatedAt: createdAt };
  const nodes = ['关卡规划','场景拼接','敌人布局','试玩验证'].map((name, i) => ({
    id: 'stage-' + i, name, dependsOn: [[],['stage-0'],['stage-0'],['stage-1','stage-2']][i],
    status: ['completed','completed','completed','pending'][i],
  }));
  const overview = { id: 'run-' + parentSessionId, parentSessionId, teamId: 'test', teamRevision: 1,
    createdAt, updatedAt: createdAt, status: 'paused', name: '首关改版', nodes };
  const run = { ...overview, parentTurnId: 'turn-45', input: 'demo', agents: [],
    workflow: { id: 'test', name: overview.name, nodes: nodes.map(node => ({ id: node.id, name: node.name,
      agent_id: 'editor', prompt: node.name, depends_on: node.dependsOn })) } };
  return { task, run };
}

async function verifyTaskTabs({ win, read, wait, click, visible, pause, summary, panel, root, finish }) {
  // Exercise both layouts. The Assistant keeps its sidebar docked while a
  // child fills the workspace. Ordinary chats use the automatic layout.
  const lockSidebar = panel === '.assistant-view';
  const toggleLock = async () => {
    await click('.desktop-menu-toggle');
    await click('[data-menu-item=view]');
    await click('[data-menu-item=toggleSidebarLock]');
  };
  if (lockSidebar) await toggleLock();
  const selector = panel === '.assistant-view' ? '.assistant-messages' : panel + ' .message-list';
  await visible(selector);
  await read(`window.taskParent = document.querySelector('${selector}');
    window.taskDraft = document.querySelector('${panel} .composer-surface textarea');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(taskDraft,'未发出的草稿');
    taskDraft.dispatchEvent(new Event('input',{bubbles:true}));void 0`);
  await pause(450);
  await read("taskParent.dispatchEvent(new WheelEvent('wheel',{deltaY:-360,bubbles:true,cancelable:true})); taskParent.scrollTop=140;void 0");
  await pause(200);
  // Earlier messages wrap differently in a split. Compare the visible message
  // and its pixel offset across widths, and scrollTop at the original width.
  const readingPosition = () => read(`(() => {
    const top = taskParent.getBoundingClientRect().top;
    const row = [...taskParent.querySelectorAll('[data-message-id]')].find(el => el.getBoundingClientRect().bottom > top + 20);
    return { id: row.dataset.messageId, offset: row.getBoundingClientRect().top - top,
      scroll: taskParent.scrollTop, width: taskParent.clientWidth };
  })()`);
  const before = await readingPosition();
  assert.ok(before.scroll > 0, 'parent is scrolled away from the bottom');
  const checkSplit = async () => {
    const layout = await read(`(() => {
      const main = document.querySelector('.main-stage'), right = document.querySelector('#right-inspector');
      const child = right?.querySelector('.right-inspector-tab-page.active .subagent-conversation');
      const a = main.getBoundingClientRect(), b = right?.getBoundingClientRect();
      return { chat: !main.inert && a.width > 0, child: !!child && child.checkVisibility() && !child.closest('[inert]'),
        adjacent: !!b && b.width > 0 && Math.abs(a.right - b.left) < 2, sameChild: child === window.taskChild };
    })()`);
    assert.deepEqual(layout, { chat: true, child: true, adjacent: true, sameChild: true },
      'split keeps the same task visible and interactive beside the parent');
  };
  const checkReturn = async () => {
    await wait(() => read("!document.querySelector('.main-stage').inert"), 'conversation restored');
    await pause(450);
    assert.ok(await read(`taskParent===document.querySelector('${selector}') && taskDraft.isConnected`));
    assert.equal(await read('taskDraft.value'), '未发出的草稿');
    const after = await readingPosition();
    assert.equal(after.id, before.id, panel + ' parent reading anchor');
    assert.ok(Math.abs(after.offset - before.offset) < 3, panel + ' parent message offset ' + before.offset + ' -> ' + after.offset);
  };
  const point = await read(`(() => {
    const box = document.querySelector('.window-conversation-name').getBoundingClientRect();
    const x = Math.round(box.left + box.width / 2), y = Math.round(box.top + box.height / 2);
    return document.elementFromPoint(x,y)?.closest('[data-work-summary-toggle]') ? { x, y } : null;
  })()`);
  assert.ok(point, 'the title itself is part of the summary trigger');
  win.webContents.sendInputEvent({ type: 'mouseMove', ...point });
  await pause(400);
  assert.equal(await read("!!document.querySelector('.conversation-summary-popup')"), false, 'hovering never opens the task manager');
  assert.equal(await read("!!document.querySelector('#right-inspector[aria-hidden=false]')"), false, 'open a task directly with the inspector closed');
  await click(summary);
  await visible('.summary-thread-list button');
  await visible('.summary-graph button');
  await pause(300);
  fs.writeFileSync(path.join(root, panel === '.assistant-view' ? 'assistant-summary.png' : 'chat-summary.png'), (await win.webContents.capturePage()).toPNG());
  const row = await read(`(() => {
    const box = document.querySelector('.summary-thread-list button').getBoundingClientRect();
    return { x: Math.round(box.left + box.width / 2), y: Math.round(box.top + box.height / 2) };
  })()`);
  win.webContents.sendInputEvent({ type: 'mouseMove', ...row });
  await pause(250);
  await visible('.summary-thread-list button');
  for (const type of ['mouseDown', 'mouseUp']) {
    win.webContents.sendInputEvent({ type, button: 'left', clickCount: 1, ...row });
  }
  await visible('.right-inspector-tab-page.active .subagent-conversation');
  await visible('.inspector-view-action');
  assert.equal(await read('document.querySelector(".inspector-view-action button").getAttribute("aria-label")'),
    require('../../src/i18n/locales/zh.json').messages['inspectorTabStrip.splitView'], 'the toolbar describes splitting the view');
  if (lockSidebar) {
    await wait(() => read(`(() => {
      const side = document.querySelector('.desktop-shell[data-sidebar-locked] > .sidebar');
      const back = document.querySelector('.inspector-view-action button').getBoundingClientRect();
      return side && side.getBoundingClientRect().right <= back.left &&
        document.elementFromPoint(back.x+back.width/2, back.y+back.height/2)?.closest('.inspector-view-action') != null;
    })()`), 'locked sidebar leaves the child workspace restore control accessible');
  }
  assert.ok(await read(`(() => {
    const button=document.querySelector('.inspector-view-action button');
    const rect=button.getBoundingClientRect();
    return !button.textContent.trim() && button.querySelector('svg.lucide-minimize') &&
      !!button.getAttribute('aria-label') && (button.getAttribute('data-global-tooltip-title')||button.getAttribute('data-tooltip')||button.title)===button.getAttribute('aria-label') &&
      rect.width >= 30 && rect.width <= 36 && !button.closest('[role=tablist]');
  })()`), 'icon-only restore button stays compact, labeled and independent of the tab list');
  assert.equal(await read('!!document.querySelector(".inspector-cover-capsule")'), false, 'no parent overlay on child input');
  await pause(350);
  fs.writeFileSync(path.join(root, 'task-workspace.png'), (await win.webContents.capturePage()).toPNG());
  await read("window.taskChild = document.querySelector('.right-inspector-tab-page.active .subagent-conversation');void 0");
  await click('.inspector-view-action button');
  await checkReturn();
  await checkSplit();
  await click(summary);
  await click('.summary-thread-list button');
  await visible('.right-inspector-tab-page.active .subagent-conversation');
  assert.equal(await read("document.querySelectorAll('[data-inspector-tab-id^=subagent]').length"), 1);
  await click(summary);
  await click('.summary-graph button:nth-of-type(2)');
  await visible('.team-run-inspector .team-flow-detail');
  assert.equal(await read("document.querySelector('.team-run-inspector .team-flow-detail strong').textContent"), '场景拼接');
  await click(summary);
  await click('.summary-graph button:nth-of-type(3)');
  await wait(() => read("document.querySelector('.team-run-inspector .team-flow-detail strong')?.textContent==='敌人布局'"), 'same run selects new step');
  assert.equal(await read("document.querySelectorAll('[data-inspector-tab-id^=team-run]').length"), 1);
  assert.equal(await read('document.querySelector(".team-run-inspector [data-selected=true]")?.dataset.nodeId'), 'stage-2');
  await pause(350);
  fs.writeFileSync(path.join(root, 'team-workspace.png'), (await win.webContents.capturePage()).toPNG());
  finish();
  await click('.right-inspector-tab.active .right-inspector-tab-close');
  await checkReturn();
  await click(summary);
  await wait(() => read("document.querySelector('.summary-thread-copy small')?.textContent==='重连测试完成'"), 'child finished while parent was covered');
  await click('.summary-thread-list button');
  await visible('.right-inspector-tab-page.active .subagent-conversation');
  for (const type of ['keyDown', 'keyUp']) win.webContents.sendInputEvent({ type, keyCode: 'Escape' });
  await checkReturn();
  const contextClick = selector => read(`document.querySelector('${selector}').dispatchEvent(
    new MouseEvent('contextmenu',{clientX:innerWidth-4,clientY:innerHeight-4,bubbles:true,cancelable:true}))`);
  const inputAction = '[data-sidebar-menu-item="inspector-input"]';
  // A Team run has no composer of its own. Its menu addresses the covered parent.
  await click(summary);
  await click('.summary-graph button:nth-of-type(2)');
  await visible('.right-inspector-tab-page.active .team-flow-run-caption');
  await pause(350);
  await contextClick('.right-inspector-tab-page.active .team-flow-run-caption');
  await visible(inputAction);
  assert.equal(await read(`document.querySelector('${inputAction}').textContent`), require('../../src/i18n/locales/zh.json').messages['inspectorCoverControls.input']);
  fs.writeFileSync(path.join(root, 'task-input-menu.png'), (await win.webContents.capturePage()).toPNG());
  assert.ok(await read(`(() => {const r=document.querySelector('${inputAction}').getBoundingClientRect();return r.right<=innerWidth && r.bottom<=innerHeight;})()`));
  await click(inputAction);
  await visible('.inspector-quick-input textarea');
  assert.equal(await read("document.querySelector('.inspector-quick-input textarea').value"), '未发出的草稿', 'input targets the original parent');
  for (const type of ['keyDown', 'keyUp']) win.webContents.sendInputEvent({ type, keyCode: 'Escape' });
  await wait(() => read("!document.querySelector('.inspector-quick-input')"), 'Escape closes only quick input');
  // Moving the composer out of the quick-input portal remounts its textarea.
  await read(`window.taskDraft = document.querySelector('${panel} .composer-surface textarea');void 0`);
  await visible('.right-inspector-tab-page.active .team-flow-run-caption');
  await click('[data-inspector-tab-id^=subagent] .right-inspector-tab-select');
  const child = '.right-inspector-tab-page.active .subagent-conversation';
  await visible(child+' .composer-stack textarea');
  for (const selector of [child+' .subagent-conversation-heading', child+' .message-list', '.right-inspector-toolbar']) {
    await contextClick(selector);
    await pause(80);
    assert.equal(await read(`!!document.querySelector('${inputAction}, .inspector-quick-input, .inspector-cover-capsule')`), false,
      'a child with its own composer never offers a second input on '+selector);
  }
  assert.equal(await read(`document.querySelector('${child} .composer-stack textarea').value`), '', 'the child never adopts the parent draft');
  fs.writeFileSync(path.join(root, 'child-input.png'), (await win.webContents.capturePage()).toPNG());
  await click('.inspector-view-action button');
  await checkReturn();
  await checkSplit();
  await click('.window-conversation-actions [data-inspector-toggle]');
  await wait(() => read("document.querySelector('#right-inspector').inert"), 'close the split');
  await checkReturn();
  const restored = await readingPosition();
  assert.equal(restored.width, before.width, 'parent returned to the original width');
  assert.ok(Math.abs(restored.scroll - before.scroll) < 3, panel + ' parent scroll position ' + before.scroll + ' -> ' + restored.scroll);
  if (lockSidebar) await toggleLock();
  else {
    const size = win.getContentSize();
    await click(summary);
    await click('.summary-thread-list button');
    await visible('.inspector-view-action button');
    win.setContentSize(640, size[1]);
    await wait(() => read("innerWidth<=640 && !!document.querySelector('.desktop-shell[data-sidebar-layout=drawer]')"), 'narrow task cover');
    await click('.inspector-view-action button');
    await pause(450);
    await checkSplit();
    assert.equal(await read('taskDraft.value'), '未发出的草稿');
    win.setContentSize(...size);
    await wait(() => read('innerWidth>1280'), 'restore the wide split');
    await wait(() => read("!!document.querySelector('.desktop-shell[data-sidebar-layout=docked]:not(.sidebar-is-collapsed)')"), 'restore the docked sidebar after splitting in drawer mode');
    await click('.window-conversation-actions [data-inspector-toggle]');
    await wait(() => read("document.querySelector('#right-inspector').inert"), 'close the restored split');
  }
  console.log('Task workspace passed:', panel, 'draft, reading position, live update, task reuse, Team selection and explicit split.');
}

module.exports = { taskFixture, verifyTaskTabs };
