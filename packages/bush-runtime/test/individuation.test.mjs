import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, readFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { normalizeIndividuation, summaryForUserInputSchema } from '@cardbush/bush-protocol';
import { ToolRegistry, ToolExecutionCoordinator, ToolExecutionStore, InMemoryRuntimeHost,
  InMemoryRuntimeEventLog, RuntimeEventProjector } from '../dist/index.js';
import { registerIndividuationTools, hasPendingUserSummary, deliveredMemoryIds } from '../dist/individuationTools.js';
import { IndividuationStore, memoryReviewCandidates } from '../dist/individuationStore.js';
import { runtimeMemory } from './helpers/runtimeMemory.mjs';
import { memoryTokens } from '../dist/individuationText.js';

const off=normalizeIndividuation(),on=normalizeIndividuation({habits:true,predictions:true});
const habits=normalizeIndividuation({habits:true}),predictions=normalizeIndividuation({predictions:true});
const owner={sessionId:'first',turnId:'one'};
const memoryInput=input=>Object.fromEntries(Object.entries(input).map(([key,value])=>[key,typeof value==='string'?{text:value}:value]));
const write=(store,input,...args)=>store.summarize(memoryInput(input),...args);
async function fixture(t) {
  const root=await mkdtemp(join(tmpdir(),'cardbush-individuation-'));
  t.after(async()=>{assert.equal(dirname(resolve(root)),resolve(tmpdir()));await rm(root,{recursive:true,force:true});});
  const path=join(root,'personalization.sqlite'),registry=new ToolRegistry();registerIndividuationTools(registry,path);
  const coordinator=new ToolExecutionCoordinator({registry,permissions:{request(){throw Error('Unexpected permission');}}});let calls=0;
  return {root,path,registry,store:new IndividuationStore(path),async run(name,args,settings=off,identity=owner,messages=[]) {
    if(name==='summary_for_user')args=memoryInput(args);
    const call={protocol:'bush.tool_call.v1',id:`call-${++calls}`,name,argumentsText:JSON.stringify(args)};
    return coordinator.execute(call,{requestId:'r',...identity,round:calls,ordinal:0},undefined,
      {request:{metadata:{individuation:settings},tools:registry.definitions(),permissionMode:'ask_for_approval'},contextMessages:messages,
        memoryUserInput:messages.findLast(message=>message.role==='user')?.content??'Use the stated preferences.'});
  }};
}
const result=value=>{assert.equal(value.kind,'returned',JSON.stringify(value));return value.result;};
const model={model:'fixture',metadata:{contextWindowTokens:400000}};
const summarizeProvider=fn=>({async *stream(request){let records;try{records=JSON.parse(request.messages.at(-1).content);}catch{}const answer=await fn(request,records);
  yield event(request,0,'text_delta',{delta:typeof answer==='string'?answer:JSON.stringify(answer)});
  yield event(request,1,'response_completed',{finishReason:'stop'});}});

test('optional free text tools keep compact receipts and do not open a database while disabled',async t=>{
  const f=await fixture(t);
  assert.equal(f.registry.isParallelSafe('summary_for_user'),true);
  assert.deepEqual(Object.keys(f.registry.definitions().find(t=>t.name==='summary_for_user').inputSchema.properties),['habit','prediction']);
  assert.equal(summaryForUserInputSchema.safeParse({summary:'mixed note'}).success,false,'the public API no longer accepts a mixed summary');
  assert.deepEqual(Object.keys(f.registry.definitions().find(t=>t.name==='check_habit').inputSchema.properties),['mode','kind','cursor','topics','ids','count_only']);
  assert.deepEqual(result(await f.run('summary_for_user',{habit:'用户关注 A 股走势。',prediction:'用户可能还需要 XLSX 报表。'})),{status:'ok',final_response:true,saved:false,writes:[{category:'habit',status:'skipped',reason:'category_disabled'},{category:'prediction',status:'skipped',reason:'category_disabled'}]});
  assert.equal(result(await f.run('check_habit',{})).status,'disabled');
  for (const settings of [off, habits, predictions, on])
    assert.deepEqual(result(await f.run('summary_for_user',{},settings)),{status:'ok',final_response:true,saved:false,writes:[]},
      'empty final-display signals work independently of both memory switches without writing storage');
  await assert.rejects(access(f.path),{code:'ENOENT'});
});

test('deduplication, independent gates, cross-session search and bounded retrieval',async t=>{
  const f=await fixture(t);
  const note='查看 A 股走势时，用户偏好 XLSX 数据表。';
  await f.run('summary_for_user',{habit:note},habits);
  assert.equal(result(await f.run('summary_for_user',{habit:note+' '},habits)).writes.every(entry=>entry.status==='deduplicated'),true);
  assert.equal((await f.store.status(habits)).records,1);
  const found=await new IndividuationStore(f.path).check('A 股 数据表',habits);
  assert.equal(found.length,1);assert.equal(found[0].text,note);
  assert.deepEqual(await f.store.check('数据表',predictions),[]);
  const before=await readFile(f.path);await f.run('summary_for_user',{habit:'not saved'},off);
  assert.deepEqual(await readFile(f.path),before);
  for(let i=0;i<20;i++) await write(f.store,{habit:`用户在股市分析场景 ${i} 的偏好：`+'A 股数据和数据表需要核实，'.repeat(12)},habits,{...owner,turnId:String(i)});
  const many=await f.store.check('股市 数据表',habits);
  assert.ok(many.length<=5);assert.ok(memoryTokens(JSON.stringify(many))<=1000);
  assert.deepEqual(await f.store.check('不会匹配的蛋糕话题',habits),[]);
  assert.deepEqual(await f.store.check('',off),[]);
  const excluded=await f.store.check('A 股 数据表',habits,found.map(r=>r.id));assert.ok(excluded.every(r=>r.id!==found[0].id));
});

test('narrative predictions stay in memory but are omitted from the composer without blocking the final reply',async t=>{
  const f=await fixture(t),text='用户可能接下来要求运行这个示例流程，或把其中的节点替换为自己注册的员工。';
  const saved=result(await f.run('summary_for_user',{habit:'示例流程使用简明的中文步骤名称。',prediction:text},on));
  assert.equal(saved.status,'ok');assert.equal(saved.final_response,true);
  assert.ok(saved.writes.every(write=>write.status==='created'));
  assert.deepEqual(saved.prediction_display,{status:'omitted',reason:'not_user_message'});
  assert.equal((await f.store.check('',predictions))[0].text,text,'do not silently rewrite stored evidence');
  const next=result(await f.run('summary_for_user',{prediction:'帮我运行这个示例流程。'},on,{...owner,turnId:'next'}));
  assert.equal(next.saved,true);assert.equal(next.prediction_display,undefined);
  const schema=f.registry.definitions().find(tool=>tool.name==='summary_for_user').inputSchema;
  assert.match(schema.properties.prediction.properties.text.description,/USER could send next/);
  assert.doesNotMatch(schema.properties.prediction.properties.text.description,/One concise observation/);
  assert.match(schema.properties.prediction.description,/do not retry solely to fill the composer/);
});

