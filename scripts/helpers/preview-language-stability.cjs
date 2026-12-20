const assert = require('node:assert/strict');
const zh = require('../../src/i18n/locales/zh.json').messages;
const en = require('../../src/i18n/locales/en.json').messages;

module.exports = async ({ run, until, pause }) => {
  const notice = 'textInspectorPreview.previewDecodedAsGb18030OriginalFileUnchanged';
  for (const [extension, selector] of [['md', '.markdown-inspector-document'], ['ts', '.source-inspector-document']]) {
    const file = JSON.stringify('D:/fixture/reading.' + extension);
    await run('preview(' + file + ')');
    await until('reads.at(-1)?.path === ' + file, 'new preview requested');
    await pause(60);
    const initial = await run('reads.length');
    await run('preview(' + file + ', "zh")');
    await pause(60);
    assert.equal(await run('reads.length'), initial, 'language change must not restart an in-flight read');
    await run('resolveReads(' + file + ', "let current = 1;\\n\\n".repeat(140), false, "gb18030")');
    await until('document.querySelector(".inspector-preview-notice")?.textContent === ' + JSON.stringify(zh[notice]), 'latest display language');
    await until('document.querySelector("' + selector + '").scrollHeight > 1800', 'long document ready');
    await run('window.readingNode = document.querySelector("' + selector + '"); readingNode.scrollTop = 930');
    await pause(120);
    assert.equal(await run('readingNode.scrollTop'), 930);
    await run('preview(' + file + ', "en")');
    await until('document.querySelector(".inspector-preview-notice")?.textContent === ' + JSON.stringify(en[notice]), 'preview notice retranslated');
    assert.equal(await run('reads.length'), initial);
    // Chromium rounds scroll anchoring when the translated notice changes height.
    assert.ok(await run('readingNode.isConnected && Math.abs(readingNode.scrollTop - 930) <= 1'),
      extension + ' reading position survives translation within one CSS pixel');
  }

  await run('preview("D:/fixture/error.md")');
  await until('reads.at(-1)?.path.endsWith("error.md")', 'failure preview requested');
  await run('for (const read of reads.filter(r => r.path.endsWith("error.md"))) read.reject(new Error("[text_preview_encoding]"))');
  const error = 'textPreview.theTextEncodingIsUnsupportedOrContains';
  await until('document.querySelector("[role=alert] p")?.textContent === ' + JSON.stringify(en[error]), 'localized preview error');
  const count = await run('reads.length');
  await run('preview("D:/fixture/error.md", "zh")');
  await until('document.querySelector("[role=alert] p")?.textContent === ' + JSON.stringify(zh[error]), 'localized error updates in place');
  assert.equal(await run('reads.length'), count);
};
