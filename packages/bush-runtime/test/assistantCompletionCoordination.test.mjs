import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { AssistantConversation } from '../dist/assistantConversation.js';
import { AssistantModelFailures } from '../dist/assistantModelFailure.js';
import { ConversationJournal } from '../dist/conversationJournal.js';
import { teamCompletionNotice, teamResultReference } from '../dist/teamResults.js';
import { TaskResultDelivery } from '../dist/taskResultDelivery.js';
import { RuntimeTaskTools } from '../dist/taskTools.js';
import { assistantReplyReference } from '../dist/assistantReplyReference.js';
import { ToolRegistry } from '../dist/toolRegistry.js';
import { InMemoryRuntimeHost } from '../dist/inMemoryRuntimeHost.js';
import { assistantProfileSchema, REPORT_DELIVERY_INSTRUCTIONS, PERSONAL_ASSISTANT_SESSION as id } from '@cardbush/bush-protocol';

const until = async fn => { for (let i=0;i<600;i++) { if(fn()) return; await new Promise(r=>setTimeout(r,10)); } assert.fail('timed out'); };
async function* answer(request, text) {
  const event={protocol:'bush.model_event.v1',requestId:request.requestId,createdAt:new Date().toISOString()};
  yield {...event,sequence:0,kind:'text_delta',delta:text};
  yield {...event,sequence:1,kind:'response_completed',finishReason:'stop'};
}
function fixture(t, stream, terminal=false, delegate, resultDelivery, wait, local=false, botContext, shuttingDown, extraTools=[]) {
  const root=mkdtempSync(join(tmpdir(),'assistant-completion-')), journal=new ConversationJournal(root), requests=[];
  const original={id:'request-a',role:'user',source:'text',visibility:'conversation',content:'Send my file',createdAt:new Date().toISOString(),
    ...(!local && {botSourceRef:'webhook:a'})};
  const other={...original,id:'request-b',botSourceRef:'webhook:b',content:'Unrelated sender'};
  journal.append(id,original); journal.append(id,other); journal.modelHistory(id).append([], [original.id,other.id]);
  const task={taskId:'task-a',parentSessionId:id,parentTurnId:'p',childSessionId:'c',childTurnId:'t',createdAt:original.createdAt,
    status:terminal?'completed':'running',finalResponse:'Child final report',originMessageIds:[original.id],resultWatched:true};
  const parent={protocol:'bush.session_turn_request.v1',requestId:'r',sessionId:id,turnId:'p',model:'fixture',permissionMode:'ask_for_approval',tools:[],prefixMessages:[],inputMessages:[],metadata:{}};
  if(delegate)parent.tools.push({name:'tasks',description:'Read execution facts',inputSchema:{type:'object'}});
  parent.tools.push(...extraTools);
  const tasks = [task];
  const assistant=new AssistantConversation(journal,{exists:()=>true,tasks:()=>tasks,checkpoint:()=>({}),delegate:delegate ?? (async()=>assert.fail('no forced actions')),resultDelivery,wait,botContext,shuttingDown,
    ...(delegate || extraTools.length ? { delegationTools:()=>parent.tools } : {}),
    provider:{async *stream(request,options){requests.push(request);yield* stream(request,options,requests.length);}}});
  t.after(()=>{assistant.close();rmSync(root,{recursive:true,force:true});});
  const update=(source='a',serial=1)=>assistant.command({action:'delivery-update',sessionId:id,generation:0,sourceRef:`webhook:${source}`,
    result:{deliveryId:`00000000-0000-4000-8000-${String(serial).padStart(12,'0')}`,status:'delivered',deliveryConfirmed:true,filesSent:1,textPartsSent:0}});
  return {assistant,journal,task,tasks,requests,update,parent,root,start:()=>assistant.restore(parent,assistantProfileSchema.parse({})),read:()=>assistant.command({action:'read',sessionId:id}),
    replies:()=>journal.read(id).filter(e=>e.role==='assistant')};
}

function beginDesktopTurn(f, messageId = 'local-order') {
  const entry = { id: messageId, source: 'text', role: 'user', visibility: 'conversation',
    content: 'Research the product pages and send my file', createdAt: new Date().toISOString() };
  f.assistant.command({ action: 'turn', sessionId: id, profile: assistantProfileSchema.parse({}), entry,
    parent: { ...f.parent, inputMessages: [{ messageId, message: { role: 'user', content: entry.content } }] } });
}

test('exhausted model binding preserves concurrent reports for individual retry without repeating requests or tasks', async t => {
  const providerBinding = { bindingId: 'fixture-quota', revision: 'sha256:' + '1'.repeat(64) };
  const replacement = { bindingId: 'fixture-recovery', revision: 'sha256:' + '2'.repeat(64) };
  const f = fixture(t, async function*(request) {
    if (request.providerBinding.bindingId === replacement.bindingId) {
      const result = request.messages.find(message => message.name === 'background_task_result');
      assert.equal(JSON.parse(result.content).taskId, 'task-b');
      yield* answer(request, 'Second result recovered');
      return;
    }
    yield { protocol: 'bush.model_event.v1', requestId: request.requestId, createdAt: new Date().toISOString(),
      sequence: 0, kind: 'response_failed', code: 'credit_balance_exhausted', retryable: true, message: 'Upstream error' };
  }, true, undefined, undefined, undefined, true);
  f.parent.providerBinding = providerBinding;
  f.tasks.push({ ...f.task, taskId: 'task-b', childSessionId: 'other-child', originMessageIds: ['request-b'] });
  f.start();
  await until(() => f.read().reportIssues.length === 2 && !f.read().busy);
  assert.equal(f.requests.length, 1);
  assert.deepEqual(f.replies(), []);
  const reports = new ConversationJournal(f.root).modelHistory(id).pendingReports();
  assert.deepEqual(reports.map(report => report.failureCategory), ['quota_exhausted', 'quota_exhausted']);
  const issue = f.read().reportIssues.find(report => report.taskIds.includes('task-b'));
  assert.deepEqual(issue.messageIds, ['request-b']);
  f.assistant.command({ action: 'retry', sessionId: id, reportId: issue.id, profile: assistantProfileSchema.parse({}),
    parent: { ...f.parent, providerBinding: replacement, inputMessages: [
      { messageId: 'request-b', message: { role: 'user', content: 'Unrelated sender' } }] } });
  await until(() => f.replies().length === 1 && !f.read().busy);
  assert.deepEqual(f.read().reportIssues.flatMap(report => report.taskIds), ['task-a']);
  assert.deepEqual(f.replies().map(reply => [reply.content, reply.responseTo]), [['Second result recovered', ['request-b']]]);
  assert.equal(f.requests.length, 2);
});