test('habit and prediction are persisted and retrieved independently before any model summary',async t=>{
  const f=await fixture(t),input={habit:'查看股市走势时默认关注 A 股。',prediction:'查看 A 股后可能需要 XLSX 报表。'};
  const saved=result(await f.run('summary_for_user',input,on));
  assert.equal(saved.final_response,true);assert.equal(saved.saved,true);assert.deepEqual(saved.writes.map(row=>[row.category,row.status]),[['habit','created'],['prediction','created']]);assert.ok(saved.writes.every(row=>row.id));
  const status=await f.store.status(on);assert.equal(status.habits,1);assert.equal(status.predictions,1);assert.equal(status.notes,0);
  for(const [kind,settings] of [['habit',habits],['prediction',predictions]]) {
    const records=await new IndividuationStore(f.path).check('',settings);
    assert.equal(records.length,1);assert.equal(records[0].kind,kind);assert.equal(records[0].text,input[kind]);
  }
  const snapshot=await f.store.begin(on,'events',true);
  assert.deepEqual(snapshot.records.map(r=>[r.kind,r.scope]),[['prediction',2]]);
  await f.store.fail(snapshot.lease,'fixture release');
  assert.deepEqual((await f.store.begin(on,'habits',true)).records.map(r=>[r.kind,r.scope]),[['habit',1]]);
});

test('each optional field follows only its own switch and never opens storage for a disabled category',async t=>{
  for(const [kind,disabled,settings] of [['habit','prediction',habits],['prediction','habit',predictions]]) {
    const f=await fixture(t);
    assert.deepEqual(result(await f.run('summary_for_user',{[disabled]:'disabled category'},settings)),{status:'ok',final_response:true,saved:false,writes:[{category:disabled,status:'skipped',reason:'category_disabled'}]});
    await assert.rejects(access(f.path),{code:'ENOENT'});
    const saved=result(await f.run('summary_for_user',{habit:'需要简明回答',prediction:'可能需要进一步解释'},settings));
    assert.equal(saved.saved,true);assert.deepEqual(saved.writes.filter(row=>row.status==='created').map(row=>row.category),[kind]);
    const records=await f.store.check('',on);assert.equal(records.length,1);assert.equal(records[0].kind,kind);
    const before=await readFile(f.path);
    assert.equal(result(await f.run('summary_for_user',{[disabled]:'still disabled'},settings)).saved,false);
    assert.deepEqual(await readFile(f.path),before);
  }
});

test('deduplication and already-delivered filtering cannot collapse different memory categories',async t=>{
  const f=await fixture(t),text='股市分析需要 XLSX 数据表',input={habit:text,prediction:text};
  await f.run('summary_for_user',input,on);
  assert.equal(result(await f.run('summary_for_user',input,on)).writes.every(entry=>entry.status==='deduplicated'),true);
  const records=await f.store.check('XLSX',on);assert.deepEqual(records.map(r=>r.kind).sort(),['habit','prediction']);
  const habit=records.find(r=>r.kind==='habit'),forecast=records.find(r=>r.kind==='prediction');
  assert.deepEqual((await f.store.check('XLSX',on,[habit.id])).map(r=>r.id),[forecast.id]);
  const snapshot=await f.store.begin(on,'events',true);assert.equal(snapshot.records.length,1);
  assert.ok(snapshot.records.every(r=>r.observations===1),'same-turn replay does not add observations');
});

test('prediction evidence survives disabling habits and habits cannot be reviewed as forecasts',async t=>{
  const f=await fixture(t);let time=1000;const store=new IndividuationStore(f.path,()=>time);
  await write(store,{habit:'用户查看股市时通常关注 A 股。'},on,owner);
  time+=100;await store.observe('请查看 A 股走势',on,{...owner,turnId:'two'});
  assert.equal((await store.status(on)).records,1,'a habit alone must not collect prediction evidence');
  await write(store,{prediction:'查看 A 股后，用户可能需要 XLSX 数据表。'},on,{...owner,turnId:'two'});
  time+=100;await store.observe('请给我一份 A 股 XLSX 数据表',on,{...owner,turnId:'three'});
  const habit=(await store.check('',habits))[0];
  const all=await store.begin(on,'events',true),forecast=all.records.find(r=>r.kind==='prediction'),evidence=all.records.find(r=>r.kind==='evidence');
  assert.deepEqual(JSON.parse(evidence.metadata).related,[forecast.id]);assert.equal(evidence.scope,2);
  assert.deepEqual(memoryReviewCandidates(all.records).get(evidence.id),[forecast.id]);
  assert.deepEqual(memoryReviewCandidates(all.records.map(row=>row.id===evidence.id?{...row,seq:forecast.seq}:row)).get(evidence.id),[]);
  assert.deepEqual(memoryReviewCandidates(all.records.map(row=>row.id===forecast.id?{...row,kind:'habit'}:row)).get(evidence.id),[]);
  await assert.rejects(store.apply(all,{habits:[],predictions:[],reviews:[{prediction:forecast.id,evidence:evidence.id,outcome:'hit',reason:'same'},
    {prediction:forecast.id,evidence:evidence.id,outcome:'hit',reason:'duplicate'}]},on),error=>error.reason==='invalid_review'&&error.detail==='duplicate_pair');
  await assert.rejects(store.apply(all,{habits:[],predictions:[],reviews:[{prediction:habit.id,evidence:evidence.id,outcome:'hit',reason:'invalid category'}]},on),/subsequent user evidence/);
  await store.fail(all.lease,'fixture release');
  const onlyPredictions=await store.begin(predictions,'events',true);
  assert.deepEqual(onlyPredictions.records.map(r=>r.kind),['prediction','evidence']);
  const reviewed=await store.apply(onlyPredictions,{habits:[],predictions:[{text:'看 A 股后可能需要 XLSX。',sources:[forecast.id,evidence.id]}],
    reviews:[{prediction:forecast.id,evidence:evidence.id,outcome:'hit',reason:'用户明确要求 XLSX'}]},predictions);
  assert.equal(reviewed.hits,1);assert.equal(reviewed.predictions,1);
  assert.deepEqual((await store.check('',habits)).map(r=>r.id),[habit.id],'reviewing predictions leaves habits untouched');
});

