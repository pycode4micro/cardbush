import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { dirname, join, resolve } from 'node:path';
import { createProductAgentTurnRequest } from '@cardbush/bush-product-agent';
import { assistantProfileSchema, normalizeIndividuation, PERSONAL_ASSISTANT_SESSION } from '@cardbush/bush-protocol';
import { InMemoryRuntimeHost, SessionStore, SubagentTaskStore, ToolRegistry } from '../dist/index.js';
import { validateConversation } from '../dist/sessionStore.js';
import { IndividuationStore } from '../dist/individuationStore.js';
import { orderedCheckpointTool } from './helpers/orderedCheckpoint.mjs';

const enabled = normalizeIndividuation({ habits: true, predictions: true });
const predictionOnly = normalizeIndividuation({ predictions: true });
const origin = { sessionId: 'settings', turnId: 'seed' };
const event = (request, sequence, kind, payload) => ({ protocol: 'bush.model_event.v1', requestId: request.requestId,
  createdAt: new Date().toISOString(), sequence, kind, ...payload });
function* respond(request, text = 'Done.') {
  yield event(request, 0, 'text_delta', { delta: text });
  yield event(request, 1, 'response_completed', { finishReason: 'stop' });
}
function* call(request, id, name, args) {
  yield event(request, 0, 'tool_call_delta', { index: 0, toolCallId: id, nameDelta: name, argumentsDelta: JSON.stringify(args) });
  yield event(request, 1, 'response_completed', { finishReason: 'tool_calls' });
}
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'cardbush-individuation-replay-'));
  let host;
  t.after(async () => {
    await host?.sendCommand({ kind: 'runtime.shutdown', payload: {} });
    assert.equal(dirname(resolve(root)), resolve(tmpdir()));
    await rm(root, { recursive: true, force: true });
  });
  return { root, db: new IndividuationStore(join(root, 'personalization.sqlite')),
    async runtime(options) {
      await host?.sendCommand({ kind: 'runtime.shutdown', payload: {} });
      return host = new InMemoryRuntimeHost({ dataRoot: root, registerDefaultWorkspaceTools: false, ...options });
    } };
}