test('quota suppression matches the full binding revision and model and clears after recovery', () => {
  const failures = new AssistantModelFailures();
  const model = { model: 'fixture', providerBinding: { bindingId: 'fixture', revision: 'revision-a' } };
  assert.equal(failures.error(model, 'rate_limit_error'), undefined);
  assert.equal(failures.error(model, 'provider_tool_markup_as_text').category, 'tool_markup_as_text');
  assert.equal(failures.backgroundReportError(model), undefined);
  assert.equal(failures.error(model, 'credit_balance_exhausted').category, 'quota_exhausted');
  assert.equal(failures.backgroundReportError({ ...model, model: 'replacement' }), undefined);
  assert.equal(failures.backgroundReportError({ ...model, providerBinding: { ...model.providerBinding, revision: 'revision-b' } }), undefined);
  assert.equal(failures.backgroundReportError(model).category, 'quota_exhausted');
  failures.accept(model);
  assert.equal(failures.backgroundReportError(model), undefined);
});

test('a late child completion and report retry preserve a foreground quota failure for its own retry', async t => {
  const providerBinding = { bindingId: 'fixture-quota', revision: 'sha256:' + '1'.repeat(64) };
  const replacement = { bindingId: 'fixture-recovery', revision: 'sha256:' + '2'.repeat(64) };
  const f = fixture(t, async function*(request) {
    if (request.providerBinding.bindingId === replacement.bindingId) {
      yield* answer(request, request.metadata.assistantReportId ? 'Child result recovered' : 'Foreground reply recovered');
      return;
    }
    assert.equal(request.metadata.assistantReportId, undefined);
    yield { protocol: 'bush.model_event.v1', requestId: request.requestId, createdAt: new Date().toISOString(),
      sequence: 0, kind: 'response_failed', code: 'credit_balance_exhausted', retryable: false, message: 'Upstream error' };
  }, false, undefined, undefined, undefined, true);
  f.parent.providerBinding = providerBinding;
  f.start();
  beginDesktopTurn(f);
  await until(() => f.read().canRetry && !f.read().busy);
  const foregroundError = f.read().error;
  f.task.status = 'completed';
  await until(() => f.read().reportIssues.length === 1 && !f.read().busy);
  assert.equal(f.requests.length, 1, 'The failed binding was not called again for the report.');
  assert.equal(f.read().error, foregroundError);
  assert.equal(f.read().canRetry, true);
  const parent = { ...f.parent, providerBinding: replacement, inputMessages: [
    { messageId: 'local-order', message: { role: 'user', content: 'Research the product pages and send my file' } }] };
  const profile = assistantProfileSchema.parse({});
  const [issue] = f.read().reportIssues;
  f.assistant.command({ action: 'retry', sessionId: id, parent, profile, reportId: issue.id });
  await until(() => f.replies().length === 1 && !f.read().busy);
  assert.equal(f.read().error, foregroundError);
  assert.equal(f.read().canRetry, true);
  f.assistant.command({ action: 'retry', sessionId: id, parent, profile });
  await until(() => f.replies().length === 2 && !f.read().busy);
  assert.deepEqual(f.replies().map(reply => [reply.content, reply.responseTo]), [
    ['Child result recovered', ['request-a']], ['Foreground reply recovered', ['local-order']],
  ]);
  assert.equal(f.read().error, '');
  assert.deepEqual(f.read().reportIssues, []);
  assert.equal(f.requests.length, 3);
});
for (const arrival of ['already terminal before the timer', 'notified during foreground inference']) {
  test(`related evidence ${arrival} joins one foreground publication`, async t => {
    const gate = Promise.withResolvers(); let draft;
    const f = fixture(t, async function*(request,{signal},n) {
      if (n === 1) { draft = signal; await gate.promise; yield* answer(request,'Stale answer'); return; }
      assert.ok(!request.metadata.assistantReportId, 'the original loop owns the answer');
      assert.equal(request.messages.filter(m => m.name === 'background_task_result').length,1);
      yield* answer(request, '[send my file](cardbush-message:local-order)\n\nHere is the result.');
    }, false, undefined, undefined, undefined, true);
    f.task.originMessageIds=['local-order']; f.start(); t.after(gate.resolve); beginDesktopTurn(f);
    await until(()=>Boolean(draft));
    if (arrival.startsWith('already')) { f.task.status='completed'; gate.resolve(); }
    else {
      f.assistant.notifyTeamResult({id:'run',teamId:'team',parentSessionId:id,parentTurnId:'p',originMessageIds:['local-order'],
        status:'completed',workflow:{nodes:[]},nodes:[],createdAt:f.task.createdAt,updatedAt:f.task.createdAt});
      assert.equal(draft.aborted,false,'a notification must preserve a potential tool proposal'); gate.resolve();
    }
    await until(()=>f.replies().length===1 && !f.read().busy);
    const [reply]=f.replies();
    assert.equal(reply.content,'Here is the result.');
    assert.deepEqual(reply.replyTo,{messageId:'local-order',excerpt:'send my file'});
    assert.deepEqual(reply.responseTo,['local-order']); assert.equal(f.requests.length,2);
    assert.equal(f.journal.modelHistory(id).read().taskResults.length,1);
    assert.deepEqual(new ConversationJournal(f.root).read(id).at(-1).replyTo,reply.replyTo);
  });
}

