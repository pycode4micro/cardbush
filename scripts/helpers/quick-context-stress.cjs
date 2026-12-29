const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

module.exports = async function testContextStress({run,until,pause,window,root}) {
  await run(`
    window.stressHost=document.createElement('div');stressHost.className='app theme-dark';
    stressHost.style.cssText='position:fixed;inset:0;z-index:100;display:block;width:100vw;height:100vh';
    stressHost.innerHTML='<div class="chat-body" style="position:absolute;inset:20px 100px"><div class="message-list" style="position:absolute;inset:0;overflow:auto"><div class="message-list-content"></div></div><div id="stress-rail-root"></div></div>';
    document.body.append(stressHost);window.stressReads=0;window.stressRenderTimes=[];
    const longRequest='Review the project and keep scrolling responsive. '.repeat(200);
    window.stressMessages=Array.from({length:2000},(_,index)=>['user','assistant'].map(role=>({
      id:'stress-'+role+'-'+index,role,turnId:'stress-turn-'+index,createdAt:'2026-10-31T00:00:00Z',
      metadata:role==='assistant'?{transcript_kind:'assistant_final'}:{},
      get content(){stressReads++;return role==='user'?'Request '+index+' '+longRequest:'Final answer '+index;}
    }))).flat();
    const fragment=document.createDocumentFragment();
    for(let index=0;index<2000;index++){
      const row=document.createElement('div');row.className='message-list-item';row.dataset.messageRole='user';row.dataset.messageId='stress-user-'+index;
      row.style.cssText='height:64px;contain-intrinsic-block-size:64px;padding:12px 60px;box-sizing:border-box';row.textContent='Turn '+(index+1);fragment.append(row);
    }
    stressHost.querySelector('.message-list-content').append(fragment);
    window.stressRoot=require(${JSON.stringify(require.resolve('react-dom/client'))}).createRoot(stressHost.querySelector('#stress-rail-root'));
    window.stressSession='stress';
    window.prependStress=()=>{
      stressMessages=[...Array.from({length:20},(_,i)=>({id:'older-'+i,role:'user',turnId:'older-turn-'+i,content:'Earlier request '+i})),...stressMessages];
      renderStress();
    };
    window.renderStress=()=>stressRoot.render(h(require(${JSON.stringify(require.resolve('react'))}).Profiler,{id:'rail',onRender:(_id,_phase,duration)=>stressRenderTimes.push(duration)},
      h(views.QuickContextRail,{language:'en',sessionId:stressSession,messages:stressMessages})));
    window.stressFrame=()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
    window.stressVisible=()=>{const r=stressHost.querySelector('.quick-context-ticks').getBoundingClientRect();return [...stressHost.querySelectorAll('.quick-context-tick')].filter(n=>{const b=n.getBoundingClientRect();return b.top>=r.top&&b.bottom<=r.bottom;});};
    renderStress();void 0;
  `);
  await until('stressHost.querySelectorAll(".quick-context-tick").length>3','large reel');
  await run('stressFrame()');
  await until('stressVisible()[0]?.dataset.turnMessageId==="stress-user-0"','initial reel position');
  const count=await run('stressHost.querySelectorAll(".quick-context-tick").length');
  assert.ok(count<=99,'only a viewport plus bounded overscan is mounted');
  assert.equal(await run('stressReads'),0,'opening the rail does not read titles or replies');
  const checkContiguous=async()=>{
    const indices=await run('[...stressHost.querySelectorAll(".quick-context-tick")].map(n=>Number(n.dataset.turnIndex))');
    assert.ok(indices.length<=99);for(let i=1;i<indices.length;i++)assert.equal(indices[i],indices[i-1]+1,'no sampled or skipped turns');
  };
  await checkContiguous();await run('stressReads=0;stressRenderTimes=[];void 0');
  for(let step=0;step<20;step++)await run(`stressMessages=[...stressMessages.slice(0,-1),{...stressMessages.at(-1),content:'Streaming update ${step}'}];renderStress();stressFrame()`);
  const metrics=await run('({turns:2000,updates:20,marks:stressHost.querySelectorAll(".quick-context-tick").length,contentReads:stressReads,maxRenderMs:Math.max(...stressRenderTimes),meanRenderMs:stressRenderTimes.reduce((sum,n)=>sum+n,0)/stressRenderTimes.length})');
  assert.ok(metrics.contentReads<200,'streaming does not re-read historical prompts');
  await run('window.stressTrack=stressHost.querySelector(".quick-context-ticks");window.stressScroller=stressHost.querySelector(".message-list");void 0');
  const wheel=async deltaY=>{
    const point=await run('(()=>{const r=stressTrack.getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)};})()');
    window.webContents.sendInputEvent({type:'mouseMove',...point});window.webContents.sendInputEvent({type:'mouseWheel',...point,deltaY,deltaX:0});
  };
  const bodyTop=await run('stressScroller.scrollTop');
  await wheel(-240);await until('stressTrack.scrollTop>100','native wheel rolls the tick window down');await pause(200);
  assert.equal(await run('stressScroller.scrollTop'),bodyTop,'browsing ticks does not move the transcript');
  assert.ok(await run('Number(stressVisible()[0].dataset.turnIndex)>0'));await checkContiguous();
  const rolled=await run('stressTrack.scrollTop');await wheel(90);await until(`stressTrack.scrollTop<${rolled}-30`,'wheel rolls back upward');
  assert.equal(await run('stressScroller.scrollTop'),bodyTop);
  const oldHeight=await run('stressTrack.clientHeight');window.setSize(1200,500);
  await until(`stressTrack.clientHeight<${oldHeight}`, 'the smaller window finishes measuring');
  assert.ok(await run(`stressTrack.clientHeight<${oldHeight}`),'capacity adapts to shorter windows');await checkContiguous();
  const shortHeight=await run('stressTrack.clientHeight');
  window.setSize(1200,800);
  await until(`stressTrack.clientHeight>${shortHeight}`, 'the resized tick window finishes measuring before pointer targeting');

  window.webContents.sendInputEvent({type:'mouseMove',x:10,y:10});
  await until('noTurnOverlay()','clear scroll hover before measuring');
  const hoverPoint=await run(`(()=>{window.stressTarget=stressVisible()[3];const r=stressTarget.getBoundingClientRect();stressReads=0;return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)};})()`);
  window.webContents.sendInputEvent({type:'mouseMove',...hoverPoint});
  await pause(480);
  await until('!!stressHost.querySelector(".turn-hover-preview-reply")', 'matching hover answer in a 2,000-turn history');
  assert.deepEqual(await run(`[stressHost.querySelector('.turn-hover-preview-reply').textContent, document.elementFromPoint(${hoverPoint.x},${hoverPoint.y})===stressTarget,stressTarget.getAttribute('aria-describedby')===stressHost.querySelector('.turn-hover-preview').id]`),
    ['Final answer '+await run('stressTarget.dataset.turnIndex'),true,true]);
  assert.equal(await run('stressReads'),2,'hover only reads the pointed prompt and its reply');
  assert.equal(await run('!!document.querySelector(".quick-context-panel")'),false);
  window.webContents.sendInputEvent({type:'mouseMove',x:10,y:10});await pause(150);

  await run(`stressTrack.querySelector('.quick-context-tick').dispatchEvent(new KeyboardEvent('keydown',{key:'Home',bubbles:true}));void 0`);
  await until('document.activeElement?.dataset.turnMessageId==="stress-user-0"','Home reveals the first turn');
  await run(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true}));void 0`);
  await until('document.activeElement?.dataset.turnMessageId==="stress-user-1"','adjacent turn navigation');
  await run('document.activeElement.click();void 0');
  await until(`Math.abs(stressHost.querySelector('[data-message-id="stress-user-1"]').getBoundingClientRect().top-stressScroller.getBoundingClientRect().top-16)<2`, 'keyboard selection targets the exact row');
  await run('stressTrack.scrollTop=0;void 0');await run('stressFrame()');
  await run(`window.stressAnchorTop=stressTrack.querySelector('[data-turn-message-id=stress-user-0]').getBoundingClientRect().top;
    window.stressEdgeWheel = false;
    stressTrack.addEventListener('wheel', () => { window.stressEdgeWheel = true; }, { once: true, passive: true }); void 0;`);
  await wheel(160);await wheel(160);
  await until('stressEdgeWheel','native wheel reached the upper boundary');
  await run('stressFrame()');
  assert.deepEqual(await run('[stressMessages.length,stressTrack.scrollTop]'),[4000,0],'top edge does not append or page through ticks');
  await run('prependStress();void 0');
  await until('stressMessages.length===4020 && stressTrack.scrollTop>0 && stressVisible()[0]?.dataset.turnIndex==="20"','external prepend installed');
  // The DOM sees the restored offset before Chromium commits it for native
  // wheel hit testing. An input sent in that frame can still hit the old edge.
  await run('stressFrame()');
  assert.ok(await run('Math.abs(stressTrack.querySelector("[data-turn-message-id=stress-user-0]").getBoundingClientRect().top-stressAnchorTop)<1'),'prepend preserves the visible tick position');
  const beforeWheel=await run(`window.stressWheelEnded = false;
    const restoredOffset = stressTrack.scrollTop;
    stressTrack.addEventListener('wheel', () => stressTrack.addEventListener('scrollend', () => {
      window.stressWheelEnded = stressTrack.scrollTop < restoredOffset;
    }, { once: true }), { once: true, passive: true });
    stressScroller.scrollTop;`);
  await wheel(160);await until('stressWheelEnded && stressVisible()[0]?.dataset.turnMessageId.startsWith("older-")','older ticks roll into view and the wheel gesture settles');
  assert.equal(await run('stressScroller.scrollTop'),beforeWheel,'browsing prepended ticks leaves the transcript in place');
  await checkContiguous();
  await run(`stressTrack.querySelector('.quick-context-tick').dispatchEvent(new KeyboardEvent('keydown',{key:'End',bubbles:true}));void 0`);
  await until('document.activeElement?.dataset.turnMessageId==="stress-user-1999"','End reveals the latest turn');
  await run('stressTrack.querySelector("[data-turn-message-id=stress-user-1999]").click();void 0');
  await until('stressScroller.scrollTop + stressScroller.clientHeight >= stressScroller.scrollHeight - 1', 'the latest turn is reachable after history prepends');
  assert.ok(await run('noTurnOverlay()'));
  await run('stressRoot.unmount();stressHost.remove();void 0');
  fs.writeFileSync(path.join(root,'tmp/context-reel-performance.json'),JSON.stringify(metrics,null,2));
  console.log('Virtual context reel passed:',JSON.stringify(metrics));
};
