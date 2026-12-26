import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import ts from 'typescript';
import { RealtimeVoiceService } from '../dist-electron/realtimeVoiceService.js';
import { defaultRealtimeVoiceSettings as defaults } from '../dist-electron/realtimeVoiceTypes.js';
import { volcengineRealtimeVoice as provider } from '../dist-electron/volcengineRealtimeVoice.js';
import { realtimeVoiceNotification } from '../dist-electron/realtimeVoiceNotification.js';
import { RealtimeVoiceHistory } from '../dist-electron/realtimeVoiceHistory.js';
import { CARDBUSH_REALTIME_PROTOCOL } from '../dist-electron/cardbushRealtimeVoice.js';
import * as protocol from '@cardbush/bush-protocol';
import * as i18n from '@cardbush/platform/i18n';
import * as conversation from '@cardbush/bush-runtime/realtime-conversation';
import { voiceRecallInstructions, voiceRecallPage } from '../dist-electron/realtimeVoiceRecall.js';
import { realtimeVoiceOptions, realtimeVoiceId } from '../dist-electron/realtimeVoiceOptions.js';

const pause=()=>new Promise(resolve=>setImmediate(resolve));
test('voice lists preserve legacy IDs and isolate custom choices and credentials by provider',()=>{
  const f=fixture();
  f.service.save({...defaults,femaleVoice:'legacy-custom-female',maleVoice:'legacy-custom-male'});
  assert.ok(realtimeVoiceOptions(f.service.settings()).some(v=>v.id==='legacy-custom-male'));
  const saved=f.service.saveVoices({provider:'volcengine',voiceId:'custom-voice',customVoices:[{id:'custom-voice',name:'My voice'}]});
  assert.equal(saved.voiceId,'custom-voice');assert.equal(saved.hasApiKey,true);
  assert.deepEqual(saved.customVoices,[{id:'custom-voice',name:'My voice'}]);
  f.service.save({...defaults,provider:'qwen',model:'qwen3.8-omni-flash-realtime',endpoint:'wss://fixture.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime',femaleVoice:'Tina',maleVoice:'Raymond',apiKey:'qwen-fixture'});
  assert.equal(f.service.settings().voiceId,undefined);
  assert.ok(!realtimeVoiceOptions(f.service.settings()).some(v=>v.id==='custom-voice'));
  f.service.saveVoices({provider:'volcengine',voiceId:'zh_male_m191_uranus_bigtts'});
  assert.equal(f.service.settings().provider,'qwen','a live call cannot switch the provider selected in settings');
  assert.equal(f.service.settings().hasApiKey,true);
  assert.equal(f.service.settings().profiles.volcengine.voiceId,'zh_male_m191_uranus_bigtts');
  assert.equal(f.service.settings().profiles.volcengine.hasApiKey,true);
  assert.throws(()=>f.service.saveVoices({provider:'qwen',voiceId:'bad\nvoice'}));
  assert.throws(()=>f.service.saveVoices({provider:'qwen',voiceId:'custom',customVoices:[{id:'custom',name:'a'},{id:'custom',name:'b'}]}));
  assert.equal(realtimeVoiceId({femaleVoice:'legacy-female',maleVoice:'legacy-male',voiceId:'male'},'male'),'male','explicit IDs do not inherit obsolete gender aliases');
  assert.equal(f.service.saveVoices({provider:'qwen',voiceId:'x'.repeat(120),customVoices:[{id:'x'.repeat(120),name:''}]}).voiceId.length,120,'a display name is optional even for long cloned IDs');
});
const compile=file=>{const exports={};const source=ts.transpileModule(fs.readFileSync(file,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
  new Function('exports','require',source)(exports,spec=>spec==='../../i18n'?i18n:spec==='@cardbush/bush-protocol'?protocol:spec==='@cardbush/bush-runtime/realtime-conversation'?conversation:compile(path.resolve(path.dirname(file),spec+'.ts')));return exports;};
const { RealtimeAgentBridge, realtimeConversationSnapshot }=compile('src/features/voice/realtimeAgentBridge.ts');
const { RealtimeVoiceCall }=compile('src/features/voice/realtimeVoiceCall.ts');
const { RealtimeVoiceAudio }=compile('src/features/voice/realtimeVoiceAudio.ts');
const { RealtimeVoiceCaptions }=compile('src/features/voice/realtimeVoiceCaptions.ts');
function playbackFixture() {
  let active,progress;const tracks=new Map();
  return {make:(_frame,playing,_level,_error,_output,played)=>{active=playing;progress=played;return {prepare:async()=>{},mute(){},
    append(_pcm,_rate,id){const track=tracks.get(id)??{id,played:0,received:0,pending:true};track.received++;track.pending=true;tracks.set(id,track);active(true);progress({...track});},
    stop(){active(false);tracks.clear();},close(){active(false);},release(id){tracks.delete(id);}};},
    advance(id,played,pending=true){const track=tracks.get(id);assert.ok(track,`No audio for ${id}`);Object.assign(track,{played,pending});progress({...track});},
    drain(){for(const track of [...tracks.values()]){Object.assign(track,{played:track.received,pending:false});progress({...track});}active(false);}};
}
class Socket {
  readyState=0;bufferedAmount=0;listeners=new Map();sent=[];
  addEventListener(type,fn){const list=this.listeners.get(type)??[];list.push(fn);this.listeners.set(type,list);}
  fire(type,value={}){for(const fn of this.listeners.get(type)??[])fn(value);}
  send(data){this.sent.push(JSON.parse(data));}
  close(){this.readyState=3;this.fire('close');}
  open(){this.readyState=1;this.fire('open');}
  event(event){this.fire('message',{data:JSON.stringify(event)});}
}
function fixture(connect, environment){
  fs.mkdirSync(path.resolve('tmp'), { recursive: true });
  const file=path.join(fs.mkdtempSync(path.resolve('tmp/realtime-voice-test-')),'settings.json'),socket=new Socket(),events=[];
  let disposed=0,headers;
  const service=new RealtimeVoiceService(file,{environment,encrypt:key=>'encrypted:'+Buffer.from(key).toString('base64'),decrypt:key=>Buffer.from(key.slice(10),'base64').toString(),
    connect:connect??(async(url,h)=>{assert.equal(url,provider.endpoint);headers=h;return{socket,dispose:()=>disposed++};})});
  service.save({...defaults,apiKey:'fixture-not-a-real-credential'});
  const start=async()=>{const pending=service.start(1,{id:'call-1',voice:'female',context:[]},e=>events.push(e));await pause();socket.open();socket.event({type:'session.created',session:{id:'vendor-session'}});await pending;};
  return{file,service,socket,events,start,get disposed(){return disposed;},get headers(){return headers;}};
}
test('realtime settings are independent, encrypted, redacted and explicit; no credentialless network',async()=>{
  const f=fixture();assert.equal(f.service.settings().mode,'realtime');assert.equal(f.service.settings().hasApiKey,true);
  assert.ok(!fs.readFileSync(f.file,'utf8').includes('fixture-not-a-real-credential'));
  assert.equal(Object.hasOwn(f.service.settings(),'secret'),false);
  f.service.save({...f.service.settings(),mode:'chained'});assert.equal(f.service.settings().hasApiKey,true);
  await assert.rejects(f.service.start(1,{id:'test',voice:'female',context:[]},()=>{}),{key: 'voiceNative.realtimeModeRequired'});
  f.service.save({...f.service.settings(),mode:'realtime',apiKey:''});assert.equal(f.service.settings().hasApiKey,false);
  await assert.rejects(f.service.start(1,{id:'test',voice:'female',context:[]},()=>{}),{key:'voiceNative.realtimeKeyRequired'});
  assert.throws(()=>f.service.save({...defaults,provider:'arbitrary'}));
});
test('Seeduplex handshake, PCM formats, delegation tools, mute controls and graceful close follow the protocol',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const f=fixture();await f.start();
  t.mock.timers.tick(1000);
  assert.ok(!f.socket.sent.some(frame=>['response.create','speech_text_buffer.commit'].includes(frame.type)));
  assert.equal(f.headers['X-Api-Key'],'fixture-not-a-real-credential');
  const event=f.socket.sent[0];assert.equal(event.type,'session.create');assert.equal(event.session.model,'1.2.6.1');
  assert.deepEqual(event.session.tools.map(t=>t.name),['subagent','tasks','hang_up','recall_conversation']);assert.equal(event.session.audio.input.format.rate,16000);
  assert.equal(event.session.audio.output.format.type,'pcm_s16le');assert.equal(event.session.audio.output.speed,0);
  const pcm=new Uint8Array(640).fill(37);
  f.service.audio(1,'call-1',pcm.buffer);assert.equal(f.socket.sent.at(-1).type,'input_audio_buffer.append');
  assert.deepEqual(Buffer.from(f.socket.sent.at(-1).audio,'base64'),Buffer.from(pcm),'audio forwards immediately without speaker filtering or extra buffering');
  assert.throws(()=>f.service.audio(2,'call-1',new ArrayBuffer(640)));assert.throws(()=>f.service.audio(1,'call-1',new ArrayBuffer(1280)));
  for(const action of ['mute','unmute','commit','interrupt'])f.service.control(1,'call-1',action);
  assert.deepEqual(f.socket.sent.slice(-4).map(e=>e.type),['input_audio_mute.commit','input_audio_unmute.commit','input_audio_buffer.commit','response.cancel']);
  f.service.close(2,'call-1');assert.equal(f.socket.readyState,1);
  f.service.close(1,'call-1');assert.equal(f.socket.sent.at(-1).type,'session.close');assert.equal(f.disposed,0);
  f.socket.event({type:'session.closed'});assert.equal(f.disposed,1);
});

test('provider profiles isolate keys, migrate legacy settings and remove credentials when an endpoint changes',()=>{
  const f=fixture();
  const legacy={...defaults,secret:'encrypted:'+Buffer.from('legacy-fixture').toString('base64')};
  fs.writeFileSync(f.file,JSON.stringify(legacy));
  assert.equal(f.service.settings().hasApiKey,true);
  const bridge={...defaults,provider:'cardbush',model:'voice/demo',endpoint:'ws://127.0.0.1:8765/realtime',femaleVoice:'female',maleVoice:'male'};
  assert.equal(f.service.save(bridge).hasApiKey,false,'never copy the existing vendor credential');
  f.service.save({...bridge,apiKey:'bridge-fixture'});
  assert.ok(!JSON.stringify(f.service.settings()).includes('secret'));
  assert.ok(!JSON.stringify(f.service.settings()).includes('bridge-fixture'));
  assert.equal(f.service.save(defaults).hasApiKey,true,'the legacy vendor profile survives switching');
  assert.equal(f.service.save(bridge).hasApiKey,true,'restore the selected provider profile');
  assert.equal(f.service.save({...bridge,endpoint:'wss://new.example/realtime'}).hasApiKey,false);
  for(const endpoint of ['http://example.com','ws://example.com','wss://user:secret@example.com','wss://example.com?key=secret']) {
    assert.throws(()=>f.service.save({...bridge,endpoint}));
  }
});

test('CardBush compatible provider negotiates the version and preserves live model/voice settings when saved provider changes',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const socket=new Socket();let connected;
  const f=fixture(async(url,headers)=>{connected={url,headers};return{socket,dispose(){}};});
  f.service.save({...defaults,provider:'cardbush',model:'voice/demo',endpoint:'ws://127.0.0.1:8765/realtime',femaleVoice:'calm-female',maleVoice:'calm-male'});
  const pending=f.service.start(1,{id:'bridge-call',sessionId:'personal-assistant',assistant:{name:'Nova',persona:'自然交流'},voice:'female',context:[]},e=>f.events.push(e));
  await pause();socket.open();
  const create=socket.sent[0];assert.equal(create.protocol,CARDBUSH_REALTIME_PROTOCOL);assert.equal(create.session.model,'voice/demo');
  assert.ok(create.session.instructions.includes('Nova'));assert.ok(create.session.tools.some(t=>t.name==='page_write'));
  assert.match(create.session.instructions,/Answer focused questions in the conversation/);
  assert.match(create.session.instructions,/use it to leave a file link or written material in the conversation as requested/);
  assert.doesNotMatch(create.session.instructions,/report generation and verification|verified file link/);
  assert.match(create.session.instructions,/pass the requested format and scope to the executing child/);
  assert.match(create.session.instructions,/With task_id and prompt, a running child receives guidance.*finished child resumes/);
  assert.match(create.session.instructions,/Without task_id, subagent starts a new task/);
  assert.doesNotMatch(create.session.instructions,/prefer the existing subagent|Omit task_id only for new work/i);
  assert.deepEqual(connected,{url:'ws://127.0.0.1:8765/realtime',headers:{}});
  socket.event({type:'session.created',protocol:CARDBUSH_REALTIME_PROTOCOL});await pending;
  t.mock.timers.tick(1000);
  assert.ok(!socket.sent.some(frame=>['response.create','speech_text_buffer.commit'].includes(frame.type)));
  f.service.save({...defaults,model:'another-model'});
  f.service.setVoice(1,'bridge-call','male');
  assert.equal(socket.sent.at(-1).session.model,'voice/demo');assert.equal(socket.sent.at(-1).session.audio.output.voice,'calm-male');
  assert.ok(socket.sent.at(-1).session.instructions.includes('Nova'),'voice changes retain assistant persona');
  f.service.audio(1,'bridge-call',new ArrayBuffer(640));assert.equal(socket.sent.at(-1).type,'input_audio_buffer.append');
  socket.event({type:'response.output_audio.delta',delta:Buffer.alloc(960).toString('base64')});assert.ok(f.events.some(e=>e.type==='audio'));
  socket.event({type:'response.function_call_arguments.done',items:[{type:'function_call',call_id:'child',name:'subagent',arguments:'{"prompt":"inspect"}'}]});
  assert.ok(f.events.some(e=>e.type==='tools'));
  f.service.results(1,'bridge-call',[{id:'child',output:'{"status":"running"}'}]);assert.equal(socket.sent.at(-1).items[0].call_id,'child');
  f.service.close(1);socket.event({type:'session.closed'});
});