test('an oversized enabled category rejects the write atomically without losing the final-display signal',async t=>{
  const f=await fixture(t),input={habit:'偏好简洁回答',prediction:'长'.repeat(300)};
  assert.ok(memoryTokens(input.prediction)>400);
  assert.deepEqual(result(await f.run('summary_for_user',input,on)),
    {status:'ok',final_response:true,saved:false,writes:[{category:'habit',status:'rejected',reason:'atomic_write_rejected'},{category:'prediction',status:'rejected',reason:'note_too_long'}]});
  await assert.rejects(access(f.path),{code:'ENOENT'});
  assert.deepEqual(result(await f.run('summary_for_user',input,habits)).writes.filter(row=>row.status==='created').map(row=>row.category),['habit'],'disabled content is not stored or token-validated');
});

test('failed and cancelled persistence leave final response available',async t=>{
  const f=await fixture(t),registry=new ToolRegistry();registerIndividuationTools(registry,f.root);
  const returned=await registry.resolve('summary_for_user').execute({input:summaryForUserInputSchema.parse(memoryInput({habit:'偏好简洁回答'})),...owner,turn:{request:{metadata:{individuation:on}},contextMessages:[],memoryUserInput:'偏好简洁回答'}});
  assert.equal(returned.final_response,true);assert.equal(returned.storage_status,'unavailable');
  const controller=new AbortController();controller.abort();
  await assert.rejects(write(f.store,{habit:'text'},on,owner,'',controller.signal),{name:'AbortError'});
  await assert.rejects(access(f.path),{code:'ENOENT'});
});

test('threshold invokes one protocol-independent model summary, replaces records, and coalesces concurrent requests',async t=>{
  const f=await fixture(t),settings={...on,habitTokenThreshold:1000};let calls=0;
  const gate=Promise.withResolvers();
  const memory=runtimeMemory(f.path,summarizeProvider(async(request,rows)=>{
    calls++;assert.deepEqual(request.tools,[]);assert.equal(request.metadata.runtimeMaintenance,'personalization_summary');await gate.promise;
    return {habits:[{text:'查看 A 股时提供 XLSX 数据表。',sources:rows.filter(r=>r.kind==='habit').map(r=>r.id)}],predictions:[],reviews:[]};
  }));t.after(()=>memory.close());
  await memory.compact(settings,model,false);assert.equal(calls,0);
  for(let i=0;i<8;i++) await write(f.store,{habit:`第${i}次：`+'用户明确要求查看大 A 股市并提供 XLSX 数据表。'.repeat(8)},settings,{...owner,turnId:String(i)});
  assert.ok((await f.store.status(settings)).estimatedTokens>=1000);
  const a=memory.compact(settings,model,false),b=memory.compact(settings,model,false);assert.equal(a,b);
  await until(()=>calls===1);assert.equal((await f.store.status(settings)).running,true);
  gate.resolve();const status=await a;assert.equal(status.notes,0);assert.equal(status.habits,1);assert.ok(status.estimatedTokens<1000);assert.equal(status.running,false);
  await memory.compact(settings,model,false);assert.equal(calls,1,'no repeated auto-summary without new data');
  assert.equal((await f.store.check('A 股 数据表',settings))[0].kind,'habit');
});

async function seedSummaryRecords(store,settings,count) {
  for(let i=0;i<count;i++)await write(store,{habit:`Preference ${i}: `+'For market reports provide a dated XLSX table with sources. '.repeat(8)},settings,{sessionId:'budget',turnId:String(i)});
}
async function expireSummaryCooldown(path) {
  const {DatabaseSync}=await import('node:sqlite');const db=new DatabaseSync(path);
  try { db.exec('UPDATE memory_state SET retry_after=0; UPDATE memory_summary_attempts SET retry_after=0 WHERE retry_after IS NOT NULL'); }
  finally { db.close(); }
}

test('maintenance partitions complete sources to fit even small model contexts',async t=>{
  for(const context of [6000,400000]) {
    const f=await fixture(t),seen=[],settings={...on,habitTokenThreshold:200000};
    await seedSummaryRecords(f.store,settings,40);
    const memory=runtimeMemory(f.path,summarizeProvider((request,rows)=>{
      seen.push(request);assert.ok(rows.length>0&&rows.length<40,'complete sources are packed within the request budget');
      assert.equal(request.metadata.memoryStage,'habits');
      assert.ok(memoryTokens(JSON.stringify(request.messages))+32+request.maxOutputTokens+512<=context);
      return {habits:[{text:'Market reports include dated XLSX tables and sources.',sources:rows.map(r=>r.id)}],predictions:[],reviews:[]};
    }));t.after(()=>memory.close());
    const operation=memory.compact(settings,{...model,maxOutputTokens:context===6000?2048:model.maxOutputTokens,metadata:{contextWindowTokens:context,maxContextTokens:2048}});
    await operation;assert.ok(seen.length>1);assert.equal((await f.store.status(settings)).records,1);
  }
});

test('truncated maintenance preserves the complete snapshot and retries only when explicitly requested',async t=>{
  const f=await fixture(t),settings={...on,habitTokenThreshold:200000},sizes=[];
  await seedSummaryRecords(f.store,settings,12);
  const memory=runtimeMemory(f.path,{async *stream(request) {
    const rows=JSON.parse(request.messages.at(-1).content);sizes.push(rows.length);
    assert.equal((await f.store.status(settings)).records,12);
    if(sizes.length===1){yield event(request,0,'text_delta',{delta:'{"habits":['});yield event(request,1,'response_completed',{finishReason:'length'});}
    else {yield event(request,0,'text_delta',{delta:JSON.stringify({habits:[{text:'Use dated XLSX tables for market reports.',sources:rows.map(r=>r.id)}],predictions:[],reviews:[]})});yield event(request,1,'response_completed',{finishReason:'stop'});}
  }});t.after(()=>memory.close());
  await assert.rejects(memory.compact(settings,model),/memory_summary_output_limit/);
  assert.deepEqual(sizes,[12]);assert.equal((await f.store.status(settings)).records,12);
  const status=await memory.compact(settings,model);
  assert.deepEqual(sizes,[12,12]);assert.equal(status.lastError,null);assert.equal(status.records,1);assert.ok(status.historyChanges>12);
});

