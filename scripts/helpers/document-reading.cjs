const assert = require('node:assert/strict');
const { once } = require('node:events');
const { join } = require('node:path');
const { writeFile, readFile } = require('node:fs/promises');
const { BrowserWindow, webContents } = require('electron');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

module.exports = async (directory, [word, sheet, slides]) => {
  const window = new BrowserWindow({ show: false, width: 780, height: 520,
    webPreferences: { webviewTag: true, backgroundThrottling: false, sandbox: true } });
  const host = window.webContents;
  const read = script => host.executeJavaScript(script);
  const until = async (check, description) => {
    const end = Date.now() + 12000;
    while (!await check()) {
      if (Date.now() > end) throw Error(description + ' / ' + await read('document.body.innerText.slice(0,250)'));
      await pause(40);
    }
  };
  const choose = async (...modes) => read(`(() => {
    const select = document.querySelector('.document-reading-select select');
    for (const mode of ${JSON.stringify(modes)}) {
      select.value = mode;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    }
  })()`);
  const show = (...args) => read('showReading(...' + JSON.stringify(args) + ')');
  const capture = async (guest, name) => {
    const sheet = name.startsWith('xlsx-');
    let image, pixel;
    await until(async () => {
      await guest.executeJavaScript('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))');
      guest.invalidate();
      image = await guest.capturePage(undefined, { stayHidden: true, stayAwake: true });
      if (image.isEmpty()) return false;
      const {width, height} = image.getSize(), bytes = image.toBitmap();
      const offset = (x, y) => 4 * (Math.floor(height * y) * width + Math.floor(width * x));
      const point = sheet ? offset(.285, .29) : offset(.36, .6);
      pixel = [...bytes.subarray(point, point + 3)].reverse();
      // The workbook starts painting after it has created the sheet tabs.
      // Wait for contrasting text in the first data column, not an empty shell.
      if (sheet) {
        let ink = 0;
        for (let y = .26; y < .36; y += 1 / height) {
          for (let i = offset(.11, y); i < offset(.27, y); i += 4) {
            if (Math.abs(bytes[i + 1] - pixel[1]) > 95) ink++;
          }
        }
        if (ink < 24) return false;
      }
      if (name.startsWith('pptx-')) return pixel[1] > pixel[0] + 40;
      if (name.endsWith('-green')) return pixel[1] > pixel[0] + 8 && pixel[1] > pixel[2] + 8;
      return name.endsWith('-dark') ? Math.max(...pixel) < 85 : Math.min(...pixel) > 230;
    }, 'paint ' + name);
    if (process.env.CARDBUSH_OFFICE_SCREENSHOT_DIR) {
      await writeFile(join(process.env.CARDBUSH_OFFICE_SCREENSHOT_DIR, name + '.png'), image.toPNG());
    }
    return pixel;
  };
  try {
    await window.loadFile(join(directory, 'scripts/helpers/document-reading.html'));
    await until(() => read('!!window.showReading'), 'fixture load');
    await read('localStorage.setItem("cardbush.documentReading", "unsupported-mode")');
    for (const [target,selector] of [[sheet,'.excel-wrapper .sheet-tab'],[word,'section.docx'],[slides,'.pptx-viewer-shell .slide, [data-slide-index]']]) {
      const before = await readFile(target);
      await show(target);
      let guest;
      await until(async () => {
        const id = await read('(()=>{try{return document.querySelector("webview")?.getWebContentsId()}catch{return 0}})()');
        guest = id && webContents.fromId(id);
        return guest && !guest.isLoading() && guest.getURL().startsWith('cardbush-file://office-preview/') &&
          new URL(guest.getURL()).searchParams.get('path') === target;
      }, 'guest ' + target);
      guest.setBackgroundThrottling(false);
      const inspect = script => guest.executeJavaScript(script);
      await until(() => inspect('!!document.querySelector(' + JSON.stringify(selector) + ')'), target);
      if (target !== word) await until(() => inspect('document.querySelector(".office-preview-progress")?.hidden'), 'finished preview');
      const scheme = () => inspect('getComputedStyle(document.documentElement).getPropertyValue("--reader-paper").trim()');
      await until(async () => !!await scheme(), 'initial theme');
      assert.equal(await read('document.querySelector(".document-reading-select select").value'), 'auto');
      const dark = await scheme();
      const kind = target.split('.').at(-1);
      const pixel = await capture(guest, kind + '-dark');
      if (target === sheet) {
        await inspect('document.querySelectorAll(".sheet-tab")[1].click(); document.querySelector("[data-office-action=zoom-in]").click()');
        await until(() => inspect('document.querySelector(".sheet-tab.active").textContent.includes("校验") && document.querySelector("[data-office-action=zoom-reset]").textContent === "110%"'), 'active sheet and zoom');
      }
      const state = () => inspect('[document.querySelector(".sheet-tab.active")?.textContent, document.querySelector("[data-office-action=zoom-reset]")?.textContent, performance.timeOrigin]');
      const initial = await state();
      await choose('green');
      await until(async () => { const value = await scheme(); return value && value !== dark; }, 'green style');
      const green = await capture(guest, kind + '-green');
      if (target === slides) assert.deepEqual(green, pixel, 'slide artwork retains original colors');
      await show(target,'bright');
      await until(() => read('document.querySelector(".theme-bright") !== null'), 'bright theme');
      assert.ok(await scheme() && await scheme() !== dark, 'green is independent of app theme');
      await show(target,'dark');
      await choose('original', 'auto', 'green', 'auto', 'original');
      await until(async () => !await scheme(), 'original colors');
      const original = await capture(guest, kind + '-original');
      if (target === slides) assert.deepEqual(original, pixel);
      await choose('auto');
      await until(async () => await scheme() === dark, 'return to theme');
      await show(target,'bright');
      await until(async () => !await scheme(), 'follow light theme');
      assert.deepEqual(await state(), initial, 'no document reload or sheet/zoom change');
      if (target === sheet) {
        await show(target, 'dark');
        await until(async () => await scheme() === dark, 'follow dark theme');
        const fallback = new URL(guest.getURL());
        fallback.searchParams.set('renderer', 'compat');
        await guest.loadURL(fallback.href);
        await until(() => inspect('!!document.querySelector(".worksheet td")'), 'compatibility sheet');
        const style = property => inspect(`getComputedStyle(document.querySelector(".worksheet")).${property}`);
        await until(async () => (await style('filter')).includes('invert'), 'apply theme after guest navigation');
        await choose('green');
        await until(async () => await style('mixBlendMode') === 'multiply', 'compatibility sheet green');
        await choose('auto');
        await until(async () => await scheme() === dark, 'restore automatic colors');
        fallback.searchParams.set('export', 'png');
        await guest.loadURL(fallback.href);
        await choose('green');
        await until(() => read('document.querySelector("[data-reading-palette=green]") !== null'), 'green requested');
        assert.equal(await scheme(), '', 'export surfaces never inherit reading filters');
        await choose('auto');
      }
      assert.deepEqual(await readFile(target), before);
      console.log(kind, { dark: pixel, green, sheet: initial[0], zoom: initial[1] });
    }
    window.setContentSize(322, 500);
    await show(sheet, 'dark', 'en');
    await until(() => read('document.querySelector("select")?.getAttribute("aria-label")==="Document preview colors"'), 'localized menu');
    assert.ok(await read('document.querySelector(".right-inspector-navigation").scrollWidth <= innerWidth'));
    assert.equal(await read('getComputedStyle(document.querySelector(".document-reading-select span")).display'), 'none');
    await choose('green');
    const loaded = once(host, 'did-finish-load');
    host.reload();
    await loaded;
    await until(() => read('document.readyState === "complete" && !!window.showReading'), 'reopen');
    await read('window.cardbushDesktop = { readTextPreview: async () => ({ content: "# Document sample", truncated: false, encoding: "utf-8" }) }; true');
    for (const [sample, selector] of [['sample.md', '.markdown-inspector-preview'], ['sample.txt', '.source-inspector-preview']]) {
      await show(join(directory,sample));
      await until(() => read(`document.querySelector("${selector}")?.innerText.includes("Document sample")`), sample);
      assert.equal(await read('document.querySelector("select").value'), 'green');
      const background = () => read(`getComputedStyle(document.querySelector("${selector}")).backgroundColor`);
      const green = await background();
      await choose('auto');
      await until(async () => await background() !== green, sample + ' theme');
      await choose('green');
    }
    const pdf = await host.printToPDF({});
    const pdfUrl = await read(`URL.createObjectURL(new Blob([Uint8Array.from(atob('${pdf.toString('base64')}'), c=>c.charCodeAt(0))], { type:'application/pdf' }))`);
    await show(join(directory,'page.pdf'), 'dark', 'en', pdfUrl);
    await until(() => read('!!document.querySelector(".inspector-pdf-page:not([data-region-loading]) canvas")'), 'PDF paint');
    assert.equal(await read('document.querySelector("select").value'), 'green');
    assert.equal(await read('getComputedStyle(document.querySelector("canvas")).mixBlendMode'), 'multiply');
    await capture(host, 'pdf-green');
    await choose('auto');
    await until(() => read('getComputedStyle(document.querySelector("canvas")).filter.includes("invert")'), 'PDF dark');
    await capture(host, 'pdf-dark');
    await show('https://example.invalid/sample.xlsx', 'dark', 'en', 'about:blank');
    await until(() => read('!!document.querySelector("webview") && !document.querySelector(".document-reading-select")'), 'web pages with document extensions stay unstyled');
    await show(join(directory,'photo.jpg'));
    await until(() => read('!document.querySelector("webview, .document-reading-select")'), 'no image recoloring');
    console.log('Document reading: persistence, localization, narrow layout, Markdown, text, PDF, original colors and photo exclusion passed');
  } finally { window.destroy(); }
};