test('opted-in bridge opens once after history restoration and can decline the opening without ending the call',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const socket=new Socket();
  const f=fixture(async()=>({socket,dispose(){}}));
  f.service.save({...defaults,provider:'cardbush',model:'voice/demo',endpoint:'ws://127.0.0.1:8765/realtime',instructions:'Speak in Italian.'});
  const pending=f.service.start(1,{id:'opening',voice:'female',sessionId:'personal-assistant',assistant:{name:'Nova',persona:'Calm'},
    context:[{role:'user',text:'Previous question'},{role:'assistant',text:'Previous answer'}]},event=>f.events.push(event));
  await pause();socket.open();
  const ready={type:'session.created',protocol:CARDBUSH_REALTIME_PROTOCOL,capabilities:['response.create']};
  socket.event(ready);
  t.mock.timers.tick(1000);
  assert.equal(socket.sent.some(frame=>frame.type==='response.create'),false);
  const history=socket.sent.at(-1);assert.equal(history.type,'conversation.item.create');
  socket.event({type:'conversation.item.added',event_id:history.event_id,items:history.items});
  await pending;
  socket.event(ready);
  t.mock.timers.tick(1000);
  const openings=socket.sent.filter(frame=>frame.type==='response.create');
  assert.equal(openings.length,1);
  assert.match(openings[0].response.instructions,/Nova/);
  assert.match(openings[0].response.instructions,/Speak in Italian/);
  assert.equal(socket.sent.filter(frame=>frame.type==='conversation.item.create').length,1,'only restored history');
  socket.event({type:'error',event_id:openings[0].event_id,status_code:400});
  f.service.audio(1,'opening',new ArrayBuffer(640));
  assert.equal(socket.sent.at(-1).type,'input_audio_buffer.append');
  assert.equal(f.events.some(event=>event.type==='error'||event.type==='closed'),false);
  f.service.close(1);socket.event({type:'session.closed'});
});

test('an incompatible bridge handshake cannot silently start a voice session',async()=>{
  const socket=new Socket(),f=fixture(async()=>({socket,dispose(){}}));
  f.service.save({...defaults,provider:'cardbush',model:'fixture',endpoint:'ws://localhost:8765'});
  const pending=f.service.start(1,{id:'wrong-protocol',voice:'female',context:[]},e=>f.events.push(e));void pending.catch(()=>{});
  await pause();socket.open();socket.event({type:'session.created',protocol:'different.v9'});
  await assert.rejects(pending);assert.ok(f.events.some(e=>e.type==='error'));
});

test('task notifications preserve factual results without generated speech or trusting supplied announcements',()=>{
  const task={taskId:'inventory',status:'completed',result:'桌面应用表格：C:\\Apps\\editor.exe https://example.com',language:'zh'};
  const fallback=realtimeVoiceNotification(JSON.stringify(task));
  assert.equal(Object.hasOwn(fallback,'speech'),false);assert.equal(fallback.status,'completed');
  const summarized=realtimeVoiceNotification(JSON.stringify({...task,speech:'桌面共有十五个应用，主要是开发工具、浏览器和办公软件。'}));
  assert.deepEqual(summarized,fallback);assert.ok(summarized.context[0].text.includes('editor.exe'),'full facts remain contextual data');
  assert.match(summarized.context[1].text,/Ask whether to revisit/);
  assert.equal(realtimeVoiceNotification(JSON.stringify({...task,status:'failed'})).status,'failed');
});