test('a delayed report can paraphrase its user request without an extra model round',async t=>{
  const f=fixture(t,async function*(request){yield* answer(request,'[The file you requested](cardbush-message:request-a)\n\nReady.');},true,undefined,undefined,undefined,true);
  f.start(); await until(()=>f.replies().length===1&&!f.read().busy);
  assert.equal(f.requests.length,1); assert.equal(f.replies()[0].content,'Ready.');
  assert.deepEqual(f.replies()[0].replyTo,{messageId:'request-a',paraphrase:'The file you requested'});
});
test('two children requesting approval during the same desktop draft join one publication', async t=>{
  const gate=Promise.withResolvers(); let draft;
  const f=fixture(t,async function*(request,{signal},n){
    if(n===1){draft=signal;await gate.promise;yield*answer(request,'Obsolete draft');return;}
    assert.ok(!request.metadata.assistantReportId);
    assert.deepEqual(request.messages.filter(m=>m.name==='child_interaction').map(m=>m.content), ['Approval requested', 'Second approval requested']);
    yield*answer(request,'The action needs approval.');
  },false,undefined,undefined,undefined,true,undefined,undefined,[{name:'subagent',description:'Child actions',inputSchema:{type:'object'}}]);
  f.task.originMessageIds=['local-order'];f.task.observation={interactions:[{interactionId:'approval'}]};
  const otherChild={...f.task,taskId:'task-b',childSessionId:'child-b'};
  f.tasks.push(otherChild);
  f.start();t.after(gate.resolve);beginDesktopTurn(f);await until(()=>Boolean(draft));
  f.assistant.notifyChildInteraction(f.task,'approval','Approval requested');
  f.assistant.notifyChildInteraction(otherChild,'approval','Second approval requested');
  assert.equal(draft.aborted,false); gate.resolve();
  await until(()=>f.replies().length===1&&!f.read().busy);
  assert.equal(f.replies()[0].content,'The action needs approval.');assert.equal(f.requests.length,2);
});
test('a receipt for another desktop request does not interrupt the foreground or acquire its quote',async t=>{
  const gate=Promise.withResolvers();let draft;
  const f=fixture(t,async function*(request,{signal},n){
    if(n===1){draft=signal;await gate.promise;yield*answer(request,'Independent foreground answer');return;}
    assert.equal(request.messages.some(m=>m.name==='background_task_result'),true);
    yield*answer(request,'[unrelated](cardbush-message:local-order)\nSeparate report');
  },false,undefined,undefined,undefined,true);
  f.start();t.after(gate.resolve);beginDesktopTurn(f);await until(()=>Boolean(draft));
  f.assistant.notifyTeamResult({id:'other-run',teamId:'team',parentSessionId:id,parentTurnId:'p',originMessageIds:['request-a'],
    status:'completed',workflow:{nodes:[]},nodes:[],createdAt:f.task.createdAt,updatedAt:f.task.createdAt});
  assert.equal(draft.aborted,false);gate.resolve();
  await until(()=>f.replies().length===2&&!f.read().busy);
  assert.deepEqual(f.replies().map(e=>[e.content,e.responseTo,e.replyTo]),[
    ['Independent foreground answer',['local-order'],undefined],['Separate report',['request-a'],undefined]]);
});
test('optional reply anchors do not bind hidden, assistant or foreign messages or ordinary Markdown',()=>{
  const entry={id:'a',role:'user',source:'text',visibility:'conversation',content:'Send that file'};
  for (const source of [[],[{...entry,visibility:'internal'}],[{...entry,role:'assistant'}],[{...entry,id:'b'}],[{...entry,source:'voice'}]]) {
    assert.deepEqual(assistantReplyReference('[Send that file](cardbush-message:a)\nDone.',source),{content:'Done.'});
  }
  for(const text of ['A plain reply','[Link](https://example.com)\nDone.','```md\n[label](cardbush-message:a)\n```']){
    assert.deepEqual(assistantReplyReference(text,[entry]),{content:text});
  }
});
for (const { local, quota = false } of [{ local: false }, { local: true }, { local: true, quota: true }]) test(`${local ? 'local' : 'bridge'} ${quota ? 'quota-blocked' : 'empty'} reports retry without replaying tools and stay attached to the original task after new input`, async t => {
  let dispatches = 0, recovered = false, failedAttempts = 0, execution;
  const f = fixture(t, async function*(request, _options, round) {
    if (!request.metadata.assistantReportId) { yield* answer(request, 'New request answered'); return; }
    assert.ok(request.messages.some(message => message.name === 'background_task_result'));
    assert.ok(!request.messages.some(message => message.content.includes('Unrelated sender')));
    assert.ok(!request.messages.some(message => message.content.includes('New unrelated request') || message.content === 'New request answered'));
    if (recovered) {
      assert.equal(request.model, 'fixture-recovered');
      assert.equal(request.messages.filter(m => m.name === 'background_task_result').length, 1);
      assert.deepEqual(JSON.parse(request.messages.find(m => m.name === 'delegated_user_request').content).conversation.map(m => m.messageId), ['request-a']);
    }
    assert.notEqual(request.turnId, 'p');
    const event = { protocol: 'bush.model_event.v1', requestId: request.requestId, createdAt: new Date().toISOString() };
    if (round === 1) {
      execution = request.turnId;
      yield { ...event, sequence: 0, kind: 'tool_call_delta', index: 0, toolCallId: 'lookup', nameDelta: 'tasks',
        argumentsDelta: JSON.stringify({ action: 'list' }) };
      yield { ...event, sequence: 1, kind: 'response_completed', finishReason: 'tool_calls' };
      return;
    }
    assert.ok(request.messages.some(message => message.role === 'tool' && message.toolCallId === 'lookup'));
    if (recovered) { assert.notEqual(request.turnId, execution); yield* answer(request, 'Original report recovered'); }
    else {
      assert.equal(request.turnId, execution);
      failedAttempts++;
      if (quota) yield { ...event, sequence: 0, kind: 'response_failed', code: 'insufficient_quota', status: 429,
        retryable: false, message: 'Fixture quota exhausted.' };
      else yield { ...event, sequence: 0, kind: 'response_completed', finishReason: 'stop' };
    }
  }, true, async () => { dispatches++; return { status: 'recorded' }; }, undefined, async () => {}, local);
  f.start();
  await until(() => f.read().reportIssues.length === 1);
  const [issue] = f.read().reportIssues;
  assert.equal(failedAttempts, quota ? 1 : 3);
  assert.equal(issue.state, quota ? 'failed' : 'empty_reply');
  assert.equal(dispatches, 1);
  assert.equal(f.read().error, '');
  assert.deepEqual(issue.messageIds, ['request-a']);
  assert.deepEqual(issue.taskIds, ['task-a']);
  assert.equal(new ConversationJournal(f.root).modelHistory(id).pendingReports()[0].id, issue.id);
  const profile = assistantProfileSchema.parse({});
  f.assistant.command({ action: 'turn', sessionId: id, profile, parent: { ...f.parent, turnId: 'different', requestId: 'different',
    inputMessages: [{ messageId: 'new', message: { role: 'user', content: 'New unrelated request' } }] },
    entry: { id: 'new', source: 'text', role: 'user', content: 'New unrelated request', createdAt: new Date().toISOString() } });
  await until(() => f.replies().some(entry => entry.content === 'New request answered') && !f.read().busy);
  assert.equal(f.read().reportIssues[0].id, issue.id);
  recovered = true;
  f.assistant.command({ action: 'retry', sessionId: id, parent: { ...f.parent, model: 'fixture-recovered', inputMessages: [
    { messageId: 'new', message: { role: 'user', content: 'New unrelated request' } }] }, profile, reportId: issue.id });
  await until(() => f.replies().some(entry => entry.content === 'Original report recovered') && !f.read().busy);
  assert.deepEqual(f.replies().at(-1).responseTo, ['request-a']);
  assert.equal(dispatches, 1);
  assert.deepEqual(f.read().reportIssues, []);
});
for(const first of ['delivery','task']) test(`${first} completion absorbs a related result before publishing; late stale drafts cannot escape`,async t=>{
  const gate=Promise.withResolvers();let draftSignal;
  const f=fixture(t,async function*(request,{signal},n){
    if(n===1){draftSignal=signal;await gate.promise;yield*answer(request,'Stale draft');}
    else yield*answer(request,'Both terminal facts observed');
  },first==='task');
  t.after(gate.resolve);f.start();
  if(first==='delivery')f.update();
  await until(()=>f.requests.length===1);
  if(first==='delivery'){f.task.status='completed';f.task.finalResponse='Finished sending';}else f.update();
  await until(()=>f.requests.length===2&&!f.read().busy);
  assert.equal(draftSignal.aborted,true);gate.resolve();await new Promise(r=>setTimeout(r,30));
  assert.equal(f.replies().length,1);assert.deepEqual(f.replies()[0].responseTo,['request-a']);
  const facts=f.requests[1].messages.filter(m=>m.name==='background_task_result').map(m=>JSON.parse(m.content));
  assert.equal(facts.filter(f=>f.type==='bridge_delivery_result').length,1);
  assert.equal(facts.filter(f=>f.type==='background_task_result').length,1);
  assert.equal(f.journal.modelHistory(id).read().taskResults.length,1);
});
test('a result after publication is a legitimate later update, not text deduplication',async t=>{
  const f=fixture(t,async function*(request){yield*answer(request,'Same words');},true);f.start();
  await until(()=>f.replies().length===1&&!f.read().busy);f.update();
  await until(()=>f.replies().length===2&&!f.read().busy);
  assert.deepEqual(f.replies().map(e=>e.content),['Same words','Same words']);
  const brief = JSON.parse(f.requests[1].messages.find(m => m.name === 'delegated_user_request').content);
  assert.deepEqual(brief.conversation.filter(message => message.role === 'assistant').map(reply => reply.messageId), [f.replies()[0].id]);
});
test('different recipients never merge into or invalidate another assignment',async t=>{
  const gate=Promise.withResolvers();let firstSignal;
  const f=fixture(t,async function*(request,{signal},n){if(n===1){firstSignal=signal;await gate.promise;}yield*answer(request,`Reply ${n}`);},true);
  t.after(gate.resolve);f.start();await until(()=>f.requests.length===1);f.update('b');
  await new Promise(r=>setTimeout(r,30));assert.equal(firstSignal.aborted,false);gate.resolve();
  await until(()=>f.replies().length===2&&!f.read().busy);
  assert.deepEqual(f.replies().map(e=>e.responseTo),[['request-a'],['request-b']]);
  assert.ok(!f.requests[0].messages.some(m=>m.content.includes('bridge_delivery_result')));
  assert.ok(!f.requests[1].messages.some(m=>m.content.includes('Reply 1') || m.content.includes('Child final report')));
});
test('restored related facts and terminal tasks enter one durable context commit',async t=>{
  const f=fixture(t,async function*(request){yield*answer(request,'Joined');},true);
  f.update();f.start();await until(()=>f.replies().length===1&&!f.read().busy);
  assert.equal(f.requests.length,1);assert.equal(f.journal.modelHistory(id).read().taskResults.length,1);
  assert.equal(f.requests[0].messages.filter(m=>m.name==='background_task_result').length,2);
});

