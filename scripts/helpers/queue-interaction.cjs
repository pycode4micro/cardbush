const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

module.exports = async ({ run, until, pause, window, root }) => {
  await run(`
    window.queueOriginalProps = { ...chatProps };
    window.queueOrders = [];
    window.queueGuided = [];
    window.queueFixture = [
      { id: 'q1', text: '第一条：保留清楚的提示词。\\n第二行：验证换行与完整内容。\\n第三行：这里不能被两行截断。', createdAt: '2026-09-11T00:00:00Z' },
      { id: 'q2', text: '第二条：先完善拖拽排序，再核对显示效果。', createdAt: '2026-09-11T00:00:01Z' },
      { id: 'q3', text: '第三条：排队时保留完整提示词，完成后再运行下一条。', createdAt: '2026-09-11T00:00:02Z' },
    ];
    window.setQueueFixture = items => {
      queueFixture = items;
      updateChat({ queuedMessages: items, queuedMessageCount: items.length, queuedMessagePreview: items[0]?.text ?? '' });
    };
    updateChat({ language: 'zh', sending: true, activeTurnId: 'queue-turn', permissionMode: 'all_free', queueLocked: false,
      onToggleQueueLock: () => updateChat({ queueLocked: !chatProps.queueLocked }),
      onReorderQueuedMessage: (sourceId, targetId) => {
        setQueueFixture(views.reorderScopedQueue(queueFixture, sourceId, targetId, item => item.id, () => 'session-a'));
        queueOrders.push(queueFixture.map(item => item.id));
      },
      onGuideQueuedMessage: async id => { queueGuided.push(id); setQueueFixture(queueFixture.filter(item => item.id !== id)); },
      onRemoveQueuedMessage: (id, options) => {
        const index = queueFixture.findIndex(item => item.id === id);
        const removed = queueFixture[index];
        setQueueFixture(queueFixture.filter(item => item.id !== id));
        if (options?.undoable) return () => setQueueFixture(queueFixture.toSpliced(index, 0, removed));
      },
    });
    setQueueFixture(queueFixture);
    window.queuePoint = (id, handle = true, fraction = 0.5) => {
      const row = document.querySelector('[data-queue-item-id="' + id + '"]');
      const target = handle ? row.querySelector('.runtime-queue-drag-handle') : row;
      const r = target.getBoundingClientRect();
      return { x: Math.round(r.left + (handle ? r.width / 2 : 60)), y: Math.round(r.top + r.height * fraction) };
    };
    void 0;
  `);
  await until("document.querySelectorAll('.runtime-queue-list > .runtime-queue-item').length===3", 'guidance rows appear above the composer');
  assert.equal(await run("document.querySelectorAll('.composer-queue-row').length"), 0, 'no duplicate queue summary above input');
  assert.equal(await run("document.querySelectorAll('.composer-runtime-rail').length"), 1, 'one queue view owns all items');
  const clickMenuTrigger = async selector => {
    await pause(200);
    const point = await run(`(() => {
      const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`);
    window.webContents.sendInputEvent({ type: 'mouseMove', ...point });
    window.webContents.sendInputEvent({ type: 'mouseDown', ...point, button: 'left', clickCount: 1 });
    window.webContents.sendInputEvent({ type: 'mouseUp', ...point, button: 'left', clickCount: 1 });
  };
  const openMenu = async selector => {
    await clickMenuTrigger(selector);
    await until("!!document.querySelector('.queue-actions-popover:popover-open [data-queue-action=lock]')", 'queue overflow opens in the top layer');
  };
  const checkMenu = async (actions, locked) => {
    const layout = await run(`(() => {
      const menu = document.querySelector('.queue-actions-popover:popover-open');
      const trigger = document.querySelector('.queue-actions-trigger[aria-expanded=true]');
      const bounds = menu.getBoundingClientRect(), anchor = trigger.getBoundingClientRect();
      const rows = [...menu.querySelectorAll('button')];
      const label = row => row.querySelector('.queue-menu-label');
      return {
        actions: rows.map(row => row.dataset.queueAction),
        primaryLabels: rows.filter(row => ['edit', 'lock'].includes(row.dataset.queueAction)).map(row => row.textContent),
        focused: document.activeElement?.dataset.queueAction,
        compact: bounds.width <= 164 && bounds.height <= 18 + 29 * rows.length,
        aligned: Math.abs(anchor.right - bounds.right) <= 1 && (bounds.top >= anchor.bottom || bounds.bottom <= anchor.top),
        icons: rows.every(row => row.firstElementChild.matches('svg[aria-hidden=true]') && row.firstElementChild.clientWidth > 0),
        labels: rows.every(row => label(row).scrollWidth <= label(row).clientWidth &&
          label(row).getBoundingClientRect().left === label(rows[0]).getBoundingClientRect().left),
        checked: !!menu.querySelector('[data-queue-action=lock] .queue-menu-check')
      };
    })()`);
    const primaryLabels = actions.includes('edit') ? ['编辑', 'lock'] : ['lock'];
    assert.deepEqual(layout, { actions, primaryLabels, focused: actions[0], compact: true, aligned: true, icons: true, labels: true, checked: locked });
  };
  const deleteItem = id => clickMenuTrigger('[data-queue-item-id="' + id + '"] .runtime-queue-actions button:nth-child(2)');
  const undoKey = (modifiers = {}) => run(`!document.querySelector('[data-composer-input]').dispatchEvent(
    new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true, ...${JSON.stringify(modifiers)} }))`);
  await deleteItem('q2');
  await until("queueFixture.length===2 && document.activeElement.matches('[data-composer-input]')", 'deleting keeps keyboard focus in this composer');
  await deleteItem('q1');
  await until("queueFixture.length===1", 'two consecutive removals');
  assert.equal(await undoKey({ shiftKey: true }), false, 'redo is not a deletion undo');
  assert.equal(await undoKey({ isComposing: true }), false, 'IME owns its keyboard events');
  assert.equal(await undoKey(), true);
  assert.deepEqual(await run('queueFixture.map(item => item.id)'), ['q1', 'q3']);
  assert.equal(await undoKey({ repeat: true }), true);
  assert.equal(await run('queueFixture.length'), 2, 'key repeat cannot restore a second message');
  assert.equal(await undoKey(), true);
  assert.deepEqual(await run('queueFixture.map(item => item.id)'), ['q1', 'q2', 'q3']);
  assert.equal(await undoKey(), false, 'no deletion pending leaves native undo untouched');
  await openMenu('.runtime-queue-actions .queue-actions-trigger');
  await checkMenu(['edit', 'lock', 'up', 'down'], false);
  assert.equal(await run("document.querySelector('.queue-actions-popover:popover-open [data-queue-action=lock]').getAttribute('aria-checked')"), 'false');
  await clickMenuTrigger('.runtime-queue-actions .queue-actions-trigger');
  await until("!document.querySelector('.queue-actions-popover:popover-open')", 'clicking more again closes the menu');
  await openMenu('.runtime-queue-actions .queue-actions-trigger');
  await run("document.querySelector('.queue-actions-popover:popover-open [data-queue-action=lock]').click()");
  await until("!!document.querySelector('.composer-runtime-rail[data-queue-locked=true]')", 'queue lock is visible');
  assert.equal(await run('queueFixture.length'), 3, 'locking retains all text and order');
  assert.equal(await run("document.querySelectorAll('.runtime-queue-list > .runtime-queue-item').length"), 3, 'all guidance is visible without opening another panel');
  assert.equal(await run("document.querySelector('.composer-queue-button, .composer-runtime-screen, .queue-context-panel')"), null, 'the queue has no disclosure button or popup');
  assert.ok((await run("document.querySelector('.runtime-queue-lock').textContent")).includes('仅手动发送'));
  assert.equal(await run("[...document.querySelectorAll('.runtime-queue-actions')].every(node => node.querySelectorAll(':scope > button').length === 3)"), true, 'expanded rows only expose send, delete and more');
  await openMenu('[data-queue-item-id=q1] .queue-actions-trigger');
  assert.equal(await run("document.querySelector('.queue-actions-popover:popover-open [data-queue-action=lock]').getAttribute('aria-checked')"), 'true', 'every overflow reflects the shared queue lock');
  await checkMenu(['edit', 'lock', 'up', 'down'], true);
  await pause(200);
  fs.mkdirSync(path.join(root, 'tmp'), { recursive: true });
  fs.writeFileSync(path.join(root, 'tmp', 'composer-queue-locked.png'), (await window.webContents.capturePage()).toPNG());
  await run("document.querySelector('.queue-actions-popover:popover-open').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))");
  await until("!document.querySelector('.queue-actions-popover:popover-open')", 'escape dismisses overflow');
  assert.equal(await run("document.activeElement === document.querySelector('[data-queue-item-id=q1] .queue-actions-trigger')"), true, 'escape restores focus without closing the queue');
  await run("document.querySelector('[data-composer-input]').dispatchEvent(new KeyboardEvent('keydown', { key: 'L', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }))");
  await until('chatProps.queueLocked === false', 'lock keyboard shortcut restores automatic sending');
  await pause(200);
  const prompt = await run(`(() => {
    const p = document.querySelector('.runtime-queue-prompt'); const style = getComputedStyle(p);
    return { text: p.textContent, whiteSpace: style.whiteSpace, lines: p.clientHeight / parseFloat(style.lineHeight), clamp: style.webkitLineClamp };
  })()`);
  assert.equal(prompt.text, await run('queueFixture[0].text'));
  assert.equal(prompt.whiteSpace, 'nowrap');
  assert.ok(prompt.lines <= 1.05 && prompt.clamp === 'none', 'queue preview occupies a single line while retaining the original text');
  assert.equal(await run("document.querySelector('.runtime-queue-position')"), null, 'order labels do not duplicate the visible sequence');
  const rowRect = id => run(`(() => { const r = document.querySelector('[data-queue-item-id="${id}"]').getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })()`);
  const previewRect = () => run(`(() => { const r = document.querySelector('.runtime-queue-drag-preview').getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })()`);
  const native = (type, point, extra = {}) => window.webContents.sendInputEvent({ type, ...point, ...extra });
  const startDrag = async (id, handle = true) => {
    const point = await run(`queuePoint(${JSON.stringify(id)}, ${handle})`);
    native('mouseMove', point);
    native('mouseDown', point, { button: 'left', clickCount: 1 });
    return point;
  };
  const moveDrag = point => native('mouseMove', point, { modifiers: ['leftButtonDown'] });
  const endDrag = point => native('mouseUp', point, { button: 'left', clickCount: 1 });
  const original = await rowRect('q1');
  const neighbour = await rowRect('q2');
  const bodyPoint = await startDrag('q1', false);
  await pause(240);
  assert.equal(await run("document.querySelector('.runtime-queue-drag-preview')"), null, 'text selection does not initiate a drag');
  endDrag(bodyPoint);
  const start = await startDrag('q1');
  await until("!!document.querySelector('.runtime-queue-drag-preview')", 'holding the handle lifts the row');
  const lifted = await previewRect();
  assert.ok(Math.abs(lifted.width - original.width) < 1 && Math.abs(lifted.height - original.height) < 1, 'the drag preview keeps the full card dimensions');
  assert.equal(await run("document.querySelector('.runtime-queue-drag-preview').inert"), true);
  moveDrag({ x: start.x + 16, y: start.y + 9 });
  await pause(60);
  const following = await previewRect();
  assert.ok(Math.abs(following.x - original.x - 16) < 2 && Math.abs(following.y - original.y - 9) < 2, 'the card follows small pointer movements before any order change');
  assert.equal(await run('queueOrders.length'), 0, 'lifting and moving do not persist the queue');
  let drop = await run("queuePoint('q2', false, 0.8)");
  moveDrag(drop);
  await until("!!document.querySelector('[data-queue-item-id=q1].dragging')", 'the source leaves a full-height placeholder');
  await pause(180);
  assert.equal(await run('queueOrders.length'), 0, 'moving only previews the insertion');
  const shifted = await rowRect('q2');
  assert.ok(shifted.y < neighbour.y - 20, 'neighbours make room before the pointer is released');
  const moving = await previewRect();
  assert.ok(Math.abs(moving.x - original.x - (drop.x - start.x)) < 2 && Math.abs(moving.y - original.y - (drop.y - start.y)) < 2, 'the preview stays anchored to the pointer across an insertion boundary');
  await pause(180);
  assert.ok(Math.abs((await rowRect('q2')).y - shifted.y) < 1, 'a stationary pointer does not make rows oscillate');
  fs.mkdirSync(path.join(root, 'tmp'), { recursive: true });
  fs.writeFileSync(path.join(root, 'tmp', 'composer-queue-drag.png'), (await window.webContents.capturePage()).toPNG());
  await run("window.queueSavedTheme = document.querySelector('.app').className; document.querySelector('.app').className = 'app theme-light'");
  await pause(60);
  fs.writeFileSync(path.join(root, 'tmp', 'composer-queue-drag-light.png'), (await window.webContents.capturePage()).toPNG());
  await run("document.querySelector('.app').className = queueSavedTheme");
  endDrag(drop);
  await until('queueOrders.length === 1', 'drop commits exactly once');
  assert.deepEqual(await run('queueFixture.map(item => item.id)'), ['q2', 'q1', 'q3']);
  assert.equal(await run("document.querySelector('.runtime-queue-drag-preview')"), null, 'dropping removes the visual copy');
  // Reverse direction and preserve the same order shown by the live preview.
  await startDrag('q1');
  drop = await run("queuePoint('q2', false, 0.1)");
  moveDrag(drop); endDrag(drop);
  await until('queueOrders.length === 2', 'reverse drop');
  assert.deepEqual(await run('queueFixture.map(item => item.id)'), ['q1', 'q2', 'q3']);
  for (const mode of ['escape', 'blur', 'outside']) {
    await startDrag('q1');
    drop = await run("queuePoint('q2', false, 0.8)");
    moveDrag(drop);
    await until("!!document.querySelector('.runtime-queue-item.dragging')", 'cancel fixture');
    if (mode === 'escape') await run("window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))");
    if (mode === 'blur') await run("window.dispatchEvent(new Event('blur'))");
    if (mode === 'outside') { drop = { x: 2, y: 2 }; moveDrag(drop); }
    endDrag(drop);
    await until("!document.querySelector('.runtime-queue-item.dragging')", 'drag cancel cleanup');
    assert.equal(await run("document.querySelector('.runtime-queue-drag-preview')"), null);
    assert.equal(await run("document.body.classList.contains('queue-reordering')"), false);
    assert.equal(await run('queueOrders.length'), 2, mode + ' does not change order');
  }
  await openMenu('[data-queue-item-id=q2] .queue-actions-trigger');
  await run("document.querySelector('.queue-actions-popover:popover-open').dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true })); document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }))");
  assert.equal(await run("document.activeElement.dataset.queueAction"), 'up', 'menu arrows navigate to move up');
  window.webContents.focus();
  window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Space' });
  window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Space' });
  await until('queueOrders.length === 3', 'keyboard selects reorder from the menu');
  assert.deepEqual(await run('queueFixture.map(item => item.id)'), ['q2', 'q1', 'q3']);
  // Appended messages should not close the panel while the user is reading it.
  await run("setQueueFixture([...queueFixture, ...Array.from({ length: 9 }, (_, i) => ({ id: 'extra-' + i, text: '新增排队消息 ' + i + '。'.repeat(55), createdAt: '2026-09-11T00:00:03Z' }))])");
  await until("document.querySelectorAll('.runtime-queue-list > .runtime-queue-item').length === 12", 'live queue count');
  assert.ok(await run("Boolean(document.querySelector('.runtime-queue-list'))"), 'appending keeps the queue open');
  await startDrag('q2');
  drop = await run("(() => { const r = document.querySelector('.runtime-queue-list').getBoundingClientRect(); return { x: Math.round(r.x + 20), y: Math.round(r.bottom - 6) }; })()");
  moveDrag(drop);
  await until("document.querySelector('.runtime-queue-list').scrollTop > 30", 'edge autoscroll');
  await run("window.dispatchEvent(new Event('blur'))");
  endDrag(drop);
  assert.equal(await run('queueOrders.length'), 3, 'autoscroll alone does not reorder');
  await run("document.querySelector('.runtime-queue-list').scrollTop = 0; setQueueFixture(queueFixture.slice(0, 3))");
  await pause(200);
  window.webContents.invalidate(); await pause(100);
  const screenshot = await window.webContents.capturePage();
  fs.mkdirSync(path.join(root, 'tmp'), { recursive: true });
  fs.writeFileSync(path.join(root, 'tmp', 'composer-queue.png'), screenshot.toPNG());
  for (const width of [440, 330]) {
    await run(`document.querySelector('.chat-panel').style.width = '${width}px'`);
    await pause(220);
    const layout = await run(`(() => {
      const panel = document.querySelector('.composer-runtime-rail').getBoundingClientRect();
      const body = document.querySelector('.chat-body').getBoundingClientRect();
      const iconNode = document.querySelector('.runtime-queue-drag-handle');
      const icon = iconNode.getBoundingClientRect();
      const hit = document.elementFromPoint(icon.left + icon.width / 2, icon.top + icon.height / 2);
      return { inside: panel.left >= body.left && panel.right <= body.right + 1 && panel.top >= body.top,
        handleInside: icon.left >= panel.left,
        iconReachable: hit === iconNode || iconNode.contains(hit),
        textFits: [...document.querySelectorAll('.runtime-queue-item')].every(row => {
          const text = row.querySelector('.runtime-queue-prompt').getBoundingClientRect();
          const bounds = row.getBoundingClientRect();
          const actions = row.querySelector('.runtime-queue-actions').getBoundingClientRect();
          return row.scrollWidth <= row.clientWidth + 1 && text.width > 20 && text.left >= bounds.left && text.right <= actions.left
            && Math.abs(text.top + text.height / 2 - actions.top - actions.height / 2) < 1;
        }) };
    })()`);
    assert.deepEqual(layout, { inside: true, handleInside: true, iconReachable: true, textFits: true }, width + 'px queue layout');
    await openMenu('[data-queue-item-id=q1] .queue-actions-trigger');
    assert.equal(await run(`(() => {
      const menu = document.querySelector('.queue-actions-popover:popover-open');
      const r = menu.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight
        && menu.contains(hit) && getComputedStyle(menu.querySelector('.queue-menu-label')).display !== 'none';
    })()`), true, width + 'px menu stays visible above queue clipping and retains its labels');
    await run("document.querySelector('.queue-actions-popover:popover-open').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))");
  }
  await run("document.querySelector('.chat-panel').style.width = ''");
  // Restoring the wide composer also updates its ResizeObserver-driven queue
  // bounds. Let that layout settle before sending a native click to a point.
  await pause(250);
  const guidePoint = await run("(() => { const r = document.querySelector('.runtime-queue-guide').getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()");
  native('mouseMove', guidePoint);
  native('mouseDown', guidePoint, { button: 'left', clickCount: 1 });
  native('mouseUp', guidePoint, { button: 'left', clickCount: 1 });
  await until('queueGuided.length === 1', 'guidance action still uses selected queue item');
  assert.equal(await run('queueGuided[0]'), 'q2');
  await until("document.querySelector('[data-queue-item-id=q1] .runtime-queue-guide')?.disabled === false && document.querySelectorAll('.runtime-queue-list > .runtime-queue-item').length === 2", 'guidance finishes updating the queue');
  await pause(250);
  await startDrag('q1');
  drop = await run("queuePoint('q3', false, 0.8)");
  moveDrag(drop);
  await until("!!document.querySelector('.runtime-queue-item.dragging')", 'session switch fixture');
  await run("updateChat({ activeConversationId: 'different-queue-session', queuedMessages: [], queuedMessageCount: 0, queuedMessagePreview: '' })");
  await until("!document.querySelector('.composer-runtime-rail')", 'session switch clears queue controls')
    .catch(async error => { throw new Error(error.message + '\nRenderer failures: ' + JSON.stringify(await run('failures'))); });
  endDrag(drop);
  assert.equal(await run('queueOrders.length'), 3, 'switching sessions cancels the active drag');
  assert.equal(await run("document.querySelector('.runtime-queue-drag-preview')"), null, 'switching sessions also removes the floating card');
  await run(`updateChat({ activeConversationId: 'idle-locked-session', sending: false, activeTurnId: '', draft: '', queueLocked: true });
    setQueueFixture([{ id: 'locked-idle', text: '锁定后保留的原文', createdAt: '2026-09-29T00:00:00Z' }]);`);
  await until("!!document.querySelector('[data-composer-input]') && !!document.querySelector('.composer-runtime-rail[data-queue-locked=true] .queue-actions-trigger')", 'idle locked queue');
  await openMenu('[data-queue-item-id=locked-idle] .queue-actions-trigger');
  await checkMenu(['edit', 'lock'], true);
  await run(`document.querySelector('.queue-actions-popover:popover-open').style.setProperty('--ui-font-scale', '1.75');
    updateChat({ language: 'en' });`);
  await until(`(() => {
    const menu = document.querySelector('.queue-actions-popover:popover-open');
    const anchor = document.querySelector('.queue-actions-trigger[aria-expanded=true]');
    if (!menu || !anchor || menu.querySelector('[data-queue-action=edit]').textContent !== 'Edit'
      || menu.querySelector('[data-queue-action=lock]').textContent !== 'lock') return false;
    const rect = menu.getBoundingClientRect();
    return Math.abs(rect.right - anchor.getBoundingClientRect().right) <= 1 && rect.bottom <= innerHeight
      && menu.scrollWidth <= menu.clientWidth && [...menu.querySelectorAll('button')].every(row => row.scrollHeight <= row.clientHeight);
  })()`, 'an open menu adapts to enlarged English labels without clipping');
  await run(`document.querySelector('.queue-actions-popover:popover-open').style.removeProperty('--ui-font-scale');
    window.dispatchEvent(new Event('resize'));`);
  await until("!document.querySelector('.queue-actions-popover:popover-open, .queue-actions-trigger[aria-expanded=true]')", 'resize dismisses the queue menu');
  await run("updateChat({ language: 'zh' })");
  await deleteItem('locked-idle');
  await until("!document.querySelector('.runtime-queue-item')", 'last queued message removed');
  for (const type of ['keyDown', 'keyUp']) window.webContents.sendInputEvent({ type, keyCode: 'Z', modifiers: ['control'] });
  await until("!!document.querySelector('[data-queue-item-id=locked-idle]')", 'native Ctrl+Z restores the last queued message');
  assert.equal(await run('chatProps.queueLocked'), true);
  const previousGuided = await run('queueGuided.length');
  await run("document.querySelector('[data-composer-input]').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }))");
  await until(`queueGuided.length === ${previousGuided + 1}`, 'manual shortcut sends a locked message after the loop ends');
  assert.equal(await run('queueGuided.at(-1)'), 'locked-idle');
  assert.equal(await run('chatProps.queueLocked'), true, 'manual send does not unlock the queue');
  assert.equal(await run("document.querySelector('.runtime-queue-lock button')?.disabled"), false, 'empty locked queue retains a direct unlock control');
  await run(`updateChat({ interactionContent: h('div', { 'data-queue-confirmation': true }, '请确认接下来如何处理') });`);
  await until("!!document.querySelector('[data-queue-confirmation]') && !!document.querySelector('.interaction-queue-lock .queue-actions-trigger')", 'confirmation keeps the emergency lock accessible');
  await openMenu('.interaction-queue-lock .queue-actions-trigger');
  await checkMenu(['lock'], true);
  await run("document.querySelector('.queue-actions-popover:popover-open [data-queue-action=lock]').dispatchEvent(new KeyboardEvent('keydown', { key: 'L', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }))");
  await until('chatProps.queueLocked === false', 'lock shortcut works while a confirmation replaces the composer');
  await run('updateChat({ interactionContent: null })');
  await run("setQueueFixture([{id: 'edited', text: 'keep draft'}])");
  await until("!!document.querySelector('[data-queue-item-id=edited]')", 'queue and draft undo fixture');
  await deleteItem('edited');
  await until('queueFixture.length === 0', 'delete before typing');
  await run("updateChat({ draft: 'new draft' })");
  await until("document.querySelector('[data-composer-input]').value === 'new draft' || document.querySelector('[data-composer-input]').innerText === 'new draft'", 'draft changed');
  assert.equal(await undoKey(), false, 'text editing takes priority over queue undo');
  assert.equal(await run('queueFixture.length'), 0);
  await run('window.queueLeavingList = document.querySelector(".message-list"); updateChat(queueOriginalProps)');
  await until('document.querySelector(".message-list") !== queueLeavingList', 'restored session has committed before the next view test');
  console.log('Queue interaction passed: full-card hold and pointer tracking, live gap, drop-only commit, cancel, keyboard, autoscroll, guidance, session isolation and narrow layout.');
};