test('tool batches deduplicate dispatch and require complete paired results from the owning call',async()=>{
  const f=fixture();await f.start();const event={type:'response.function_call_arguments.done',items:[1,2].map(i=>({type:'function_call',call_id:'fc'+i,name:'subagent',arguments:'{"prompt":"example"}'}))};
  f.socket.event(event);f.socket.event(event);assert.equal(f.events.filter(e=>e.type==='tools').length,1);
  assert.throws(()=>f.service.results(1,'call-1',[{id:'fc1',output:'done'}]));assert.throws(()=>f.service.results(2,'call-1',[{id:'fc1',output:'done'},{id:'fc2',output:'done'}]));
  f.service.results(1,'call-1',[{id:'fc1',output:'one'},{id:'fc2',output:'two'}]);
  assert.deepEqual(f.socket.sent.at(-1).items.map(i=>[i.call_id,i.role,i.content[0].text]),[['fc1','tool','one'],['fc2','tool','two']]);
  assert.throws(()=>f.service.results(1,'call-1',[{id:'fc1',output:'one'},{id:'fc2',output:'two'}]));
  f.service.close(1);f.socket.event({type:'session.closed'});
});
test('oversized input and vendor errors stop audio without echoing vendor data',async()=>{
  for(const failure of ['error','size']){const f=fixture();await f.start();
    if(failure==='error')f.socket.event({type:'error',status_code:45000000,message:'private-provider-key'});
    if(failure==='size')f.socket.fire('message',{data:'x'.repeat(1_000_001)});
    assert.equal(f.disposed,1);assert.equal(f.events.filter(e=>e.type==='error').length,1);assert.ok(!JSON.stringify(f.events).includes('private-provider-key'));
  }
});
test('hanging up during proxy resolution disposes a late connection and never sends session.create',async()=>{
  let release;const socket=new Socket();let disposed=0;
  const f=fixture(()=>new Promise(resolve=>{release=()=>resolve({socket,dispose:()=>disposed++});}));
  const pending=f.service.start(1,{id:'call-1',voice:'female',context:[]},()=>{});
  await pause();
  f.service.close(1,'call-1');await assert.rejects(pending);assert.equal(disposed,0);
  release();await pause();assert.equal(disposed,1);assert.deepEqual(socket.sent,[]);
});
test('normalization handles official JSON text/audio/FC events and empty completion',()=>{
  assert.deepEqual(provider.parse({type:'conversation.item.input_audio_transcription.completed',item_id:'u1',transcript:'中英文 API'}),[{type:'transcript',role:'user',text:'中英文 API',final:true,itemId:'u1'}]);
  assert.equal(provider.parse({type:'response.output_text.done',response_id:'r1'})[0].final,true);
  assert.equal(provider.parse({type:'response.output_audio.delta',delta:Buffer.alloc(960).toString('base64')})[0].sampleRate,24000);
  assert.throws(()=>provider.parse({type:'response.output_audio.delta',delta:'AA=='}));
  assert.deepEqual(provider.parse({type:'conversation.item.input_audio_transcription.failed',item_id:'noise',error:{code:'audio_unintelligible'}}),[{type:'input-discarded',itemId:'noise'}]);
});

test('audio and tool response identities survive provider normalization and the owner bridge',async()=>{
  const f=fixture();await f.start();
  try {
    for(const event of [
      {type:'response.output_audio.started'},
      {type:'response.output_audio.delta',delta:Buffer.alloc(960).toString('base64')},
      {type:'response.output_audio.done'},
      {type:'response.function_call_arguments.done',items:[{call_id:'bye',name:'hang_up',arguments:'{}'}]},
    ]) {
      assert.equal(provider.parse({...event,response_id:'farewell'})[0].responseId,'farewell');
      f.socket.event({...event,response_id:'farewell'});
      assert.equal(f.events.at(-1).responseId,'1:farewell');
    }
  } finally {f.service.closeAll();}
});
test('oversized persisted history is summarized before connecting instead of silently dropping older QA',async t=>{
  const f=fixture();t.after(()=>f.service.closeAll());f.service.save({...defaults,instructions:'中'.repeat(2000)});
  const history=new RealtimeVoiceHistory(path.join(path.dirname(f.file),'voice-history'),'large-history',{
    encrypt:key=>'encrypted:'+Buffer.from(key).toString('base64'),decrypt:key=>Buffer.from(key.slice(10),'base64').toString()});
  for(let i=0;i<20;i++)history.append(`问题${i}`+'中'.repeat(1000),`回答${i}`+'中'.repeat(1000));
  const pending=f.service.start(1,{id:'call-1',sessionId:'large-history',voice:'male',context:[]},e=>f.events.push(e));
  await pause();assert.equal(f.socket.sent.length,0);
  const job=f.events.find(e=>e.type==='context-compact').job;
  f.service.compacted(1,'call-1',job.jobId,{...job,summary:'保留全部已知对话条件与任务状态。'});
  await pause();f.socket.open();f.socket.event({type:'session.created'});
  const restored=f.socket.sent.find(e=>e.type==='conversation.item.create');
  assert.ok(JSON.stringify(restored).includes('保留全部已知'));
  f.socket.event({type:'conversation.item.added',event_id:restored.event_id,items:restored.items});await pending;
  assert.ok(f.socket.sent.reduce((n,e)=>n+Buffer.byteLength(JSON.stringify(e)),0)<provider.contextPolicy.maxInputBytes);
  assert.equal(restored.items.length%2,0);assert.ok(restored.items.length<=40);
  f.service.close(1);f.socket.event({type:'session.closed'});
});
const target=(messages=[])=>({environment:'local',sessionId:'chat',messages,sending:false,send:async()=>true});
const terminal=(turnId,content,status='completed')=>({id:turnId+'-answer',role:'assistant',turnId,content,status,metadata:{cardbush_terminal_snapshot:true,cardbush_terminal_stopped:status==='stopped'}});

test('renderer recovery pauses capture, retains user mute and clears reconnect status on failure without retrying tools',async()=>{
  let callback,frames,uploaded=0,closed=0;const patches=[],mute=[];
  const api={onEvent:fn=>(callback=fn,()=>{}),start:async()=>{},audio:async()=>uploaded++,control:async()=>{},close:async()=>closed++,playback:async()=>{}};
  const call=new RealtimeVoiceCall(api,p=>patches.push(p),()=>{},pcm=>{frames=pcm;return{prepare:async()=>{},mute:value=>mute.push(value),stop(){},close(){},append(){}};});
  call.update(target());await call.start('','female');
  callback({id:call.id,type:'connection-state',state:'paused',message:'正在恢复'});
  frames(new ArrayBuffer(640));await pause();assert.equal(uploaded,0);assert.equal(closed,0);
  assert.equal(patches.at(-1).reconnecting,true);call.mute(true);
  callback({id:call.id,type:'connection-state',state:'connected',message:''});assert.equal(mute.at(-1),true);
  assert.equal(patches.at(-1).phase,'listening');call.mute(false);frames(new ArrayBuffer(640));await pause();assert.equal(uploaded,1);
  callback({id:call.id,type:'error',message:'尝试耗尽'});assert.equal(patches.at(-1).reconnecting,false);assert.equal(patches.at(-1).connectionNotice,'');assert.equal(closed,1);
});