test('Assistant receives the child receipt and its delivery policy without another verification workflow', async t => {
  const receipt = 'The chat for the intended recipient shows the sent message.';
  const f = fixture(t, async function*(request) {
    const prompt = request.messages.map(message => message.content).join('\n\n');
    assert.equal(prompt.split(REPORT_DELIVERY_INSTRUCTIONS).length - 1, 1);
    assert.ok(!request.messages.some(message => message.name === 'outcome_verification'));
    const result = request.messages.filter(message => message.name === 'background_task_result');
    assert.equal(result.length, 1);
    assert.equal(JSON.parse(result[0].content).result, receipt);
    assert.match(request.messages.find(message => message.name === 'async_task_delivery').content, /shown to the user = false/);
    yield* answer(request, '已发送。');
  }, true);
  f.task.finalResponse = receipt;
  f.start();
  await until(() => f.replies().length === 1 && !f.read().busy);
  assert.equal(f.requests.length, 1);
  assert.equal(f.replies()[0].content, '已发送。');
});

test('completion during an in-flight tool preserves that execution and joins the facts in the next model round', async t=>{
  const gate=Promise.withResolvers();let calls=0, toolSignal;
  const f=fixture(t,async function*(request,options,n){
    if(n===1){const event={protocol:'bush.model_event.v1',requestId:request.requestId,createdAt:new Date().toISOString()};
      yield {...event,sequence:0,kind:'tool_call_delta',index:0,toolCallId:'inspect-a',nameDelta:'tasks',argumentsDelta:'{"action":"list"}'};
      yield {...event,sequence:1,kind:'response_completed',finishReason:'tool_calls'};
    }else yield*answer(request,'Current facts');
  },true,async(input,signal)=>{calls++;toolSignal=signal;await gate.promise;return {status:'observed'};});
  t.after(gate.resolve);f.start();await until(()=>calls===1);f.update();
  await new Promise(r=>setTimeout(r,30));assert.equal(toolSignal.aborted,false);assert.equal(calls,1);
  gate.resolve();await until(()=>f.replies().length===1&&!f.read().busy);
  assert.equal(calls,1);assert.equal(f.requests.length,2);
  assert.ok(f.requests[1].messages.some(m=>m.role==='tool'&&m.content.includes('observed')));
  assert.equal(f.requests[1].messages.filter(m=>m.name==='background_task_result').length,2);
});