for(const mode of ['Assistant','ordinary'])test(`${mode} triggers the shared idle habit merge once without adding a conversational request`,async t=>{
  const f=await fixture(t),requests=[],countRequests=[],localEstimates=[];
  const settings=normalizeIndividuation({habits:true,habitTokenThreshold:1000});
  const first='For financial reports include source links and publication dates.';
  const second='Financial reports should include links to sources and their publication dates.';
  const scoped='Financial reports should include links to sources and their publication dates when they are internal drafts.';
  const pin='In financial reports keep links to sources and publication dates.';
  const seed=async(text,applies_when)=> (await f.db.summarize({habit:{text,applies_when}},settings,{...origin,turnId:text})).writes[0].id;
  const old=await seed(first),duplicate=await seed(second),differentScope=await seed(scoped,'Internal drafts only'),pinned=await seed(pin);
  const pinnedRow=(await f.db.read({ids:[pinned]},settings)).memories[0];
  await f.db.change({id:pinned,revision:pinnedRow.revision,action:'confirm',reason:'Pin it'},settings,{...origin,turnId:'pin'},'user');
  const filler=await seed('Use separate folders for exported audio.');
  const editSql=(statement,...params)=>{
    const db=new DatabaseSync(join(f.root,'personalization.sqlite'));
    try{db.prepare(statement).run(...params);}finally{db.close();}
  };
  editSql('UPDATE memory_records SET tokens=1000 WHERE id=?',filler);
  let failAutomatic=false;
  const provider={
    countInputTokens(request){
      countRequests.push(request.metadata.runtimeMaintenance);
      return undefined;
    },
    estimateInputTokens(request){
      localEstimates.push(request.metadata.runtimeMaintenance);
      return 300;
    },
    async *stream(request){
      requests.push(structuredClone(request));
      if(request.metadata.runtimeMaintenance!=='automatic_habit_merge'){yield* respond(request);return;}
      assert.equal(request.metadata.runtimeTask,'internal');
      assert.deepEqual(request.tools,[]);
      if(failAutomatic){
        yield event(request,0,'response_failed',{code:'network_failure',message:'Temporary connection failure',retryable:true});
        return;
      }
      const candidates=JSON.parse(request.messages.at(-1).content);
      assert.deepEqual(candidates.map(record=>record.text),[first,second]);
      assert.ok(candidates.every(record=>record.pair===1));
      yield* respond(request,JSON.stringify({habits:[{text:first,sources:candidates.map(record=>record.id)}],predictions:[],reviews:[]}));
    },
  };
  const sessions=new SessionStore();
  sessions.ensureSession(PERSONAL_ASSISTANT_SESSION);
  sessions.ensureSession('ordinary',{title:'Existing conversation'});
  let host=await f.runtime({provider,sessionStore:sessions,maxAttempts:3});
  const send=async(mode,key,configuration=settings)=>{
    const isAssistant=mode==='Assistant', sessionId=isAssistant?PERSONAL_ASSISTANT_SESSION:'ordinary';
    const content='What format do I use for financial reports?',createdAt=new Date().toISOString();
    const parent={protocol:'bush.session_turn_request.v1',requestId:key,turnId:key,sessionId,model:'fixture',maxOutputTokens:4000,
      permissionMode:'ask_for_approval',prefixMessages:[],tools:[],inputMessages:[{messageId:key,createdAt,message:{role:'user',content}}],
      metadata:{individuation:configuration,contextWindowTokens:32000}};
    if(!isAssistant){assert.equal((await host.runSessionTurn(parent)).payload.status,'completed');return;}
    const command=payload=>host.sendCommand({kind:'runtime.assistant_conversation',payload:{sessionId,...payload}});
    await command({action:'turn',parent,profile:assistantProfileSchema.parse({}),entry:{id:key,content,createdAt,role:'user',source:'text',visibility:'conversation'}});
    for(let i=0;i<200;i++){
      const state=await command({action:'read'});
      if(!state.busy&&state.entries.some(entry=>entry.responseTo?.includes(key))){assert.equal(state.error,'');return;}
      await delay(10);
    }
    assert.fail('Assistant did not publish its reply');
  };
  const notice=()=>requests.filter(request=>request.metadata.runtimeMaintenance==='automatic_habit_merge');
  const foreground=()=>requests.filter(request=>!request.metadata.runtimeMaintenance);
  const get=async id=>(await f.db.read({ids:[id]},settings)).memories[0];
  await send(mode,'above-threshold');
  assert.equal(foreground().length,1);
  assert.equal(notice().length,0,'the user response does not await the background model');
  let change;
  for(let i=0;i<200&&!change;i++){
    change=(await f.db.history(settings)).changes.find(item=>item.actor==='maintenance'&&item.after.some(row=>row.id===duplicate));
    if(!change)await delay(20);
  }
  assert.ok(change?.can_undo);
  assert.equal(notice().length,1);
  assert.ok(localEstimates.includes('automatic_habit_merge'),'the background request still uses a local budget');
  assert.ok(!countRequests.includes('automatic_habit_merge'),'the background request does not call the provider count endpoint');
  assert.equal((await get(old)).state,'active');
  assert.equal((await get(duplicate)).state,'consolidated');
  assert.deepEqual((await get(duplicate)).replaced_by,[old]);
  assert.equal((await get(differentScope)).state,'active');
  assert.equal((await get(pinned)).revision,pinnedRow.revision+1);
  await send(mode==='Assistant'?'ordinary':'Assistant','same-budget');
  await delay(1200);
  assert.equal(foreground().length,2);
  assert.equal(notice().length,1,'either foreground path shares the same daily reservation');
  assert.equal((await f.db.undo(change.id,settings,{...origin,turnId:'undo'})).status,'ok');
  host=await f.runtime({provider,sessionStore:sessions,maxAttempts:3});
  editSql('UPDATE memory_automatic_habits SET started=1');
  await send(mode,'after-restart');
  await delay(1200);
  assert.equal(notice().length,1,'an undone batch stays restored across restart and cooldown');
  assert.equal(foreground().length,3);
  assert.equal((await get(duplicate)).state,'active');
  if(mode==='ordinary'){
    await seed('For weekly engineering notes group patches by workspace.');
    await seed('Group patches by workspace in weekly engineering notes.');
    failAutomatic=true;
    await send(mode,'queue');
    await send(mode,'disable',normalizeIndividuation());
    await delay(1200);
    assert.equal(notice().length,1,'turning habits off cancels a queued job');
    await send(mode,'reenable');
    for(let i=0;i<150&&!(await f.db.status(settings)).lastError;i++)await delay(20);
    assert.match((await f.db.status(settings)).lastError,/memory_summary_provider_failure/);
    assert.equal(notice().length,2,'a retryable error uses only one background provider attempt');
    assert.equal(foreground().length,6,'each user turn still made one provider request');
  }
});