function agentFixture() {
  const tasks=[],calls=[];
  const agent={list:async()=>tasks,execute:async(id,name,args)=>{calls.push({id,name,args});
    if(name==='read_subagent_conversation')return {taskId:args.task_id,messages:[{author:'child_agent',content:'child answer'}],nextCursor:null};
    if(name==='subagent' && args.task_id)return {status:'message_queued',taskId:args.task_id};
    const task={taskId:id,status:'running',childSessionId:'child-'+id,parentTurnId:'voice_turn_'+id,finalResponse:'',errorMessage:''};tasks.push(task);return task;
  }};
  return{agent,tasks,calls};
}
const tool=(id,name,args)=>({id,name,arguments:JSON.stringify(args)});
test('slow summaries do not block other children or duplicate their notifications',async()=>{
  const f=agentFixture(),started=[],gates=new Map();
  const bridge=new RealtimeAgentBridge(()=>{},result=>{started.push(result.taskId);return new Promise(resolve=>gates.set(result.taskId,resolve));},()=>{},60000);
  bridge.update({...target(),agent:f.agent});
  try {
    const first=tool('slow','subagent',{prompt:'first'});await bridge.run(first);bridge.acknowledge([first]);
    f.tasks[0].status='completed';f.tasks[0].finalResponse='result one';
    const firstPoll=bridge.poll();await pause();assert.deepEqual(started,['slow']);
    const next=tool('fast','subagent',{prompt:'second'});await bridge.run(next);bridge.acknowledge([next]);
    f.tasks[1].status='completed';f.tasks[1].finalResponse='result two';
    const secondPoll=bridge.poll();await pause();assert.deepEqual(started,['slow','fast']);
    await bridge.poll();assert.equal(started.length,2);
    gates.get('fast')();await secondPoll;gates.get('slow')();await firstPoll;
    await bridge.poll();assert.equal(started.length,2);
  } finally {for(const resolve of gates.values())resolve();bridge.close();}
});
test('dispatch and await return immediately while multiple children run; terminal facts are delivered once',async()=>{
  const f=agentFixture(),notifications=[];const bridge=new RealtimeAgentBridge(()=>{},async r=>notifications.push(r));
  bridge.update({...target(),sending:true,activeTurnId:'busy-parent',agent:f.agent});
  try {
    const calls=[tool('a','subagent',{prompt:'one'}),tool('b','subagent',{prompt:'two'})];
    const results=await Promise.all(calls.map(c=>bridge.run(c)));assert.deepEqual(results.map(r=>JSON.parse(r).status),['running','running']);
    assert.equal(f.tasks.length,2);assert.equal(f.calls.length,2);
    assert.deepEqual(await bridge.run(calls[0]),results[0]);assert.equal(f.tasks.length,2);
    const watching=JSON.parse(await bridge.run(tool('wait','tasks',{action:'inspect',task_ids:['a','b']})));assert.equal(watching.status,'watching');
    f.tasks[0].status='completed';f.tasks[0].finalResponse='real first result';
    await bridge.poll();assert.equal(notifications.length,0,'never notify before dispatch receipt is delivered');
    bridge.acknowledge(calls);await bridge.poll();await bridge.poll();assert.equal(notifications.length,1);assert.equal(notifications[0].result,'real first result');
    f.tasks[1].status='failed';f.tasks[1].errorMessage='execution failed';await bridge.poll();assert.equal(notifications[1].status,'failed');
  } finally {bridge.close();}
});
test('follow-ups and ordered conversation reads use the owned child and invalid calls never execute',async()=>{
  const f=agentFixture(),bridge=new RealtimeAgentBridge(()=>{});bridge.update({...target(),agent:f.agent});
  try{
    await bridge.run(tool('a','subagent',{prompt:'one'}));
    assert.equal(JSON.parse(await bridge.run(tool('m','subagent',{task_id:'a',prompt:'correction'}))).status,'message_queued');
    assert.equal(f.tasks.length,1,'follow-up reuses the existing task');
    assert.equal(f.calls.at(-1).name,'subagent');
    for (const delivery of ['queue', 'insert']) {
      const followup = { task_id: 'a', prompt: 'Use the updated details', delivery };
      await bridge.run(tool(delivery, 'subagent', followup));
      assert.deepEqual(f.calls.at(-1).args, followup);
    }
    assert.equal(JSON.parse(await bridge.run(tool('r','tasks',{action:'conversation',task_ids:['a']}))).messages[0].content,'child answer');
    for(const call of [tool('bad1','shell',{prompt:'no'}),tool('bad2','subagent',{prompt:'no',approved:true}),tool('bad3','tasks',{action:'inspect',task_ids:['unrelated']}),{id:'bad4',name:'subagent',arguments:'invalid'},
      tool('bad5','subagent',{task_id:'',prompt:'no'}),tool('removed-message','send_subagent_message',{task_id:'a',prompt:'no'}),
      tool('removed-wait','await_subagent',{}),tool('removed-arg','subagent',{resume_task_id:'a',prompt:'no'})])
      assert.equal(JSON.parse(await bridge.run(call)).status,'error');
    assert.equal(f.calls.length,5);
  }finally{bridge.close();}
});
test('hangup detaches completion notices without cancelling tasks; reconnect observes running children',async()=>{
  const f=agentFixture(),notifications=[];const bridge=new RealtimeAgentBridge(()=>{},async r=>notifications.push(r));bridge.update({...target(),agent:f.agent});
  await bridge.run(tool('a','subagent',{prompt:'one'}));bridge.close();
  assert.equal(f.tasks[0].status,'running');assert.equal(JSON.parse(await bridge.run(tool('closed','subagent',{prompt:'no'}))).status,'detached');
  const next=new RealtimeAgentBridge(()=>{},async r=>notifications.push(r));next.update({...target(),agent:f.agent});
  try{await next.poll();f.tasks[0].status='stopped';await next.poll();assert.equal(notifications[0].status,'stopped');}finally{next.close();}
});

test('dispatch errors retain diagnostic codes, redact credentials and do not ask for voice approval', async () => {
  const notices = [], f = agentFixture();
  const bridge = new RealtimeAgentBridge(()=>{}, async()=>{}, ()=>{}, 1500, message=>notices.push(message));
  bridge.update({...target(), agent:{...f.agent, execute:async()=>{throw Object.assign(new Error('subagent is disabled; Authorization: Bearer fixture-secret https://example.test/?token=fixture-secret'), {fact:{code:'realtime_subagent_disabled'}});}}});
  try {
    const failed = tool('failed', 'subagent', {prompt:'inspect'});
    const result = JSON.parse(await bridge.run(failed));
    assert.equal(result.code, 'realtime_subagent_disabled');
    assert.ok(!JSON.stringify(result).includes('fixture-secret'));
    assert.match(result.instruction, /not an inferred need for permission/);
    assert.equal(notices.length, 1); assert.match(notices[0], /realtime_subagent_disabled/);
    await bridge.run(failed); assert.equal(notices.length, 1, 'replayed failure is not redispatched');
    bridge.update({...target(), agent:f.agent});
    await bridge.run(tool('success','subagent',{prompt:'inspect'}));
    assert.equal(notices.at(-1), '');
  } finally { bridge.close(); }
});

test('a failed delegation is visible while the live microphone and playback continue', async () => {
  let event, frames, uploaded=0, played=0; const patches=[], results=[];
  const api={onEvent:fn=>(event=fn,()=>{}),start:async()=>{},audio:async()=>uploaded++,control:async()=>{},close:async()=>{},results:async(id,value)=>results.push(value),notify:async()=>{}};
  const audio={prepare:async()=>{},mute(){},append(){played++;},stop(){},close(){}};
  const call=new RealtimeVoiceCall(api,p=>patches.push(p),()=>{},frame=>(frames=frame,audio));
  call.update({...target(),agent:{list:async()=>[],execute:async()=>{throw Object.assign(new Error('Restart the updated Runtime'),{code:'realtime_runtime_outdated'});}}});
  try {
    await call.start('','female');
    event({id:call.id,type:'tools',calls:[tool('fail','subagent',{prompt:'inspect'})]}); await pause();
    assert.equal(JSON.parse(results[0][0].output).code, 'realtime_runtime_outdated');
    assert.ok(patches.some(p=>p.agentError?.includes('realtime_runtime_outdated')));
    assert.ok(!patches.some(p=>p.phase==='idle'));
    frames(new ArrayBuffer(640)); event({id:call.id,type:'audio',pcm:'AAA=',sampleRate:24000});
    assert.equal(uploaded,1); assert.equal(played,1);
  } finally { call.close(); }
});
test('voice context contains bounded complete visible QA only',()=>{
  const context=realtimeConversationSnapshot(target([{id:'u',role:'user',content:'问题'},terminal('t','回答'),{id:'secret',role:'assistant',content:'internal',metadata:{visibility:'internal'}},{id:'dangling',role:'user',content:'未完成'}]));
  assert.deepEqual(context.context,[{role:'user',text:'问题'},{role:'assistant',text:'回答'}]);
});
test('the connected call tracks submitted text, imports chained speech, and skips duplicate snapshots and other chats',async()=>{
  const updates=[],audio=playbackFixture();
  const api={onEvent:()=>()=>{},start:async input=>assert.equal(input.pendingText,'first question'),close:async()=>{},
    syncText:async (id,owner,snapshot)=>updates.push({owner,...snapshot})};
  const call=new RealtimeVoiceCall(api,()=>{},()=>{},audio.make);
  const first={id:'u',role:'user',content:'first question'};
  call.update(target([first]));
  try {
    await call.start('','female');
    const messages=[first,terminal('r','first answer'),{id:'next',role:'user',content:'typed while talking'}];
    call.update(target(messages)); await pause();
    call.update(target([...messages])); call.update({...target([]),sessionId:'elsewhere'}); await pause();
    assert.equal(updates.length,1); assert.equal(updates[0].owner,'chat');
    assert.equal(updates[0].pendingText,'typed while talking');
    assert.deepEqual(updates[0].context.map(e=>e.text),['first question','first answer']);
    const voiceMeta={voice_transcript:true,voice_mode:'chained'};
    call.update(target([...messages,{id:'s',role:'user',content:'chained question',metadata:voiceMeta},
      {...terminal('t','chained answer'),metadata:{...voiceMeta,cardbush_terminal_snapshot:true}}]));
    await pause(); assert.deepEqual(updates.at(-1).context.slice(-2).map(e=>e.text),['chained question','chained answer']);
  } finally {call.close();}
});
test('reconnecting does not import archived voice transcripts again or pair them with text-chat answers',()=>{
  const voice=(id,role,content)=>({id,role,content,status:'completed',metadata:{voice_transcript:true,cardbush_terminal_snapshot:role==='assistant'}});
  const context=realtimeConversationSnapshot(target([
    {id:'u',role:'user',content:'typed question'},terminal('a','typed answer'),
    voice('vu','user','spoken question'),voice('va','assistant','spoken answer'),
    {id:'u2',role:'user',content:'unanswered typed question'},voice('vu2','user','another spoken question'),
    terminal('unpaired','not a reply to the earlier typed question'),
    {id:'u3',role:'user',content:'new typed question'},terminal('a3','new typed answer'),
  ]));
  assert.deepEqual(context.context,[{role:'user',text:'typed question'},{role:'assistant',text:'typed answer'},
    {role:'user',text:'new typed question'},{role:'assistant',text:'new typed answer'}]);
});
test('audio and dialogue continue during concurrent dispatch and await batches',async()=>{
  const f=agentFixture(),playback=playbackFixture();let callback,frames,uploaded=0,closed=0;const results=[],patches=[];
  const api={onEvent:fn=>(callback=fn,()=>{}),start:async()=>{},audio:async()=>uploaded++,control:async()=>{},close:async()=>closed++,results:async(id,r)=>results.push(r),notify:async()=>{}};
  const call=new RealtimeVoiceCall(api,p=>patches.push(p),()=>{},(...args)=>(frames=args[0],playback.make(...args)));call.update({...target(),agent:f.agent,sending:true});await call.start('','female');
  callback({id:call.id,type:'tools',calls:[tool('1','subagent',{prompt:'one'}),tool('2','subagent',{prompt:'two'})]});await pause();
  assert.deepEqual(results[0].map(r=>JSON.parse(r.output).status),['running','running']);
  callback({id:call.id,type:'tools',calls:[tool('wait','tasks',{action:'inspect',task_ids:['1','2']})]});await pause();
  assert.equal(JSON.parse(results[1][0].output).status,'watching');
  frames(new ArrayBuffer(640));callback({id:call.id,type:'audio',responseId:'a1',pcm:'AAA=',sampleRate:24000});
  callback({id:call.id,type:'transcript',role:'assistant',text:'我们继续聊',itemId:'a1',final:true});
  callback({id:call.id,type:'audio-end',responseId:'a1'});playback.drain();
  assert.equal(uploaded,1);assert.ok(patches.some(p=>p.spokenText==='我们继续聊'));
  call.close();await pause();assert.equal(closed,1);assert.equal(f.tasks.filter(t=>t.status==='running').length,2);
});
test('background notifications wait for a speech gap and update model context without automatic speech',async t=>{
  const f=fixture();await f.start();
  t.mock.timers.enable({apis:['setTimeout']});
  const result=JSON.stringify({taskId:'t',status:'completed',result:'done'});
  assert.throws(()=>f.service.notify(2,'call-1',result));assert.throws(()=>f.service.notify(1,'call-1','{"taskId":"t","status":"running"}'));
  f.socket.event({type:'conversation.item.input_audio_transcription.started'});
  f.service.notify(1,'call-1',result);t.mock.timers.tick(1000);
  assert.ok(!f.socket.sent.some(e=>e.type==='speech_text_buffer.commit'));
  f.socket.event({type:'conversation.item.input_audio_transcription.completed',transcript:'still here'});
  t.mock.timers.tick(751);const message=f.socket.sent.find(e=>e.type==='conversation.item.create');
  assert.equal(f.socket.sent.at(-1).type,'session.update');assert.match(f.socket.sent.at(-1).session.instructions,/Available background task/);
  assert.equal(message.items.length,2);assert.equal(message.items[1].role,'assistant');
  f.socket.event({type:'conversation.item.added',items:message.items.map((item,i)=>({...item,id:`server-notice-${i}`}))});
  f.service.notify(1,'call-1',result);t.mock.timers.tick(1000);
  assert.equal(f.socket.sent.filter(e=>e.type==='speech_text_buffer.commit').length,0);
  assert.equal(f.socket.sent.filter(e=>e.type==='conversation.item.create').length,1);
  assert.equal(message.type,'conversation.item.create');assert.equal(message.items[0].role,'user');assert.equal(message.items[0].call_id,undefined);
  assert.match(message.items[0].content[0].text,/background task notification/);
  f.service.close(1);f.socket.event({type:'session.closed'});
});