test('a team result arriving during inspect is owned by the committed receipt, not delivered again',async t=>{
  const gate=Promise.withResolvers();let inspecting=false;
  const run={id:'team-a',teamId:'team',parentSessionId:id,parentTurnId:'p',originMessageIds:['request-a'],
    status:'completed',workflow:{nodes:[]},nodes:[],createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()};
  const notice=teamCompletionNotice(run);
  const delivery = new TaskResultDelivery(), reference = teamResultReference(id, notice);
  const registry = new ToolRegistry(), tasks = new RuntimeTaskTools(async () => assert.fail('Unexpected wait'));
  tasks.addSource(() => [{ task_id: run.id, kind: 'team', status: 'running', revision: 'start', readResult: async () => {
    inspecting = true;
    await gate.promise;
    return { result: notice, status: 'completed', revision: reference.attempt, reserveResult: () => delivery.reserveReference(reference) };
  } }]);
  tasks.register(registry);
  const f=fixture(t,async function*(request,options,n){
    if(n===1){const event={protocol:'bush.model_event.v1',requestId:request.requestId,createdAt:new Date().toISOString()};
      yield {...event,sequence:0,kind:'tool_call_delta',index:0,toolCallId:'inspect-team',nameDelta:'tasks',argumentsDelta:'{"action":"inspect","task_ids":["team-a"]}'};
      yield {...event,sequence:1,kind:'response_completed',finishReason:'tool_calls'};
    }else yield*answer(request,'Observed terminal version');
  },true,async(input, signal)=>{
    const handler = registry.resolve('tasks');
    return handler.execute({ sessionId: id, turnId: 'p', signal, input: handler.decodeInput(input.nativeArguments) });
  },delivery);
  t.after(gate.resolve);f.start();await until(()=>inspecting);f.assistant.notifyTeamResult(run);gate.resolve();
  await until(()=>f.replies().length===1&&!f.read().busy);
  assert.equal(f.requests.length,2);
  assert.equal(f.requests[1].messages.filter(m=>m.name==='background_task_result').length,1);
  const receipt = JSON.parse(f.requests[1].messages.find(message => message.role === 'tool' && message.toolCallId === 'inspect-team').content);
  assert.equal(receipt.tasks[0].status, 'completed');
  assert.equal(receipt.after[run.id], reference.attempt);
  const entry=f.journal.read(id).find(e=>e.id.startsWith('team-team-a-'));
  assert.ok(f.journal.modelHistory(id).read().entryIds.has(entry.id));
  assert.deepEqual(f.journal.modelHistory(id).read().taskResults.filter(result => result.taskId === run.id), [reference]);
  f.assistant.notifyTeamResult(run);
  assert.equal(f.journal.read(id).filter(e => e.id.startsWith('team-team-a-')).length, 1);
});