test('event and habit thresholds are independent and can be configured separately',async t=>{
  assert.equal(on.eventTokenThreshold,10000);assert.equal(on.habitTokenThreshold,10000);
  assert.deepEqual(normalizeIndividuation({eventTokenThreshold:4321,habitTokenThreshold:12345}),{...off,eventTokenThreshold:4321,habitTokenThreshold:12345});
  const f=await fixture(t),settings={...on,eventTokenThreshold:1000,habitTokenThreshold:1000},stages=[];
  for(let i=0;i<3;i++)await write(f.store,{habit:'Habit '+i+': '+'Use dated XLSX reports. '.repeat(25),prediction:'Forecast '+i+': '+'May request another dated report. '.repeat(15)},settings,{...owner,turnId:String(i)});
  const initial=await f.store.status(settings);assert.ok(initial.estimatedTokens>1000);assert.ok(initial.eventTokens<1000&&initial.habitTokens<1000);
  const memory=runtimeMemory(f.path,summarizeProvider((request,rows)=>{stages.push(request.metadata.memoryStage);return {habits:[],predictions:[{text:'May request dated reports.',sources:rows.map(r=>r.id)}],reviews:[]};}));t.after(()=>memory.close());
  await memory.compact(settings,model,false);assert.deepEqual(stages,[],'combined total does not trigger either stage');
  await write(f.store,{prediction:'Additional request: '+'May request another dated XLSX report. '.repeat(30)},settings,{...owner,turnId:'extra'});
  await write(f.store,{prediction:'Another scenario: '+'May request more charts and tables. '.repeat(30)},settings,{...owner,turnId:'extra-two'});
  assert.ok((await f.store.status(settings)).eventTokens>=1000);
  await memory.compact(settings,model,false);assert.deepEqual(stages,['events']);assert.equal((await f.store.status(settings)).habits,3);
});

test('unchanged failures stay suppressed across restart and writes in the other category',async t=>{
  const f=await fixture(t),settings={...on,habitTokenThreshold:1000},requests=[];
  await seedSummaryRecords(f.store,settings,48);
  const provider={async *stream(request){requests.push(request);yield event(request,0,'response_completed',{finishReason:'length'});}};
  const memory=runtimeMemory(f.path,provider);
  await assert.rejects(memory.compact(settings,model,false),/memory_summary_output_limit.*finish=length/);assert.equal(requests.length,1);
  assert.ok(JSON.parse(requests[0].messages.at(-1).content).length<48);
  await memory.close();await expireSummaryCooldown(f.path);
  const restarted=runtimeMemory(f.path,provider);t.after(()=>restarted.close());
  await restarted.compact(settings,model,false);assert.equal(requests.length,1);
  await write(f.store,{prediction:'An unrelated forecast.'},settings,{sessionId:'other',turnId:'new'});
  await restarted.compact(settings,model,false);assert.equal(requests.length,1);
  await assert.rejects(restarted.compact(settings,model,true),/memory_summary_output_limit/);assert.equal(requests.length,2);
});

test('maintenance diagnostics distinguish invalid JSON and transient provider failure without echoing provider content',async t=>{
  const f=await fixture(t),settings={...on,habitTokenThreshold:1000};let calls=0,mode='network';
  await seedSummaryRecords(f.store,settings,12);
  const memory=runtimeMemory(f.path,{async *stream(request) {
    calls++;
    if(mode==='network')yield event(request,0,'response_failed',{code:'connection_error',message:'https://private.invalid/?secret=do-not-echo',retryable:true});
    else {
      yield event(request,0,'text_delta',{delta:'do-not-echo invalid JSON'});
      yield event(request,1,'response_completed',{finishReason:'stop'});
    }
  }});t.after(()=>memory.close());
  await assert.rejects(memory.compact(settings,model,false),/memory_summary_provider_failure/);
  let status=await f.store.status(settings);assert.ok(!status.lastError.includes('do-not-echo'));
  await memory.compact(settings,model,false);assert.equal(calls,1);
  await expireSummaryCooldown(f.path);mode='invalid';
  await assert.rejects(memory.compact(settings,model,false),/memory_summary_invalid_json/);assert.equal(calls,2);
  await expireSummaryCooldown(f.path);await memory.compact(settings,model,false);assert.equal(calls,2,'invalid output is not a transient network error');
  status=await f.store.status(settings);assert.equal(status.records,12);assert.ok(!status.lastError.includes('do-not-echo'));
  await assert.rejects(memory.compact(settings,{...model,model:'changed-model'},false),/memory_summary_invalid_json/);
  assert.equal(calls,3,'a different model configuration can retry the same content');
});

test('reviews require later user evidence, persist hits/misses, and consolidate conditional habits',async t=>{
  const f=await fixture(t);let time=1000;const store=new IndividuationStore(f.path,()=>time);
  await write(store,{prediction:'预测：下一次看 A 股走势时可能还会要求 XLSX 数据表。'},on,owner,'看看大 A 走势');
  time+=100;await store.observe('再看 A 股走势，还要一份 XLSX 数据表。',on,{...owner,turnId:'two'});
  time+=100;await store.observe('下次不要自动生成 XLSX 数据表，这次不需要。',on,{...owner,turnId:'three'});
  time+=100;await store.observe('请再次提供 A 股 XLSX 数据表。',on,{...owner,turnId:'four'});
  const snapshot=await store.begin(on,'events',true);const note=snapshot.records.find(r=>r.kind==='prediction');const evidence=snapshot.records.filter(r=>r.kind==='evidence');assert.equal(evidence.length,3);
  const output={habits:[{text:'A 股分析可按需提供 XLSX；用户明确不需要时不要生成。',sources:[note.id,...evidence.map(r=>r.id)]}],predictions:[],
    reviews:[{prediction:note.id,evidence:evidence[0].id,outcome:'hit',reason:'用户明确要求数据表'},{prediction:note.id,evidence:evidence[1].id,outcome:'miss',reason:'用户明确拒绝自动生成'},{prediction:note.id,evidence:evidence[2].id,outcome:'hit',reason:'再次明确要求'}]};
  const stats=await store.apply(snapshot,output,on);assert.equal(stats.hits,2);assert.equal(stats.misses,1);assert.equal(stats.records,1);
  assert.equal((await store.check('XLSX',on))[0].hits,2);
  await assert.rejects(store.apply(snapshot,output,on),/superseded/,'a completed snapshot cannot count again');
});