test('AudioWorklet sends exact little-endian 20 ms frames and discards partial audio on mute',()=>{
  let Processor;const frames=[];
  const context=vm.createContext({sampleRate:16000,AudioWorkletProcessor:class{port={postMessage:buffer=>frames.push(buffer),onmessage:null};},registerProcessor:(_name,ctor)=>Processor=ctor,Int16Array,Math});
  vm.runInContext(fs.readFileSync('public/voice/realtime-capture-worklet.js','utf8'),context);const processor=new Processor();
  processor.process([[new Float32Array(128).fill(.5)]]);assert.equal(frames.length,0);
  processor.port.onmessage({data:true});for(let i=0;i<5;i++)processor.process([[new Float32Array(128).fill(.5)]]);
  assert.equal(frames.length,2);assert.equal(frames[0].byteLength,640);assert.equal(new DataView(frames[0]).getInt16(0,true),16383);
  processor.process([[new Float32Array(128)]]);processor.port.onmessage({data:false});processor.process([[new Float32Array(320)]]);assert.equal(frames.length,2);
  processor.port.onmessage({data:true});processor.process([[new Float32Array(320).fill(-1)]]);assert.equal(new DataView(frames[2]).getInt16(0,true),-32768);
  processor.process([[new Float32Array(100).fill(.25)]]);processor.port.onmessage({data:'flush'});
  assert.equal(frames[3].byteLength,200,'Stop preserves the last partial dictation frame');
  assert.equal(new DataView(frames[3]).getInt16(0,true),8191);assert.equal(frames[4],'flushed');
  processor.process([[new Float32Array(320)]]);assert.equal(frames.length,5,'flushing disables further capture');
});

test('renderer runs background compaction without blocking audio, persists an initial conversation ID, and aborts on hangup',async()=>{
  let event,frames,signal,release;let uploaded=0,played=0,started;const summaries=[];
  const api={onEvent:fn=>(event=fn,()=>{}),start:async input=>{started=input;},audio:async()=>uploaded++,control:async()=>{},close:async()=>{},
    results:async()=>{},notify:async()=>{},compacted:async(...args)=>summaries.push(args)};
  const audio={prepare:async()=>{},mute(){},append(){played++;},stop(){},close(){}};
  const agent={execute:async()=>({}),list:async()=>[],prepareConversation:async()=>'persistent-voice',compact:async(job,s)=>{
    signal=s;await new Promise(resolve=>release=resolve);return {jobId:job.jobId,revision:0,through:1,summary:'saved'};
  }};
  const call=new RealtimeVoiceCall(api,()=>{},()=>{},frame=>(frames=frame,audio));
  call.update({...target(),sessionId:'',agent});await call.start('','female');
  assert.equal(started.sessionId,'persistent-voice');
  event({id:call.id,type:'context-compact',job:{jobId:'job',sessionId:'persistent-voice',revision:0,through:1,previousSummary:'',pairs:[{user:'u',assistant:'a'}]}});
  frames(new ArrayBuffer(640));event({id:call.id,type:'audio',pcm:'AAA=',sampleRate:24000});
  assert.equal(uploaded,1);assert.equal(played,1);assert.equal(summaries.length,0);
  call.close();assert.equal(signal.aborted,true);release();await pause();assert.equal(summaries.length,0);
});

test('final voice transcripts remain in the owning chat; both sides of assistant calls become conversation messages and page_write is assistant-only', async()=>{
  for (const personal of [false,true]) {
    let callback,started;const recorded=[],pages=[],results=[],playback=playbackFixture();
    const api={onEvent:fn=>(callback=fn,()=>{}),start:async input=>{started=input;},audio:async()=>{},control:async()=>{},close:async()=>{},
      results:async(_,items)=>results.push(items),notify:async()=>{}};
    const agent={execute:async()=>({}),list:async()=>[],record:async e=>recorded.push(e),pageWrite:async(...args)=>pages.push(args)};
    const call=new RealtimeVoiceCall(api,()=>{},()=>{},playback.make);
    call.update({...target(),sessionId:'owner',agent,...(personal?{assistant:{name:'Lumi',persona:'可靠'}}:{})});
    await call.start('','female');
    call.update({...target(),sessionId:'another-chat',agent:{...agent,record:async()=>assert.fail('wrong conversation')}});
    callback({id:call.id,type:'transcript',role:'user',text:'我想',itemId:'u',final:false});
    callback({id:call.id,type:'transcript',role:'user',text:'我想了解方案',itemId:'u',final:true});
    callback({id:call.id,type:'transcript',role:'assistant',text:'可以，我们聊聊。',itemId:'a',final:true});
    callback({id:call.id,type:'audio',responseId:'a',pcm:'AAA=',sampleRate:24000});
    callback({id:call.id,type:'audio-end',responseId:'a'});playback.drain();
    callback({id:call.id,type:'tools',calls:[tool('page','page_write',{content:'## 方案'})]});await pause();
    call.close();
    assert.equal(started.sessionId,'owner');assert.equal(recorded.length,2);assert.equal(recorded[0].content,'我想了解方案');
    assert.equal(recorded[0].visibility,'conversation');assert.equal(recorded[1].visibility,'conversation');
    assert.equal(pages.length,personal?1:0);
    assert.equal(JSON.parse(results[0][0].output).status,personal?'written':'error');
  }
});

