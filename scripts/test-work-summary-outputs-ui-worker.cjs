const { app, BrowserWindow, protocol, net } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { pathToFileURL } = require('node:url');

const directory = path.resolve(process.argv[2]);
app.setPath('userData', path.join(directory, 'profile'));
protocol.registerSchemesAsPrivileged([{ scheme: 'cardbush-file', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }]);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
app.whenReady().then(async () => {
  protocol.handle('cardbush-file', request => {
    const file = decodeURIComponent(new URL(request.url).pathname).replace(/^\/(?=[a-z]:\/)/i, '');
    return net.fetch(pathToFileURL(file).href);
  });
  const window = new BrowserWindow({ show: false, width: 1000, height: 720,
    webPreferences: { contextIsolation: true, backgroundThrottling: false, offscreen: true } });
  const errors = [];
  window.webContents.on('console-message', event => { if (event.level === 'error') errors.push(event.message); });
  const run = async code => {
    try {
      return await window.webContents.executeJavaScript(code, true);
    } catch (error) {
      throw new Error(`Failed renderer assertion: ${code}`, { cause: error });
    }
  };
  const waitFor = async (code, label) => {
    for (let i = 0; i < 100; i++) { if (await run(code)) return; await pause(50); }
    throw Error('Timed out: ' + label + '\n' + errors.join('\n'));
  };
  let server;
  try {
    await window.loadFile(path.join(directory, 'index.html'));
    await waitFor('Boolean(window.mountFixture)', 'fixture mount');
    const image = await run(`(() => {
      const canvas = document.createElement('canvas'); canvas.width = 320; canvas.height = 180;
      const ctx = canvas.getContext('2d'); ctx.fillStyle = '#26364f'; ctx.fillRect(0,0,320,180);
      ctx.fillStyle = '#f4c583'; ctx.font = '24px sans-serif'; ctx.fillText('CardBush',90,95);
      return canvas.toDataURL('image/png');
    })()`);
    const audio = Buffer.alloc(44 + 16000);
    audio.write('RIFF'); audio.writeUInt32LE(audio.length - 8, 4); audio.write('WAVEfmt ', 8);
    audio.writeUInt32LE(16, 16); audio.writeUInt16LE(1, 20); audio.writeUInt16LE(1, 22);
    audio.writeUInt32LE(8000, 24); audio.writeUInt32LE(16000, 28); audio.writeUInt16LE(2, 32); audio.writeUInt16LE(16, 34);
    audio.write('data', 36); audio.writeUInt32LE(16000, 40);
    const makeArtifact = (name, data, type) => {
      const file = path.join(directory, name);
      fs.writeFileSync(file, data);
      return { id: name, name, path: file, type };
    };
    const video = fs.readFileSync(path.resolve('scripts/fixtures/inspector-media.webm'));
    const artifacts = [makeArtifact('成片 #1.webm', video, 'video'), makeArtifact('配音.wav', audio, 'audio'),
      makeArtifact('封面.png', Buffer.from(image.split(',')[1], 'base64'), 'image')];
    await run(`window.fixtureArtifacts = ${JSON.stringify(artifacts)}; mountFixture({artifacts:fixtureArtifacts})`);
    await waitFor('document.querySelectorAll(".work-summary-file-list button").length === 5', 'five recent outputs');
    const taskLabel = language => require(`../src/i18n/locales/${language}.json`).messages['conversationWorkSummary.taskManager'];
    assert.equal(await run('document.querySelector(".conversation-work-summary").getAttribute("aria-label")'), taskLabel('zh'));
    assert.equal(await run('document.querySelector(".conversation-work-summary").textContent.includes("工作摘要")'), false);
    assert.equal(await run('document.querySelector(".work-summary-section.outputs .work-summary-section-title span").textContent'), '7');
    const clickFile = async name => {
      await run(`Array.from(document.querySelectorAll('.work-summary-file-list button')).find(button => button.querySelector('.work-summary-file-name').textContent === ${JSON.stringify(name)}).click()`);
    };
    for (const [name, selector] of [['成片 #1.webm', 'video'], ['配音.wav', 'audio'], ['封面.png', 'img']]) {
      await clickFile(name);
      await waitFor(`Boolean(document.querySelector('.inspector-media-preview ${selector}')) && !window.navigation?.loading`, name + ' decoded');
      assert.equal(await run('Boolean(document.querySelector(".inspector-media-error, webview"))'), false,
        JSON.stringify(await run(`({name:${JSON.stringify(name)}, error:document.querySelector('.inspector-media-error')?.textContent,
          media:document.querySelector('video,audio')?.error?.message, src:document.querySelector('video,audio,img')?.getAttribute('src')})`)));
      if (selector !== 'img') {
        assert.equal(await run(`document.querySelector('${selector}').controls`), true);
        assert.equal(await run(`document.querySelector('${selector}').paused`), true, 'no autoplay');
        await run(`window.previousMedia = document.querySelector('${selector}'); previousMedia.muted = true; previousMedia.play()`);
        assert.equal(await run('previousMedia.paused'), false, 'media can actually play');
        await clickFile('封面.png');
        await waitFor('previousMedia.paused', 'playback stops when preview changes');
      }
    }
    await run('document.querySelector(".work-summary-output-actions button[aria-expanded]").click()');
    await waitFor('document.querySelectorAll(".work-summary-file-list button").length === 7', 'expand earlier outputs');
    await clickFile('prep_refs.py');
    assert.equal(await run('openRequests.at(-1).target'), 'C:/fixture/prep_refs.py');
    await waitFor('document.body.innerText.includes("Work summary preview")', 'source file opens the existing text preview');
    assert.equal(await run('reviewRequests.length'), 0, 'file clicks use the existing preview');
    assert.equal(await run('document.querySelector(".work-summary-section.changes .work-summary-section-title span").textContent'), '4');
    assert.equal(await run('document.querySelector(".work-summary-diff-stats").getAttribute("aria-label")'), '新增 88 行，删除 4 行');
    await run('document.querySelector(".work-summary-change-details button").click()');
    assert.deepEqual(await run('reviewRequests'), ['*']);
    for (const theme of ['bright', 'dark']) {
      await run(`mountFixture({artifacts:fixtureArtifacts, theme:${JSON.stringify(theme)}})`);
      await pause(100);
      assert.equal(await run('document.querySelectorAll(".conversation-work-summary .work-summary-section-title :is(svg,.local-file-type-icon), .conversation-work-summary [popover]").length'), 0);
      assert.ok(await run(`[...document.querySelectorAll('.work-summary-file-list button')].every(button =>
        button.querySelectorAll(':scope > .local-file-type-icon[aria-hidden=true]').length===1)`));
      const colors = await run(`['image','audio','video'].map(type => getComputedStyle(
        document.querySelector('.work-summary-file-list .local-file-type-icon.'+type+' svg')).color)`);
      assert.equal(new Set(colors).size, 3, theme + ' uses distinct chat file icon colors');
      assert.ok(await run(`[...document.querySelectorAll('.work-summary-file-list button')].every(button => button.scrollWidth<=button.clientWidth+1)`));
      const counts = await run(`[...document.querySelectorAll('.work-summary-section-title > span')].map(count => {
        const title=count.parentElement, heading=title.querySelector('h3').getBoundingClientRect();
        return {left:heading.left, gap:count.getBoundingClientRect().left-heading.right,
          expected:parseFloat(getComputedStyle(title).columnGap),
          state:title.querySelector('.work-summary-empty')?.getBoundingClientRect().right};
      })`);
      assert.equal(counts.length, 4);
      assert.equal(new Set(counts.map(item => item.left)).size, 1, 'section titles align');
      assert.ok(counts.every(item => item.expected > 0 && Math.abs(item.gap-item.expected)<1), 'each count follows its own title');
      assert.ok(counts[0].state > 0 && counts[0].state === counts[1].state, 'thread and Team status share a right edge');
      const [heading, file, empty] = await run(`[
        '.work-summary-section.outputs h3',
        '.work-summary-file-name',
        '.work-summary-subagents .work-summary-empty',
      ].map(selector => {
        const { color, fontSize } = getComputedStyle(document.querySelector(selector));
        return { color, size: parseFloat(fontSize) };
      })`);
      for (const content of [file, empty]) {
        assert.notEqual(content.color, heading.color, `${theme} summary separates content from headings by color`);
        assert.ok(content.size > heading.size, `${theme} summary content is larger than its headings`);
      }
      fs.writeFileSync(path.resolve('tmp', `work-summary-outputs-${theme}.png`), (await window.webContents.capturePage()).toPNG());
    }
    server = http.createServer((request, response) => {
      response.writeHead(200, { 'Content-Type': 'video/webm', 'Content-Length': video.length }); response.end(video);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const remote = `http://127.0.0.1:${server.address().port}/download?signature=ABC`;
    const inline = 'data:audio/wav;base64,' + audio.toString('base64');
    await run(`mountFixture({artifacts:${JSON.stringify([
      { id: 'remote', name: '远程成片.webm', type: 'video', path: remote },
      { id: 'inline', name: '内嵌配音.wav', type: 'audio', path: inline },
    ])}})`);
    await waitFor('document.querySelector(".work-summary-file-list").textContent.includes("内嵌配音")', 'remote and inline outputs');
    for (const [name, selector] of [['远程成片.webm', 'video'], ['内嵌配音.wav', 'audio']]) {
      await clickFile(name);
      await waitFor(`document.querySelector('.inspector-media-preview ${selector}')?.readyState >= 1 && !window.navigation?.loading`, name);
      assert.equal(await run('Boolean(document.querySelector("webview"))'), false, 'explicit media uses its player, not a browser guest');
      assert.equal(await run('window.navigation.title'), name);
    }
    await run('mountFixture({artifacts:[],sessionId:"empty",language:"en"})');
    await waitFor('document.querySelector(".work-summary-section.outputs .work-summary-empty")?.textContent === "No file outputs yet"', 'session switch');
    assert.equal(await run('document.querySelector(".conversation-work-summary").getAttribute("aria-label")'), taskLabel('en'));
    assert.deepEqual(await run(`[...document.querySelectorAll('.work-summary-section')].map(section => [
      section.querySelector('h3').textContent, section.querySelector('.work-summary-section-title > span').textContent,
      section.querySelector('.work-summary-empty').textContent,
    ])`), [
      ['Threads', '0', 'No threads yet'], ['Team', '0', 'No Team runs yet'],
      ['Outputs', '0', 'No file outputs yet'], ['Changes', '0', 'No changes yet'],
    ]);
    assert.equal(await run('document.querySelectorAll(".work-summary-file-list button").length'), 0);
    await run('unmountFixture()');
    assert.deepEqual(errors, []);
    console.log('Work summary: heading and content hierarchy, aligned counters, four empty states, direct previews, review navigation and media playback passed.');
  } finally {
    window.destroy();
    if (server) await new Promise(resolve => server.close(resolve));
  }
}).then(() => app.exit(0), error => { console.error(error); app.exit(1); });
