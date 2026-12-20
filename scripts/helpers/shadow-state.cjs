const assert = require('node:assert/strict');
const zh = require('../../src/i18n/locales/zh.json').messages;
const en = require('../../src/i18n/locales/en.json').messages;

module.exports = async ({ run, until, pause, window, root }) => {
  window.setContentSize(1162,760);
  await window.webContents.insertCSS('#root > .app { width: 100% !important; }');
  await window.webContents.insertCSS(require('node:fs').readFileSync(require('node:path').join(root,'src/features/desktop/desktopCollection.css'),'utf8'));
  await run(`
    window.crypto.randomUUID ??= () => require('node:crypto').randomUUID();
    const sourceTime = seconds => new Date(Date.UTC(2026, 11, 19, 1, 0, seconds)).toISOString();
    const segments = [16, 32, 57, 63, 66, 72, 80].map((seconds, index, times) => ({
      id: 'segment-' + index, role: 'assistant', turnId: 'source-turn', conversationId: 'source',
      createdAt: sourceTime(seconds), content: '', metadata: {
        transcript_kind: 'assistant_segment', assistant_segment_index: index + 1,
        cardbush_turn_started_at: sourceTime(0), cardbush_segment_duration_ms: (seconds - (times[index - 1] ?? 0)) * 1000,
        toolCalls: [{ id: 'call-' + index, name: 'read_file', argumentsText: '{}' }],
      },
      toolExecutions: [{ id: 'call-' + index, name: 'read_file', state: 'completed', success: true,
        assistantMessageId: 'segment-' + index, turnId: 'source-turn', summary: 'Checked', output: '',
        durationMs: 10, metadata: { displayTitle: 'Inspect step ' + index }, createdAt: sourceTime(seconds) }],
    }));
    window.shadowFixture = {
      createShadowConversation: async input => ({ id: input.clientConversationId, mode: input.mode, sourceTurnId: 'source-turn', workspaceDir: 'D:/fixture',
        sourceActiveTurnId: 'source-turn',
        sourceMessages: [{ id: 'live-source-user', role: 'user', content: 'Current running task', turnId: 'source-turn', createdAt: sourceTime(0) }, ...segments] }),
      closeShadowConversation: async () => {},
      fetchSessionMessages: async () => { throw Error('Frozen source must not be replaced by newer parent history'); },
      updateShadowConversationMode: (id, mode) => new Promise(resolve => { window.finishShadowMode = () => resolve({ id, mode, workspaceDir: 'D:/fixture' }); }),
      streamShadowConversationMessage: request => new Promise(resolve => {
        window.shadowSignal = request.signal;
        window.appendShadowReply = request.onDelta;
        window.finishShadowReply = () => { request.onDone({ content: 'Shadow fixture completed', createdAt: new Date().toISOString() }); resolve(); };
        request.signal.addEventListener('abort', () => resolve(), { once: true });
      }),
    };
    window.shadowContext = { sessionId: 'source', sourceTurnId: 'source-turn', title: 'Shadow rendering check',
      initialMode: 'readonly', theme: 'dark', language: 'zh', modelConfig: { id: 'fixture', modelName: 'Fixture model' },
      projectDir: 'D:/fixture', accentColor: '#7f9f8a' };
    window.renderDockedShadow = (context, visible = true) => renderView(h('div', {className:'app theme-dark','data-desktop-workspace':''},
      h('div',{className:'desktop-shell'},h('main',{className:'main-stage'}),
        h('aside',{className:'right-inspector'},h('div',{className:'right-inspector-viewport'},h('div',{className:'right-inspector-content'},
          h('header',{className:'right-inspector-toolbar'}),h('section',{className:'right-inspector-body'},
            h(views.InspectorPageVisible.Provider, {value:visible}, h(views.ShadowWindow,{context,embedded:true})))))))));
    renderDockedShadow(shadowContext);
    window.shadowFits = () => {
      const pane = document.querySelector('.right-inspector'), send = pane.querySelector('.shadow-window-send');
      const r = send.getBoundingClientRect(), footer = send.closest('footer').getBoundingClientRect();
      return r.width > 0 && footer.bottom <= innerHeight && send.contains(document.elementFromPoint(r.x + r.width/2, r.y + r.height/2));
    };
    window.typeShadowDraft = text => {
      const field = document.querySelector('.shadow-window-composer textarea');
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(field, text);
      field.dispatchEvent(new Event('input', { bubbles: true }));
    };
    void 0;
  `);
  await until("document.body.textContent.includes('Current running task')", 'running first Turn is visible immediately');
  const summaries = '.shadow-window-message.source .assistant-completed-summary';
  assert.equal(await run(`document.querySelectorAll('${summaries}').length`), 1, 'one frozen process per running turn');
  const snapshot = zh['messageBubble.progressSnapshotDuration'].replace('{duration}', '1m 20s');
  assert.equal(await run(`document.querySelector('${summaries}').textContent`), snapshot);
  await run(`document.querySelector('${summaries}').click()`);
  await until("!!document.querySelector('.shadow-window-message.source .assistant-completed-content')", 'source tool history expands');
  const history = '.shadow-window-message.source .assistant-completed-content';
  assert.match(await run(`document.querySelector('${history} .tool-execution-summary').textContent`), /Inspect step 6/);
  await run(`document.querySelector('${history} .tool-execution-summary').click()`);
  await until(`!!document.querySelector('${history} [data-execution-id]')`, 'frozen tool group expands');
  const steps = await run(`Array.from(document.querySelectorAll('${history} [data-execution-id]'), row => row.dataset.executionId)`);
  assert.deepEqual(steps.sort(), Array.from({ length: 7 }, (_, i) => 'call-' + i));
  await run(`document.querySelector('${summaries}').click()`);
  // The remaining scenarios also exercise compatibility with older records.
  await run("shadowFixture.createShadowConversation = async input => ({id:input.clientConversationId,mode:input.mode,sourceTurnId:'source-turn',workspaceDir:'D:/fixture'}); shadowFixture.fetchSessionMessages=async()=>({messages:[]}); void 0");
  await until('document.querySelector(".shadow-window-composer textarea")?.disabled === false', 'Shadow history initialized');
  await until('shadowFits()', 'entire read-only composer is visible and hit-testable').catch(async error => {
    const geometry=await run("Array.from(document.querySelectorAll('.app,.desktop-shell,.right-inspector,.right-inspector-content,.right-inspector-body,.shadow-window-composer,.shadow-window-send'), n=>[n.className,n.getBoundingClientRect().toJSON()])");
    throw Error(JSON.stringify(geometry),{cause:error});
  });
  const send = '.shadow-window-send';
  const animation = () => run(`getComputedStyle(document.querySelector('${send} svg')).animationName`);
  assert.equal(await run(`document.querySelector('${send}').disabled`), true, 'empty input disables Send');
  assert.equal(await animation(), 'none', 'disabled Send must not spin');
  await run(`typeShadowDraft('Read this history')`);
  await until(`document.querySelector('${send}').disabled === false`, 'draft enables Send');
  await run('renderDockedShadow({...shadowContext, modelConfig:{...shadowContext.modelConfig}})');
  await pause(100);
  assert.equal(await run('document.querySelector(".shadow-window-composer textarea").value'), 'Read this history', 'same source keeps draft');
  assert.equal(await animation(), 'none');
  await run(`document.querySelector('${send}').click()`);
  await until(`document.querySelector('${send}.stop') !== null`, 'active reply shows Stop');
  assert.equal(await run(`document.querySelector('${summaries}').textContent`), snapshot, 'a new Shadow request leaves the source clock frozen');
  assert.equal(await animation(), 'none', 'Stop is not a spinner');
  assert.equal(await run('getComputedStyle(document.querySelector(".shadow-window-message.streaming")).contentVisibility'), 'visible', 'an active Shadow turn keeps its real height');
  await run('appendShadowReply("Shadow first"); appendShadowReply(" snapshot")');
  await until('document.querySelector(".shadow-window-message.streaming .markdown-content p")?.textContent === "Shadow first snapshot"', 'Shadow commits buffered deltas');
  await run('window.shadowParagraph = document.querySelector(".shadow-window-message.streaming .markdown-content p"); appendShadowReply(" grows")');
  await until('shadowParagraph.textContent === "Shadow first snapshot grows"', 'Shadow delivers the next snapshot');
  assert.equal(await run('shadowParagraph.isConnected'), true, 'Shadow updates retain the visible paragraph');
  await run('renderDockedShadow({...shadowContext}, false)');
  await pause(120);
  await run(`
    window.hiddenScrollWrites = 0;
    window.shadowScroll = document.querySelector('.shadow-window-transcript');
    const scroll = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop');
    Object.defineProperty(shadowScroll, 'scrollTop', {configurable:true, get:scroll.get,
      set(value){hiddenScrollWrites++; scroll.set.call(this,value);}});
    for (let i = 0; i < 24; ++i) appendShadowReply(' part' + i);
  `);
  await pause(600);
  assert.equal(await run('shadowSignal.aborted'), false, 'a hidden stream is not cancelled');
  assert.equal(await run('hiddenScrollWrites'), 0, 'a hidden stream must not force scroll layout');
  assert.equal(await run('shadowParagraph.textContent'), 'Shadow first snapshot grows', 'no hidden DOM updates');
  await run('delete shadowScroll.scrollTop; renderDockedShadow({...shadowContext})');
  await until('shadowParagraph.textContent.endsWith("part23")', 'latest stream becomes visible');
  assert.equal(await run('shadowParagraph.textContent'), 'Shadow first snapshot grows' + Array.from({length:24}, (_,i)=>' part'+i).join(''));
  await run('renderDockedShadow(shadowContext, false)');
  await pause(90);
  await run('finishShadowReply()');
  await until(`document.querySelector('${send}:not(.stop)')?.disabled === true`, 'completed reply returns to idle Send');
  await run('renderDockedShadow(shadowContext)');
  await until('document.querySelector(".shadow-window-transcript").textContent.includes("Shadow fixture completed")', 'hidden completion visible on return');
  assert.equal(await run('document.querySelector(".shadow-window-transcript").textContent.includes("Shadow fixture completed")'), true, 'completion flushes Shadow output');
  assert.equal(await animation(), 'none');
  await run(`document.querySelectorAll('.shadow-window-mode-switch button')[1].click()`);
  await until('typeof finishShadowMode === "function"', 'mode switch in flight');
  assert.equal(await animation(), 'none', 'switching mode does not animate the disabled arrow');
  await run('finishShadowMode()');
  await until('document.querySelector(".shadow-mode-fork") !== null && !document.querySelector(".shadow-window-mode-switch button").disabled', 'Fork ready');
  await run('renderDockedShadow({...shadowContext,themeVariables:{}})');
  await pause(90);
  assert.ok(await run('!!document.querySelector(".shadow-mode-fork")'), 'updating presentation does not reset a chosen mode');
  assert.equal(await run(`document.querySelectorAll('${summaries}').length`), 1, 'changing Shadow mode keeps the source snapshot grouped');
  assert.equal(await animation(), 'none');
  await run("document.querySelector('.desktop-shell').classList.add('inspector-covered')");
  await until('shadowFits()', 'entire Fork composer is visible and hit-testable in the full tab workspace');
  await run(`window.closedShadows=[]; window.heldShadowReplies=[];
    shadowFixture.closeShadowConversation=async id=>closedShadows.push(id);
    shadowFixture.streamShadowConversationMessage=request=>new Promise(resolve=>heldShadowReplies.push({request,resolve}));
    typeShadowDraft('Old in-flight question'); document.querySelector('.shadow-window-send').click();`);
  await until('heldShadowReplies.length===1', 'old Shadow turn remains in flight');
  await run(`shadowFixture.createShadowConversation=async input=>({id:input.clientConversationId,mode:input.mode,
    sourceTurnId:'next-source-turn',sourceActiveTurnId:'next-source-turn',workspaceDir:'D:/fixture',sourceMessages:[
      {id:'previous-final',role:'assistant',turnId:'previous-turn',content:'Previous finished answer',
        metadata:{transcript_kind:'assistant_final',cardbush_turn_duration_ms:9000}},
      {id:'next-source-user',role:'user',turnId:'next-source-turn',content:'Next frozen source'},
      {id:'before-guidance',role:'assistant',turnId:'next-source-turn',content:'Earlier progress',
        metadata:{transcript_kind:'assistant_segment',assistant_segment_index:1,segment_boundary:'turn_guidance',sealed_by_client_message_id:'guide'}},
      {id:'guide',role:'user',turnId:'next-source-turn',content:'Adjust the plan',metadata:{name:'turn_guidance',turn_guidance:true}},
      {id:'no-receipt',role:'assistant',turnId:'next-source-turn',content:'',
        metadata:{transcript_kind:'assistant_segment',assistant_segment_index:2,cardbush_turn_started_at:'2026-12-19T01:00:00Z'}},
      {id:'solo',role:'assistant',turnId:'next-source-turn',content:'',metadata:{transcript_kind:'assistant_segment',assistant_segment_index:3},
        toolExecutions:[{id:'solo-call',name:'read_file',state:'completed',success:true,assistantMessageId:'solo',
          turnId:'next-source-turn',summary:'Checked',output:'',metadata:{displayTitle:'Single source step'}}]},
    ]});
    renderDockedShadow({...shadowContext,language:'en',sessionId:'next-source',sourceTurnId:'next-source-turn'});`);
  await until("document.body.textContent.includes('Next frozen source') && !document.querySelector('.shadow-window-composer textarea').disabled", 'replacement context initialized');
  assert.equal(await run("document.body.textContent.includes('Previous finished answer')"), true);
  assert.match(await run("document.querySelector('.shadow-window-transcript-content').textContent"), /Earlier progress.*Adjust the plan/s, 'guidance remains a separate boundary');
  assert.deepEqual(await run(`Array.from(document.querySelectorAll('${summaries}'), button => button.textContent)`), [en['messageBubble.progressSnapshot']]);
  await run(`document.querySelector('${summaries}').click()`);
  await until(`document.querySelector('${history}')?.textContent.includes('Single source step')`, 'single frozen tool is visible without prior loop history');
  assert.equal(await run('closedShadows.length'), 1, 'replaced Shadow session is closed');
  assert.equal(await run("document.body.textContent.includes('Old in-flight question') || document.body.textContent.includes('Shadow fixture completed')"), false, 'replacement clears both prior histories');
  const buttonStyle = () => run(`(() => {
    const button = document.querySelector('.shadow-window-send');
    const style = getComputedStyle(button);
    return [style.width, style.height, style.borderRadius, style.backgroundColor, style.color];
  })()`);
  await run("typeShadowDraft('New question')");
  await until("!!document.querySelector('.shadow-window-send:not(:disabled)')", 'enabled Shadow send button');
  const sendStyle = await buttonStyle();
  await run("document.querySelector('.shadow-window-send').click()");
  await until('heldShadowReplies.length===2', 'new Shadow turn starts');
  assert.equal(await run("!!document.querySelector('.shadow-window-send.stop svg rect')"), true, 'Shadow uses the same square stop glyph as chat');
  assert.deepEqual(await buttonStyle(), sendStyle, 'stopping retains the enabled send button palette and geometry');
  await run("heldShadowReplies[0].request.onDelta('Late old output'); heldShadowReplies[0].resolve()");
  await pause();
  assert.equal(await run("!!document.querySelector('.shadow-window-send.stop')"), true, 'old completion cannot clear the new running state');
  assert.equal(await run("document.body.textContent.includes('Late old output')"), false);
  await run("heldShadowReplies[1].request.onDone({content:'New reply',createdAt:new Date().toISOString()}); heldShadowReplies[1].resolve()");
  await until("!!document.querySelector('.shadow-window-send:not(.stop)')", 'new turn completes independently');
  await run("shadowFixture.createShadowConversation=async input=>({id:input.clientConversationId,mode:input.mode,sourceTurnId:'source-turn',workspaceDir:'D:/fixture'}); void 0");
  // Real loading indicators in the shared composer still animate explicitly.
  await run(`
    const loading = document.createElement('button'); loading.className = 'send-button fixture-loading'; loading.disabled = true;
    loading.innerHTML = '<svg class="spin"></svg>'; document.body.append(loading);
  `);
  assert.equal(await run('getComputedStyle(document.querySelector(".fixture-loading .spin")).animationName'), 'cardbush-spin');
  await window.webContents.insertCSS(require('node:fs').readFileSync(require('node:path').join(root,'src/components/global-tooltip.css'),'utf8')+'\n.app{width:100%!important}');
  await run("renderView(h(views.ShadowWindow,{context:shadowContext,embedded:false}))");
  await until("!!document.querySelector('.shadow-window-caption-actions')", 'standalone Shadow window controls mounted');
  await run("document.querySelector('.shadow-window-caption-actions button').title='Minimize'");
  await until("document.querySelector('.shadow-window-caption-actions button').title===''", 'standalone tooltip host captures native titles');
  // The hidden fixture needs Chromium focus emulation, without focusing a user window.
  window.webContents.debugger.attach('1.3');
  await window.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled',{enabled:true});
  const control = await run("(() => {const r=document.querySelector('.shadow-window-caption-actions button').getBoundingClientRect();return {x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2)}})()");
  await window.webContents.debugger.sendCommand('Input.dispatchMouseEvent',{type:'mouseMoved',x:control.x-10,y:control.y});
  await window.webContents.debugger.sendCommand('Input.dispatchMouseEvent',{type:'mouseMoved',...control});
  await until("document.querySelectorAll('.global-tooltip').length===1", 'standalone Shadow uses one shared tooltip host');
  assert.equal(await run("getComputedStyle(document.querySelector('.global-tooltip')).borderRadius"), '18px');
  await run("renderView(h(views.ShadowWindow,{context:shadowContext,embedded:true}))");
  await until("!document.querySelector('.global-tooltip')", 'embedded Shadow releases its standalone tooltip host');
  window.webContents.debugger.detach();
  await run(`
    shadowFixture.fetchSessionMessages=async()=>({messages:Array.from({length:16},(_,i)=>({
      id:'shadow-bottom-'+i,role:i%2?'assistant':'user',turnId:'shadow-bottom-turn-'+i,
      content:('History '+i+'\\n\\n').repeat(8),status:'completed'}))});
    renderView(h(views.ShadowWindow,{key:'bottom-hold',context:{...shadowContext,sessionId:'bottom-hold'},embedded:true}));
    window.shadowList=()=>document.querySelector('.shadow-window-transcript');
    window.shadowBottomButton=()=>document.querySelector('.shadow-window-scroll-bottom');
    void 0;
  `);
  await until("!!document.querySelector('[data-message-id=shadow-bottom-15]') || document.querySelectorAll('.shadow-window-message').length===16", 'Shadow history for arrival timing');
  await pause(150);
  await run('shadowList().scrollTop=0');
  await until("!shadowBottomButton().classList.contains('hidden')", 'Shadow jump button shown');
  const hold = await run(`(async()=>{
    shadowBottomButton().click();
    const start=performance.now(),frames=[];
    await new Promise(resolve=>{const sample=()=>{
      const time=performance.now()-start;
      frames.push({time,distance:shadowList().scrollHeight-shadowList().clientHeight-shadowList().scrollTop,hidden:shadowBottomButton().classList.contains('hidden')});
      if(time<750)requestAnimationFrame(sample);else resolve();
    };requestAnimationFrame(sample);});return frames;
  })()`);
  assert.ok(hold.every(frame=>frame.distance<=1), 'Shadow click lands at the actual bottom');
  assert.ok(hold.filter(frame=>frame.time<180).every(frame=>!frame.hidden), 'Shadow also holds for 200ms after arrival');
  assert.equal(hold.at(-1).hidden,true,'Shadow button eventually dismisses');
  const fs=require('node:fs'),path=require('node:path'),{webContents}=require('electron');
  // Inline HTML guests are suspended when their native window is hidden.
  if (!window.isVisible()) { window.setOpacity(0); window.showInactive(); }
  const directory=fs.mkdtempSync(path.join(root,'tmp','shadow-html-'));
  const file=path.join(directory,'preview.html').replaceAll('\\','/');
  fs.writeFileSync(file,'<!doctype html><title>Shadow HTML</title><p id="live">Loading</p><script>document.getElementById("live").textContent="Shadow HTML rendered"</script>');
  await run(`
    shadowFixture.fetchSessionMessages=async()=>({messages:[{id:'shadow-html',role:'assistant',turnId:'html-turn',status:'completed',metadata:{transcript_kind:'assistant_final'},content:${JSON.stringify('![Preview](<'+file+'>)')}}]});
    renderView(h(views.ShadowWindow,{key:'html-shadow',context:{...shadowContext,sessionId:'html-shadow',projectDir:${JSON.stringify(directory)}},embedded:true}));void 0;
  `);
  await until("!!document.querySelector('.inline-html-viewport.is-ready')",'Shadow HTML guest renders').catch(async error => {
    throw Error(await run("JSON.stringify({visibility:document.visibilityState,preview:document.querySelector('.inline-html-preview')?.outerHTML.slice(-2200)})"),{cause:error});
  });
  const page=webContents.fromId(await run("document.querySelector('.inline-html-webview').getWebContentsId()"));
  assert.equal(await page.executeJavaScript("document.getElementById('live').textContent"),'Shadow HTML rendered');
  assert.deepEqual(await page.executeJavaScript('[typeof require,typeof window.cardbushDesktop]'),['undefined','undefined'],'HTML guest retains its sandbox');
  console.log('Shadow idle, sending, completed, mode-switch and sandboxed HTML rendering passed');
};
