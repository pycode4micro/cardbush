const assert = require('node:assert/strict');

module.exports = async function checkReplyMarkdown({ read, until, pause }) {
  const root = 'C:\\Users\\test\\CardBush Enterprise\\profiles\\workspace';
  const render = async (text, { streaming = false, assistant = true } = {}) => {
    const args = JSON.stringify([text, root, streaming, assistant]);
    await read('window.showReplyMarkdown(...' + args + ')');
    await pause();
    await until("!!document.querySelector('.markdown-content p:not(.markdown-fallback)')");
  };
  const body = () => read("document.querySelector('.markdown-content').textContent");
  const files = () => read("Array.from(document.querySelectorAll('.local-file-reference'), x => [x.textContent,x.title])");
  const name = '报表_任一字段为是的链接_20261231.xlsx';
  const path = root + '\\' + name;
  const link = '[' + name + '](' + path + ')';
  for (const streaming of [true, false]) {
    await render(link, { streaming });
    assert.equal(await body(), name);
    assert.deepEqual(await files(), [[name, path]]);
  }
  await render('[第一份](' + root + '\\_数据\\表 (1).xlsx) 和 [说明](./my notes.md)');
  assert.equal(await body(), '第一份 和 说明');
  assert.deepEqual(await files(), [['第一份', root + '\\_数据\\表 (1).xlsx'], ['说明', root + '\\my notes.md']]);
  await render('[原生](<' + path + '>) [编码](' + path.replace(' ', '%20') + ') [相对](./notes.md)');
  assert.deepEqual(await files(), [['原生', path], ['编码', path], ['相对', root + '\\notes.md']]);
  await render('[**报表**](' + path + ')。');
  assert.deepEqual(await files(), [['报表', path]]);
  assert.equal(await body(), '报表。');
  assert.equal(await read("document.querySelector('.local-file-reference strong')?.textContent"), '报表');
  await render('示例 ' + String.fromCharCode(96) + link + String.fromCharCode(96) +
    '\n\n~~~md\n' + link + '\n~~~\n\n[无效](javascript:alert(1) a.txt) [越界](../private file.xlsx)');
  assert.deepEqual(await files(), []);
  assert.ok((await body()).includes(link));

  const claims = '正文。[^1][^2] 其他[^1]。';
  await render(claims, { streaming: true });
  assert.equal(await body(), claims);
  await render(claims + '\n\n[^1]: 资料');
  assert.equal(await body(), '正文。1 其他1。');
  assert.equal(await read("document.querySelectorAll('.source-memo-marker').length"), 2);
  await render(claims);
  assert.equal(await body(), '正文。 其他。');
  assert.equal(await read("document.querySelectorAll('.source-memo-marker').length"), 0);
  await render(claims, { assistant: false });
  assert.equal(await body(), claims);
  await render('转义示例\\[^1]，同名缺失引用[^1]。');
  assert.equal(await body(), '转义示例[^1]，同名缺失引用。');
  await render('引用[^missing]。' + String.fromCharCode(96) + '[^code]' + String.fromCharCode(96) +
    '\n\n\\[^escaped] 和 &#91;^literal]\n\n[标签[^label]](./notes.md)');
  const text = await body();
  assert.ok(!text.includes('[^missing]'));
  for (const marker of ['[^code]', '[^escaped]', '[^literal]', '[^label]']) assert.ok(text.includes(marker), marker);
};
