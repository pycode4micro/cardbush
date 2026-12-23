const assert = require('node:assert/strict');

module.exports = async ({ run, until }) => {
  await run(`
    window.pacedSaved = { props: { ...chatProps }, motion: document.documentElement.dataset.motionPreference,
      inspect: cardbushDesktop.inspectLocalReference };
    window.replyText = '老板：「这份报表怎么有三个版本？」\\n\\n我：「第一个叫最终版，第二个叫最终版修正，第三个叫最终版修正真的。」\\n\\n老板：「那我看哪个？」';
    window.paintReply = (content, live, declaredFinal = true) => updateChat({ loading: false, historyLoading: false,
      activeConversationId: 'paced-fixture', sending: live,
      activeTurnId: live ? 'paced-turn' : '', messages: [
        { id: 'reader', turnId: 'paced-turn', role: 'user', content: '讲个笑话' },
        { id: 'reply', turnId: 'paced-turn', role: 'assistant', status: live ? 'streaming' : 'completed',
          content, metadata: declaredFinal ? { transcript_kind: 'assistant_final' } : {} }] });
    window.pendingReply = () => [...(CSS.highlights.get('cardbush-pending-answer') ?? [])].map(r => r.toString()).join('');
    document.documentElement.dataset.motionPreference = 'off';
    paintReply('老板：', true);
  `);
  await until("document.querySelector('.assistant-final-answer .markdown-content p')?.textContent === '老板：'", 'first live paragraph');
  await run('paintReply(replyText, true)');
  await until("document.querySelectorAll('.assistant-final-answer p').length === 3 && pendingReply().length > 15", 'three paragraphs laid out with a pending suffix');
  const result = await run(`(async () => {
    const body = document.querySelector('.assistant-final-answer');
    const original = body.firstElementChild;
    const heights = new Set(), suffixes = [];
    let mutations = 0;
    const observer = new MutationObserver(records => mutations += records.length);
    observer.observe(body, { subtree: true, childList: true, characterData: true, attributes: true });
    for (let i = 0; i < 7; i++) {
      heights.add(body.getBoundingClientRect().height);
      suffixes.push(pendingReply().length);
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    observer.disconnect();
    return { heights: [...heights], suffixes, mutations, sameBody: body.firstElementChild === original };
  })()`);
  assert.equal(result.heights.length, 1, 'paint ticks keep the laid-out answer height constant');
  assert.equal(result.mutations, 0, 'pacing makes no DOM writes');
  assert.equal(result.sameBody, true);
  assert.ok(result.suffixes[0] - result.suffixes.at(-1) >= 3, 'the reveal advanced across multiple ticks');
  assert.ok(result.suffixes.every((n, i, a) => i === 0 || n <= a[i - 1]), 'the visible prefix never retracts');
  await run("paintReply(replyText + '\\n\\n我：「看我正在保存的这个。」', false)");
  await until("document.querySelector('.assistant-final-answer')?.textContent.includes('正在保存') && !document.querySelector('.message-row.streaming')", 'final receipt renders immediately');
  // A full 120-character tail can take six seconds at the normal 20 characters/sec.
  await until("!pendingReply()", 'final paint drains after the receipt', 7000);
  await run(`
    window.reportLabel = '打开从资产库取出的经营分析表';
    window.reportPath = 'D:/paced-fixture/经营分析表(终稿).xlsx';
    window.reportInspections = [];
    cardbushDesktop.inspectLocalReference = path => new Promise(resolve => {
      reportInspections.push(path); window.reportResolve = () => resolve({path, name:'经营分析表(终稿).xlsx', kind:'file'});
    });
    void 0;
  `);
  // The visible marker proves the requested snapshot actually rendered before each negative assertion.
  for (const [i, suffix] of ['[打开从资产', '[打开从资产库取出的经营分析表]', '[打开从资产库取出的经营分析表](D:/paced-fixture/经营分析表(终稿)'].entries()) {
    await run(`paintReply('样本 ${i}。' + ${JSON.stringify(suffix)}, true)`);
    await until(`document.querySelector('.assistant-final-answer')?.textContent.startsWith('样本 ${i}。')`, 'streamed fragment ' + i);
    assert.equal(await run("document.querySelector('.assistant-final-answer').textContent"), `样本 ${i}。`, 'partial link syntax and paths never paint');
    assert.deepEqual(await run('reportInspections'), [], 'partial destinations start no inspection');
  }
  await run(`window.reportPrefix = '这段正文会先匀速显示，然后才轮到下方的文件图标和标题。';
    window.reportText = '样本 2。' + reportPrefix + '\\n\\n[' + reportLabel + '](' + reportPath + ')';
    paintReply(reportText, true)`);
  await until("!!document.querySelector('.assistant-final-answer a.local-file-reference-pending')", 'complete link awaiting file metadata');
  await run(`window.reportLink = document.querySelector('.assistant-final-answer a.local-file-reference-pending');
    window.reportIcon = reportLink.querySelector('svg');
    window.reportAppearance = () => ({ height: reportLink.offsetHeight, width: reportLink.offsetWidth, color: getComputedStyle(reportLink).color });
    window.reportBefore = reportAppearance(); void 0;`);
  assert.equal(await run("reportLink.hasAttribute('href')"), false, 'pending file cannot navigate');
  assert.equal(await run("getComputedStyle(reportLink).visibility"), 'hidden', 'link has a reserved place after pending prose');
  await until("getComputedStyle(reportLink).visibility === 'visible'", 'link and icon appear as one item');
  await run("reportResolve()");
  await until("!!document.querySelector('.assistant-final-answer a.local-file-reference[href]')", 'verified file becomes actionable');
  await run("paintReply(reportText, false)");
  await until("!document.querySelector('.message-row.streaming')", 'link survives final receipt');
  assert.deepEqual(await run('reportInspections'), ['D:/paced-fixture/经营分析表(终稿).xlsx']);
  assert.equal(await run("reportLink === document.querySelector('.assistant-final-answer a') && reportIcon === reportLink.querySelector('svg')"), true, 'same link and icon through verification and completion');
  assert.deepEqual(await run('reportAppearance()'), await run('reportBefore'), 'metadata and receipt preserve link geometry and color');
  await run("paintReply('脚本示例：' + String.fromCharCode(96) + '[示例](未完成' + String.fromCharCode(96) + '。以及 [未闭合', true)");
  await until("document.querySelector('.assistant-final-answer code')?.textContent === '[示例](未完成'", 'code preserves literal link syntax');
  await run("paintReply('脚本示例：' + String.fromCharCode(96) + '[示例](未完成' + String.fromCharCode(96) + '。以及 [未闭合', false)");
  await until("document.querySelector('.assistant-final-answer')?.textContent.endsWith('以及 [未闭合')", 'terminal receipt preserves incomplete authored Markdown');
  await run("paintReply('老板：', true, false)");
  await until("document.querySelector('.assistant-active-transcript')?.textContent.includes('老板：')", 'unmarked answer starts in the active transcript');
  await run("paintReply(replyText, true, false)");
  await until("document.querySelector('.assistant-active-transcript')?.textContent.includes('那我看哪个') && pendingReply().length > 15", 'reply without an early final marker also paces');
  const beforeReceipt = await run('pendingReply().length');
  await run("paintReply(replyText, false)");
  await until("document.querySelector('.assistant-final-answer')?.textContent.includes('那我看哪个')", 'unmarked reply transitions to final presentation');
  const afterReceipt = await run('pendingReply().length');
  assert.ok(afterReceipt > 0 && afterReceipt <= beforeReceipt, 'the same reveal continues across the final snapshot');
  await run("document.documentElement.dataset.motionPreference = 'on'; paintReply('减少动态效果时直接显示完整正文。', true)");
  await until("document.querySelector('.assistant-final-answer')?.textContent === '减少动态效果时直接显示完整正文。'", 'reduced motion content');
  assert.equal(await run('pendingReply()'), '');
  await run("delete document.documentElement.dataset.motionPreference; paintReply(replyText, false)");
  await until("document.querySelectorAll('.assistant-final-answer p').length === 3", 'historical answer visible');
  assert.equal(await run('pendingReply()'), '');
  await run(`cardbushDesktop.inspectLocalReference = pacedSaved.inspect;
    if (pacedSaved.motion === undefined) delete document.documentElement.dataset.motionPreference;
    else document.documentElement.dataset.motionPreference = pacedSaved.motion;
    window.chatProps = pacedSaved.props; updateChat({});`);
  console.log('Paced answer: native paint samples', result, 'file links, completion, reduced motion and history passed.');
};
