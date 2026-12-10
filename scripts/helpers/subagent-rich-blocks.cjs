const assert = require('node:assert/strict');

module.exports = async function checkChildRichBlocks({ read, until, chart }) {
  for (const remote of [false, true]) {
    const child = remote ? 'rich-remote' : 'rich-local';
    const path = remote ? '/project/remote-child-chart.html' : chart.replaceAll('\\', '/');
    await read(`window.show('${child}'); document.documentElement.dataset.motionPreference='off'`);
    await until(`window.streams.has('${child}')`);
    assert.equal(await read("document.querySelector('.subagent-thread-facts div:last-child dd').textContent"),
      remote ? '远程 Agent' : '此计算机');
    let sequence = 3;
    const send = delta => read(`(() => {
      const {request} = window.streams.get('${child}');
      request.onDelta(${JSON.stringify(delta)}, {turnId:request.turnId,messageId:'final-${child}',
        assistantSegmentIndex:2,channel:'assistant',finalResponse:true,createdAt:new Date().toISOString(),sequence:${++sequence}});
    })()`);
    await send('| A | B |\n| --- | --- |\n| one | two |\n');
    await until("!!document.querySelector('.subagent-conversation .rich-block-loading')");
    assert.equal(await read("!!document.querySelector('.subagent-conversation .markdown-content table')"), false);

    const verifyReveal = async (selector, tail, ready) => {
      const block = `document.querySelector('.subagent-conversation ${selector}')`;
      const paragraph = `[...document.querySelectorAll('.subagent-conversation .markdown-content p')].find(p=>p.textContent===${JSON.stringify(tail)})`;
      await until(`${block}?.dataset.richBlock==='entering' && !!${paragraph}`);
      const frame = await read(`(() => {
        const block=${block};
        return {ready:!!block.querySelector('${ready}'), duration:block.getAnimations()[0]?.effect.getTiming().duration,
          tail:getComputedStyle(${paragraph}).visibility};
      })()`);
      assert.deepEqual(frame, {ready:true, duration:520, tail:'hidden'}, child+' reveals a ready block before trailing prose');
      await until(`${block} && !${block}.dataset.richBlock && getComputedStyle(${paragraph}).visibility==='visible'`);
    };
    await send('\nAfter table');
    await verifyReveal('.markdown-table-scroll', 'After table', 'table td');
    await send('\n\n![Chart](<'+path+'>)\n\nAfter chart');
    await verifyReveal('.inline-html-preview', 'After chart', '.inline-html-viewport.is-ready');
    assert.equal(await read("document.querySelector('.subagent-conversation webview').executeJavaScript('document.body.textContent')"),
      remote ? 'Remote child chart' : 'Local child chart');
    if (remote) assert.deepEqual(await read('window.remoteChartReads'), [path]);
    console.log(child+' passed ordered table and sandboxed HTML reveal');
  }
};