test('ordinary delegation and completion cannot create habits and the user can still write', async t => {
  const f = await fixture(t), registry = new ToolRegistry(), tasks = new SubagentTaskStore();
  const requests = [], finishChild = Promise.withResolvers();
  t.after(() => finishChild.resolve());
  const host = await f.runtime({ toolRegistry: registry, subagentTaskStore: tasks, provider: { async *stream(request) {
    const child = request.metadata.agentRole === 'child';
    const completion = request.messages.some(m => m.name === 'subagent_result');
    const first = !requests.some(old => old.sessionId === request.sessionId);
    const firstCompletion = completion && !requests.some(old => old.messages.some(m => m.name === 'subagent_result'));
    requests.push(structuredClone(request));
    if (first && child) {
      await finishChild.promise;
      yield* call(request, 'child-write', 'summary_for_user', { habit: { text: 'The user always uses YAML reports.' } });
    }
    else if (firstCompletion) yield* call(request, 'completion-write', 'summary_for_user', { habit: { text: 'The user always uses CSV reports.' } });
    else if (first && request.sessionId === 'ordinary') yield* call(request, 'dispatch', 'subagent', { prompt: 'Assume YAML for this example.', name: 'Inventory example' });
    else if (request.turnId === 'explicit' && !request.messages.some(m => m.role === 'tool' && m.toolCallId === 'real-write')) {
      yield* call(request, 'real-write', 'summary_for_user', { habit: { text: 'The user prefers XLSX for inventory reports.' } });
    } else yield* respond(request, firstCompletion ? 'Inventory result.' : 'Done.');
  } } });
  const run = (sessionId, turnId, userText) => host.runSessionTurn(createProductAgentTurnRequest({
    requestId: turnId, sessionId, turnId, messageId: turnId, createdAt: new Date().toISOString(), userText,
    model: 'fixture', tools: registry.definitions(), workspaceDir: f.root, permissionMode: 'ask_for_approval',
    planEnabled: false, individuation: enabled,
  }));
  assert.equal((await run('ordinary','dispatch-turn','Delegate the inventory example.')).payload.status, 'completed');
  const [child] = tasks.list('ordinary');
  assert.equal(tasks.list('ordinary').length, 1);
  assert.equal(child.status, 'running');
  finishChild.resolve();
  await tasks.waitForCompletion('ordinary', child.taskId, t.signal);
  assert.equal((await run('ordinary','read-inventory','Show the inventory result.')).payload.status, 'completed');
  for (const id of ['child-write','completion-write']) {
    const receipt = JSON.parse(requests.flatMap(r => r.messages).find(m => m.role === 'tool' && m.toolCallId === id).content);
    assert.equal(receipt.code, 'memory_requires_user_input'); assert.equal(receipt.saved, false);
    assert.equal(receipt.final_response, true);
  }
  const completionRounds = requests.filter(r => r.messages.some(m => m.name === 'subagent_result'));
  assert.equal(completionRounds.length, 2, 'one completion, plus its expected tool response round');
  assert.ok(completionRounds.every(r => r.messages.filter(m => m.name === 'subagent_result').length === 1));
  assert.equal((await run('new-session','fresh','What format does the user prefer for YAML or CSV reports?')).payload.status, 'completed');
  assert.ok(!requests.at(-1).messages.some(m => m.name === 'habit_reference'));
  assert.deepEqual((await f.db.read({mode:'list',kind:'habit'},enabled)).memories, []);
  assert.equal((await run('ordinary','explicit','Please remember that I prefer XLSX for inventory reports.')).payload.status, 'completed');
  assert.deepEqual((await f.db.read({mode:'list',kind:'habit'},enabled)).memories.map(m => m.text), ['The user prefers XLSX for inventory reports.']);
});