for (const failB of [false, true]) test(`desktop B completes during A's tool and ${failB ? 'gets its own retry' : 'publishes despite A failing'}`, async t => {
  const toolGate = Promise.withResolvers();
  const resultDelivery = new TaskResultDelivery();
  const retrying = new Set();
  let toolCalls = 0;
  const f = fixture(t, async function*(request) {
    const facts = request.messages.filter(message => message.name === 'background_task_result').map(message => JSON.parse(message.content));
    const origins = request.metadata.assistantEventEvidence.map(item => item.id);
    const [origin] = origins;
    const isA = origin === 'request-a';
    assert.deepEqual(origins, [isA ? 'request-a' : 'local-b']);
    assert.deepEqual(facts.map(fact => fact.taskId), [isA ? 'task-a' : 'task-b']);
    const unrelatedInput = isA ? 'Unique B request' : 'Send my file';
    assert.ok(!request.messages.some(message => message.content.includes(unrelatedInput)));
    const event = { protocol: 'bush.model_event.v1', requestId: request.requestId, createdAt: new Date().toISOString() };
    const receipt = request.messages.find(message => message.role === 'tool' && message.toolCallId === 'tool-a');
    if (isA && !receipt) {
      yield { ...event, sequence: 0, kind: 'tool_call_delta', index: 0, toolCallId: 'tool-a', nameDelta: 'tasks',
        argumentsDelta: '{"action":"list"}' };
      yield { ...event, sequence: 1, kind: 'response_completed', finishReason: 'tool_calls' };
    } else if ((isA || failB) && !retrying.has(origin)) {
      yield { ...event, sequence: 0, kind: 'response_completed', finishReason: 'stop' };
    } else {
      assert.equal(Boolean(receipt), isA);
      yield* answer(request, 'Same reply text');
    }
  }, true, async () => {
    toolCalls++;
    await toolGate.promise;
    return { status: 'observed' };
  }, resultDelivery, async () => {}, true);
  t.after(toolGate.resolve);
  const profile = assistantProfileSchema.parse({});
  const origin = { id: 'local-b', source: 'text', role: 'user', content: 'Unique B request', createdAt: f.task.createdAt };
  f.journal.append(id, origin);
  f.journal.modelHistory(id).append([{ role: 'user', content: origin.content }], [origin.id]);
  const otherTask = { ...f.task, taskId: 'task-b', childSessionId: 'child-b', childTurnId: 'turn-b',
    finalResponse: 'Unique B result', originMessageIds: [origin.id], status: 'running' };
  f.tasks.push(otherTask);
  f.start();
  await until(() => toolCalls === 1);
  otherTask.status = 'completed';
  await until(() => resultDelivery.ready(id).some(task => task.taskId === otherTask.taskId));
  assert.equal(f.requests.length, 1);
  toolGate.resolve();
  await until(() => !f.read().busy);
  const issues = f.read().reportIssues;
  assert.deepEqual(issues.map(({ messageIds, taskIds }) => [messageIds, taskIds]), [
    [['request-a'], ['task-a']], ...(failB ? [[[origin.id], ['task-b']]] : []),
  ]);
  const retry = async issue => {
    const [originId] = issue.messageIds;
    retrying.add(originId);
    f.assistant.command({ action: 'retry', sessionId: id, profile, reportId: issue.id, parent: { ...f.parent,
      inputMessages: [{ messageId: origin.id, message: { role: 'user', content: origin.content } }] } });
    await until(() => f.replies().some(reply => reply.responseTo?.includes(originId)) && !f.read().busy);
  };
  if (failB) {
    await retry(issues[1]);
    assert.deepEqual(f.read().reportIssues, issues.slice(0, 1));
  }
  await retry(issues[0]);
  assert.deepEqual(f.read().reportIssues, []);
  assert.deepEqual(f.replies().map(reply => [reply.content, reply.responseTo]), [
    ['Same reply text', [origin.id]], ['Same reply text', ['request-a']],
  ]);
  assert.notEqual(f.requests.find(request => request.metadata.assistantEventEvidence[0].id === origin.id).metadata.assistantReportId,
    f.requests[0].metadata.assistantReportId);
  assert.deepEqual(f.journal.modelHistory(id).read().taskResults.map(result => result.taskId).sort(), ['task-a', 'task-b']);
  assert.equal(toolCalls, 1);
});

test('a failure before assembling desktop report context keeps its result available for retry', async t => {
  let ready = false;
  let contextReads = 0;
  const f = fixture(t, async function*(request) {
    const facts = request.messages.filter(message => message.name === 'background_task_result').map(message => JSON.parse(message.content));
    assert.deepEqual(facts.map(fact => fact.taskId), ['task-a']);
    yield* answer(request, 'Recovered result');
  }, true, undefined, undefined, undefined, true, async () => {
    contextReads++;
    if (ready) return { discovery: 'search_plugins', available: false, targets: [] };
    throw Error('Report environment unavailable');
  });
  f.start();
  await until(() => !f.read().busy);
  const [issue] = f.read().reportIssues;
  assert.deepEqual(issue.messageIds, ['request-a']);
  assert.deepEqual(issue.taskIds, ['task-a']);
  assert.equal(f.requests.length, 0);
  assert.deepEqual(f.journal.modelHistory(id).reportMessages(issue.id), []);
  ready = true;
  f.assistant.command({ action: 'retry', sessionId: id, profile: assistantProfileSchema.parse({}), reportId: issue.id, parent: { ...f.parent,
    inputMessages: [{ messageId: 'request-a', message: { role: 'user', content: 'Send my file' } }] } });
  await until(() => f.replies().length === 1 && !f.read().busy);
  assert.deepEqual(f.replies()[0].responseTo, ['request-a']);
  assert.deepEqual(f.read().reportIssues, []);
  assert.equal(contextReads, 2);
});