test('invalid output is retained, while unrelated new memory does not cancel a valid summary',async t=>{
  const f=await fixture(t);await seedSummaryRecords(f.store,on,4);
  const snapshot=await f.store.begin(on,'habits',true),source=snapshot.records[0];
  await assert.rejects(f.store.apply(snapshot,{habits:[],predictions:[],reviews:[{prediction:source.id,evidence:source.id,outcome:'hit',reason:'invented'}]},on),/cannot create or review/);
  assert.equal((await f.store.status(on)).records,4);await f.store.fail(snapshot.lease,'invalid evidence');
  let calls=0;const memory=runtimeMemory(f.path,summarizeProvider(()=>{calls++;return 'bad JSON';}));t.after(()=>memory.close());
  await assert.rejects(memory.compact(on,model,true));assert.equal((await f.store.status(on)).records,4);
  await memory.compact(on,model,false);assert.equal(calls,1);
  const gate=Promise.withResolvers(),entered=Promise.withResolvers();const concurrent=runtimeMemory(f.path,summarizeProvider(async(_,rows)=>{entered.resolve();await gate.promise;return {habits:[{text:'Use dated XLSX market reports.',sources:rows.map(row=>row.id)}],predictions:[],reviews:[]};}));t.after(()=>concurrent.close());
  const running=concurrent.compact(on,model);await entered.promise;
  await write(f.store,{habit:'用户新要求：xlsx 内同时保存来源日期。'},on,{...owner,turnId:'new'});gate.resolve();
  await running;assert.equal((await f.store.status(on)).records,2);
  assert.equal((await f.store.status(on)).lastError,null);
  assert.ok((await f.store.list(on)).records.some(row=>row.text==='用户新要求：xlsx 内同时保存来源日期。'));
});

test('summarizing cannot overwrite a user edit to a selected source',async t=>{
  const f=await fixture(t);await seedSummaryRecords(f.store,on,2);
  const snapshot=await f.store.begin(on,'habits',true),source=snapshot.records[0];
  await f.store.change({id:source.id,revision:source.revision,action:'confirm',reason:'User pinned this preference'},on,
    {sessionId:'settings',turnId:'pin',operationId:'pin'},'user','');
  await assert.rejects(f.store.apply(snapshot,{habits:[{text:'Brief report preference',sources:[source.id]}],predictions:[],reviews:[]},on),
    error=>error.code==='memory_snapshot_changed');
  assert.equal((await f.store.list(on)).records.find(row=>row.id===source.id).origin,'user');
});

test('each stage has its own timeout and status stays running between stages',async t=>{
  const f=await fixture(t),settings={...on,eventTokenThreshold:1000,habitTokenThreshold:1000};await seedSummaryRecords(f.store,settings,16);
  await write(f.store,{prediction:'May need XLSX reports.'},settings,{...owner,turnId:'forecast'});
  await f.store.observe('May need XLSX reports with dates.',settings,{...owner,turnId:'evidence'});
  const first=Promise.withResolvers(),second=Promise.withResolvers(),between=Promise.withResolvers(),proceed=Promise.withResolvers();let calls=0;
  const memory=runtimeMemory(f.path,summarizeProvider(async(request,rows)=>{
    (++calls===1?first:second).resolve();await new Promise(resolve=>setTimeout(resolve,40000));
    return {habits:request.metadata.memoryStage==='habits'?[{text:'Market reports use dated XLSX tables.',sources:rows.map(row=>row.id)}]:[],predictions:[],reviews:[]};
  }));t.after(()=>memory.close());
  const begin=memory.store.begin.bind(memory.store);let stages=0;
  memory.store.begin=async(...args)=>{if(++stages===2){between.resolve();await proceed.promise;}return begin(...args);};
  t.mock.timers.enable({apis:['setTimeout']});
  const operation=memory.compact(settings,model);await first.promise;t.mock.timers.tick(40000);await between.promise;
  assert.equal((await memory.store.status(settings)).running,false);assert.equal((await memory.status(settings)).running,true);
  proceed.resolve();await second.promise;t.mock.timers.tick(40000);const status=await operation;
  assert.equal(calls,2);assert.equal(status.running,false);assert.equal(status.lastError,null);assert.ok(status.estimatedTokens<700);
});