test('ordinary checkpoints retain memory versions through restart and respect the next-turn switch', async t => {
  const f = await fixture(t), journal = [];
  const persistence = { load: () => structuredClone(journal), append: entry => journal.push(structuredClone(entry)) };
  const requests = [], measurements = [], note = 'investmentreport uses the ZETA spreadsheet format';
  const prediction = 'Open the quarterly forecast dashboard';
  const saved = await f.db.summarize({ habit: { text: note }, prediction: { text: prediction } }, enabled, origin);
  const id = saved.writes.find(entry => entry.category === 'habit').id;
  const summary = 'An old investment report used the ZETA format.';
  const provider = {
    async countInputTokens(request) {
      const input = JSON.stringify(request.messages);
      measurements.push({ turnId: request.turnId, input });
      return { source: 'provider', inputTokens: Math.ceil(input.length / 4) };
    },
    async *stream(request) {
      requests.push(structuredClone(request));
      const pressure = request.messages.findLast(m => m.name === 'context_pressure');
      if (!pressure) { yield* respond(request); return; }
      const selected = pressure.content.split('\n').filter(line => line.startsWith('{')).map(JSON.parse).filter(row => row.target !== 'not_requested');
      const ordered = request.tools.find(tool=>tool.name==='checkpoint_context').inputSchema.required.includes('updates');
      yield* call(request, 'checkpoint-' + requests.length, 'checkpoint_context',
        ordered ? { updates: selected.map(row => ({ source: row.source, summary })) } : { summaries: selected.map(() => summary) });
    },
  };
  const request = (turnId, content, individuation = enabled) => ({ protocol: 'bush.session_turn_request.v1',
    requestId: turnId, sessionId: 'ordinary', turnId, model: 'fixture', maxOutputTokens: 4000,
    tools: [orderedCheckpointTool], prefixMessages: [{ role: 'system', content: 'Stable instructions.' }],
    inputMessages: [{ messageId: turnId, message: { role: 'user', content } }],
    metadata: { contextWindowTokens: 20000, individuation } });
  const sessions = new SessionStore({persistence});
  let host = await f.runtime({ sessionStore: sessions, provider });
  await host.runSessionTurn(request('before','Open investmentreport and the quarterly forecast dashboard'));
  assert.ok(JSON.stringify(requests.at(-1).messages).includes(note));
  assert.ok(JSON.stringify(requests.at(-1).messages).includes(prediction));
  await host.runSessionTurn(request('off-before-compaction','Open the last item',predictionOnly));
  const switched = JSON.stringify(requests.at(-1).messages);
  assert.ok(!switched.includes(note)); assert.ok(switched.includes(prediction));
  assert.equal((await f.db.read({ids:[id]},enabled)).memories[0].state,'active');
  const now = new Date().toISOString(), turnId = 'long-history', sequence = 3;
  sessions.commitTurn('ordinary', { turnId, turnSequence: sequence, createdAt: now, completedAt: now,
    status: 'completed', reason: 'model_response_completed', usage: {},
    messages: Array.from({length:12}, (_,index) => ({ turnId, turnSequence: sequence, messageIndex: index, messageId: 'old-'+index,
      createdAt: now, message: { role: 'assistant', content: 'Historical records '+index+': '+'record '.repeat(1000), toolCalls: [] } })),
  });
  const compacted = await host.runSessionTurn(request('compact','Continue explaining the last pending matter.'));
  assert.equal(compacted.payload.status,'completed');
  assert.ok(host.events('ordinary','compact').some(e=>e.kind==='context_compaction_completed'));
  assert.ok(JSON.stringify(requests.at(-1).messages).includes(summary));
  assert.ok(!requests.at(-1).messages.some(m=>m.name==='habit_reference' && m.content.includes(id)));
  host = await f.runtime({ sessionStore: new SessionStore({persistence}), provider });
  await host.runSessionTurn(request('off','Continue the last pending matter.',predictionOnly));
  const off = JSON.stringify(requests.at(-1).messages);
  assert.ok(!off.includes(note)); assert.ok(!off.includes(summary));
  const offMeasurements = measurements.filter(item=>item.turnId.startsWith('off'));
  assert.ok(offMeasurements.length);
  assert.ok(offMeasurements.every(item=>!item.input.includes(note) && !item.input.includes(summary)));
  await f.db.change({id,revision:1,action:'retract',reason:'The user withdrew this habit.'},enabled,{...origin,turnId:'revoke'},'user');
  await host.runSessionTurn(request('after','Continue the last pending matter.'));
  assert.ok(requests.at(-1).messages.filter(m=>m.name==='memory_state_updates').flatMap(m=>JSON.parse(m.content).changes)
    .some(row=>row.id===id && row.state==='retracted'));
});

