// @desktop-test {"release":[""]}
import { build } from 'vite';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { resolve, join, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
const parent = resolve('tmp');
await mkdir(parent, { recursive: true });
const prefix = join(parent, 'subagent-conversation-ui-');
const directory = await mkdtemp(prefix);
const local = path => resolve(path).replaceAll('\\', '/');
const source = `
import React from 'react'; import { createRoot } from 'react-dom/client';
import { SubagentConversationView, childConversationMessages, childConversationQueue } from '${local('src/features/subagents/SubagentConversation.tsx')}';
import { guidanceQueuedUpdate, guidanceAppliedUpdate } from '${local('src/backend/runtimeTranscriptEvents.ts')}';
import {setConversationSource} from '${local('src/features/settings/conversationSource.ts')}'; window.setSource=setConversationSource;
import '${local('src/styles/theme.css')}'; import '${local('src/styles/app.css')}';
window.addEventListener('error',event=>console.error(event.error?.stack)); window.calls=[]; window.reads=[]; window.streams=new Map();
window.projectChild=childConversationMessages;
window.projectChildQueue=childConversationQueue;
const now=()=>new Date().toISOString(), root=createRoot(document.getElementById('root'));
const tasks={}, histories={}, selectedTasks={}, parentQueues={}; let render;
localStorage.setItem('cardbush.conversation_model:'+JSON.stringify(['subagent:a','a']),'deepseek');
const executionFor=id=>({model:id==='a'?'gpt-6-astra':'deepseek-flash',modelConfigId:id==='a'?'gpt':'deepseek',turnId:taskFor(id).childTurnId});
const permissionsFor=id=>id==='a'||id==='q'&&taskFor(id).childTurnId==='initial-q'
  ? {permissionMode:'all_free',subagentPermissionRouting:'user'}
  : {permissionMode:'ask_for_approval',subagentPermissionRouting:'parent'};
localStorage.setItem('subagent:b:cardbush.permission_mode','all_free');
const taskFor=id=>tasks[id]??(tasks[id]={protocol:'bush.subagent_task.v1',taskId:'task-'+id,parentSessionId:'parent',parentTurnId:'parent-turn',childSessionId:id,childTurnId:'initial-'+id,requestPrompt:'主 Agent 派发：检查布局 '+id,status:'running',terminal:false,createdAt:now(),updatedAt:now(),usage:{},raw:{}});
const history=id=>histories[id]??=[{id:'previous-'+id,role:'assistant',conversationId:id,turnId:'previous-turn-'+id,content:'上一轮已核对文件范围。',status:'completed',createdAt:now()}];
const conversation=id=>({id,title:'Child '+id,preview:'',updatedAt:now(),projectDir:id==='rich-remote'?'/project':${JSON.stringify(directory)}});
const runtime={client:{getSessionHistory:async ({sessionId})=>({summary:await runtime.client.getSession(sessionId)}),
  getSession:async id=>({sessionId:id,turns:[],supersededMessageIds:[],metadata:{title:'Child '+id,agentRole:'child',parentSessionId:'parent',executionModel:executionFor(id),executionPermissions:permissionsFor(id),
  ...(id==='a'?{registeredAgent:{definition:{id:'fixture',name:'Saved fixture'},revision:2}}:{})},updatedAt:now()}),getCapabilities:async()=>({features:['subagent_conversations']}),
  stopTurn:async input=>{window.calls.push({kind:'stop',...input});window.finish(input.sessionId,'stopped');return {accepted:true,terminal:false,reason:'stop_accepted'};},revertWorkspaceChanges:async()=>{},restoreWorkspaceChanges:async()=>{}},answerPermission:async()=>{},dispose(){}};
const load=async id=>{window.reads.push(id);return {conversation:conversation(id),messages:structuredClone(history(id)),toolExecutions:[]};};
const stream=async request=>{const {sessionId,turnId}=request; window.calls.push({kind:'watch',sessionId,turnId});
  request.onContextWindowUsage?.({sessionId,turnId,model:executionFor(sessionId).model,measuredAt:now(),source:'fixture',raw:{}});
  request.onStart?.({sessionId,turnId,createdAt:now()}); const emit=()=>{request.onDelta?.('正在检查布局。',{turnId,messageId:'live-'+turnId,channel:'assistant',assistantSegmentIndex:1,createdAt:now(),sequence:2});
  request.onToolExecution?.({id:'tool-'+turnId,name:'read_file',state:'completed',success:true,summary:'读取布局文件',output:'width: 100%',durationMs:12,createdAt:now(),turnId,
    metadata:{displayTitles:{zh:'读取布局文件',en:'Read layout file'},turnId}});};
  if(turnId.startsWith('parent-followup-'))window.releaseParentOutput=emit;else emit();
  await new Promise(resolve=>{const entry={request,resolve};window.streams.set(sessionId,entry);request.signal?.addEventListener('abort',()=>{if(window.streams.get(sessionId)===entry)window.streams.delete(sessionId);resolve();},{once:true});});};
const base={
  fetchConversations:async()=>[],fetchSessionMessages:load,fetchMessages:async id=>(await load(id)).messages,
  fetchSessionWorkspaceChanges:async()=>[],fetchSessionContextWindowUsage:async id=>({sessionId:id}),
  fetchPendingInteraction:async()=>null,
  onRuntimeInteractionsChanged:()=>()=>{},fetchSkills:async()=>[],fetchSkillDetail:async()=>null,
  fetchTeamFlow:async()=>null,replyInteraction:async()=>{},cancelInteraction:async()=>{},
  updateConversation:async input=>conversation(input.sessionId),
  streamTurnEvents:stream,
  streamChat:async request=>{window.calls.push({kind:'send',sessionId:request.sessionId,text:request.userInput,sourceEnabled:request.sourceEnabled,model:request.model,modelConfigId:request.modelConfig?.id,permissionMode:request.permissionMode,subagentPermissionRouting:request.subagentPermissionRouting});
    const turnId='human-'+crypto.randomUUID(),createdAt=now(),messageId='user-'+turnId;
    history(request.sessionId).push({id:messageId,role:'user',conversationId:request.sessionId,turnId,content:request.userInput,createdAt});
    request.onStart?.({sessionId:request.sessionId,turnId,userMessageId:messageId,createdAt});
    await stream({...request,turnId});},
  sendGuidance:async input=>{window.calls.push({kind:'guide',sessionId:input.sessionId,turnId:input.turnId,text:input.guidance,sourceEnabled:input.sourceEnabled});
    history(input.sessionId).push({id:input.clientMessageId,role:'user',conversationId:input.sessionId,turnId:input.turnId,content:input.guidance,createdAt:now(),metadata:{turn_guidance:true,guidance_delivery:'sent',subagent_author:'user'}});
    return {continuationQueued:true,willContinueAfterCurrentRound:true,guidance:{clientMessageId:input.clientMessageId,mode:'append_context'}};},
  editMessage:async input=>window.calls.push({kind:'edit',...input}), createConversation:async()=>{throw Error('Must reuse child session');}, deleteConversationApi:async()=>true, switchConversationWorkspace:async()=>{},sendTeamFlowAction:async()=>{},stopTurn:async()=>{},
};
window.finish=(id,status='completed')=>{
  const task=taskFor(id);tasks[id]={...task,status,terminal:true,updatedAt:now()};
  if(!history(id).some(message=>message.turnId===task.childTurnId && message.metadata?.subagent_author==='parent'))history(id).push({id:'assignment-'+task.childTurnId,role:'user',conversationId:id,turnId:task.childTurnId,content:task.requestPrompt,createdAt:task.createdAt,metadata:{subagent_author:'parent'}});
  const entry=window.streams.get(id); if(entry){const turnId=entry.request.turnId;history(id).push({id:'answer-'+turnId,role:'assistant',content:status==='stopped'?'已停止':'检查完成，布局正常。',status,conversationId:id,turnId,createdAt:now()});entry.request.onFinalAssistantText?.(status==='stopped'?'已停止':'检查完成，布局正常。',{turnId,messageId:'answer-'+turnId,createdAt:now(),channel:'assistant',assistantSegmentIndex:1,sequence:3});entry.request.onDone?.({turnId,status,stopped:status==='stopped',completedAt:now(),raw:{}});entry.request.onMessages?.(structuredClone(history(id)),true);window.streams.delete(id);entry.resolve();}render();};
const models={defaultModelId:'deepseek',models:[{id:'deepseek',modelName:'deepseek-flash',provider:'openai',apiKey:'',baseUrl:'https://deepseek.example.invalid/v1',hasApiKey:true,maxContextTokens:128000,maxCompletionTokens:8000},
  {id:'gpt',modelName:'gpt-6-astra',provider:'openai',apiKey:'',baseUrl:'https://api.example.invalid/v1',hasApiKey:true,maxContextTokens:400000,maxCompletionTokens:8000}]};
const call=async()=>models;
let current='a',language='zh',theme='dark',refreshing=false;
window.setRecoveryFixture=origin=>{selectedTasks[current]=tasks[current]={...taskFor(current),origin,status:'failed',terminal:true};render();return selectedTasks[current].taskId;};
window.showCompactionFailure=(id,lang,errorMessage='context_compaction_required',overrides={})=>{
  const task=tasks[id]={...taskFor(id),origin:'subagent',status:'failed',terminal:true,errorMessage,...overrides};
  const messageId='subagent_message_'+id;
  history(id).push({id:messageId,messageId,role:'user',conversationId:id,turnId:task.childTurnId,content:task.requestPrompt,createdAt:now(),metadata:{subagentAuthor:'parent'}},
    {id:'progress-'+id,role:'assistant',conversationId:id,turnId:task.childTurnId,content:'Index already built.',createdAt:now(),metadata:{status:'completed'}},
    {id:'msg_guide_'+id,role:'user',conversationId:id,turnId:task.childTurnId,content:'Keep the completed index.',createdAt:now(),
      metadata:{turn_guidance:true,guidance_delivery:'sent',subagent_author:'user'}},
    {id:'answer-'+id,role:'assistant',conversationId:id,turnId:task.childTurnId,content:'Saved progress.',status:'failed',
      createdAt:now(),metadata:{status:'failed',stop_reason:'context_compaction_required',transcript_kind:'assistant_final'}});
  window.show(id,lang);
};
window.setRefreshing=value=>{refreshing=value;render();};
window.setAgentConfiguration=kind=>{
  tasks[current]={...taskFor(current),agentProfileId:kind==='id-only'?'registered:missing':kind?'registered:fixture':undefined,
    agentConfiguration:kind==='versioned'?{id:'fixture',name:'Fixture config',revision:3}:undefined};
  render();
};
window.recoveryHistory=()=>JSON.stringify(history(current));
window.recoveryRequests=[];
window.setParentBusy=busy=>{window.parentBusy=busy;render();};
window.holdRecoveryCheck=()=>{window.recoveryGate=new Promise(resolve=>{window.releaseCheck=()=>{window.recoveryGate=null;resolve()}});};
const readTasks=async()=>{
  if(window.recoveryGate)await window.recoveryGate;
  return [...Object.values(tasks),...Object.values(parentQueues)].map(task=>
    task.childSessionId===window.staleChild ? {...task,...window.staleFields} : task);
};
window.approvalWait=(authority)=>{
  const task=taskFor(current), revision=(task.raw.revision??0)+1;
  const observation={contextId:task.childSessionId,taskId:task.taskId,cursor:revision,state:authority?'input_required':'working',
    progress:{phase:authority?'waiting':'tools',text:'',completedActions:0,failedActions:0},
    interactions:authority?[{contextId:task.childSessionId,taskId:task.taskId,interactionId:'approval',kind:'permission',text:'Access a fixture',
      actionDigest:'sha256:'+'a'.repeat(64),operations:['write'],resources:[{kind:'file',value:'fixture'}],
      authority,decisions:['allow_once','deny'],createdAt:now()}]:[]};
  tasks[current]={...task,raw:{...task.raw,revision,observation},updatedAt:now()};
  window.dispatchEvent(new CustomEvent('cardbush:subagent-dispatch',{detail:{parentSessionId:'parent',childSessionId:current,taskId:task.taskId}}));
};
window.queueParentFollowup=id=>{const previous=taskFor(id);parentQueues[id]={...previous,taskId:'parent-queued-'+id,childTurnId:'parent-followup-queued-'+id,
  requestPrompt:'父代理排队追加：等当前检查完成后再生成报告。',createdAt:now(),updatedAt:now(),raw:{queuedAfterTaskId:previous.taskId,resumedFromTaskId:previous.taskId}};
  window.dispatchEvent(new CustomEvent('cardbush:subagent-dispatch',{detail:{parentSessionId:'parent',childSessionId:id,taskId:parentQueues[id].taskId}}));};
window.startParentFollowup=id=>{window.finish(id);selectedTasks[id]??=taskFor(id);const next=parentQueues[id];delete parentQueues[id];
  tasks[id]={...next,updatedAt:now(),raw:{...next.raw,executionStartedAt:now()}};render();
  window.dispatchEvent(new CustomEvent('cardbush:subagent-dispatch',{detail:{parentSessionId:'parent',childSessionId:id,taskId:next.taskId}}));};
window.parentFollowup=(id,notify)=>{const previous=taskFor(id);selectedTasks[id]??=previous;tasks[id]={...previous,taskId:'resumed-'+crypto.randomUUID(),childTurnId:'parent-followup-'+crypto.randomUUID(),requestPrompt:'父代理追加：请在报告后补充操作建议。',status:'running',terminal:false,createdAt:now(),updatedAt:now(),raw:{resumedFromTaskId:previous.taskId}};render();if(notify)window.dispatchEvent(new CustomEvent('cardbush:subagent-dispatch',{detail:{parentSessionId:'parent',childSessionId:id,taskId:tasks[id].taskId}}));};
const parentGuidance=new Map();
window.appendParentGuidance=(id,applied=false)=>{
  const request=window.streams.get(id).request,turnId=request.turnId;
  const event=parentGuidance.get(id)??{sessionId:id,turnId,requestId:'request-'+turnId,eventId:'queued-'+id,sequence:10,createdAt:now(),kind:'guidance_queued',
    payload:{messageId:'parent-guidance-'+id,content:'追加要求：增强双 11 活动感，保留原有运镜。',createdAt:now(),queueDepth:1,metadata:{subagentAuthor:'parent',guidance_mode:'interrupt_and_continue'}}};
  parentGuidance.set(id,event);
  if(!applied){request.onExecution?.(guidanceQueuedUpdate(event));return;}
  const message=guidanceQueuedUpdate(event).guidanceMessage;
  if(!history(id).some(item=>item.id===message.id))history(id).push({...message,status:'sent',metadata:{...message.metadata,guidance_delivery:'sent'}});
  request.onExecution?.({...guidanceAppliedUpdate({...event,eventId:'applied-'+id,sequence:11,kind:'guidance_applied',payload:{messageId:message.id,queueDepth:0,afterRound:1,previousAssistantMessageId:'live-'+turnId}}),guidanceMessage:message});
};
const remoteChart='/project/remote-child-chart.html';
window.remoteChartReads=[];
const remoteHost={id:'rich-remote',sessionId:'rich-remote',environmentId:'fixture-remote',runtime,
  fileReferencePath:path=>path===remoteChart?path:undefined, openFile:()=>{},
  previewFile:async path=>{window.remoteChartReads.push(path);
    if(path!==remoteChart)throw Error('Unexpected remote preview: '+path);
    return {source:'data:text/html,'+encodeURIComponent('<!doctype html><main>Remote child chart</main>'),dispose(){}};}};
window.show=(id,lang='zh',mode='dark')=>{current=id;language=lang;theme=mode;taskFor(id);render();};
render=()=>root.render(<div className={'app theme-'+theme} style={{height:'100vh',width:'100%',display:'flex'}}><main style={{flex:1,padding:32}}>主会话保持在这里</main><aside style={{width:620,height:'100%',borderLeft:'1px solid var(--border)'}}><SubagentConversationView recovery={{busy:!!window.parentBusy,draft:text=>{window.recoveryDraft=text},resume:async text=>{window.recoverySent=text;window.recoveryRequests.push(text);return !window.rejectResume}}} key={current} task={selectedTasks[current]??taskFor(current)} parentSessionId="parent" language={language} active theme={theme} refresh={async()=>render()} refreshing={refreshing} error="" runtime={runtime} base={base} host={current===remoteHost.id?remoteHost:undefined} call={call} readTasks={readTasks}/></aside></div>);
window.show('a');
`;
try {
  const result = await build({ configFile:false,logLevel:'warn',esbuild:{jsx:'automatic'},define:{'process.env.NODE_ENV':'"development"'},plugins:[{name:'subagent-conversation-fixture',resolveId(id){if(id.endsWith('__child_fixture__.tsx'))return '\0child-fixture.tsx';},load(id){if(id==='\0child-fixture.tsx')return source;}}],build:{outDir:directory,emptyOutDir:false,minify:false,lib:{entry:resolve('__child_fixture__.tsx'),formats:['es'],fileName:()=> 'fixture.js'}}});
  const outputs=(Array.isArray(result)?result:[result]).flatMap(item=>item.output);
  await writeFile(join(directory,'index.html'),`<!doctype html><html><head><meta charset="utf-8">${outputs.filter(item=>item.type==='asset'&&item.fileName.endsWith('.css')).map(item=>`<link rel="stylesheet" href="${item.fileName}">`).join('')}</head><body><div id="root"></div><script type="module" src="fixture.js"></script></body></html>`);
  const require=createRequire(import.meta.url),env={...process.env};delete env.ELECTRON_RUN_AS_NODE;delete env.NODE_OPTIONS;
  const run=spawnSync(require('electron'),['scripts/test-subagent-conversation-ui-worker.cjs',directory],{env,windowsHide:true,stdio:'inherit',timeout:60000});
  assert.equal(run.status,0,String(run.error??'Subagent conversation UI failed'));
} finally {
  const target = resolve(directory);
  assert.ok(target.startsWith(parent + sep + 'subagent-conversation-ui-'));
  await rm(target, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
}
