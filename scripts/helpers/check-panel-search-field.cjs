const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

module.exports = async function checkPanelSearchField({ run, until, window, root }, selector) {
  const css = await window.webContents.insertCSS(fs.readFileSync(path.join(root, 'src/styles/appearance.css'), 'utf8'));
  const original = await run("document.querySelector('.app').getAttribute('data-pointer-cursor')");
  try {
    for (const preference of [true, false]) {
      const hit = await run(`(() => {
        document.querySelector('.app').dataset.pointerCursor = '${preference}';
        const input = document.querySelector(${JSON.stringify(selector)});
        const icon = input.parentElement.querySelector('svg').getBoundingClientRect();
        const x = Math.floor(icon.left + icon.width / 2), y = Math.floor(icon.top + icon.height / 2);
        return { x, y, iconCursor: getComputedStyle(document.elementFromPoint(x, y)).cursor, inputCursor: getComputedStyle(input).cursor };
      })()`);
      assert.equal(hit.inputCursor, 'text', `editable search uses a text cursor with pointer preference ${preference}`);
      assert.equal(hit.iconCursor, 'text', 'hovering the magnifier is part of the text field');
      window.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, x: hit.x, y: hit.y });
      window.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, x: hit.x, y: hit.y });
      await until(`document.activeElement === document.querySelector(${JSON.stringify(selector)})`, 'clicking the magnifier focuses search');
    }
  } finally {
    if (original === null) await run("document.querySelector('.app').removeAttribute('data-pointer-cursor')");
    else await run(`document.querySelector('.app').setAttribute('data-pointer-cursor', ${JSON.stringify(original)})`);
    await window.webContents.removeInsertedCSS(css);
  }
};