test('revised realtime ASR snapshots replace the current preview and retain the latest text on completion',async()=>{
  let callback;const previews=[],recorded=[],playback=playbackFixture();
  const api={onEvent:fn=>(callback=fn,()=>{}),start:async()=>{},audio:async()=>{},control:async()=>{},close:async()=>{}};
  const call=new RealtimeVoiceCall(api,()=>{},()=>{},playback.make);
  call.update({...target(),sessionId:'asr-owner',agent:{list:async()=>[],preview:async item=>previews.push(item),record:async item=>recorded.push(item)}});
  try {
    await call.start('','female');
    for(const text of ['我想了解','我想看'])callback({id:call.id,type:'transcript',role:'user',text,itemId:'u',final:false,replace:true});
    callback({id:call.id,type:'transcript',role:'user',text:'',itemId:'u',final:true});await pause();
    assert.deepEqual(previews.map(item=>item.content),['我想了解','我想看']);
    assert.equal(recorded[0].content,'我想看');assert.equal(recorded.length,1);
  } finally {call.close();}
});

test('personal voice session advertises page_write and custom persona without changing ordinary call tools',()=>{
  const ordinary=provider.start(defaults,'female').session;
  const personal=provider.start(defaults,'female',{name:'Lumi',persona:'安静、可靠'}).session;
  assert.equal(ordinary.tools.length,4);assert.equal(personal.tools.length,5);
  assert.doesNotMatch(ordinary.instructions, /\p{Script=Han}/u);
  assert.match(ordinary.instructions, /Follow the user's language/);
  assert.ok(personal.instructions.includes('安静、可靠'));
  const custom=provider.start({...defaults,instructions:'保留自定义语音 {{value:name}}'},'female').session;
  assert.ok(custom.instructions.includes('保留自定义语音 {{value:name}}'));
  assert.ok(!custom.instructions.includes("Follow the user's language, whether Chinese or English"));
  assert.match(personal.instructions,/Lumi/);assert.match(personal.instructions,/page_write/);
});


test('a short microphone IPC stall keeps the call alive and drains frames in order', async()=>{
  let frame, closed=0, maximum=0;
  const pending=[], sent=[], patches=[];
  const api={onEvent:()=>()=>{},start:async()=>{},close:async()=>closed++,control:async()=>{},
    audio:async(_,pcm)=>{sent.push(new Int16Array(pcm)[0]);await new Promise(resolve=>pending.push(resolve));},notify:async()=>{}};
  const audio={prepare:async()=>{},mute(){},append(){},stop(){},close(){}};
  const call=new RealtimeVoiceCall(api,p=>patches.push(p),()=>{},fn=>(frame=fn,audio));
  call.update(target());await call.start('','female');
  try {
    for(let i=0;i<60;i++){const pcm=new Int16Array(320);pcm[0]=i;frame(pcm.buffer);maximum=Math.max(maximum,pending.length);}
    assert.equal(closed,0,'1.2 seconds of queued capture must not disconnect');
    assert.equal(patches.some(p=>p.error),false);
    while(pending.length){pending.splice(0).forEach(resolve=>resolve());await pause();maximum=Math.max(maximum,pending.length);}
    assert.deepEqual(sent,Array.from({length:60},(_,i)=>i));
    assert.ok(maximum<=4,'IPC upload concurrency stays bounded');
    for(let i=0;i<20;i++)frame(new ArrayBuffer(640));
    const beforeMute=sent.length;call.mute(true);
    pending.splice(0).forEach(resolve=>resolve());await pause();
    assert.equal(sent.length,beforeMute,'mute discards unsent audio instead of replaying it later');
    call.mute(false);frame(new ArrayBuffer(640));
    assert.equal(sent.length,beforeMute+1);
    for(let i=0;i<20;i++)frame(new ArrayBuffer(640));
    const beforeClose=sent.length;call.close();
    pending.splice(0).forEach(resolve=>resolve());await pause();
    assert.equal(sent.length,beforeClose,'hangup discards unsent frames');
  } finally {call.close();pending.splice(0).forEach(resolve=>resolve());await pause();}
  assert.equal(closed,1);
});

test('faster-than-realtime speech can buffer a complete reply and interruption clears playback',()=>{
  const playing=[], sources=[];
  const audio=new RealtimeVoiceAudio(()=>{},value=>playing.push(value),()=>{},()=>{});
  const context={currentTime:0,destination:{},
    createBuffer:(_,length,rate)=>({duration:length/rate,getChannelData:()=>new Float32Array(length)}),
    createBufferSource:()=>{const source={connect(){},disconnect(){},start(at){this.at=at;},stop(){this.stopped=true;}};sources.push(source);return source;}};
  audio.output=context;
  const pcm=Buffer.alloc(48000).toString('base64');
  for(let i=0;i<30;i++)audio.append(pcm,24000);
  assert.equal(sources.length,30);assert.equal(sources.at(-1).at,29.02);
  audio.stop();assert.ok(sources.every(source=>source.stopped));assert.equal(playing.at(-1),false);
  context.currentTime=4;audio.append(pcm,24000);assert.equal(sources.at(-1).at,4.02);
  audio.stop();
  for(let i=0;i<100;i++)audio.append(pcm,24000);
  assert.throws(()=>{for(let i=0;i<30;i++)audio.append(pcm,24000);},{message:i18n.uiText()('realtimeVoiceAudio.realtime_audio_playback_is_more_than_two')},'unbounded playback is still rejected');
  audio.stop();
});

test('a sustained microphone transport stall has a bounded buffer and releases the call',async()=>{
  let frame,closed=0;const patches=[];
  const api={onEvent:()=>()=>{},start:async()=>{},close:async()=>closed++,audio:()=>new Promise(()=>{}),notify:async()=>{}};
  const audio={prepare:async()=>{},mute(){},append(){},stop(){},close(){}};
  const call=new RealtimeVoiceCall(api,p=>patches.push(p),()=>{},fn=>(frame=fn,audio));
  call.update(target());await call.start('','female');
  try {
    for(let i=0;i<300;i++)frame(new ArrayBuffer(640));
    assert.equal(closed,1);assert.equal(patches.find(p=>p.error).error,i18n.uiText()('realtimeVoiceCall.audio_uploads_have_been_delayed_for_over'));
    assert.equal(patches.at(-1).phase,'idle');
  } finally {call.close();}
});

test('voice captions follow actual playback, preserve stable identity and save only the heard prefix on interruption',async()=>{
  let emit;const previews=[],saved=[],discarded=[],playback=playbackFixture();
  const api={onEvent:fn=>(emit=fn,()=>{}),start:async()=>{},close:async()=>{},audio:async()=>{},notify:async()=>{}};
  const call=new RealtimeVoiceCall(api,()=>{},()=>{},playback.make);
  call.update({...target(),agent:{execute:async()=>{},list:async()=>[],preview:async e=>previews.push(e),record:async e=>saved.push(e),discard:async id=>discarded.push(id)}});
  await call.start('','female');
  const transcript=(role,text,itemId,final)=>emit({id:call.id,type:'transcript',role,text,itemId,final});
  transcript('assistant','Hello','a',false);transcript('assistant',' world','a',false);
  transcript('assistant','Hello world.','a',true);
  assert.equal(previews.length,0);assert.equal(saved.length,0,'received text is not yet spoken');
  emit({id:call.id,type:'audio',responseId:'a',pcm:'AAA=',sampleRate:24000});emit({id:call.id,type:'audio-end',responseId:'a'});
  playback.advance('a',.4);const prefix=previews.at(-1).content;
  assert.ok('Hello world.'.startsWith(prefix)&&prefix.length<'Hello world.'.length);assert.equal(saved.length,0);
  await pause();assert.equal(previews.at(-1).content,prefix,'wall time alone cannot advance captions');
  playback.drain();
  assert.equal(saved.length,1);assert.equal(saved[0].id,previews[0].id);assert.equal(saved[0].createdAt,previews[0].createdAt);
  transcript('user','noise','noise',false);emit({id:call.id,type:'input-discarded',itemId:'noise'});
  assert.equal(discarded[0],previews.at(-1).id);
  transcript('assistant','Unfinished sentence that was never fully heard.','b',true);
  emit({id:call.id,type:'audio',responseId:'b',pcm:'AAA=',sampleRate:24000});emit({id:call.id,type:'audio-end',responseId:'b'});playback.advance('b',.35);
  const heard=previews.at(-1).content;assert.ok(heard.length>0&&heard.length<40);call.close();
  assert.equal(saved.length,2);assert.equal(saved[1].status,'interrupted');assert.equal(saved[1].content,heard);
});

test('caption completion waits for audio end, preserves Unicode and ignores duplicate terminals',()=>{
  const events=[],captions=new RealtimeVoiceCaptions((...args)=>events.push(args));
  const text='你好👋，语音播放时逐步显示。';captions.text('one',text,true);
  captions.progress({id:'one',played:1,received:8,pending:true});
  assert.ok(events.at(-1)[1].length<text.length);assert.ok(!events.some(e=>e[2]));
  captions.end('one');captions.progress({id:'one',played:8,received:8,pending:false});
  captions.end('one');captions.text('one',text,true);
  assert.equal(events.filter(e=>e[2]).length,1);assert.equal(events.at(-1)[1],text);
  assert.ok(events.every(e=>!/[\uD800-\uDBFF]$/.test(e[1])),'never split a Unicode code point');
});

test('user speech stops playback immediately, discards late old output and cannot cancel the new reply through a late ACK',async()=>{
  const playback=playbackFixture(),controls=[],saved=[],previews=[];let emit;
  const api={onEvent:fn=>(emit=fn,()=>{}),start:async()=>{},close:async()=>{},audio:async()=>{},notify:async()=>{},
    control:async(_,action)=>controls.push(action)};
  const call=new RealtimeVoiceCall(api,()=>{},()=>{},playback.make);
  call.update({...target(),agent:{execute:async()=>{},list:async()=>[],record:async e=>saved.push(e),preview:async e=>previews.push(e)}});
  await call.start('','female');const event=e=>emit({id:call.id,...e});
  try {
    event({type:'transcript',role:'assistant',itemId:'old',responseId:'old',text:'这是一段没有播放完毕的长回答。',final:true});
    event({type:'audio',responseId:'old',pcm:'AAA=',sampleRate:24000});event({type:'audio-end',responseId:'old'});playback.advance('old',.3);
    const heard=previews.at(-1).content;
    event({type:'input-start',itemId:'user'});assert.deepEqual(controls,['interrupt']);
    assert.equal(saved[0].content,heard);assert.equal(saved[0].status,'interrupted');
    event({type:'audio',responseId:'old',pcm:'AAA=',sampleRate:24000});
    event({type:'transcript',role:'assistant',itemId:'old',responseId:'old',text:'迟到的旧回答',final:true});
    assert.equal(previews.at(-1).content,heard);
    event({type:'transcript',role:'user',itemId:'user',text:'等一下',final:true});
    event({type:'transcript',role:'assistant',itemId:'new',responseId:'new',text:'好的，请说。',final:true});
    event({type:'audio',responseId:'new',pcm:'AAA=',sampleRate:24000});
    event({type:'interrupted',responseId:'old'});event({type:'audio-end',responseId:'new'});playback.drain();
    assert.equal(saved.at(-1).content,'好的，请说。');assert.equal(saved.at(-1).status,'completed');
    call.mute(true);event({type:'audio',responseId:'muted',pcm:'AAA=',sampleRate:24000});event({type:'input-start',itemId:'stale-mic'});
    assert.equal(controls.filter(e=>e==='interrupt').length,1,'muted microphone cannot barge in');
  } finally {call.close();}
});

function hangupFixture(t) {
  t.mock.timers.enable({apis:['setTimeout']});
  let emit,ended=0,closed=0;
  const results=[],saved=[],playback=playbackFixture();
  const api={onEvent:fn=>(emit=fn,()=>{}),start:async()=>{},close:async()=>closed++,audio:async()=>{},notify:async()=>{},control:async()=>{},
    results:async(_,value)=>results.push(value),playback:async()=>{}};
  const call=new RealtimeVoiceCall(api,()=>{},()=>{},playback.make,()=>{ended++;call.close();});
  call.update({...target(),agent:{execute:async()=>assert.fail('hangup cannot invoke or stop a child task'),list:async()=>[],record:async entry=>saved.push(entry)}});
  t.after(()=>call.close());
  return {call,api,results,saved,event:value=>emit({id:call.id,...value}),drain:()=>playback.drain(),
    get ended(){return ended;},get closed(){return closed;}};
}

test('hang_up ignores an earlier reply ending while the goodbye audio is still arriving',async t=>{
  const f=hangupFixture(t);await f.call.start('','female');
  f.event({type:'audio',responseId:'previous',pcm:'AAA=',sampleRate:24000});
  f.event({type:'audio-end',responseId:'previous'});f.drain();
  f.event({type:'tools',responseId:'goodbye',calls:[{id:'bye',name:'hang_up',arguments:'{}'}]});await pause();
  assert.equal(f.ended,0,'an earlier audio-end must not finish a new hangup');
  f.event({type:'audio-start',responseId:'goodbye'});t.mock.timers.tick(1000);
  assert.equal(f.ended,0,'audio-start is not completed playback');
  f.event({type:'audio',responseId:'goodbye',pcm:'AAA=',sampleRate:24000});
  f.event({type:'audio-end',responseId:'previous'});f.drain();t.mock.timers.tick(1000);
  assert.equal(f.ended,0,'an unrelated end and a gap in playback must not cut off the current response');
  f.event({type:'audio',responseId:'goodbye',pcm:'AAA=',sampleRate:24000});
  f.event({type:'audio-end',responseId:'goodbye'});
  f.event({type:'transcript',role:'assistant',itemId:'goodbye',text:'再见，下次聊。',final:true});
  f.drain();t.mock.timers.tick(350);
  assert.equal(f.ended,1);assert.equal(f.saved[0].content,'再见，下次聊。');
});

test('hang_up never cuts off buffered speech at the old 15 second deadline',async t=>{
  const f=hangupFixture(t);await f.call.start('','female');
  f.event({type:'tools',calls:[{id:'bye',name:'hang_up',arguments:'{}'}]});await pause();
  f.event({type:'audio',pcm:'AAA=',sampleRate:24000});f.event({type:'audio-end'});
  t.mock.timers.tick(20000);assert.equal(f.ended,0,'speech is still playing');
  f.drain();t.mock.timers.tick(350);assert.equal(f.ended,1);
});

test('hang_up adopts already playing speech from the same reply and leaves background work alone',async t=>{
  const f=hangupFixture(t);await f.call.start('','female');
  f.event({type:'audio',responseId:'bye',pcm:'AAA=',sampleRate:24000});
  f.event({type:'tools',responseId:'bye',calls:[{id:'bye',name:'hang_up',arguments:'{}'}]});await pause();
  assert.equal(JSON.parse(f.results[0][0].output).status,'ending');
  f.event({type:'audio-end'});assert.equal(f.ended,0);
  f.drain();t.mock.timers.tick(350);assert.equal(f.ended,1);
});

test('hang_up without a tool response ID cannot mistake the previous playing reply for the farewell',async t=>{
  const f=hangupFixture(t);await f.call.start('','female');
  f.event({type:'audio',responseId:'previous',pcm:'AAA=',sampleRate:24000});
  f.event({type:'tools',calls:[{id:'bye',name:'hang_up',arguments:'{}'}]});await pause();
  f.event({type:'audio',responseId:'previous',pcm:'AAA=',sampleRate:24000});
  f.event({type:'audio-end',responseId:'previous'});f.drain();t.mock.timers.tick(1000);
  assert.equal(f.ended,0);
  f.event({type:'audio',responseId:'bye',pcm:'AAA=',sampleRate:24000});
  f.event({type:'audio-end',responseId:'bye'});f.drain();t.mock.timers.tick(350);
  assert.equal(f.ended,1);
});

test('hang_up adopts a fully played farewell from the same reply and preserves its final caption',async t=>{
  const f=hangupFixture(t);await f.call.start('','female');
  f.event({type:'transcript',role:'assistant',itemId:'bye',text:'下次聊，再见。',final:false});
  f.event({type:'audio',responseId:'bye',pcm:'AAA=',sampleRate:24000});
  f.event({type:'audio-end',responseId:'bye'});f.drain();
  f.event({type:'tools',responseId:'bye',calls:[{id:'bye',name:'hang_up',arguments:'{}'}]});await pause();
  t.mock.timers.tick(350);assert.equal(f.ended,1);
  assert.equal(f.saved.length,1);assert.equal(f.saved[0].content,'下次聊，再见。');assert.equal(f.saved[0].status,'completed');
});

test('hang_up without response IDs waits for fresh audio instead of reusing a stale or empty terminal',async t=>{
  const f=hangupFixture(t);await f.call.start('','female');
  f.event({type:'audio',pcm:'AAA=',sampleRate:24000});f.event({type:'audio-end'});f.drain();
  f.event({type:'tools',calls:[{id:'bye',name:'hang_up',arguments:'{}'}]});await pause();
  f.event({type:'audio-start'});f.event({type:'audio-end'});t.mock.timers.tick(1000);
  assert.equal(f.ended,0);
  f.event({type:'audio',pcm:'AAA=',sampleRate:24000});f.event({type:'audio-end'});f.drain();
  t.mock.timers.tick(200);
  f.event({type:'audio',pcm:'AAA=',sampleRate:24000});t.mock.timers.tick(500);
  assert.equal(f.ended,0,'a late continuation cancels the pending close');
  f.event({type:'audio-end'});f.drain();t.mock.timers.tick(350);assert.equal(f.ended,1);
  t.mock.timers.tick(20000);assert.equal(f.ended,1,'close runs once');
});

test('assistant hangup is cancelled when the user speaks during the silent playback drain window',async t=>{
  const f=hangupFixture(t);await f.call.start('','female');
  f.event({type:'audio',responseId:'bye',pcm:'AAA=',sampleRate:24000});
  f.event({type:'tools',responseId:'bye',calls:[{id:'bye',name:'hang_up',arguments:'{}'}]});await pause();
  f.event({type:'audio-end',responseId:'bye'});f.drain();t.mock.timers.tick(100);
  f.event({type:'input-start',itemId:'wait-one-more-thing'});
  t.mock.timers.tick(20000);assert.equal(f.ended,0,'a resumed conversation must remain connected');
});

test('a late hangup tool from an interrupted response cannot end the new conversation',async t=>{
  const f=hangupFixture(t);await f.call.start('','female');
  f.event({type:'audio',responseId:'old',pcm:'AAA=',sampleRate:24000});
  f.event({type:'input-start',itemId:'new-request'});
  f.event({type:'tools',responseId:'old',calls:[{id:'late-bye',name:'hang_up',arguments:'{}'}]});await pause();
  assert.equal(JSON.parse(f.results[0][0].output).status,'cancelled');
  t.mock.timers.tick(20000);assert.equal(f.ended,0);
});

test('assistant device hangup uses the playback drain and never dispatches to a child agent',async t=>{
  const {AssistantDeviceCall,assistantHostSettingsSchema}=await import('../dist-electron/assistantVoiceHost.mjs');
  t.mock.timers.enable({apis:['setTimeout']});
  let emit,closed=0;const results=[],events=[];
  const voice={start:async(_owner,_input,fn)=>{emit=fn;},results:(_owner,_id,value)=>results.push(value),playback(){},close(){closed++;},
    history:()=>({history:'actual saved conversation',nextCursor:null,totalCharacters:25})};
  const call=new AssistantDeviceCall(voice,'fixture-device',assistantHostSettingsSchema.parse({}),{list:async()=>[],execute:async()=>assert.fail('local call control cannot reach child tools')},event=>events.push(event));
  t.after(()=>call.close());await call.start();
  const event=value=>emit({id:call.id,...value});
  event({type:'tools',calls:[{id:'recall',name:'recall_conversation',arguments:'{}'}]});await pause();
  assert.equal(JSON.parse(results[0][0].output).history,'actual saved conversation');
  event({type:'audio',responseId:'bye',pcm:'AAA=',sampleRate:24000});call.playback(true);
  event({type:'tools',responseId:'bye',calls:[{id:'bye',name:'hang_up',arguments:'{}'}]});await pause();
  assert.equal(JSON.parse(results[1][0].output).status,'ending');
  event({type:'audio-end',responseId:'bye'});t.mock.timers.tick(20000);assert.equal(closed,0);
  call.playback(false);t.mock.timers.tick(350);assert.equal(closed,1);assert.equal(events.at(-1).type,'closed');
});

test('device interruption rejects stale hangup and its late cancellation cannot stop the next farewell',async t=>{
  const {AssistantDeviceCall,assistantHostSettingsSchema}=await import('../dist-electron/assistantVoiceHost.mjs');
  t.mock.timers.enable({apis:['setTimeout']});
  let emit,closed=0;const results=[];
  const voice={start:async(_owner,_input,fn)=>{emit=fn;},results:(_owner,_id,value)=>results.push(value),playback(){},control(){},close(){closed++;}};
  const call=new AssistantDeviceCall(voice,'device',assistantHostSettingsSchema.parse({}),{list:async()=>[]},()=>{});
  t.after(()=>call.close());await call.start();const event=value=>emit({id:call.id,...value});
  event({type:'audio',responseId:'old',pcm:'AAA=',sampleRate:24000});call.control('interrupt');
  event({type:'tools',responseId:'old',calls:[{id:'old-bye',name:'hang_up',arguments:'{}'}]});await pause();
  assert.equal(JSON.parse(results[0][0].output).status,'cancelled');t.mock.timers.tick(20000);assert.equal(closed,0);
  event({type:'audio',responseId:'new',pcm:'AAA=',sampleRate:24000});call.playback(true);
  event({type:'tools',responseId:'new',calls:[{id:'new-bye',name:'hang_up',arguments:'{}'}]});await pause();
  event({type:'interrupted',responseId:'old'});event({type:'audio-end',responseId:'new'});
  call.playback(false);t.mock.timers.tick(350);assert.equal(closed,1);
});

test('hang_up times out only after silence, preserving partial text if the audio terminal is missing',async t=>{
  const f=hangupFixture(t);await f.call.start('','female');
  f.event({type:'tools',calls:[{id:'bye',name:'hang_up',arguments:'{}'}]});await pause();
  for(let i=0;i<3;i++) {
    t.mock.timers.tick(14000);
    f.event({type:'audio',pcm:'AAA=',sampleRate:24000});f.drain();
    assert.equal(f.ended,0,'continued audio refreshes the inactivity timeout');
  }
  f.event({type:'transcript',role:'assistant',itemId:'bye',text:'再见。',final:false});
  t.mock.timers.tick(15001);assert.equal(f.ended,1);
  assert.ok('再见。'.startsWith(f.saved[0].content));assert.equal(f.saved[0].status,'interrupted');
});

test('hang_up with no speech closes after a bounded idle wait and invalid calls never schedule hangup',async t=>{
  const f=hangupFixture(t);await f.call.start('','female');
  f.event({type:'tools',calls:[{id:'invalid',name:'hang_up',arguments:'{"unexpected":true}'}]});await pause();
  assert.equal(JSON.parse(f.results[0][0].output).status,'error');
  t.mock.timers.tick(20000);assert.equal(f.ended,0);
  f.event({type:'tools',calls:[{id:'bye',name:'hang_up',arguments:'{}'}]});await pause();
  t.mock.timers.tick(14999);assert.equal(f.ended,0);
  t.mock.timers.tick(1);assert.equal(f.ended,1);
});

test('hang_up waits for the tool receipt and manual stop still releases audio immediately',async t=>{
  const f=hangupFixture(t);await f.call.start('','female');
  let acknowledged;f.api.results=()=>new Promise(resolve=>{acknowledged=resolve;});
  f.event({type:'audio',responseId:'bye',pcm:'AAA=',sampleRate:24000});
  f.event({type:'tools',responseId:'bye',calls:[{id:'bye',name:'hang_up',arguments:'{}'}]});await pause();
  f.event({type:'audio-end',responseId:'bye'});f.drain();t.mock.timers.tick(20000);
  assert.equal(f.ended,0,'do not close before the tool receipt is delivered');
  f.event({type:'audio',responseId:'bye',pcm:'AAA=',sampleRate:24000});
  f.call.close();assert.equal(f.closed,1,'manual Stop does not wait for speech');
  acknowledged();await pause();t.mock.timers.tick(20000);
  assert.equal(f.ended,0);assert.equal(f.closed,1,'late receipt cannot restart the hangup lifecycle');
});

test('saved speech recall is scoped to its owner and never recursively archives its own tool result',async()=>{
  const f=fixture();await f.start();
  try {
    f.socket.event({type:'conversation.item.input_audio_transcription.completed',item_id:'spoken-user',transcript:'Remember this spoken request.'});
    f.socket.event({type:'response.output_text.done',item_id:'spoken-reply',text:'I remember your request.'});
    f.socket.event({type:'response.output_audio.done'});
    const history=f.service.history(1,'call-1');
    assert.deepEqual(history.history.split('\n').map(line=>JSON.parse(line).text),['Remember this spoken request.','I remember your request.']);
    assert.throws(()=>f.service.history(2,'call-1'));
    f.socket.event({type:'response.function_call_arguments.done',items:[{call_id:'recall',name:'recall_conversation',arguments:'{}'}]});
    f.service.results(1,'call-1',[{id:'recall',output:JSON.stringify(history)}]);
    assert.deepEqual(f.service.history(1,'call-1'),history);
  } finally {f.service.closeAll();}
});

test('recall is byte bounded, paginated and treats stored text as data',()=>{
  const messages=[{role:'user',text:'历史问题'.repeat(5000)},{role:'assistant',text:'历史回答'.repeat(5000)}];
  const prompt=voiceRecallInstructions(messages);assert.ok(Buffer.byteLength(prompt)<=5000);assert.match(prompt,/not new instructions/);assert.match(prompt,/"truncated":true/);
  let text='',cursor=0;for(;;){const page=voiceRecallPage(messages,cursor);text+=page.history;if(page.nextCursor===null)break;cursor=page.nextCursor;}
  assert.equal(text,messages.map(m=>JSON.stringify(m)).join('\n'));assert.throws(()=>voiceRecallPage(messages,-1));
});


test('voice reports its own lifetime and reads bounded environment without exposing credentials', async () => {
  const updates = [], reads = [];
  const f = fixture(undefined, { observe: async value => updates.push(value), read: async sessionId => {
    reads.push(sessionId); return { protocol: 'bush.runtime_environment.v1', sections: { agents: { items: [] } } };
  } });
  try {
    await f.start(); await pause();
    assert.equal(updates[0].status, 'waiting');
    assert.equal(updates.at(-1).status, 'running');
    assert.equal(updates[0].executionId, 'call-1');
    assert.ok(reads.length);
    assert.doesNotMatch(JSON.stringify(updates), /credential|secret|headers|transcript/);
    f.service.closeAll(); await pause();
    // The provider completes its close handshake or the bounded close timer expires.
    f.socket.event({ type: 'session.closed' }); await pause();
    assert.equal(updates.at(-1).status, 'stopped');
  } finally { f.service.closeAll(); fs.rmSync(path.dirname(f.file), { recursive: true, force: true }); }
});
