const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { nativeImage } = require('electron');

// The child process has an isolated USERPROFILE. Use two known wallpaper
// colors so the assertions don't depend on a developer's desktop.
exports.seedWallpaper = root => {
  const target = path.join(root, 'AppData', 'Roaming', 'Microsoft', 'Windows', 'Themes');
  fs.mkdirSync(target, { recursive: true });
  const bitmap = Buffer.alloc(32 * 32 * 4);
  for (let pixel = 0; pixel < 32 * 32; pixel++) {
    const [r, g, b] = pixel < 32 * 16 ? [205, 83, 49] : [48, 119, 221];
    bitmap.set([b, g, r, 255], pixel * 4);
  }
  const image = nativeImage.createFromBitmap(bitmap, { width: 32, height: 32 });
  fs.writeFileSync(path.join(target, 'TranscodedWallpaper'), image.toPNG(), { flag: 'wx' });
};

exports.inspect = async ({ win, read, click, wait, pause, project }) => {
  const reports = [];
  const snapshot = async label => {
    const report = await read(`(() => {
      const rail = document.querySelector('.sidebar'), style = getComputedStyle(rail);
      const field = getComputedStyle(rail, '::before');
      const rect = rail.getBoundingClientRect();
      return { label: ${JSON.stringify(label)}, layout: document.querySelector('.desktop-shell').dataset.sidebarLayout,
        material: document.documentElement.dataset.windowMaterial,
        reduce: matchMedia('(prefers-reduced-transparency: reduce), (forced-colors: active)').matches,
        sidebar: style.backgroundColor, filter: style.backdropFilter,
        shell: getComputedStyle(document.querySelector('.desktop-shell')).backgroundColor,
        page: getComputedStyle(document.querySelector('.main-stage')).backgroundColor,
        wallpaperLayer: field.display !== 'none' && field.backgroundImage.includes('data:image/png'),
        viewportWidth: innerWidth, railWidth: rect.width, railHeight: rect.height };
    })()`);
    const image = await win.webContents.capturePage(), size = image.getSize(), pixels = image.toBitmap();
    if (label === 'docked chat' || label === 'drawer over plain chat') {
      fs.writeFileSync(path.join(project, 'tmp', 'sidebar-' + report.layout + '.png'), image.toPNG());
    }
    const scale = size.width / report.viewportWidth;
    const sample = (fraction, left = report.railWidth - (report.railWidth > 100 ? 54 : 5)) => {
      const x = Math.floor(left * scale), y = Math.floor(report.railHeight * fraction * scale);
      const i = 4 * (size.width * y + x);
      // A transparent native backdrop is composed by DWM after this renderer capture.
      return [pixels[i + 2], pixels[i + 1], pixels[i], pixels[i + 3]];
    };
    if (report.layout === 'docked') {
      report.pageEdge = [sample(.17, report.railWidth + 12), sample(.88, report.railWidth + 12)];
      report.readingSurface = [sample(.17, report.viewportWidth - 46), sample(.88, report.viewportWidth - 46)];
    }
    report.upperRGBA = sample(.12);
    report.lowerRGBA = sample(.88);
    reports.push(report);
    console.log('[sidebar-material]', JSON.stringify(report));
    return report;
  };

  const translucent = await read("document.documentElement.dataset.windowMaterial === 'mica' && !matchMedia('(prefers-reduced-transparency: reduce), (forced-colors: active)').matches");
  if (translucent) {
    await wait(() => read("getComputedStyle(document.querySelector('.sidebar')).getPropertyValue('--sidebar-wallpaper-field').includes('data:image/png')"), 'wallpaper colors arrived');
  }
  await wait(() => read("!!document.querySelector('.message-row.assistant .markdown-content code')"), 'mixed content ready');
  await pause(300);
  const metrics = await read(`(() => {
    const metric = selector => {
      const style = getComputedStyle(Array.from(document.querySelectorAll(selector)).at(-1));
      return [style.fontSize, style.lineHeight];
    };
    const reply = document.querySelector('.message-row.assistant .markdown-content code').closest('.markdown-content');
    return { text:metric('.message-row.assistant .markdown-content'), user:metric('.user-message-disclosure'),
      font:getComputedStyle(reply).fontFamily,
      firstLine:reply.querySelector('p').getBoundingClientRect().height,
      code:metric('.message-row.assistant .markdown-content code') };
  })()`);
  assert.equal(metrics.text[0], '14px');
  assert.equal(metrics.firstLine, 24, 'the single-line paragraph occupies exactly 24 CSS pixels');
  assert.deepEqual(metrics.user, metrics.text, 'user messages and replies share a baseline');
  assert.equal(metrics.code[0], '13px');
  assert.match(metrics.font, /Segoe UI.*Noto Sans SC.*Microsoft YaHei UI/);
  const docked = await snapshot('docked chat');
  assert.equal(docked.layout, 'docked');
  const checkSolidRail = report => {
    assert.equal(report.filter, 'none');
    assert.equal(report.wallpaperLayer, false);
    assert.equal(report.upperRGBA[3], 255);
    assert.equal(report.lowerRGBA[3], 255);
  };
  const checkMaterial = report => {
    if (!translucent) return checkSolidRail(report);
    assert.equal(report.sidebar, docked.sidebar, 'all sidebar presentations share a tint');
    assert.ok(report.wallpaperLayer, report.label + ' uses the shared color field');
    for (const pixel of [report.upperRGBA, report.lowerRGBA]) {
      assert.ok(pixel[3] > 0 && pixel[3] < 255, report.label + ' exposes native Mica');
    }
    assert.ok(report.upperRGBA[0] > report.upperRGBA[2] && report.lowerRGBA[2] > report.lowerRGBA[0],
      report.label + ' takes on both wallpaper colors');
  };
  checkMaterial(docked);
  assert.equal(docked.filter, 'none', 'docked sidebar does not blur the desktop twice');
  assert.deepEqual(docked.pageEdge, docked.readingSurface, 'the page has the same solid surface at its edge and in the reading area');
  assert.ok(docked.readingSurface.every(pixel => pixel[3] === 255));
  const row = "document.querySelector('.sidebar-session-groups .conversation-row.active')";
  const card = "document.querySelector('.conversation-hover-preview:popover-open')";
  await read(row + ".dispatchEvent(new PointerEvent('pointerover', {bubbles:true, pointerType:'mouse'}))");
  await wait(() => read("!!" + card), 'sidebar preview');
  const cardMaterial = () => read(`(() => {
    const preview = ${card};
    return { backdrop: getComputedStyle(preview).backdropFilter,
      wallpaper: getComputedStyle(preview, '::after').backgroundImage.includes('data:image/png') };
  })()`);
  const floating = await cardMaterial();
  assert.equal(floating.wallpaper, translucent);
  if (translucent) assert.match(floating.backdrop, /blur\(/);
  await pause(180);
  fs.writeFileSync(path.join(project, 'tmp', 'sidebar-preview.png'), (await win.webContents.capturePage()).toPNG());
  await read("document.querySelector('.app').dataset.translucentSidebar = 'false'");
  assert.deepEqual(await cardMaterial(), {backdrop:'none', wallpaper:false});
  await read(row + ".dispatchEvent(new PointerEvent('pointerout', {bubbles:true, pointerType:'mouse'}))");
  await wait(() => read("!" + card), 'preview dismisses');
  checkSolidRail(await snapshot('preference disabled'));
  await read("document.querySelector('.app').dataset.translucentSidebar = 'true'");
  win.setContentSize(1160, 740);
  await wait(() => read("!!document.querySelector('.desktop-shell[data-sidebar-layout=drawer].sidebar-is-collapsed')"), 'drawer layout');
  await pause(300);
  checkMaterial(await snapshot('collapsed rail'));
  await click('.window-sidebar-toggle');
  await pause(400);
  const drawer = await snapshot('drawer over plain chat');
  checkMaterial(drawer);
  if (translucent) {
    assert.equal(await read("getComputedStyle(document.querySelector('.main-stage > .chat-panel:not([hidden])')).backgroundColor"), docked.page,
      'the chat remains opaque next to the drawer');
    assert.match(drawer.filter, /blur\(/);
    const previous = await read("document.querySelector('.main-stage').style.background");
    const pageColor = color => read("document.querySelector('.main-stage').style.background = " + JSON.stringify(color));
    try {
      await pageColor('#da8042');
      await pause(150);
      const warm = await snapshot('warm page under drawer');
      await pageColor('#3689e0');
      await pause(150);
      const cool = await snapshot('cool page under drawer');
      assert.notDeepEqual(warm.upperRGBA, [218, 128, 66, 255], 'the drawer is in front of the page sample');
      assert.ok(warm.upperRGBA[0] > cool.upperRGBA[0] + 20);
      assert.ok(cool.upperRGBA[2] > warm.upperRGBA[2] + 20);
    } finally { await pageColor(previous); }
  } else assert.equal(drawer.page, docked.page, 'the fallback reading surface stays opaque');

  win.webContents.debugger.attach('1.3');
  try {
    await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', {
      features: [{name:'prefers-reduced-transparency',value:'reduce'}],
    });
    await wait(() => read("matchMedia('(prefers-reduced-transparency: reduce)').matches"), 'reduced transparency');
    const opaque = await snapshot('reduced transparency');
    assert.equal(opaque.filter, 'none');
    assert.equal(opaque.wallpaperLayer, false);
    assert.equal(await read("getComputedStyle(document.querySelector('.main-stage')).backgroundImage"), 'none', 'reduced transparency restores a solid page');
    assert.equal(opaque.upperRGBA[3], 255, 'the drawer is opaque when transparency is reduced');
  } finally { win.webContents.debugger.detach(); }
  await click('.window-sidebar-toggle');
  await pause(300);
  checkMaterial(await snapshot('closed again'));
  win.setContentSize(710, 680);
  await wait(() => read("innerWidth <= 760"), 'compact window');
  await click('.window-sidebar-toggle');
  await wait(() => read("!!document.querySelector('.compact-sidebar-backdrop[data-visible=true]')"), 'compact overlay');
  await pause(300);
  const compact = await snapshot('compact overlay');
  assert.equal(compact.sidebar, docked.sidebar, 'compact overlay keeps the same tint');
  assert.equal(compact.wallpaperLayer, translucent);
  assert.equal(compact.page, docked.page, 'the page under the overlay remains solid');
  assert.equal(compact.filter, drawer.filter);
  fs.writeFileSync(path.join(project, 'tmp', 'sidebar-material-check.json'), JSON.stringify(reports, null, 2));
};