for (const mixed of [false, true]) test(`legacy desktop ${mixed ? 'mixed report splits by original request' : 'single report retains its own tool receipt'} on retry`, async t => {
  const f = fixture(t, async function*(request) {
    const [origin] = request.metadata.assistantEventEvidence;
    const facts = request.messages.filter(message => message.name === 'background_task_result').map(message => JSON.parse(message.content));
    assert.deepEqual(facts.map(fact => fact.taskId), [origin.id === 'request-a' ? 'task-a' : 'task-b']);
    assert.ok(!request.messages.some(message => message.content.includes('Unrelated global history')));
    assert.equal(request.messages.some(message => message.role === 'tool' && message.toolCallId === 'old-tool'), !mixed);
    yield* answer(request, 'Restored ' + origin.id);
  }, false, undefined, undefined, undefined, true);
  const history = f.journal.modelHistory(id);
  const second = { id: 'local-b', source: 'text', role: 'user', content: 'Local B', createdAt: f.task.createdAt };
  f.journal.append(id, second);
  history.append([{ role: 'user', content: 'Unrelated global history' }], [second.id]);
  const notices = (mixed ? [['notice-a', 'task-a', 'request-a'], ['notice-b', 'task-b', second.id]]
    : [['notice-a', 'task-a', 'request-a']]).map(([noticeId, taskId, origin]) => ({
    id: noticeId, source: 'task', role: 'user', visibility: 'internal', responseTo: [origin], createdAt: f.task.createdAt,
    content: JSON.stringify({ type: 'background_task_result', taskId, result: taskId, status: 'completed' }),
  }));
  notices.forEach(notice => f.journal.append(id, notice));
  const inputs = notices.map(notice => notice.id);
  history.append([
    ...notices.map(notice => ({ role: 'user', name: 'background_task_result', visibility: 'internal', content: notice.content })),
    { role: 'assistant', content: '', toolCalls: [{ id: 'old-tool', name: 'tasks', argumentsText: '{"action":"list"}' }] },
    { role: 'tool', toolCallId: 'old-tool', content: 'Prior tool receipt' },
  ], inputs, [], inputs, inputs[0], true);
  history.settleReport(inputs[0], 'empty_reply');
  const issues = f.read().reportIssues;
  assert.deepEqual(issues.map(issue => issue.id), inputs);
  assert.deepEqual(new ConversationJournal(f.root).modelHistory(id).pendingReports().map(report => report.inputIds),
    inputs.map(input => [input]));
  for (const issue of issues) {
    f.assistant.command({ action: 'retry', sessionId: id, profile: assistantProfileSchema.parse({}), reportId: issue.id, parent: { ...f.parent,
      inputMessages: [{ messageId: second.id, message: { role: 'user', content: second.content } }] } });
    await until(() => !f.read().busy);
    assert.deepEqual(f.replies().at(-1).responseTo, issue.messageIds);
  }
  assert.deepEqual(f.read().reportIssues, []);
});

test('closing an interrupted completion prevents a late provider response from publishing',async t=>{
  const gate=Promise.withResolvers();const f=fixture(t,async function*(request){await gate.promise;yield*answer(request,'Must not publish');},true);
  t.after(gate.resolve);f.start();await until(()=>f.requests.length===1);f.assistant.close();gate.resolve();
  await new Promise(r=>setTimeout(r,50));assert.equal(f.replies().length,0);
});

test('a terminal delivery received during Runtime shutdown remains pending until startup', async t => {
  let shuttingDown = false;
  const f = fixture(t, async function*(request) {
    yield* answer(request, 'Receipt reported after restart');
  }, false, undefined, undefined, undefined, false, undefined, () => shuttingDown);
  f.start();
  shuttingDown = true;
  f.update();
  assert.equal(f.read().busy, false);
  assert.equal(f.requests.length, 0);
  assert.ok(f.journal.read(id).some(entry => entry.id.startsWith('bridge-delivery-')));
  f.assistant.close();

  const journal = new ConversationJournal(f.root);
  const assistant = new AssistantConversation(journal, { exists: () => true, tasks: () => [], checkpoint: () => ({}),
    delegate: async () => assert.fail('no delivery replay'),
    provider: { async *stream(request) {
      assert.deepEqual(request.metadata.assistantEventEvidence.map(item => item.id), ['request-a']);
      yield* answer(request, 'Receipt reported after restart');
    } },
  });
  t.after(() => assistant.close());
  assistant.restore(f.parent, assistantProfileSchema.parse({}));
  await until(() => journal.read(id).some(entry => entry.content === 'Receipt reported after restart'));
  assert.deepEqual(journal.read(id).filter(entry => entry.role === 'assistant').map(reply => reply.responseTo), [['request-a']]);
});