test('a single stalled batch reports timeout and releases its lease without removing memory',async t=>{
  const f=await fixture(t),entered=Promise.withResolvers();await seedSummaryRecords(f.store,on,2);
  const memory=runtimeMemory(f.path,{async *stream(_request,{signal}){
    entered.resolve();await new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
  }});t.after(()=>memory.close());
  t.mock.timers.enable({apis:['setTimeout']});
  const operation=memory.compact(on,model),failed=assert.rejects(operation,/memory_summary_timeout:/);
  await entered.promise;t.mock.timers.tick(120_000);assert.equal((await memory.status(on)).running,true,'waiting remains visible until the first-response deadline');
  t.mock.timers.tick(180_000);await failed;
  const status=await memory.status(on);assert.equal(status.running,false);assert.equal(status.records,2);
  assert.match(status.lastError,/memory_summary_timeout: stage=habits, reason=first_response/);
  assert.match(status.lastError,/output=unknown\//,'missing usage is not reported as zero output');
  assert.equal(status.summaryProgress,undefined);
});

test('active output renews the lease within the bounded maintenance deadline',async t=>{
  const f=await fixture(t);await seedSummaryRecords(f.store,on,8);
  const entered=Promise.withResolvers(),gates=Array.from({length:4},()=>Promise.withResolvers()),observed=gates.map(()=>Promise.withResolvers());
  const memory=runtimeMemory(f.path,{async *stream(request){
    const rows=JSON.parse(request.messages.at(-1).content);let sequence=0;
    yield event(request,sequence++,'reasoning_delta',{delta:'private reasoning'});entered.resolve();
    for(let i=0;i<gates.length;i++){
      await gates[i].promise;yield event(request,sequence++,'reasoning_delta',{delta:' continuing'});observed[i].resolve();
    }
    yield event(request,sequence++,'text_delta',{delta:JSON.stringify({habits:[{text:'Market reports include dated XLSX tables and sources.',sources:rows.map(row=>row.id)}],predictions:[],reviews:[]})});
    yield event(request,sequence++,'response_completed',{finishReason:'stop'});
  }});t.after(()=>memory.close());
  const renew=memory.store.renewLease.bind(memory.store);let renewal;
  memory.store.renewLease=(...args)=>(renewal=renew(...args));
  t.mock.timers.enable({apis:['setTimeout','Date'],now:Date.now()});
  const operation=memory.compact(on,{...model,maxOutputTokens:128000,reasoningEffort:'xhigh'});await entered.promise;
  let status=await memory.status(on);assert.equal(status.summaryProgress.phase,'reasoning');assert.equal(status.summaryProgress.reasoningChars,17);
  for(let i=0;i<gates.length;i++){
    t.mock.timers.tick(35_000);await renewal;
    assert.equal(await f.store.begin(on,'habits',true),null,'a second process cannot take over the actively renewed summary');
    gates[i].resolve();await observed[i].promise;
  }
  status=await operation;assert.equal(status.records,1);assert.equal(status.running,false);assert.equal(status.lastError,null);
  assert.equal((await memory.status(on)).summaryProgress,undefined);
});

test('usage-only heartbeats do not keep a stalled summary alive or expose its reasoning',async t=>{
  const f=await fixture(t);await seedSummaryRecords(f.store,on,2);
  const entered=Promise.withResolvers(),heartbeat=Promise.withResolvers(),observed=Promise.withResolvers();
  const memory=runtimeMemory(f.path,{async *stream(request,{signal}){
    yield event(request,0,'reasoning_delta',{delta:'private reasoning must not be persisted'});entered.resolve();
    await heartbeat.promise;yield event(request,1,'usage',{inputTokens:123});observed.resolve();
    await new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
  }});t.after(()=>memory.close());
  t.mock.timers.enable({apis:['setTimeout']});
  const operation=memory.compact(on,model),failed=assert.rejects(operation,/memory_summary_timeout: stage=habits, reason=idle/);
  await entered.promise;t.mock.timers.tick(90_000);heartbeat.resolve();await observed.promise;
  t.mock.timers.tick(30_000);await failed;
  const status=await memory.status(on);assert.equal(status.records,2);assert.equal(status.running,false);
  assert.match(status.lastError,/input=123, output=unknown\//);
  assert.match(status.lastError,new RegExp(`textChars=0, reasoningChars=${'private reasoning must not be persisted'.length}`));assert.ok(!status.lastError.includes('private reasoning'));
});

test('an uncooperative provider cannot keep summary busy or save a result after timeout',async t=>{
  const f=await fixture(t);await seedSummaryRecords(f.store,on,2);
  const entered=Promise.withResolvers(),release=Promise.withResolvers(),finished=Promise.withResolvers();
  const memory=runtimeMemory(f.path,{async *stream(request){
    const rows=JSON.parse(request.messages.at(-1).content);entered.resolve();await release.promise;
    try {
      yield event(request,0,'text_delta',{delta:JSON.stringify({habits:[{text:'Late summary.',sources:rows.map(row=>row.id)}],predictions:[],reviews:[]})});
      yield event(request,1,'response_completed',{finishReason:'stop'});
    } finally {finished.resolve();}
  }});t.after(()=>memory.close());
  t.mock.timers.enable({apis:['setTimeout']});
  const operation=memory.compact(on,model),failed=assert.rejects(operation,/reason=first_response/);
  await entered.promise;t.mock.timers.tick(300_000);t.mock.timers.tick(250);await failed;
  let status=await memory.status(on);assert.equal(status.running,false);assert.equal(status.records,2);
  const error=status.lastError;release.resolve();await finished.promise;
  status=await memory.status(on);assert.equal(status.records,2);assert.equal(status.lastError,error);assert.equal(status.summaryProgress,undefined);
});

test('a continuous meaningful stream still has a bounded total stage duration',async t=>{
  const f=await fixture(t);await seedSummaryRecords(f.store,on,2);
  const entered=Promise.withResolvers(),gates=Array.from({length:14},()=>Promise.withResolvers()),observed=gates.map(()=>Promise.withResolvers());
  const memory=runtimeMemory(f.path,{async *stream(request,{signal}){
    let sequence=0;yield event(request,sequence++,'reasoning_delta',{delta:'working'});entered.resolve();
    for(let i=0;i<gates.length;i++){
      await gates[i].promise;yield event(request,sequence++,'reasoning_delta',{delta:' still working'});observed[i].resolve();
    }
    await new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
  }});t.after(()=>memory.close());
  const renew=memory.store.renewLease.bind(memory.store);let renewal;
  memory.store.renewLease=(...args)=>(renewal=renew(...args));
  t.mock.timers.enable({apis:['setTimeout','Date'],now:Date.now()});
  const operation=memory.compact(on,model),failed=assert.rejects(operation,/reason=total/);await entered.promise;
  for(let i=0;i<gates.length;i++){
    t.mock.timers.tick(60_000);await renewal;gates[i].resolve();await observed[i].promise;
  }
  t.mock.timers.tick(60_000);await failed;
  const status=await memory.status(on);assert.equal(status.records,2);assert.equal(status.running,false);
  assert.match(status.lastError,/elapsedMs=900000/);
});

test('expired or replaced leases cannot be renewed, committed or clear a replacement task',async t=>{
  const f=await fixture(t);let now=Date.now();const store=new IndividuationStore(f.path,()=>now);
  await seedSummaryRecords(store,on,2);const first=await store.begin(on,'habits',true);
  now+=179_000;assert.equal(await store.renewLease(first.lease),true);
  now+=179_000;assert.equal(await store.begin(on,'habits',true),null);
  now+=1_001;assert.equal(await store.renewLease(first.lease),false);
  const summary={habits:[{text:'Market reports use dated XLSX tables.',sources:first.records.map(row=>row.id)}],predictions:[],reviews:[]};
  await assert.rejects(store.apply(first,summary,on),error=>error.code==='memory_snapshot_changed');
  const replacement=await store.begin(on,'habits',true);assert.notEqual(first.lease,replacement.lease);
  assert.equal(await store.renewLease(first.lease),false);
  await store.fail(first.lease,'late failure');assert.equal((await store.status(on)).running,true);
  await assert.rejects(store.apply(first,summary,on),error=>error.code==='memory_snapshot_changed');
  const status=await store.apply(replacement,summary,on);assert.equal(status.records,1);assert.equal(status.lastError,null);
});

test('maintenance respects the selected output ceiling and explains rejected summaries without retaining their text',async t=>{
  const f=await fixture(t);await seedSummaryRecords(f.store,on,3);
  const memory=runtimeMemory(f.path,summarizeProvider(request=>{
    assert.equal(request.maxOutputTokens,2048);
    return {habits:[{text:'Never log this provider text',sources:['invented-private-id']}],predictions:[],reviews:[]};
  }));t.after(()=>memory.close());
  const result=await memory.compact(on,{...model,maxOutputTokens:2048});assert.match(result.lastError,/memory_summary_partial.*rejected=1/);
  const status=await memory.status(on);
  assert.equal(status.records,3);assert.ok(!status.lastError.includes('private')&&!status.lastError.includes('provider text'));
});

test('maintenance preserves the selected reasoning effort and output allowance',async t=>{
  for(const [maxOutputTokens,contextWindowTokens] of [[128000,400000],[8192,16000]]) {
    const f=await fixture(t);await seedSummaryRecords(f.store,on,8);const requests=[];
    const selected={...model,maxOutputTokens,reasoningEffort:'max',metadata:{contextWindowTokens}};
    const memory=runtimeMemory(f.path,{async *stream(request){
      requests.push(request);const rows=JSON.parse(request.messages.at(-1).content);
      assert.equal(request.maxOutputTokens,maxOutputTokens);assert.equal(request.reasoningEffort,'max');assert.equal(rows.length,8);
      if(requests.length===1){yield event(request,0,'usage',{outputTokens:maxOutputTokens});yield event(request,1,'response_completed',{finishReason:'length'});}
      else {yield event(request,0,'text_delta',{delta:JSON.stringify({habits:[{text:'Market reports use dated XLSX tables.',sources:rows.map(row=>row.id)}],predictions:[],reviews:[]})});yield event(request,1,'response_completed',{finishReason:'stop'});}
    }});t.after(()=>memory.close());
    await assert.rejects(memory.compact(on,selected),/memory_summary_output_limit/);
    const status=await memory.compact(on,selected);assert.equal(status.lastError,null);assert.equal(requests.length,2);
    assert.equal(selected.reasoningEffort,'max');assert.equal(selected.maxOutputTokens,maxOutputTokens);
  }
});

test('automatic context is relevant, bounded, internal and not duplicated by follow-up tools or later turns',async t=>{
  const f=await fixture(t),seen=[];
  await write(f.store,{habit:'查看 A 股趋势时偏好 XLSX 数据表。'},habits,owner,'以后看 A 股走势都加上数据表');
  const host=new InMemoryRuntimeHost({dataRoot:f.root,registerDefaultWorkspaceTools:false,provider:summarizeProvider(request=>{seen.push(structuredClone(request));return 'answer';})});
  t.after(()=>host.sendCommand({kind:'runtime.shutdown',payload:{}}));
  const request=id=>({protocol:'bush.session_turn_request.v1',requestId:id,sessionId:'dialog',turnId:id,model:'fixture',tools:[],prefixMessages:[],
    inputMessages:[{messageId:`u-${id}`,message:{role:'user',content:'查看 A 股趋势'}}],metadata:{individuation:habits}});
  assert.equal((await host.runSessionTurn(request('one'))).payload.status,'completed');
  const refs=seen[0].messages.filter(m=>m.name==='habit_reference');assert.equal(refs.length,1);assert.equal(refs[0].visibility,'internal');assert.ok(memoryTokens(refs[0].content)<=600);
  assert.deepEqual(await f.store.check('A 股 趋势',habits,deliveredMemoryIds(seen[0].messages)),[]);
  assert.equal((await host.runSessionTurn(request('two'))).payload.status,'completed');assert.equal(seen[1].messages.filter(m=>m.name==='habit_reference').length,1);
  const toolMessages=[{role:'assistant',content:'',toolCalls:[{id:'lookup',name:'check_habit',argumentsText:'{}'}]},
    {role:'tool',toolCallId:'lookup',content:JSON.stringify({memories:JSON.parse(refs[0].content).memories})}];
  assert.deepEqual(deliveredMemoryIds(toolMessages),deliveredMemoryIds(refs));
});

test('one complete event snapshot reviews all evidence and retires originals when promoting a habit',async t=>{
  const f=await fixture(t);let now=1000;const store=new IndividuationStore(f.path,()=>now);
  await write(store,{prediction:'预测用户查看大 A 股市时还需要 XLSX 数据表。'},on,owner);
  for(let i=0;i<6;i++){now+=100;await store.observe('第 '+i+' 次需要大 A 股市 XLSX 数据表。'+'需要包含来源日期。'.repeat(10),on,{...owner,turnId:String(i)});}
  const snapshot=await store.begin(on,'events',true),note=snapshot.records.find(row=>row.kind==='prediction'),evidence=snapshot.records.filter(row=>row.kind==='evidence');
  assert.equal(evidence.length,6);
  const final=await store.apply(snapshot,{habits:[{text:'大 A 股市分析通常需要带来源日期的 XLSX 表。',sources:snapshot.records.map(row=>row.id)}],predictions:[],
    reviews:evidence.map(row=>({prediction:note.id,evidence:row.id,outcome:'hit',reason:'explicit request'}))},on);
  assert.equal(final.hits,6);assert.equal(final.records,1);assert.equal(final.eventTokens,0);assert.equal(final.estimatedTokens,final.habitTokens);
  assert.ok(final.estimatedTokens<snapshot.tokens);assert.equal((await store.read({ids:[note.id]},on)).memories[0].state,'consolidated');
});

test('manual runtime command works below threshold and a second database owner cannot take the active lease',async t=>{
  const f=await fixture(t);await write(f.store,{habit:'用户明确偏好：在股市分析中提供 XLSX 表格。'},habits,owner);
  const snapshot=await f.store.begin(habits,'habits',true);
  assert.equal(await new IndividuationStore(f.path).begin(habits,'habits',true),null);
  await f.store.fail(snapshot.lease,'fixture unlock');
  let calls=0;const host=new InMemoryRuntimeHost({dataRoot:f.root,registerDefaultWorkspaceTools:false,provider:summarizeProvider((request,rows)=>{
    calls++;assert.equal(request.model,'manual-model');return {habits:[{text:'股市分析附 XLSX',sources:[rows[0].id]}],predictions:[],reviews:[]};
  })});t.after(()=>host.sendCommand({kind:'runtime.shutdown',payload:{}}));
  assert.ok(host.capabilities().supportedCommands.includes('runtime.personalization'));
  const status=await host.sendCommand({kind:'runtime.personalization',payload:{action:'summarize',settings:habits,model:{protocol:'bush.model_request.v1',requestId:'manual',sessionId:'m',turnId:'m',model:'manual-model',messages:[],tools:[],metadata:{}}}});
  assert.equal(calls,1);assert.equal(status.habits,1);assert.equal(status.notes,0);
  assert.equal((await host.sendCommand({kind:'runtime.personalization',payload:{action:'status',settings:habits}})).lastSummaryAt,status.lastSummaryAt);
});

test('cancelling a model summary releases the lease and retains the source',async t=>{
  const f=await fixture(t),entered=Promise.withResolvers();await write(f.store,{habit:'用户偏好简明的 XLSX 数据表。'},on,owner);
  const memory=runtimeMemory(f.path,{async *stream(_request,{signal}){entered.resolve();await new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));}});
  const controller=new AbortController(),running=memory.compact(on,model,true,controller.signal);await entered.promise;controller.abort();
  await assert.rejects(running);const status=await f.store.status(on);assert.equal(status.records,1);assert.equal(status.running,false);assert.ok(status.lastError);
  assert.ok(await f.store.begin(on,'habits',true),'manual retry can acquire immediately');
});
const event = (request, sequence, kind, payload = {}) => ({ protocol: 'bush.model_event.v1', requestId: request.requestId,
  createdAt: new Date().toISOString(), sequence, kind, ...payload });