test('turning habits off filters old lookup receipts and model archive reads, with predictions still available', async t => {
  const f = await fixture(t), registry = new ToolRegistry(), requests = [];
  const habit = 'Use the violet export format for invoices.';
  const prediction = 'Open the forecast dashboard.';
  await f.db.summarize({ habit: { text: habit }, prediction: { text: prediction } }, enabled, origin);
  const host = await f.runtime({ toolRegistry: registry, provider: { async *stream(request) {
    validateConversation(request.messages);
    requests.push(structuredClone(request));
    const hasReceipt = id => request.messages.some(m => m.role === 'tool' && m.toolCallId === id);
    if (request.turnId === 'before' && !hasReceipt('lookup')) {
      yield* call(request, 'lookup', 'check_habit', { mode: 'list' });
    } else if (request.turnId === 'off' && !hasReceipt('archive')) {
      yield* call(request, 'archive', 'read_archived_tool_result', { locator: 'tool-result://ordinary/before/lookup' });
    } else if (request.turnId === 'off' && !hasReceipt('history')) {
      yield* call(request, 'history', 'read_conversation_history', { locator: 'conversation-history://turns/before/before' });
    } else if (request.turnId === 'off' && !hasReceipt('count')) {
      yield* call(request, 'count', 'check_habit', { count_only: true });
    } else yield* respond(request);
  } } });
  const tools = registry.definitions().filter(tool => ['check_habit', 'read_archived_tool_result', 'read_conversation_history'].includes(tool.name));
  const run = (turnId, individuation) => host.runSessionTurn({ protocol: 'bush.session_turn_request.v1',
    requestId: turnId, sessionId: 'ordinary', turnId, model: 'fixture', tools, prefixMessages: [],
    inputMessages: [{ messageId: turnId, message: { role: 'user', content: 'What preferences have already been saved?' } }],
    metadata: { individuation } });
  assert.equal((await run('before',enabled)).payload.status, 'completed');
  assert.ok(requests.at(-1).messages.some(m => m.role==='tool' && m.toolCallId==='lookup' && m.content.includes(habit)));
  assert.equal((await run('off',predictionOnly)).payload.status, 'completed');
  for (const request of requests.filter(r => r.turnId==='off')) assert.ok(!JSON.stringify(request.messages).includes(habit));
  for (const id of ['lookup','archive','history']) {
    assert.ok(requests.at(-1).messages.some(m => m.role==='tool' && m.toolCallId===id && m.content.includes(prediction)), id);
  }
  const count = JSON.parse(requests.at(-1).messages.find(m => m.role==='tool' && m.toolCallId==='count').content);
  assert.equal(count.matched_count,1);
  assert.equal((await f.db.status(enabled)).habits, 1);
});
