const assert = require('node:assert/strict');

// Record actual animation frames in Electron, including the sandboxed guest.
// Leave the reader partway down a scrollable transcript throughout delivery.
module.exports = async ({ run, until, file }) => {
  await run(`
    window.motionBeforeReveal = document.documentElement.dataset.motionPreference;
    document.documentElement.dataset.motionPreference = 'off';
    window.richMessage = (content, live, id) => renderView(h('div', {id:'rich-scroll',style:{height:460,width:650,overflow:'auto'}},
      h('div',{style:{height:500}}), h(views.MessageBubble, {key:id,language:'zh',sending:live,
        activeTurnId:live?id:'',activeAssistantMessageId:live?id:'',
        message:{id,conversationId:'reveal',turnId:id,role:'assistant',status:live?'streaming':'completed',
          metadata:{transcript_kind:'assistant_final'},content}}), h('div',{style:{height:600}})));
    window.richContent = '| A | B |\\n| --- | --- |\\n| one | two |';
    window.embedContent = '![图表](<' + ${JSON.stringify(file)} + '>)';
    window.framesForReveal = [];
    window.trackReveal = (selector) => {
      framesForReveal = [];
      const record = () => {
        const block = document.querySelector(selector);
        const body = document.querySelector('#rich-scroll .markdown-content');
        const tail = body?.lastElementChild;
        if (block && body) {
          const box = block.getBoundingClientRect();
          framesForReveal.push({phase:block.dataset.richBlock??'done', opacity:Number(getComputedStyle(block).opacity),
            top:box.top,height:box.height,scroll:document.querySelector('#rich-scroll').scrollTop,
            tail:tail?.textContent==='后文' && getComputedStyle(tail).visibility==='visible',
            inline:body.querySelector('.inline-html-preview + span') ? getComputedStyle(body.querySelector('.inline-html-preview + span')).visibility : null,
            ready:!!block.querySelector('table,.inline-html-viewport.is-ready'),
            duration:block.getAnimations()[0]?.effect.getTiming().duration});
        }
        window.revealFrame = requestAnimationFrame(record);
      };
      window.revealFrame = requestAnimationFrame(record);
    };
    richMessage('前文\\n\\n| A | B |',true,'table-live');
  `);
  try {
    await until("!!document.querySelector('.rich-block-loading')", 'streamed table header is a loading line');
    await run("richMessage('前文\\n\\n'+richContent+'\\n',true,'table-live')");
    await until("document.querySelector('.rich-block-loading') && !document.querySelector('.markdown-content td')", 'finished rows remain invisible until block closure');
    await run("document.querySelector('#rich-scroll').scrollTop=410; trackReveal('.rich-block-loading,.markdown-table-scroll')");
    await until("framesForReveal.some(f=>f.phase==='waiting')", 'painted table placeholder');
    await run("richMessage('前文\\n\\n'+richContent+'\\n\\n后文',true,'table-live')");
    await until("framesForReveal.some(f=>f.phase==='done' && f.tail)", 'table and trailing prose settled');
    const check = async label => {
      const frames = await run('cancelAnimationFrame(revealFrame); framesForReveal');
      const entrance = frames.filter(f => f.phase === 'entering');
      const order = ['waiting','entering','done'];
      assert.ok(frames.every((f,i)=>!i || order.indexOf(f.phase)>=order.indexOf(frames[i-1].phase)),
        label+' never paints a completed block then returns to loading or fading');
      assert.ok(entrance.some(f=>f.opacity>0 && f.opacity<1), label+' fades through intermediate opacity');
      assert.ok(entrance.every((f,i)=>f.ready && !f.tail && f.inline!=='visible' && f.duration===520
        && (!i || f.opacity>=entrance[i-1].opacity)), label+' is ready and fades monotonically with trailing prose hidden');
      assert.ok(frames.every(f=>f.scroll===410), label+' preserves the manually positioned scroll offset');
      assert.ok(Math.max(...frames.map(f=>f.top))-Math.min(...frames.map(f=>f.top))<=1,
        label+' preserves the block’s reading position from the placeholder to the final frame');
      assert.ok(Math.max(...entrance.map(f=>f.height))-Math.min(...entrance.map(f=>f.height))<=1, label+' keeps its natural height during animation');
      assert.equal(frames.at(-1).opacity,1);
      console.log(label+' reveal: '+entrance.length+' fade frames, scroll '+frames[0].scroll+', top '+frames[0].top);
    };
    await check('Table');
    await run("trackReveal('.inline-html-preview'); richMessage('前文\\n\\n'+embedContent+' 同行文字\\n\\n后文',true,'html-live')");
    await until("framesForReveal.some(f=>f.phase==='done' && f.tail && f.inline==='visible')", 'HTML and both trailing text nodes visible');
    const loading = await run("framesForReveal.filter(f=>f.phase==='waiting')");
    assert.ok(loading.length && loading.every(f=>!f.ready && !f.tail && f.inline==='hidden'), 'HTML waits for its first presentation before prose');
    await check('HTML');
    await run("richMessage(richContent+'\\n\\n中间文字\\n\\n'+richContent+'\\n\\n后文',true,'two-tables')");
    await until("document.querySelectorAll('.markdown-table-scroll[data-rich-block=entering]').length===2", 'two complete tables delivered in one chunk');
    assert.equal(await run("getComputedStyle(document.querySelectorAll('.markdown-table-scroll')[1]).animationPlayState"), 'paused', 'the second block waits for its turn');
    await until("!document.querySelector('.markdown-table-scroll').dataset.richBlock && document.querySelectorAll('.markdown-table-scroll')[1].dataset.richBlock==='entering'", 'second block enters after the first');
    assert.deepEqual(await run("[...document.querySelectorAll('.markdown-content > p')].map(p=>getComputedStyle(p).visibility)"), ['visible','hidden'], 'prose releases in reading order');
    await until("!document.querySelector('[data-rich-block]') && getComputedStyle(document.querySelector('.markdown-content > :last-child')).visibility==='visible'", 'last paragraph released');
    await run(`richMessage('![缺失预览](<'+${JSON.stringify(file + '.missing.html')}+'>)\\n\\n后文',true,'missing-html')`);
    await until("!!document.querySelector('.inline-html-viewport.is-failed') && !document.querySelector('[data-rich-block]') && getComputedStyle(document.querySelector('.markdown-content > :last-child')).visibility==='visible'", 'unavailable HTML exposes the retry action and releases subsequent prose');
    await run("richMessage('前文\\n\\n'+richContent+'\\n\\n后文',false,'history')");
    await until("document.querySelector('.markdown-table-scroll table') && !document.querySelector('[data-rich-block]')", 'reopened history has no entry animation');
    await run("document.documentElement.dataset.motionPreference='on'; richMessage(richContent+'\\n\\n后文',true,'reduced')");
    await until("document.querySelector('.markdown-table-scroll') && !document.querySelector('[data-rich-block]') && getComputedStyle(document.querySelector('.markdown-content > :last-child')).visibility==='visible'", 'reduced motion releases prose immediately');
  } catch (error) {
    console.error(await run(`({ first:framesForReveal[0],last:framesForReveal.at(-1),
      block:document.querySelector('.inline-html-preview')?.outerHTML,
      scroll:document.querySelector('#rich-scroll')?.scrollTop })`));
    throw error;
  } finally {
    await run("cancelAnimationFrame(window.revealFrame); if(motionBeforeReveal===undefined) delete document.documentElement.dataset.motionPreference; else document.documentElement.dataset.motionPreference=motionBeforeReveal; renderView(null)");
  }
};