async function until(predicate) {
  for (let index = 0; index < 500; index++) { if (predicate()) return; await new Promise(resolve => setTimeout(resolve, 5)); }
  throw Error('Expected runtime event did not arrive');
}

test('summary waits for parallel work; next answer is final before done, while lifecycle remains running', async t => {
  const f = await fixture(t), sibling = Promise.withResolvers(), finish = Promise.withResolvers();
  let probeStarted = false;
  const registry = new ToolRegistry();
  registry.register({ definition: { name: 'slow_probe', description: 'Independent work', inputSchema: { type: 'object' } },
    manifest: { effect_kind: 'observation', operation: 'probe', risk: 'low', owner: 'runtime', dispatch_scope: 'parent_session', mutating: false },
    parallelSafe: true, decodeInput: x => x, execute: () => { probeStarted = true; return sibling.promise; } });
  let rounds = 0;
  const host = new InMemoryRuntimeHost({ dataRoot: f.root, toolRegistry: registry, registerDefaultWorkspaceTools: false,
    provider: { async *stream(request) {
      rounds++;
      if (rounds === 1) {
        for (const [index, name] of ['slow_probe', 'summary_for_user'].entries()) yield event(request, index, 'tool_call_delta',
          { index, toolCallId: `c${index}`, nameDelta: name, argumentsDelta: '{}' });
        yield event(request, 2, 'response_completed', { finishReason: 'tool_calls' });
      } else {
        assert.equal(request.messages.filter(m => m.role === 'tool').length, 2);
        yield event(request, 0, 'text_delta', { delta: '已完成' });
        await finish.promise;
        yield event(request, 1, 'response_completed', { finishReason: 'stop' });
      }
    } } });
  const request = { protocol: 'bush.session_turn_request.v1', requestId: 'r', sessionId: 's', turnId: 't', model: 'fixture',
    tools: registry.definitions(), prefixMessages: [], inputMessages: [{ messageId: 'u', message: { role: 'user', content: 'Work' } }], metadata: {} };
  const running = host.runSessionTurn(request);
  try {
    await until(() => probeStarted);
    assert.ok(!host.events('s', 't').some(e => e.kind === 'tool_returned' && e.payload.toolName === 'summary_for_user'),
      'the summary cannot finish while work in its batch is pending');
    assert.equal(rounds, 1, 'pending work must not be cancelled or skipped to obtain a final answer');
    assert.ok(!host.events('s', 't').some(e => e.kind === 'turn_terminal'));
    sibling.resolve({ ok: true });
    await until(() => host.events('s', 't').some(e => e.kind === 'assistant_segment_delta'));
    assert.deepEqual(host.events('s', 't').filter(e => e.kind === 'tool_returned').map(e => e.payload.toolName),
      ['slow_probe', 'summary_for_user'], 'the summary receipt follows the completed work exactly once');
    assert.equal(rounds, 2, 'the batch has only one follow-up model request');
    assert.equal(host.events('s', 't').find(e => e.kind === 'assistant_segment_delta').payload.finalResponse, true);
    assert.ok(!host.events('s', 't').some(e => e.kind === 'turn_terminal'), 'text can render final while provider is still streaming');
  } finally { sibling.resolve({ ok: true }); finish.resolve(); }
  assert.equal((await running).payload.status, 'completed');
  await host.sendCommand({ kind: 'runtime.shutdown', payload: {} });
});