test('a stopped task with saved execution receipts keeps its own interrupted report after restart', async t => {
  const reportGate = Promise.withResolvers();
  const f = fixture(t, async function*(request, { signal }) {
    const [origin] = request.metadata.assistantEventEvidence;
    if (origin.id === 'request-a') {
      yield* answer(request, 'A report published');
      return;
    }
    await Promise.race([reportGate.promise, new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))]);
    if (!signal.aborted) yield* answer(request, 'Late B report');
  }, true, undefined, undefined, undefined, true);
  t.after(reportGate.resolve);
  const origin = { id: 'local-b', source: 'text', role: 'user', content: 'Research B', createdAt: f.task.createdAt };
  f.journal.append(id, origin);
  f.journal.modelHistory(id).append([], [origin.id]);
  f.tasks.push({ ...f.task, taskId: 'task-b', childSessionId: 'child-b', childTurnId: 'turn-b', originMessageIds: [origin.id],
    status: 'stopped', finalResponse: '', errorMessage: 'turn_stop_requested',
    diagnostics: { receipt: { terminals: [], toolReceipts: [{ tool: 'read_file', reference: 'tool-result://child-b/turn-b/file' }] } } });
  f.start();
  await until(() => f.requests.length === 2);
  f.assistant.close();
  await until(() => !f.read().busy);
  assert.deepEqual(f.replies().map(reply => reply.responseTo), [['request-a']]);

  const journal = new ConversationJournal(f.root);
  const assistant = new AssistantConversation(journal, { exists: () => true, tasks: () => f.tasks, checkpoint: () => ({}),
    delegate: async () => assert.fail('no child task replay'),
    provider: { async *stream(request) {
      assert.deepEqual(request.metadata.assistantEventEvidence.map(item => item.id), [origin.id]);
      const facts = request.messages.filter(item => item.name === 'background_task_result').map(item => JSON.parse(item.content));
      assert.deepEqual(facts.map(fact => [fact.taskId, fact.status]), [['task-b', 'stopped']]);
      assert.equal(facts[0].receipt.toolReceipts.length, 1);
      assert.ok(!request.messages.some(item => item.content.includes('A report published')));
      yield* answer(request, 'B execution was stopped');
    } },
  });
  t.after(() => assistant.close());
  const read = () => assistant.command({ action: 'read', sessionId: id, language: 'en' });
  const [issue] = read().reportIssues;
  assert.deepEqual(issue.messageIds, [origin.id]);
  assert.deepEqual(issue.taskIds, ['task-b']);
  assert.equal(issue.state, 'interrupted');
  assert.match(issue.error, /background task stopped and its report was interrupted/);
  assert.ok(Number.isFinite(Date.parse(issue.createdAt)));
  assistant.command({ action: 'retry', sessionId: id, profile: assistantProfileSchema.parse({}), reportId: issue.id,
    parent: { ...f.parent, inputMessages: [{ messageId: origin.id, message: { role: 'user', content: origin.content } }] } });
  await until(() => journal.read(id).some(entry => entry.content === 'B execution was stopped') && !read().busy);
  assert.deepEqual(read().reportIssues, []);
  assert.deepEqual(journal.read(id).filter(entry => entry.role === 'assistant').map(reply => reply.responseTo), [['request-a'], [origin.id]]);
});

test('reopened report origins recover the bound system when no separate worker prefix exists', t => {
  const f = fixture(t, async function*() { assert.fail('reopening an origin must not invoke the model'); });
  const system = { role: 'system', content: 'Bound original policy' };
  const entry = { id: 'cold-origin', role: 'user', source: 'text', visibility: 'conversation', content: 'Original assignment', createdAt: new Date().toISOString() };
  f.journal.append(id, entry, undefined, undefined, {
    ...f.parent, prefixMessages: [system, { role: 'developer', content: 'unrelated runtime context' }],
    inputMessages: [{ messageId: 'unrelated', message: { role: 'user', content: 'private unrelated input' } }],
    metadata: { systemPolicy: { id: 'root', version: '1' } },
  });
  const restored = new ConversationJournal(f.root).reportOrigin(id, entry.id, []);
  assert.deepEqual(restored.prefixMessages, [system]);
  assert.deepEqual(restored.inputMessages, []);
  assert.deepEqual(restored.metadata.systemPolicy, { id: 'root', version: '1' });
});

test('receipt continuation starts three versioned forks with the original child policy and scoped evidence', async t => {
  const seen = [], dispatched = [], registry = new ToolRegistry();
  const child = new InMemoryRuntimeHost({ toolRegistry: registry, provider: { async *stream(req) {
    seen.push(req); yield* answer(req, 'Verified.');
  } } });
  t.after(() => child.sendCommand({ kind: 'runtime.shutdown' }));
  const subagent = registry.definitions().find(tool => tool.name === 'subagent');
  const f = fixture(t, async function*(req, _options, n) {
    if(n > 1) { yield* answer(req, 'Three checks started.'); return; }
    const event = { protocol:'bush.model_event.v1',requestId:req.requestId,createdAt:new Date().toISOString() };
    for(const [index,name] of ['Word','Taobao','Brands'].entries())
      yield {...event,sequence:index,kind:'tool_call_delta',index,toolCallId:name,nameDelta:'subagent',argumentsDelta:JSON.stringify({prompt:'Verify '+name,name})};
    yield {...event,sequence:3,kind:'response_completed',finishReason:'tool_calls'};
  }, true, async input => { const result=await child.sendCommand({kind:'runtime.realtime_agent_tool',payload:input});
    dispatched.push(result);return result; }, undefined,undefined,true,undefined,undefined,[subagent]);
  const policy={role:'system',content:'Versioned worker policy selected at dispatch'};
  const origin={...f.parent,prefixMessages:[{role:'system',content:'Parent private system'},{role:'developer',content:'Private unrelated instructions'}],
    metadata:{systemPolicy:{id:'root',version:'1'},subagentChildPrefixMessages:[policy,{role:'user',content:'Private style or attachment'}]}};
  const entry={id:'scoped-origin',role:'user',source:'text',visibility:'conversation',content:'Run three checks',createdAt:new Date().toISOString()};
  f.journal.append(id,entry,undefined,undefined,origin); f.journal.modelHistory(id).append([], [entry.id]); f.task.originMessageIds=[entry.id];
  f.start(); await until(()=>seen.length===3 && dispatched.length===3 && f.replies().length===1);
  for(const req of seen) {
    assert.deepEqual(req.messages[0], policy);
    assert.match(JSON.stringify(req.messages),/Run three checks/);
    assert.doesNotMatch(JSON.stringify(req.messages),/Unrelated sender|Parent private system|Private unrelated instructions|Private style or attachment/);
    assert.equal(req.metadata.subagentMode,'fork');
    assert.deepEqual(req.metadata.systemPolicy,origin.metadata.systemPolicy);
  }
  assert.deepEqual(f.replies()[0].responseTo,[entry.id]);
  assert.equal(f.read().reportIssues.length,0);
});
