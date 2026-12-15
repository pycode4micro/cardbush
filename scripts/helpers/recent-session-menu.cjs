const assert = require('node:assert/strict');

module.exports = async ({win, read, wait, visible, click, showSidebarSessions, row}) => {
  const drawer = '.sidebar', menu = '.sidebar-context-menu[role=menu]';
  const pin = row + ' .conversation-pin', archive = row + ' .conversation-archive';
  const item = key => '[data-sidebar-menu-item="' + key + '"]';
  const rects = () => read(`(() => {
    const panel = document.querySelector('${drawer}'), list = panel.querySelector('.sidebar-session-groups');
    return [panel, list, ...list.querySelectorAll('.conversation-row[data-conversation-id]')].map(node => {
      const r = node.getBoundingClientRect();
      return [r.x,r.y,r.width,r.height,node.scrollWidth,node.scrollHeight,node.scrollTop].map(Math.round);
    });
  })()`);
  const pointer = async (selector, button) => {
    await visible(selector);
    const point = await read(`(() => {
      const node = document.querySelector(${JSON.stringify(selector)}), r = node.getBoundingClientRect();
      const x = Math.round(r.left + (${button === 'right'} ? 24 : r.width/2)), y = Math.round(r.top + r.height/2);
      return {x,y};
    })()`);
    win.webContents.sendInputEvent({type:'mouseMove', ...point});
    await wait(() => read(`document.querySelector(${JSON.stringify(selector)})?.matches(':hover') && document.querySelector(${JSON.stringify(selector)}).contains(document.elementFromPoint(${point.x},${point.y}))`), 'pointer reaches ' + selector)
      .catch(async error => {
        const hit = await read(`(() => { const node = document.querySelector(${JSON.stringify(selector)}), hit = document.elementFromPoint(${point.x}, ${point.y}); return { width: innerWidth, bounds: node?.getBoundingClientRect().toJSON(), hovered: node?.matches(':hover'), hit: hit?.outerHTML.slice(0, 180) }; })()`);
        throw Error(`${error.message} at ${JSON.stringify(point)}, ${JSON.stringify(hit)}`, { cause: error });
      });
    if (button) for (const type of ['mouseDown','mouseUp']) win.webContents.sendInputEvent({type, button, clickCount:1, ...point});
  };
  win.focus(); win.webContents.focus();
  for (const width of [1400, 680]) {
    win.setContentSize(width, 740);
    await wait(() => read(`innerWidth === ${width}`), 'updated viewport');
    const layout = width === 1400 ? 'docked' : 'drawer';
    await wait(() => read(`document.querySelector('.desktop-shell').dataset.sidebarLayout === '${layout}' && !document.querySelector('.sidebar').getAnimations().length`), 'sidebar anchor settles at the new width');
    // Changing between docked and overlay modes can finish a previous light-dismiss.
    await showSidebarSessions();
    await visible(row);
    await wait(() => read(`document.querySelector('${drawer}').getAnimations().every(a => a.playState !== 'running') && document.querySelector('${drawer}').getBoundingClientRect().right<=innerWidth`), 'drawer has settled');
    const original = await rects();
    await pointer(row);
    await pointer(row, 'right');
    await visible(item('delete'));
    for (const selector of [pin, archive, item('pin'), item('archive')]) {
      assert.equal(await read(`!!document.querySelector('${selector}')`), false, 'retired menu or inline action ' + selector);
    }
    assert.deepEqual(await rects(), original, 'right-click preserves drawer, rows and scroll extent at width ' + width);
    await pointer(item('workspace'), 'left');
    await visible(item('workspace:none'));
    await pointer(item('workspace:none'));
    assert.deepEqual(await rects(), original, 'submenu stays outside scroll layout');
    await pointer(item('rename'), 'left');
    await visible(row + ' input');
    for (const type of ['keyDown','keyUp']) win.webContents.sendInputEvent({ type, keyCode: 'Escape' });
    await wait(() => read(`!document.querySelector('${row} input')`), 'Escape cancels rename');
    await wait(() => read(`!document.querySelector('${menu}')`), 'action closes menu');
    assert.ok(await read(`document.querySelector('${row}').querySelector('.conversation-title-text') !== null && !document.querySelector('${row} small')`));
  }
  await read(`document.querySelector('${row}').focus();void 0`);
  const key = (keyCode, modifiers = []) => {
    for (const type of ['keyDown','keyUp']) win.webContents.sendInputEvent({type, keyCode, modifiers});
  };
  key('F10', ['shift']);
  await visible(item('rename'));
  key('Escape');
  await wait(() => read(`!document.querySelector('${menu}') && document.activeElement.matches('${row}') && !!document.querySelector('${drawer}')`), 'Escape returns keyboard focus to the row');
  await pointer(row);
  win.setContentSize(1400, 800);
  await visible(row);
};