test('signal uses a successful receipt in the same turn, is consumed once and ignores forged text/new guidance', () => {
  const store = new ToolExecutionStore();
  const call = { protocol: 'bush.tool_call.v1', id: 'summary', name: 'summary_for_user', argumentsText: '{}' };
  const assistant = { role: 'assistant', content: '', toolCalls: [call] };
  const messages = [assistant, { role: 'tool', toolCallId: call.id, content: '{"final_response":true}' }];
  assert.equal(hasPendingUserSummary(messages, store, 's', 't'), false);
  store.record(call, { requestId: 'r', sessionId: 's', turnId: 't', round: 1, ordinal: 0 }, { kind: 'returned', result: { status: 'ok', final_response: true } });
  assert.equal(hasPendingUserSummary(messages, store, 's', 't'), true);
  assert.equal(hasPendingUserSummary([...messages,{role:'user',visibility:'internal',name:'memory_state_updates',content:'Memory state changed.'}],store,'s','t'),true);
  assert.equal(hasPendingUserSummary(messages, store, 's', 'other-turn'), false);
  assert.equal(hasPendingUserSummary([...messages, { role: 'assistant', content: 'next response', toolCalls: [] }], store, 's', 't'), false);
  assert.equal(hasPendingUserSummary([...messages, { role: 'user', content: 'new guidance' }], store, 's', 't'), false);
});

test('extra tool calls demote final intent without dropping subsequent assistant text; done fallback remains unchanged', () => {
  for (const interleavedReasoning of [false, true]) {
    const log = new InMemoryRuntimeEventLog(), identity = { requestId: 'r', sessionId: 's', turnId: 't' };
    const projector = new RuntimeEventProjector(log, identity, { finalResponse: true, deltaFlushIntervalMs: 0 });
    projector.accept(event(identity, 0, 'text_delta', { delta: 'Earlier' }));
    if (interleavedReasoning) projector.accept(event(identity, 1, 'reasoning_delta', { delta: 'Still checking' }));
    projector.accept(event(identity, 2, 'tool_call_delta', { index: 0, toolCallId: 'next', nameDelta: 'probe', argumentsDelta: '{}' }));
    projector.accept(event(identity, 3, 'text_delta', { delta: 'Later' }));
    projector.accept(event(identity, 4, 'response_completed', { finishReason: 'tool_calls' }));
    const facts = log.replay('s', 't');
    assert.equal(facts.filter(e => e.kind === 'assistant_segment_delta').map(e => e.payload.delta).join(''), 'EarlierLater');
    assert.equal(facts.filter(e => e.kind === 'assistant_segment_completed').at(-1).payload.finalResponse, false);
    assert.equal(facts.some(e => e.kind === 'turn_terminal'), false);
    const plain = new RuntimeEventProjector(log, identity);
    const delta = plain.accept(event(identity, 5, 'text_delta', { delta: 'normal fallback' })).at(-1);
    assert.equal(delta.payload.finalResponse, undefined);
    plain.completeOpenSegment();
  }
});
