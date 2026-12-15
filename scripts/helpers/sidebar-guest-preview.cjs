const assert = require('node:assert/strict');

// Keep the guest focused between clicks. A second native click does not need
// to blur the host again, or send it a pointerleave for the last hovered row.
module.exports = async ({ win, read, chatGuest, pause, wait }) => {
  const preview = "!!document.querySelector('.conversation-hover-preview:popover-open')";
  const hover = async () => {
    const point = await read(`(() => {
      const r = document.querySelector('.sidebar .conversation-row.active').getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`);
    win.webContents.sendInputEvent({ type:'mouseMove', ...point });
    await wait(() => read("!!document.querySelector('.sidebar .conversation-row.active:hover')"), 'pointer over active conversation');
  };
  const away = () => win.webContents.sendInputEvent({ type:'mouseMove', x:430, y:140 });
  const line = await chatGuest.executeJavaScript(`(() => {
    const p = document.createElement('p');
    p.textContent = 'Report section with selectable text';
    document.body.append(p);
    const r = p.getBoundingClientRect();
    return {x: Math.round(r.left + 3), y: Math.round(r.top + r.height / 2)};
  })()`);
  const debug = chatGuest.debugger;
  const attach = !debug.isAttached();
  if (attach) debug.attach('1.3');
  const input = (type, dx, buttons) => debug.sendCommand('Input.dispatchMouseEvent', {
    type, x:line.x + dx, y:line.y, button:'left', buttons, clickCount:1,
  });
  try {
    await input('mousePressed', 0, 1);
    await input('mouseReleased', 0, 0);
    await wait(() => chatGuest.executeJavaScript('document.hasFocus()'), 'report receives focus');
    await hover();
    await pause(65);
    assert.equal(await read(preview), false, 'first hover is still pending');
    await input('mousePressed', 0, 1);
    await input('mouseMoved', 60, 1);
    await input('mouseMoved', 115, 1);
    await input('mouseReleased', 115, 0);
    await pause(420);
    assert.match(await chatGuest.executeJavaScript('getSelection().toString()'), /eport/);
    assert.equal(await read(preview), false, 'selecting report text cancels a pending sidebar preview');
    away();
    await pause(170);
    await hover();
    await wait(() => read(preview), 'a new deliberate hover still opens the card');
    await input('mousePressed', 30, 1);
    await input('mouseReleased', 30, 0);
    await pause(420);
    assert.equal(await read(preview), false, 'a guest click dismisses the open preview without another window blur');
    assert.equal(await chatGuest.executeJavaScript('getSelection().isCollapsed'), true, 'the click still reaches the report');
  } finally {
    away();
    if (attach) debug.detach();
  }
};
