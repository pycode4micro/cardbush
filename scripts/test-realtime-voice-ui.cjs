// @desktop-test {"feature":[""]}
// Isolated Electron renderer + real preload, AudioWorklet and loopback WebSocket.
// No real microphone, external speech service, account or user profile is used.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');
const electron = require('electron');
if (typeof electron === 'string') {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const result = require('node:child_process').spawnSync(electron, [__filename], { env, windowsHide:true, stdio:'inherit', timeout:60000 });
  if (result.error) console.error(result.error);
  process.exit(result.status ?? 1);
}
const { app, BrowserWindow, ipcMain } = electron;
const directory = fs.mkdtempSync(path.resolve('tmp/realtime-voice-ui-'));
app.setPath('userData', path.join(directory,'profile'));
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('use-fake-device-for-media-stream');
app.commandLine.appendSwitch('use-fake-ui-for-media-stream');
const pause = ms => new Promise(resolve=>setTimeout(resolve,ms));
const deadline = setTimeout(()=>app.exit(1),55000);
app.whenReady().then(async()=>{
  const { WebSocketServer } = require('ws');
  const { RealtimeVoiceService, connectRealtimeVoice } = require('../dist-electron/realtimeVoiceService.js');
  const { defaultRealtimeVoiceSettings } = require('../dist-electron/realtimeVoiceTypes.js');
  const { defaultVoiceSettings } = require('../dist-electron/voiceTypes.js');
  const wss = new WebSocketServer({host:'127.0.0.1',port:0}); await once(wss,'listening');
  const received=[]; let peer, audioFrames=0,reconnectDelay=0,connections=0,contextItemId=0;
  wss.on('connection',(socket,request)=>{
    assert.equal(request.headers['x-api-key'],'fixture-not-a-credential'); peer=socket;connections++;
    socket.on('message',data=>{
      const event=JSON.parse(data);received.push(event);
      if(event.type==='session.create')setTimeout(()=>{if(socket.readyState===1)socket.send(JSON.stringify({type:'session.created',session:{id:'fixture'}}));},reconnectDelay);
      if(event.type==='conversation.item.create' && event.items?.[0]?.role==='user')socket.send(JSON.stringify({type:'conversation.item.added',event_id:'provider-context-ack',
        items:event.items.map(item=>({...item,id:`provider-item-${++contextItemId}`}))}));
      if(event.type==='input_audio_buffer.append'){assert.equal(Buffer.from(event.audio,'base64').length,640);audioFrames++;}
      if(event.type==='response.cancel')socket.send(JSON.stringify({type:'response.canceled'}));
      if(event.type==='session.close')socket.send(JSON.stringify({type:'session.closed'}));
    });
  });
  const service = new RealtimeVoiceService(path.join(directory,'settings.json'),{
    encrypt:key=>key,decrypt:key=>key,
    connect:(_url,headers)=>connectRealtimeVoice('',`ws://127.0.0.1:${wss.address().port}`,headers),
  });
  service.save({...defaultRealtimeVoiceSettings,apiKey:'fixture-not-a-credential'});
  let preferences={...defaultVoiceSettings};
  const diagnostics=[],heldAudio=[];let holdAudio=false;
  ipcMain.handle('debug:append-log',(_,scope,payload)=>{diagnostics.push({scope,payload});return 'fixture-log';});
  ipcMain.handle('voice:call-active',()=>{});
  ipcMain.handle('voice:settings',()=>preferences);
  ipcMain.handle('voice:save-settings',(_,settings)=>(preferences=settings));
  ipcMain.handle('voice:realtime-settings',()=>service.settings());
  ipcMain.handle('voice:realtime-save',(_,settings)=>service.save(settings));
  ipcMain.handle('voice:realtime-save-voices',(_,settings)=>service.saveVoices(settings));
  ipcMain.handle('voice:realtime-start',(event,input)=>service.start(event.sender.id,input,value=>event.sender.send('voice:realtime-event',value)));
  ipcMain.handle('voice:realtime-sync-text',(event,id,sessionId,snapshot)=>service.syncText(event.sender.id,id,sessionId,snapshot));
  ipcMain.handle('assistant:read-capsule-call',()=>null);
  ipcMain.handle('voice:realtime-audio',async(event,id,pcm)=>{
    if(holdAudio)await new Promise(resolve=>heldAudio.push(resolve));
    return service.audio(event.sender.id,id,pcm);
  });
  ipcMain.handle('voice:realtime-control',(event,id,action)=>service.control(event.sender.id,id,action));
  ipcMain.handle('voice:realtime-results',(event,id,results)=>service.results(event.sender.id,id,results));
  ipcMain.handle('voice:realtime-notify',(event,id,result)=>service.notify(event.sender.id,id,result));
  ipcMain.handle('voice:realtime-compacted',(event,id,jobId,result)=>service.compacted(event.sender.id,id,jobId,result));
  ipcMain.handle('voice:realtime-playback',(event,id,speaking)=>service.playback(event.sender.id,id,speaking));
  ipcMain.handle('voice:realtime-voice',(event,id,voice)=>service.setVoice(event.sender.id,id,voice));
  ipcMain.handle('voice:realtime-close',(event,id)=>service.close(event.sender.id,id));
  const file=name=>JSON.stringify(path.resolve(name).replaceAll('\\','/'));
  const { build } = await import('vite');
  const { default:react } = await import('@vitejs/plugin-react');
  const built=await build({configFile:false,logLevel:'error',define:{'process.env.NODE_ENV':'"production"'},plugins:[react(),{
    name:'realtime-voice-fixture',resolveId:id=>id.endsWith('__realtime_voice_fixture__.tsx')?'\0realtime-voice-fixture.tsx':undefined,
    load:id=>id==='\0realtime-voice-fixture.tsx'?`
      import React,{useState} from 'react';import {createRoot} from 'react-dom/client';
      import {VoiceStageFixture} from ${file('scripts/fixtures/VoiceStageFixture.tsx')};
      import {VoiceConversation,ApplicationVoiceHost,applicationVoiceSession} from ${file('src/features/voice/VoiceConversation.tsx')};
      import {useVoiceComposer,VoiceComposerPanel} from ${file('src/features/voice/VoiceComposer.tsx')};
      import {VoiceCallButton} from ${file('src/features/voice/VoiceCallButton.tsx')};
      import ${file('src/styles/theme.css')};import ${file('src/styles/app.css')};
      window.fixture={sent:[],tracks:[],tasks:[],recorded:[],previews:[],summaries:0};
      fixture.voice=applicationVoiceSession;
      fixture.state=()=>applicationVoiceSession().snapshot();
      fixture.muteOutput=value=>applicationVoiceSession().setOutputMuted(value);
      fixture.outputLevel=()=>applicationVoiceSession().realtime.audio.outputGain.gain.value;
      const getMedia=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getUserMedia=async c=>{const s=await getMedia(c);fixture.tracks.push(...s.getTracks());return s;};
      function OwnerPanel({language}){const {session,visible}=useVoiceComposer();return visible && <VoiceComposerPanel session={session} language={language}/>;}
      function Fixture(){const [messages,setMessages]=useState([]),[sessionId,setSession]=useState(''),[sending,setSending]=useState(false),[visible,setVisible]=useState(true),[language,setLanguage]=useState('zh');fixture.hide=()=>setVisible(false);fixture.language=setLanguage;
        fixture.messages=setMessages;fixture.switch=()=>setSession('other');
        fixture.complete=()=>{for(const task of fixture.tasks){task.status='completed';task.finalResponse='测试任务完成';}};
        return <div className="app theme-dark"><ApplicationVoiceHost><VoiceStageFixture language={language}/>{visible && <VoiceConversation target={{environment:'local',sessionId,messages,sending,activeTurnId:sending?'own':null,
          agent:{prepareConversation:async()=>{setSession("created");return "created";},list:async()=>fixture.tasks,preview:async entry=>fixture.previews.push(entry),record:async entry=>fixture.recorded.push(entry),summarize:async()=>{fixture.summaries++;throw Error('Automatic speech summaries are disabled');},execute:async(id,name,args)=>{fixture.sent.push(args.prompt);const task={taskId:id,childSessionId:'child-'+id,parentTurnId:'voice_turn_'+id,status:'running',finalResponse:'',errorMessage:''};fixture.tasks.push(task);setTimeout(()=>setSession('created'),30);return task;}},
          send:async text=>{fixture.sent.push(text);setSending(true);setMessages([{id:'u',role:'user',turnId:'own',content:text}]);setTimeout(()=>setSession('created'),30);return true;}}}>
          <OwnerPanel language={language}/><VoiceCallButton callEnabled className="send-button" aria-label="长按语音通话">Call</VoiceCallButton>
        </VoiceConversation>}</ApplicationVoiceHost></div>;}
      createRoot(document.getElementById('root')).render(<Fixture/>);
    `:undefined,
  }],build:{write:false,minify:false,lib:{entry:path.resolve('src/__realtime_voice_fixture__.tsx'),name:'RealtimeVoiceFixture',formats:['iife']}}});
  const output=Array.isArray(built)?built[0].output:built.output;
  fs.mkdirSync(path.join(directory,'voice'));
  fs.copyFileSync('public/voice/realtime-capture-worklet.js',path.join(directory,'voice/realtime-capture-worklet.js'));
  fs.writeFileSync(path.join(directory,'index.html'),`<html><meta charset="utf-8"><style>${output.filter(v=>v.type==='asset'&&v.fileName.endsWith('.css')).map(v=>v.source).join('\n')}</style><div id="root"></div><script>${output.find(v=>v.type==='chunk').code.replaceAll('</script','<\\/script')}</script></html>`);
  const win=new BrowserWindow({show:false,width:900,height:760,webPreferences:{preload:path.resolve('dist-electron/preload.js'),contextIsolation:true,sandbox:true,offscreen:true,backgroundThrottling:false}});
  win.webContents.setAudioMuted(true);
  win.webContents.session.setPermissionCheckHandler((_wc,permission)=>permission==='media');
  win.webContents.session.setPermissionRequestHandler((_wc,permission,callback)=>callback(permission==='media'));
  win.webContents.session.webRequest.onBeforeRequest((details,callback)=>callback({cancel:/^https?:/.test(details.url)}));
  const errors=[];win.webContents.on('console-message',event=>{if(event.level==='error')errors.push(event.message);});
  const read=code=>win.webContents.executeJavaScript(code).catch(error=>{throw Error(error.message+'\nScript: '+code+'\n'+errors.join('\n'));});
  const until=async condition=>{const end=Date.now()+7000;while(!await condition()){if(Date.now()>end)throw Error('Timed out\n'+await read('document.body.innerText')+'\n'+errors.join('\n'));await pause(25);}};
  const dom=code=>until(()=>read(code));
  const click=label=>read(`Array.from(document.querySelectorAll('button')).find(b=>b.getAttribute('aria-label')===${JSON.stringify(label)}||b.textContent===${JSON.stringify(label)}).click();void 0`);
  const event=value=>peer.send(JSON.stringify(value));
  const holdCall=async()=>{const point=await read('(()=>{const r=document.querySelector(".voice-call-trigger").getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)};})()');win.webContents.sendInputEvent({type:'mouseDown',button:'left',clickCount:1,...point});await pause(650);win.webContents.sendInputEvent({type:'mouseUp',button:'left',clickCount:1,...point});};
  const tools=id=>event({type:'response.function_call_arguments.done',items:[{call_id:id,name:'subagent',arguments:'{"prompt":"测试任务"}'}]});
  try{
    await win.loadFile(path.join(directory,'index.html'));await dom('document.querySelector("button[aria-label=长按语音通话]")');
    await holdCall();await dom('document.querySelector(".voice-call-status")?.textContent==="正在聆听"');
    await until(()=>audioFrames>=5);
    await read('fixture.messages([{id:"typed",role:"user",content:"Keep the green cover"}]);void 0');
    await until(()=>received.some(e=>e.type==='session.update' && JSON.stringify(e.session).includes('Keep the green cover')));
    await read('fixture.messages([{id:"typed",role:"user",content:"Keep the green cover"},{id:"confirmed",role:"assistant",content:"The green cover is saved",status:"completed",metadata:{cardbush_terminal_snapshot:true}}]);void 0');
    await until(()=>received.some(e=>e.type==='conversation.item.create' && JSON.stringify(e).includes('The green cover is saved')));
    assert.equal(received.filter(e=>e.type==='conversation.item.create' && JSON.stringify(e).includes('The green cover is saved')).length,1);

    assert.deepEqual(received[0].session.tools.map(tool=>tool.name).sort(), ['hang_up','recall_conversation','subagent','tasks']);
    await click('通话音色');await dom('document.querySelector(".settings-dropdown-popover:popover-open")');
    await read('document.querySelector("[role=option][value=zh_male_m191_uranus_bigtts]").click();void 0');
    await dom('fixture.state().realtimeSettings.voiceId==="zh_male_m191_uranus_bigtts"');
    assert.equal(service.settings().voiceId,'zh_male_m191_uranus_bigtts');
    assert.equal(received.findLast(e=>e.type==='session.update').session.audio.output.voice,'zh_male_m191_uranus_bigtts');
    await click('通话音色');await dom('document.querySelector(".settings-dropdown-popover:popover-open")');
    await read('[...document.querySelectorAll("[role=option]")].find(b=>b.textContent.includes("添加音色")).click();void 0');
    await dom('document.querySelector(".realtime-voice-dialog").open');
    await read(`document.querySelector('.realtime-voice-dialog input').dispatchEvent(new Event('cancel',{bubbles:true,cancelable:true}));void 0`);
    assert.equal(await read('document.querySelector(".realtime-voice-dialog").open'),true,'child cancellation keeps the voice dialog open');
    win.webContents.sendInputEvent({type:'keyDown',keyCode:'Escape'});win.webContents.sendInputEvent({type:'keyUp',keyCode:'Escape'});
    await dom('!document.querySelector(".realtime-voice-dialog").open');
    await click('通话音色');await dom('document.querySelector(".settings-dropdown-popover:popover-open")');
    await read('[...document.querySelectorAll("[role=option]")].find(b=>b.textContent.includes("添加音色")).click();void 0');
    await dom('document.querySelector(".realtime-voice-dialog").open');
    await read(`(()=>{const fields=document.querySelectorAll('.realtime-voice-dialog input');for(const [i,value] of ['自定义音色','fixture-custom'].entries()){Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(fields[i],value);fields[i].dispatchEvent(new Event('input',{bubbles:true}));}})()`);
    await click('添加并使用');await dom('fixture.state().realtimeSettings.voiceId==="fixture-custom"');
    assert.equal(service.settings().customVoices[0].name,'自定义音色');
    assert.equal(connections,1,'voice changes keep the same connection');
    assert.equal(received.some(e=>e.type==='response.cancel'),false,'switching a voice must not interrupt speech');
    assert.ok(await read('document.querySelector(".voice-call-signal").getBoundingClientRect().width>=32'),'call controls retain a visible waveform');
    await read('fixture.language("en");void 0');await dom(`document.querySelector('[role=combobox][aria-label="Call voice"]')`);
    win.setSize(360,760);await pause(300);await click('Call voice');
    await dom('document.querySelector(".settings-dropdown-popover:popover-open")');
    assert.ok(await read('(()=>{const r=document.querySelector(".settings-dropdown-popover:popover-open").getBoundingClientRect();return r.width>100&&r.height>100&&r.left>=0&&r.right<=innerWidth&&r.top>=0&&r.bottom<=innerHeight})()'),'voice list is visible and fits narrow windows');
    await pause(150);assert.ok(await read('document.querySelector(".settings-dropdown-popover").matches(":popover-open")'),'the live voice picker stays open while microphone levels update');
    fs.writeFileSync(path.resolve('tmp/voice-call-picker.png'),(await win.webContents.capturePage(undefined,{stayHidden:true})).toPNG());
    await read('document.querySelector(".settings-dropdown-popover:popover-open").hidePopover();fixture.language("zh");void 0');win.setSize(900,760);
    holdAudio=true;await pause(650);
    assert.equal(peer.readyState,1,'a brief IPC stall must not disconnect capture');
    assert.equal(heldAudio.length,4,'microphone IPC concurrency stays bounded');
    const beforeDrain=audioFrames;holdAudio=false;heldAudio.splice(0).forEach(resolve=>resolve());
    await until(()=>audioFrames>beforeDrain+20);
    // Unrecognized noise does not cancel playback. A confirmed speech-start does.
    const tone=Buffer.alloc(24000*2);for(let i=0;i<24000;i++)tone.writeInt16LE(Math.round(Math.sin(i/24000*440*Math.PI*2)*6000),i*2);
    for(let i=0;i<30;i++)event({type:'response.output_audio.delta',response_id:'r1',delta:(i?Buffer.alloc(24000*2):tone).toString('base64')});
    await dom('fixture.state().speaking');
    await dom('fixture.state().outputLevel>0','waveform follows PCM actually being played');
    const beforeOutputMute=audioFrames;
    await read('fixture.muteOutput(true);void 0');assert.equal(await read('fixture.outputLevel()'),0);
    await until(()=>audioFrames>beforeOutputMute+5);
    assert.equal(received.filter(e=>e.type==='response.cancel').length,0,'speech mute never cancels the response');
    await read('fixture.muteOutput(false);void 0');assert.equal(await read('fixture.outputLevel()'),1);
    event({type:'conversation.item.input_audio_transcription.delta',item_id:'noise',delta:'背景'});
    event({type:'conversation.item.input_audio_transcription.failed',item_id:'noise',error:{code:'audio_unintelligible'}});
    await pause(100);assert.equal(await read('fixture.state().speaking'),true);
    assert.deepEqual(await read('fixture.sent'),[]);
    const interruptedText='这是一段应该在用户开口后停止的回答，剩下的内容不能继续播放或提前显示。';
    event({type:'response.output_text.done',response_id:'r1',text:interruptedText});
    event({type:'response.output_audio.done',response_id:'r1'});
    await dom('fixture.previews.some(e=>e.role==="assistant")');
    const heard=await read('fixture.previews.filter(e=>e.role==="assistant").at(-1).content');
    assert.ok(heard.length<interruptedText.length);
    event({type:'conversation.item.input_audio_transcription.started',item_id:'barge-in'});
    await dom('!fixture.state().speaking');await until(()=>received.some(e=>e.type==='response.cancel'));
    event({type:'response.output_audio.delta',response_id:'r1',delta:tone.toString('base64')});
    event({type:'response.output_text.done',response_id:'r1',text:interruptedText});
    await pause(100);assert.equal(await read('fixture.state().speaking'),false,'late cancelled audio stays silent');
    assert.equal(await read('fixture.recorded.filter(e=>e.role==="assistant").at(-1).status'),'interrupted');
    assert.ok(await read(`fixture.recorded.filter(e=>e.role==="assistant").at(-1).content.length<${interruptedText.length}`));
    event({type:'conversation.item.input_audio_transcription.completed',item_id:'barge-in',transcript:'等一下'});
    await read('fixture.voice().mute();void 0');await until(()=>received.some(e=>e.type==='input_audio_mute.commit'));
    await pause(100);const count=audioFrames;await pause(150);assert.equal(audioFrames,count,'mute stops capture');
    await read('fixture.voice().mute();void 0');await until(()=>received.some(e=>e.type==='input_audio_unmute.commit')&&audioFrames>count);
    tools('fc-2');await dom('fixture.sent.length===1');await pause(100);
    await dom('fixture.state().agentWorking');
    assert.equal(await read('!!document.querySelector(".voice-review")'),false);
    assert.equal(peer.readyState,1,'adopting the first created chat does not end the call');
    const whileWorking=audioFrames;await until(()=>audioFrames>whileWorking+5);
    event({type:'response.output_audio.delta',response_id:'while-working',delta:Buffer.alloc(24000*2*2).toString('base64')});
    event({type:'response.output_text.done',response_id:'while-working',text:'任务还在执行，我们可以继续聊。'});
    event({type:'response.output_audio.done',response_id:'while-working'});
    await dom('fixture.state().speaking');
    await dom('fixture.previews.some(e=>e.id.includes("while-working"))');
    assert.equal(await read('fixture.recorded.some(e=>e.id.includes("while-working"))'),false,'text completion is not playback completion');
    assert.ok((await read('fixture.state().spokenText')).length<'任务还在执行，我们可以继续聊。'.length);
    await dom('fixture.state().spokenText.includes("我们可以继续聊")');
    tools('fc-busy');await until(()=>received.some(e=>e.items?.[0]?.call_id==='fc-busy'));
    assert.equal(JSON.parse(received.find(e=>e.items?.[0]?.call_id==='fc-busy').items[0].content[0].text).status,'running');
    assert.equal(await read('fixture.sent.length'),2);
    event({type:'response.function_call_arguments.done',items:[{call_id:'fc-2',name:'subagent',arguments:'{"prompt":"测试任务"}'}]});
    event({type:'response.done'});
    await read('fixture.complete();void 0');await until(()=>received.some(e=>e.items?.[0]?.role==='user' && e.items[0].content?.[0]?.text.includes('测试任务完成')));
    await until(()=>received.filter(e=>e.items?.[0]?.role==='user'&&e.items[0].content?.[0]?.text.includes('测试任务完成')).length===2);
    assert.equal(await read('fixture.summaries'),0,'task results do not invoke a separate summarization model');
    assert.equal(received.filter(e=>e.type==='speech_text_buffer.commit').length,0,'no automatic announcement interrupts the conversation');
    assert.ok(received.some(e=>e.type==='session.update'&&e.session.instructions.includes('Available background task records')),'the voice model sees availability in its next natural response');
    assert.equal(JSON.parse(received.find(e=>e.items?.[0]?.call_id==='fc-2').items[0].content[0].text).status,'running');
    assert.equal(await read('fixture.sent.length'),2,'replayed tool calls execute once');
    const beforeRecovery=received.length,oldPeer=peer;reconnectDelay=6000;oldPeer.terminate();
    await dom('fixture.state().reconnecting');
    await dom('document.querySelector(".voice-composer-call").dataset.connecting==="true"');
    assert.ok(await read('fixture.tracks.some(t=>t.readyState==="live")'),'recovery retains the call and microphone resource');
    await dom('document.querySelector(".voice-call-status")?.textContent.includes("正在聆听")');
    assert.equal(connections,2);assert.equal(await read('fixture.sent.length'),2,'reconnect does not execute tasks again');
    assert.ok(received.slice(beforeRecovery).some(e=>e.type==='conversation.item.create'&&JSON.stringify(e).includes('测试任务完成')),'recovery restores the completed task context');
    const restoredAudio=audioFrames;await until(()=>audioFrames>restoredAudio+5);
    await read('fixture.switch();void 0');await pause(100);
    assert.equal(peer.readyState,1,'switching chats preserves the original call');
    await read('fixture.hide();void 0');await pause(100);
    assert.equal(peer.readyState,1,'unmounting chat keeps the app-level call');
    const beforeMinimize=audioFrames;win.minimize();await until(()=>audioFrames>beforeMinimize+5);
    assert.ok(await read('fixture.tracks.some(t=>t.readyState==="live")'));
    // A previous reply has drained before hang_up arrives. The farewell comes
    // later, with a real playback gap and a deliberately stale terminal event.
    event({type:'response.output_audio.delta',response_id:'previous',delta:tone.subarray(0,12000).toString('base64')});
    event({type:'response.output_audio.done',response_id:'previous'});
    await dom('fixture.state().speaking');await dom('!fixture.state().speaking');
    event({type:'response.function_call_arguments.done',response_id:'farewell',items:[{call_id:'hang-up-test',name:'hang_up',arguments:'{}'}]});
    await until(()=>received.some(e=>e.items?.[0]?.call_id==='hang-up-test'));
    await pause(150);assert.equal(peer.readyState,1,'old playback completion must not close the call');
    event({type:'response.output_audio.started',response_id:'farewell'});
    event({type:'response.output_audio.delta',response_id:'farewell',delta:tone.toString('base64')});
    event({type:'response.output_text.delta',response_id:'farewell',delta:'再见，'});
    event({type:'response.output_audio.done',response_id:'previous'});
    await dom('fixture.state().speaking');await dom('!fixture.state().speaking');
    await pause(400);assert.equal(peer.readyState,1,'a gap in actual playback is not the end of a reply');
    const farewellPlayback=Date.now();
    event({type:'response.output_audio.delta',response_id:'farewell',delta:tone.toString('base64')});
    event({type:'response.output_audio.done',response_id:'farewell'});
    event({type:'response.output_text.done',response_id:'farewell',text:'再见，我们下次再聊。'});
    await dom('fixture.state().speaking');
    await dom('!document.querySelector(".voice-composer-call")');
    assert.ok(Date.now()-farewellPlayback>=1000,'close waits for the real Web Audio queue to drain');
    assert.equal(await read('fixture.recorded.filter(e=>e.content==="再见，我们下次再聊。").length'),1,'the farewell remains in the conversation');
    await until(()=>peer.readyState!==1);assert.ok(await read('fixture.tracks.every(t=>t.readyState==="ended")'));
    assert.deepEqual(errors,[]);
    assert.ok(diagnostics.some(item=>item.payload.event==='connected'));
    assert.equal(diagnostics.some(item=>item.payload.event==='failed'),false);
    for(const {scope,payload} of diagnostics){assert.equal(scope,'realtime-voice');assert.ok(Object.keys(payload).every(key=>['event','callId','sessionId','reason','pendingFrames','queuedFrames'].includes(key)));}
    console.log('Realtime voice UI passed: real worklet/preload/WebSocket PCM, playback-paced captions, speech-start interruption, stale audio rejection, no automatic task narration, delegation, independent mute, recovery, navigation/minimize continuity and farewell playback before hangup.');
  }finally{service.closeAll();win.destroy();for(const client of wss.clients)client.terminate();wss.close();clearTimeout(deadline);}
  app.exit(0);
}).catch(error=>{console.error(error);clearTimeout(deadline);app.exit(1);});
