// @desktop-test {"release":[""],"feature":["--live-dictation"]}
// Real shared Composer in both presentations, with fake-device audio and isolated settings.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),electron=require('electron');
if(typeof electron==='string'){
  const env={...process.env};delete env.ELECTRON_RUN_AS_NODE;
  const result=require('node:child_process').spawnSync(electron,['--force-device-scale-factor=1',__filename,...process.argv.slice(2)],{env,windowsHide:true,stdio:'inherit',timeout:120000});
  if(result.error)console.error(result.error);process.exit(result.status??1);
}
const {app,BrowserWindow}=electron,directory=fs.mkdtempSync(path.resolve('tmp/voice-composer-ui-'));
app.setPath('userData',path.join(directory,'profile'));app.disableHardwareAcceleration();
app.commandLine.appendSwitch('use-fake-device-for-media-stream');app.commandLine.appendSwitch('use-fake-ui-for-media-stream');
const liveDictation=process.argv.includes('--live-dictation');
if(liveDictation){
  const rate=48000,seconds=16,wave=Buffer.alloc(44+rate*seconds*2);
  wave.write('RIFF');wave.writeUInt32LE(wave.length-8,4);wave.write('WAVEfmt ',8);wave.writeUInt32LE(16,16);wave.writeUInt16LE(1,20);wave.writeUInt16LE(1,22);wave.writeUInt32LE(rate,24);wave.writeUInt32LE(rate*2,28);wave.writeUInt16LE(2,32);wave.writeUInt16LE(16,34);wave.write('data',36);wave.writeUInt32LE(wave.length-44,40);
  for(let i=0;i<rate*seconds;i++){const sample=[1,2,3,4,5,6,7].reduce((sum,h)=>sum+Math.sin(i*2*Math.PI*170*h/rate)/Math.sqrt(h),0)*2400;wave.writeInt16LE(Math.round(sample),44+i*2);}
  const microphone=path.join(directory,'microphone.wav');fs.writeFileSync(microphone,wave);app.commandLine.appendSwitch('use-file-for-fake-audio-capture',microphone);
}
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms)),deadline=setTimeout(()=>app.exit(1),115000);
app.whenReady().then(async()=>{
  const {build}=await import('vite'),{default:react}=await import('@vitejs/plugin-react');
  const {defaultVoiceSettings}=require('../dist-electron/voiceTypes.js');
  const {defaultRealtimeVoiceSettings}=require('../dist-electron/realtimeVoiceTypes.js');
  const file=name=>JSON.stringify(path.resolve(name).replaceAll('\\','/'));
  const result=await build({configFile:false,logLevel:'error',define:{'process.env.NODE_ENV':'"production"'},plugins:[react(),{
    name:'voice-composer-fixture',resolveId:id=>id.endsWith('__voice_composer_fixture__.tsx')?'\0voice-composer-fixture.tsx':undefined,
    load:id=>id==='\0voice-composer-fixture.tsx'?`
      import React,{useState} from 'react';import {createRoot} from 'react-dom/client';
      import {VoiceStageFixture,setAssistantActivity} from ${file('scripts/fixtures/VoiceStageFixture.tsx')};
      import {ApplicationVoiceHost,VoiceConversation,applicationVoiceSession} from ${file('src/features/voice/VoiceConversation.tsx')};
      import {Composer} from ${file('src/features/composer/Composer.tsx')};
      import {ComposerPresentationContext} from ${file('src/features/composer/ComposerPresentationContext.ts')};
      import {ComposerPortalContext} from ${file('src/features/composer/ComposerPortalContext.ts')};
      import ${file('src/styles/theme.css')};import ${file('src/styles/app.css')};
      window.fixture={cancelled:0,sent:[],frames:0,started:0,closed:0,captures:0,transcriptions:0,tracks:[]};
      window.addEventListener('error',event=>console.error(event.error?.stack||event.message));
      document.documentElement.lang='zh';
      const getMedia=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getUserMedia=async options=>{fixture.captures++;if(fixture.failCapture)throw new DOMException('fixture missing microphone','NotFoundError');const stream=await getMedia(options);fixture.tracks.push(...stream.getTracks());return stream;};
      const settings=${JSON.stringify({...defaultVoiceSettings,engine:'cloud',recognitionEngine:'cloud',hasApiKey:true,speakerLockEnabled:false})};
      window.cardbushDesktop={platform:"win32",pickAttachments:async()=>['C:/fixture/report.txt'],inspectAttachments:async paths=>paths.map(path=>({path,name:'report.txt',kind:'file',size:100})),voice:{settings:async()=>settings,setCallActive:async()=>{},cancel:async()=>{},
        transcribe:async input=>{fixture.transcriptions++;fixture.audio=input;if(fixture.holdTranscription)await new Promise(resolve=>fixture.releaseTranscription=resolve);if(fixture.failTranscription){fixture.failTranscription=false;throw Error('fixture transcription failed');}return{text:fixture.emptyTranscription?'':(fixture.state().phase==='transcribing'?fixture.finalText??'这是录音测试':fixture.previewText??''),speakerVerified:true};},speak:async()=>{},onAudio:()=>()=>{},
        realtime:{settings:async()=>(${JSON.stringify({...defaultRealtimeVoiceSettings,mode:'realtime',hasApiKey:true})}),start:async()=>{fixture.started++;if(fixture.holdStart)await new Promise(resolve=>fixture.releaseStart=resolve);if(fixture.failStart)throw Error('fixture connection failed');},audio:async()=>fixture.frames++,control:async()=>{},playback:async()=>{},close:async()=>fixture.closed++,onEvent:()=>()=>{}}}};
      fixture.state=()=>applicationVoiceSession().snapshot();fixture.activity=setAssistantActivity;
      const noop=()=>{},controls={selectedModel:'fixture',availableModels:[],onModelChange:noop,onConfigureModels:noop,referencePlanMode:'off',onReferencePlanModeChange:noop,permissionMode:'ask_for_approval',onPermissionModeChange:noop,subagentPermissionRouting:'inherit',onSubagentPermissionRoutingChange:noop,reasoningLevel:'medium',reasoningLevels:['medium'],reasoningLevelAvailable:false,onReasoningLevelChange:noop,skills:[],disabledSkillNames:new Set(),onToggleSkill:noop};
      function Fixture(){const [style,setStyle]=useState('standard'),[draft,setDraft]=useState(''),[view,setView]=useState('chat'),[theme,setTheme]=useState('dark'),[sending,setSending]=useState(false),[portal,setPortal]=useState(false),[portalTarget,setPortalTarget]=useState(null),[language,setLanguage]=useState('zh');
        const [viewingConversation,setViewingConversation]=useState(false);fixture.viewingConversation=setViewingConversation;
        fixture.sending=setSending;fixture.draft=setDraft;fixture.style=setStyle;fixture.view=setView;fixture.theme=setTheme;fixture.portal=setPortal;fixture.language=value=>{document.documentElement.lang=value;setLanguage(value);};
        const target={environment:'local',sessionId:view,messages:[],sending,...(view==='assistant'?{assistant:{name:'assistant',persona:''}}:{}),send:async text=>{if(fixture.failSend){fixture.failSend=false;throw Error('fixture send failed');}fixture.sent.push(text);return true;}};
        return <div className={'app theme-'+theme} style={{minHeight:'100vh',padding:'90px 20px'}}><ApplicationVoiceHost><VoiceStageFixture language={language} running={sending} activeView={viewingConversation ? (view === 'assistant' ? 'assistant' : 'chat') : undefined} open={(id,call)=>{fixture.opened=id;if(call)setView(id);}}/>
          <div style={{width:'min(704px,100%)',margin:'0 auto'}}><VoiceConversation target={target} active={view!=='hidden'}>
            <ComposerPresentationContext.Provider value={{style,preservePermissions:true}}><ComposerPortalContext.Provider value={portal?portalTarget:null}>
              <Composer {...controls} compact language={language} draft={draft} onDraftChange={setDraft} sending={sending} referencePlanAvailable={false} onSend={target.send} onCancel={async()=>{fixture.cancelled++;}}/>
            </ComposerPortalContext.Provider></ComposerPresentationContext.Provider>
          </VoiceConversation></div>
          <aside ref={setPortalTarget} className="inspector-quick-input" style={{width:'min(450px,100%)',margin:'0 auto'}}/>
        </ApplicationVoiceHost></div>;
      }createRoot(document.getElementById('root')).render(<Fixture/>);
    `:undefined,
  }],build:{write:false,minify:false,lib:{entry:path.resolve('src/__voice_composer_fixture__.tsx'),name:'VoiceComposerFixture',formats:['iife']}}});
  const output=(Array.isArray(result)?result[0]:result).output;
  fs.mkdirSync(path.join(directory,'voice'));fs.copyFileSync('public/voice/realtime-capture-worklet.js',path.join(directory,'voice/realtime-capture-worklet.js'));
  fs.writeFileSync(path.join(directory,'index.html'),`<html><meta charset="utf-8"><style>${output.filter(item=>item.type==='asset'&&item.fileName.endsWith('.css')).map(item=>item.source).join('\n')}</style><div id="root"></div><script>${output.find(item=>item.type==='chunk').code.replaceAll('</script','<\\/script')}</script></html>`);
  const win=new BrowserWindow({show:false,width:900,height:600,webPreferences:{sandbox:true,contextIsolation:true,backgroundThrottling:false,offscreen:true}});
  win.webContents.setAudioMuted(true);
  win.webContents.session.setPermissionCheckHandler((_,permission)=>permission==='media');
  win.webContents.session.setPermissionRequestHandler((_,permission,callback)=>callback(permission==='media'));
  win.webContents.session.webRequest.onBeforeRequest((details,callback)=>callback({cancel:/^https?:/.test(details.url)}));
  const errors=[];win.webContents.on('console-message',event=>{if(event.level==='error')errors.push(event.message);});
  const read=code=>win.webContents.executeJavaScript(code);
  const until=async code=>{for(let i=0;i<200;i++){if(await read(code))return;await pause(25);}throw Error('Timed out: '+code+'\n'+await read('JSON.stringify({body:document.body.innerText,draft:document.querySelector(".composer-surface textarea")?.value,voice:fixture.state(),transcriptions:fixture.transcriptions})')+'\n'+errors.join('\n'));};
  const click=selector=>read(`document.querySelector(${JSON.stringify(selector)}).click();void 0`);
  const fill=value=>read(`(()=>{const n=document.querySelector('.composer-surface textarea');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(n,${JSON.stringify(value)});n.dispatchEvent(new Event('input',{bubbles:true}));})();`);
  const pointer=async(hold=false)=>{
    const point=await read(`(()=>{const r=document.querySelector('.composer-surface .send-button').getBoundingClientRect();return{x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)};})()`);
    win.webContents.sendInputEvent({type:'mouseDown',button:'left',clickCount:1,...point});
    if(hold)await pause(600);
    win.webContents.sendInputEvent({type:'mouseUp',button:'left',clickCount:1,...point});
  };
  const screenshot=async name=>{win.webContents.invalidate();await pause(300);fs.writeFileSync(path.join(directory,name+'.png'),(await win.webContents.capturePage()).toPNG());};
  try{
    await win.loadFile(path.join(directory,'index.html'));await until('document.querySelector(".voice-dictation-button")');
    await read('fixture.activity("working");void 0');await until('document.querySelector(".window-frame .recent-chat-copy strong")?.textContent==="Assistant"');
    await click('.recent-bar-chat');await until('fixture.opened==="personal-assistant"&&!document.querySelector(".recent-turn-drawer:popover-open")');
    await read('fixture.activity("idle");fixture.sending(true);void 0');
    await until('document.querySelector(".window-frame .recent-chat-copy strong")?.textContent==="Fixture chat" && document.querySelector(".recent-chat-copy small")?.textContent==="Working"');
    await click('.recent-bar-chat');await until('fixture.opened==="chat"&&!document.querySelector(".recent-turn-drawer:popover-open")');
    await read('fixture.viewingConversation(true);fixture.sending(false);fixture.activity("working");void 0');
    await until('document.querySelector(".window-conversation-name")?.textContent==="Fixture chat" && !document.querySelector(".window-conversation-status > span,.recent-bar-chat")');
    await read('fixture.view("assistant");void 0');
    await until('document.querySelector(".window-conversation-name")?.textContent==="Assistant" && document.querySelector(".window-conversation-status > span")');
    await read('fixture.view("chat");fixture.viewingConversation(false);void 0');
    await until('document.querySelector(".recent-chat-copy strong")?.textContent==="Assistant"');
    await read('fixture.activity("idle");void 0');await until('!document.querySelector(".recent-bar-chat")');
    await click('.conversation-inbox-trigger');await until('document.querySelector(".recent-turn-drawer:popover-open")');
    await read('fixture.activity("thinking");void 0');await until('document.querySelector(".recent-bar-chat")');
    assert.ok(await read(`(() => {
      const title = document.querySelector('.recent-bar-chat').getBoundingClientRect();
      const spacer = document.querySelector('.window-spacer').getBoundingClientRect();
      return title.right <= spacer.left && title.width < spacer.width && title.width > 0;
    })()`), 'the task title hit target fits its content');
    await read('fixture.activity("idle");void 0');await until('!document.querySelector(".recent-bar-chat")');
    await click('.recent-panel-close');
    if(liveDictation){
      await fill('原有草稿');await read('fixture.previewText="你好世";fixture.finalText="你好世界，实时听写。";void 0');
      await click('.voice-dictation-button');await until('fixture.state().phase==="recording"');
      await until('document.querySelector(".composer-surface textarea").value==="原有草稿 你好世"');
      assert.equal(await read('fixture.tracks.some(track=>track.readyState==="live")'),true,'text appears before capture stops');
      assert.equal(await read('fixture.audio.mimeType'),'audio/wav');
      assert.equal(await read('new DataView(fixture.audio.audio).getUint32(24,true)'),16000);
      await read('fixture.previewText="你好世界";void 0');
      await until('document.querySelector(".composer-surface textarea").value==="原有草稿 你好世界"');
      await click('.voice-dictation-button');await until('fixture.state().muted===true');
      await pause(100);const pausedCalls=await read('fixture.transcriptions');await pause(1700);
      assert.equal(await read('fixture.transcriptions'),pausedCalls,'muting pauses samples and preview requests');
      for(const value of ['手改草稿 你好世界','手改草稿 你好地球','手改草稿 你好地球 手写补充']){
        await fill(value);await until('document.querySelector(".composer-surface textarea").value==='+JSON.stringify(value));
      }
      await read('fixture.previewText="你好世界，实时";void 0');
      await click('.voice-dictation-button');await until('fixture.state().muted===false');
      await until('document.querySelector(".composer-surface textarea").value==="手改草稿 你好地球，实时 手写补充"');
      await screenshot('live-dictation');
      await click('.voice-dictation-stop');await until('fixture.state().mode==="idle"');
      assert.equal(await read('document.querySelector(".composer-surface textarea").value'),'手改草稿 你好地球，实时听写。 手写补充');
      assert.equal(await read('fixture.tracks.every(track=>track.readyState==="ended")'),true);
      assert.deepEqual(await read('fixture.sent'),[],'live dictation never submits a conversation');
      assert.deepEqual(errors,[]);console.log('Live dictation passed: real PCM capture, partial revisions, mute/resume, preserved user edits, final correction and no Agent submission.');
      return;
    }
    await fill('切换会话时不能误发送的草稿');
    await until('document.querySelector(".composer-surface textarea").value === "切换会话时不能误发送的草稿"');
    const rect=selector=>read('(()=>{const r=document.querySelector('+JSON.stringify(selector)+').getBoundingClientRect();return{x:r.x,y:r.y,width:r.width,height:r.height};})()');
    const unavailable=async()=>{
      await read(`fixture.failedStartHighlighted=false;fixture.buttonObserver=new MutationObserver(records=>{fixture.failedStartHighlighted ||= records.some(record=>record.oldValue?.includes('is-active')||record.target.classList.contains('is-active'));});fixture.buttonObserver.observe(document.querySelector('.voice-dictation-button'),{attributes:true,attributeFilter:['class'],attributeOldValue:true});void 0`);
      await click('.voice-dictation-button');await until('document.querySelector(".voice-dictation-error")');
      await read('fixture.buttonObserver.disconnect();void 0');
      assert.equal(await read('fixture.failedStartHighlighted'),false,'a failed device acquisition must never flash the recording highlight');
      assert.equal(await read('fixture.state().mode'),'idle','a missing microphone must release dictation ownership');
      assert.equal(await read('document.querySelector(".voice-dictation-button").getAttribute("aria-pressed")'),'false');
      assert.equal(await read('document.querySelector(".voice-dictation-button").classList.contains("is-active")'),false);
    };
    for(const [style,theme,language] of [['standard','dark','zh'],['simple','light','en']]){
      await read(`fixture.style(${JSON.stringify(style)});fixture.theme(${JSON.stringify(theme)});fixture.language(${JSON.stringify(language)});fixture.failCapture=true;void 0`);await pause(200);
      const mic=await rect('.voice-dictation-button'),icon=await rect('.voice-dictation-button > svg');
      const position={x:Math.round(mic.x+mic.width/2),y:Math.round(mic.y+mic.height/2)};
      win.webContents.sendInputEvent({type:'mouseDown',button:'left',clickCount:1,...position});await pause(150);
      assert.deepEqual(await rect('.voice-dictation-button > svg'),icon,'pressing must not scale or shift the microphone icon');
      win.webContents.sendInputEvent({type:'mouseUp',button:'left',clickCount:1,...position});
      await until('document.querySelector(".voice-dictation-error")');
      assert.equal(await read('fixture.state().mode'),'idle');
      assert.deepEqual(await rect('.voice-dictation-button'),mic,'failure notice must not change toolbar geometry');
      const message=await read('document.querySelector(".voice-dictation-error").textContent');
      assert.match(message,language==='zh'?/系统没有可用的录音设备/:/No system recording device is available/);
      await screenshot(style+'-dictation-unavailable');
      win.setSize(360,600);await until('innerWidth===360');
      assert.ok(await read('(()=>{const notice=document.querySelector(".voice-dictation-error").getBoundingClientRect();return notice.left>=0&&notice.right<=innerWidth&&document.documentElement.scrollWidth<=innerWidth;})()'),'translated device errors fit a narrow composer');
      await screenshot(style+'-dictation-unavailable-narrow');win.setSize(900,600);await until('innerWidth===900');
      await click('.voice-dictation-error-close');await until('!document.querySelector(".voice-dictation-error")');
      await unavailable();
      await read('document.querySelector(".composer-surface textarea").dispatchEvent(new PointerEvent("pointerdown",{bubbles:true}));void 0');
      await until('!document.querySelector(".voice-dictation-error")');
      await unavailable();
      await read('document.querySelector(".voice-dictation-button").focus();void 0');
      win.webContents.sendInputEvent({type:'keyDown',keyCode:'ESCAPE'});win.webContents.sendInputEvent({type:'keyUp',keyCode:'ESCAPE'});
      await until('!document.querySelector(".voice-dictation-error")');
      await unavailable();await pause(5200);
      assert.equal(await read('!!document.querySelector(".voice-dictation-error")'),false,'failure notice expires without another click');
      await unavailable();await read('fixture.view("hidden");void 0');await pause(100);await read('fixture.view("chat");void 0');await pause(100);
      assert.equal(await read('!!document.querySelector(".voice-dictation-error")'),false,'leaving a failed attempt clears the stale warning');
      assert.equal(await read('fixture.cancelled'),0,'dismissing microphone errors never cancels the Agent');
      assert.equal(await read('fixture.sent.length'),0,'retrying a failed device never sends the text draft');
    }
    await read('fixture.failCapture=false;fixture.style("standard");fixture.theme("dark");fixture.language("zh");void 0');await pause(200);
    const point=await rect('.voice-call-trigger');
    win.webContents.sendInputEvent({type:'mouseDown',button:'left',clickCount:1,x:Math.round(point.x+14),y:Math.round(point.y+14)});await pause(100);
    await read('fixture.view("hidden");void 0');await pause(600);
    win.webContents.sendInputEvent({type:'mouseUp',button:'left',clickCount:1,x:Math.round(point.x+14),y:Math.round(point.y+14)});
    assert.equal(await read('fixture.state().mode'),'idle','leaving during a hold must not start a call');
    assert.deepEqual(await read('fixture.sent'),[],'releasing an interrupted hold cannot submit the text draft');
    await read('fixture.view("chat");void 0');await pause(100);
    for(const [index,style] of ['standard','simple'].entries()){
      await read('fixture.style('+JSON.stringify(style)+');fixture.view('+JSON.stringify(index?'assistant':'chat')+');fixture.draft("");void 0');await pause(150);
      const mic=await rect('.voice-dictation-button'),initialCaptures=await read('fixture.captures');
      await screenshot(style+'-idle');
      await pointer();await pause(250);
      assert.equal(await read('fixture.captures'),initialCaptures,'short click on empty primary must not record');
      await fill('保留草稿');await pause(150);
      assert.deepEqual(await rect('.voice-dictation-button'),mic,'typing must not move the microphone');
      await read('fixture.sending(true);void 0');await pause(100);
      assert.deepEqual(await rect('.voice-dictation-button'),mic,'an Agent turn must not move the microphone');
      const sent=await read('fixture.sent.length');
      await click('.voice-dictation-button');await until('fixture.state().phase==="recording"');
      assert.ok(await read('document.querySelector(".voice-dictation-button").classList.contains("is-active")'));
      assert.equal(await read('!!document.querySelector(".voice-mini,.voice-dialog,.voice-composer-call")'),false);
      await pause(350);
      assert.ok((await rect('.voice-dictation-button')).x<mic.x-40,'dictation microphone moves to the left');
      const travel=await read('parseFloat(getComputedStyle(document.querySelector(".voice-dictation-control")).getPropertyValue("--dictation-travel"))');
      assert.ok(Math.abs(travel-(mic.x-(await rect('.voice-dictation-button')).x))<1,'the recording animation starts at the original microphone position in both presentations');
      await click('.voice-dictation-button');assert.equal(await read('fixture.state().muted'),true);
      assert.equal(await read('fixture.state().phase'),'recording','mute preserves dictation capture');
      await click('.voice-dictation-button');assert.equal(await read('fixture.state().muted'),false);
      await screenshot(style+'-dictation');await pause(200);
      const separated=()=>read(`(()=>{const bar=document.querySelector('.voice-dictation-control').getBoundingClientRect(),editor=document.querySelector('.composer-surface textarea').getBoundingClientRect(),surface=document.querySelector('.composer-surface').getBoundingClientRect();return editor.bottom<=bar.top&&bar.left>=surface.left&&bar.right<=surface.right&&bar.bottom<=surface.bottom;})()`);
      assert.ok(await separated(),'recording controls must stay below the draft without overlap');
      if(style==='simple'){
        win.setSize(360,600);await until('innerWidth===360');
        for(const draft of ['', '第一行\n第二行\n第三行']){
          await fill(draft);await pause(150);assert.ok(await separated(),'empty and multiline drafts must not overlap the narrow recording bar');
          assert.equal(await read('document.documentElement.scrollWidth<=innerWidth'),true);
          await screenshot(draft?'simple-dictation-narrow-multiline':'simple-dictation-narrow-empty');
        }
        win.setSize(900,600);await until('innerWidth===900');
      }
      await read('fixture.holdTranscription=true;fixture.releaseTranscription=undefined;fixture.failTranscription=true;void 0');
      await click('.voice-dictation-stop');await until('typeof fixture.releaseTranscription==="function"');
      await fill('识别期间继续编辑');assert.equal(await read('fixture.tracks.every(t=>t.readyState==="ended")'),true);
      await read('fixture.holdTranscription=false;fixture.releaseTranscription();void 0');await until('document.querySelector(".voice-dictation-error")');
      await click('.voice-dictation-error-close');await until('!document.querySelector(".voice-dictation-error")');
      assert.equal(await read('fixture.state().retryAvailable'),true,'dismissing a notice preserves the recording for ASR retry');
      const captures=await read('fixture.captures');
      await click('.voice-dictation-button');await until('fixture.state().mode==="idle"');
      await until('document.querySelector(".composer-surface textarea").value==="识别期间继续编辑 这是录音测试"');
      assert.equal(await read('fixture.sent.length'),sent,'dictation never sends to a running Agent');
      assert.equal(await read('fixture.captures'),captures,'ASR retry reuses the recording');
      await read('fixture.emptyTranscription=true;void 0');
      await click('.voice-dictation-button');await until('fixture.state().phase==="recording"');await pause(200);
      await click('.voice-dictation-stop');await until('fixture.state().mode==="idle"&&document.querySelector(".voice-dictation-error")');
      assert.equal(await read('fixture.state().retryAvailable'),false);
      assert.equal(await read('fixture.tracks.every(t=>t.readyState==="ended")'),true);
      assert.equal(await read('document.querySelector(".composer-surface textarea").value'),'识别期间继续编辑 这是录音测试');
      const emptyCalls=await read('fixture.transcriptions'),emptyCaptures=await read('fixture.captures');await pause(250);
      assert.equal(await read('fixture.transcriptions'),emptyCalls,'silence must not restart transcription');
      await read('fixture.emptyTranscription=false;void 0');
      await click('.voice-dictation-button');await until('fixture.state().phase==="recording"');await pause(200);
      assert.equal(await read('fixture.captures'),emptyCaptures+1,'the next microphone click records new audio after silence');
      await click('.voice-dictation-stop');await until('fixture.state().mode==="idle"&&!document.querySelector(".voice-dictation-error")');
      assert.equal(await read('document.querySelector(".composer-surface textarea").value'),'识别期间继续编辑 这是录音测试 这是录音测试');
      assert.equal(await read('fixture.sent.length'),sent,'recovering from silence must not send a message');
      await pointer(true);assert.equal(await read('fixture.started'),index,'a hold while the Agent works must not join a call');
      await read('fixture.sending(false);fixture.draft("请保留这段草稿");void 0');await pause(100);
      await click('.composer-tools .tool-chip');
      await read('Array.from(document.querySelectorAll(".composer-popover button")).find(n=>n.textContent.includes("文件和文件夹")).click();void 0');
      await until('document.querySelector(".composer-file-strip")');
      const beforeCall=await rect('.composer-surface .send-button'),beforeSent=await read('fixture.sent.length');
      await read('fixture.holdStart=true;void 0');await pointer(true);await until('typeof fixture.releaseStart==="function"');
      assert.ok(await read('document.querySelector(".voice-call-connecting")&&!document.querySelector(".voice-call-wave")'),'connecting uses its own indicator before the waveform');
      await screenshot(style+'-connecting');await read('fixture.holdStart=false;fixture.releaseStart();fixture.releaseStart=undefined;void 0');
      await until('fixture.state().phase==="listening"&&document.querySelector(".voice-call-active")');
      assert.equal(await read('fixture.started'),index+1,'one call per long press');
      assert.equal(await read('fixture.sent.length'),beforeSent,'releasing a call hold must not submit the draft');
      assert.equal(await read('document.querySelector(".composer-surface textarea").value'),'请保留这段草稿');
      assert.ok(await read('document.querySelector(".composer-file-strip").textContent.includes("report.txt")'));
      assert.equal(await read('!!document.querySelector(".voice-mini,.voice-dialog,.voice-call-overlay,.voice-floating-composer,.voice-call-undocked")'),false);
      const stop=await rect('.composer-surface .voice-composer-end');assert.ok(Math.abs(stop.x-beforeCall.x)<.5,'stop replaces the same right-hand control');
      assert.ok(await read('getComputedStyle(document.querySelector(".composer-tools")).visibility==="hidden"'));
      assert.ok(await read('document.querySelector(".voice-call-wave path").getAttribute("d").startsWith("M")'));
      await screenshot(style+'-call');
      assert.equal(await read('document.querySelectorAll(".composer-surface .voice-composer-call .voice-audio-toggle").length'),2,'call controls expose only microphone and output mute');
      await click('.voice-composer-call .voice-audio-toggle');await until('fixture.state().muted===true');
      await click('.voice-composer-call .voice-audio-toggle');await until('fixture.state().muted===false');
      await click('.voice-composer-call .voice-audio-toggle:nth-of-type(2)');await until('fixture.state().outputMuted===true');
      await click('.voice-composer-call .voice-audio-toggle:nth-of-type(2)');await until('fixture.state().outputMuted===false');
      const startedAt=await read('fixture.state().startedAt'),frames=await read('fixture.frames');
      await read('fixture.view("other");void 0');await until('!document.querySelector(".voice-call-active,.voice-call-undocked")');
      await until('document.querySelector(".window-frame .stage-call-controls .background-call-return")');
      assert.equal(await read('!!document.querySelector(".recent-bar-chat,.recent-turn-drawer .stage-call-controls")'),false,'background call controls stay in the title bar');
      const contained = () => read('(()=>{const stage=document.querySelector(".window-frame").getBoundingClientRect();return [...document.querySelectorAll(".stage-call-controls button")].every(b=>{const r=b.getBoundingClientRect();return r.width>=22 && r.left>=stage.left && r.right<=stage.right && r.top>=stage.top && r.bottom<=stage.bottom && b.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))})})()');
      assert.ok(await contained(),'a background call is directly accessible in the title bar');
      await read('fixture.sending(true);void 0');
      await until('document.querySelector(".recent-chat-copy small")');
      assert.ok(await read('(()=>{const r=s=>document.querySelector(s).getBoundingClientRect(),t=r(".recent-chat-copy strong"),s=r(".recent-chat-copy small"),c=r(".stage-call-controls");return s.left>=t.right+7 && Math.abs(s.bottom-t.bottom)<5 && c.left>=s.right+10})()'),'title, status and call have distinct inline spacing');
      await click('.stage-call-controls .voice-audio-toggle'); await until('fixture.state().muted');
      await click('.stage-call-controls .voice-audio-toggle'); await until('!fixture.state().muted');
      await until('fixture.state().mode==="call"&&fixture.frames>'+frames+'+2');
      win.setSize(480,600); await pause(200); assert.ok(await contained(),'narrow scene keeps controls clickable');
      await screenshot(style+'-stage-call'); win.setSize(900,600); await read('fixture.sending(false);void 0');
      await until('fixture.frames>'+frames+'+4');assert.equal(await read('fixture.state().startedAt'),startedAt);
      await click('.stage-call-controls .background-call-return');
      await until('document.querySelector(".voice-call-active")&&!document.querySelector(".background-call-return,.voice-call-undocked")');
      await read('fixture.portal(true);void 0');await until('document.querySelector(".inspector-quick-input .voice-call-active")');
      await screenshot(style+'-portal');await read('fixture.portal(false);void 0');
      await until('!document.querySelector(".inspector-quick-input .composer-stack")');
      win.setSize(360,600);await read('fixture.theme("light");void 0');await pause(100);
      await screenshot(style+'-call-narrow-light');
      assert.ok(await read('document.documentElement.scrollWidth<=innerWidth'));
      // The real provider voice selector shares this row with the waveform.
      assert.ok(await read('(()=>{const a=document.querySelector(".composer-surface .voice-call-signal").getBoundingClientRect(),p=document.querySelector(".realtime-voice-picker").getBoundingClientRect(),m=document.querySelector(".composer-surface .voice-composer-call .voice-audio-toggle:nth-of-type(2)").getBoundingClientRect(),b=document.querySelector(".composer-surface .voice-composer-end").getBoundingClientRect();return a.width>=64&&p.width>=48&&a.right<=p.left&&p.right<=m.left&&m.right<=b.left&&b.right<=innerWidth;})()'),JSON.stringify({wave:await rect('.voice-call-signal'),end:await rect('.voice-composer-end'),picker:await rect('.realtime-voice-picker')}));
      win.setSize(900,600);
      if(index===0) await click('.composer-surface .voice-composer-end');
      else {
        await read('fixture.view("other");void 0');
        await until('document.querySelector(".stage-call-controls .voice-composer-end")');
        await click('.stage-call-controls .voice-composer-end');
        await read('fixture.view("chat");void 0');
      }
      await until('fixture.state().mode==="idle"&&!document.querySelector(".voice-composer-call")');
      assert.equal(await read('fixture.cancelled'),0,'ending voice must not cancel the Agent');
      assert.equal(await read('document.querySelector(".composer-surface textarea").value'),'请保留这段草稿');
      await click('.send-button');await until('document.querySelector(".composer-surface textarea").value===""');
      assert.ok(await read('fixture.sent.at(-1).includes("@C:/fixture/report.txt")'));
      await read('fixture.theme("dark");void 0');
      await click('.voice-dictation-button');await until('fixture.state().phase==="recording"');await pause(200);
      await read('fixture.holdTranscription=true;fixture.releaseTranscription=undefined;void 0');await click('.voice-dictation-stop');await until('typeof fixture.releaseTranscription==="function"');
      await click('.voice-dictation-button');await until('fixture.state().mode==="idle"');
      await fill('取消后新草稿');await read('fixture.holdTranscription=false;fixture.releaseTranscription();void 0');await pause(100);
      assert.equal(await read('document.querySelector(".composer-surface textarea").value'),'取消后新草稿');
    }
    const beforeKeyboard=await read('fixture.sent.length');
    await read('document.querySelector(".voice-call-trigger").focus();void 0');
    win.webContents.sendInputEvent({type:'keyDown',keyCode:'ENTER'});await pause(100);
    assert.equal(await read('document.querySelector(".voice-call-trigger").dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",repeat:true,bubbles:true,cancelable:true}))'),false,'key repeat must not submit the draft');
    await until('fixture.state().mode==="call"');win.webContents.sendInputEvent({type:'keyUp',keyCode:'ENTER'});
    assert.equal(await read('fixture.sent.length'),beforeKeyboard);
    await click('.voice-composer-end');await until('fixture.state().mode==="idle"');
    await click('.voice-dictation-button');
    await read('document.querySelector(".voice-dictation-button").dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true,cancelable:true}));void 0');
    await pause(800);assert.equal(await read('fixture.state().mode'),'idle','Escape during the cue must cancel capture');
    await read('fixture.failStart=true;void 0');await pointer(true);await until('fixture.state().error.includes("fixture connection failed")');
    assert.ok(await read('document.querySelector(".voice-call-error").textContent.includes("fixture connection failed")'));
    await click('.voice-composer-end');await until('fixture.state().mode==="idle"');
    assert.ok(await read('fixture.tracks.every(t=>t.readyState==="ended")'));
    assert.deepEqual(errors,[]);console.log('Voice Composer UI passed: stable press geometry, no failed-start highlight, device failure cleanup, notice expiry/close/outside/Escape, retained ASR retry, draft-only dictation, running Agent, call hold/stop, navigation, portal, languages, themes and narrow layout. Screenshots: '+directory);
  }finally{win.destroy();clearTimeout(deadline);}
  app.exit(0);
}).catch(error=>{console.error(error);clearTimeout(deadline);app.exit(1);});
