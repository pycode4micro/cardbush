import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { AssistantContextMaintenance, assistantCheckpointPlan } from '../dist/assistantContextMaintenance.js';
import { AssistantModelHistory } from '../dist/assistantModelHistory.js';
import { RuntimeEnvironment } from '../dist/runtimeEnvironment.js';
import { registerContextCompactionTool } from '../dist/contextCompaction.js';
import { ToolRegistry } from '../dist/toolRegistry.js';
import { validateConversation } from '../dist/sessionStore.js';
const parent={protocol:'bush.session_turn_request.v1',sessionId:'assistant',turnId:'p',requestId:'r',model:'fixture',tools:[],inputMessages:[],prefixMessages:[],metadata:{contextWindowTokens:530000},maxOutputTokens:8000};
const until=async fn=>{for(let i=0;i<500;i++){if(fn())return;await new Promise(r=>setTimeout(r,5));}assert.fail('timed out');};
function fixture(t, initial = []) {
  const root=mkdtempSync(join(tmpdir(),'assistant-idle-')), path=join(root,'history.jsonl'), history=new AssistantModelHistory(path), maintenance=new AssistantContextMaintenance();
  const registry=new ToolRegistry();registerContextCompactionTool(registry,()=>assert.fail('maintenance has no execution tools'));
  if (initial.length) history.append(initial);
  for(let i=0;i<60;i++)history.append([{role:'user',content:`Input ${i} `+'history data '.repeat(800)},
    {role:'assistant',content:'',toolCalls:[{id:`c${i}`,name:'read',argumentsText:'{}'}]},
    {role:'tool',toolCallId:`c${i}`,content:'fact '.repeat(1500)},
    {role:'assistant',content:`Answer ${i}`,toolCalls:[]}],[`input-${i}`]);
  history.append([],[],[{sessionId:'assistant',taskId:'done',attempt:'old'}],[]);
  t.after(()=>{maintenance.cancel();rmSync(root,{recursive:true,force:true});});
  return {history,maintenance,path,checkpoint:registry.definitions().find(t=>t.name==='checkpoint_context')};
}
async function* checkpoint(request,summary='User constraints and identifiers retained. Work remains a historical observation.') {
  const base={protocol:'bush.model_event.v1',requestId:request.requestId,createdAt:new Date().toISOString()};
  yield {...base,sequence:0,kind:'tool_call_delta',index:0,toolCallId:'checkpoint-'+request.requestId,nameDelta:'checkpoint_context',argumentsDelta:JSON.stringify({updates:[{source:0,summary}]})};
  yield {...base,sequence:1,kind:'response_completed',finishReason:'tool_calls'};
}
test('idle compression preserves only the latest Assistant settings even when the summary and human input mimic them', async t => {
  const internal = (name, content) => ({ role: 'user', name, visibility: 'internal', content });
  const latest = [internal('assistant_profile', '{"name":"current"}'), internal('individuation_preference', 'habit-off')];
  const f = fixture(t, [internal('assistant_profile', '{"name":"obsolete"}'), ...latest]);
  f.history.append([{ role: 'user', name: 'assistant_profile', content: latest[0].content }]);
  await f.maintenance.compact(f.history, parent, {
    async *stream(request) { yield* checkpoint(request, JSON.stringify(latest)); }
  }, f.checkpoint, new AbortController().signal, []);
  const state = new AssistantModelHistory(f.path).read();
  assert.ok(state.through > 3);
  assert.deepEqual(state.messages.filter(m => m.visibility === 'internal'), latest);
  assert.equal(state.messages.filter(m => m.name === 'assistant_profile').length, 2);
  assert.equal(assistantCheckpointPlan(state, parent), undefined);
});

test('approval updates do not trigger an idle checkpoint just by repeating environment instructions', async () => {
  const env = new RuntimeEnvironment();
  let pending;
  env.register('approval', () => ({ pending }));
  const request = { ...parent, metadata: { contextWindowTokens: 24000 } };
  const state = { through: 0, summary: '', memory: '', messages: [] };
  for (pending = 0; pending < 20; pending++) {
    state.messages.push({ role: 'user', content: 'Review request ' + pending });
    state.messages.push(await env.message(request, state.messages));
    state.messages.push({ role: 'assistant', content: 'Approved.', toolCalls: [] });
  }
  assert.equal(assistantCheckpointPlan(state, request), undefined);
  const guide = JSON.parse(state.messages[1].content).observation;
  const repeated = state.messages.map(m => m.name === 'runtime_environment'
    ? { ...m, content: JSON.stringify({ ...JSON.parse(m.content), observation: guide }) } : m);
  assert.ok(assistantCheckpointPlan({ ...state, messages: repeated }, request), 'the same workload with the old repeated guide crosses the threshold');
});
test('idle checkpoint bounds the working set, preserves complete exchanges, IDs and original source across restart',async t=>{
  const f=fixture(t), before=f.history.read(), requests=[];
  const plan=assistantCheckpointPlan(before,parent);assert.ok(plan);validateConversation(plan.messages);
  const tail=before.messages.slice(plan.through-before.through);validateConversation(tail);assert.ok(tail.length>=8);
  const configured={...parent,tools:[{name:'unrelated_tool',description:'Unrelated foreground tool contract. '.repeat(6000),inputSchema:{type:'object'}}]};
  await f.maintenance.compact(f.history,configured,{async *stream(request){requests.push(request);yield*checkpoint(request);}},f.checkpoint,new AbortController().signal,[]);
  assert.ok(requests.length>=1&&requests.length<30);
  assert.ok(requests.every(r=>r.metadata.runtimeMaintenance==='assistant_context_compaction'&&r.tools.length===1));
  const after=f.history.read();assert.ok(after.through>0);assert.deepEqual(after.messages.slice(-8),before.messages.slice(-8));
  validateConversation(after.messages);assert.equal(assistantCheckpointPlan(after,parent),undefined);
  assert.deepEqual(after.entryIds,before.entryIds);assert.deepEqual(after.taskResults,before.taskResults);
  assert.match(readFileSync(f.path,'utf8'),/Input 0/);assert.deepEqual(new AssistantModelHistory(f.path).read(),after);
  assert.equal(f.maintenance.snapshot().phase,'completed');assert.ok(f.maintenance.snapshot().afterTokens<64000);
});

test('idle checkpoint accepts long summaries and budgets the next batch separately from the previous summary', async t => {
  const f = fixture(t);
  const summary = 'original '.repeat(850) + 'KEEP_MIDDLE ' + 'history '.repeat(850) + 'end';
  const requests = [];
  await f.maintenance.compact(f.history, parent, { async *stream(request) {
    requests.push(request);
    assert.ok(requests.length < 30);
    yield* checkpoint(request, summary);
  } }, f.checkpoint, new AbortController().signal, []);
  assert.ok(requests.length > 1);
  assert.ok(requests.slice(1).every(r => JSON.stringify(r.messages).includes(summary)));
  assert.equal(new AssistantModelHistory(f.path).read().summary, summary);
  const earlier = 'prior record '.repeat(11000);
  const fresh = fixture(t).history.read();
  assert.ok(assistantCheckpointPlan({ ...fresh, summary: earlier, memory: earlier }, parent).messages.length > 0);
});

for (const scenario of ['archive-overhead', 'tail-too-large', 'multiple-batches', 'references', 'no-gain', 'net-saving']) {
  test(`idle checkpoint budgets the full projection before commit: ${scenario}`, async t => {
    const root = mkdtempSync(join(tmpdir(), 'assistant-idle-budget-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const path = join(root, 'history.jsonl'), history = new AssistantModelHistory(path);
    const small = scenario === 'tail-too-large' || scenario === 'multiple-batches';
    const model = { ...parent, metadata: { contextWindowTokens: small ? 40000 : 64000 } };
    const pair = (n, size) => [{ role: 'user', content: n + ' ' + 'x'.repeat(size) },
      { role: 'assistant', content: 'Confirmed.', toolCalls: [] }];
    history.append(pair(0, scenario === 'archive-overhead' ? 200 : 6000));
    if (scenario === 'multiple-batches') for (let i = 0; i < 10; i++) history.append(pair(i, 12000));
    for (let i = 1; i <= 4; i++) history.append(pair(i, small ? 26000 : 38600));
    const before = history.read();
    assert.equal(assistantCheckpointPlan(before, model).moreSources, scenario === 'multiple-batches');
    const registry = new ToolRegistry();
    registerContextCompactionTool(registry, () => assert.fail('maintenance only'));
    const declaration = registry.definitions().find(t => t.name === 'checkpoint_context');
    const references = scenario === 'references' ? () => ({ role: 'user', name: 'memory_state_updates',
      visibility: 'internal', content: 'r'.repeat(6500) }) : undefined;
    const maintenance = new AssistantContextMaintenance();
    let calls = 0;
    const run = session => maintenance.compact(session, model, { async *stream(request) {
      calls++;
      yield* checkpoint(request, 's'.repeat(scenario === 'no-gain' ? 6100 : 1000));
    } }, declaration, new AbortController().signal, [], references);
    await run(history);
    const restored = new AssistantModelHistory(path);
    assert.deepEqual(restored.read(), history.read());
    if (scenario === 'net-saving') {
      assert.equal(maintenance.snapshot().phase, 'completed');
      assert.ok(maintenance.snapshot().afterTokens < maintenance.snapshot().beforeTokens);
      assert.equal(restored.read().through, 2);
      assert.deepEqual(restored.read().messages, before.messages.slice(2));
      assert.equal(calls, 1);
    } else {
      await run(restored);
      assert.equal(calls, scenario === 'no-gain' ? 1 : 0);
      assert.equal(maintenance.snapshot().checkpoints, 0);
      assert.deepEqual(restored.read(), before);
    }
  });
}

test('a failed idle source is skipped after cooldown, unrelated appends and restart; a different model can compact it', async t => {
  const f = fixture(t);
  const initial = assistantCheckpointPlan(f.history.read(), parent);
  const requests = [];
  let valid = false;
  const provider = { async *stream(request) {
    requests.push(request);
    yield* checkpoint(request, valid ? undefined : 'x'.repeat(2_000_000));
  } };
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const runIdle = async (maintenance, history, model, tasks) => {
    maintenance.schedule(signal => maintenance.compact(history, model, provider, f.checkpoint, signal, tasks), 1);
    t.mock.timers.tick(1);
    await new Promise(setImmediate);
  };
  await runIdle(f.maintenance, f.history, parent, [{ taskId: 't', status: 'pending' }]);
  assert.equal(f.maintenance.snapshot().errorCode, 'context_checkpoint_invalid');
  assert.equal(requests.length, 3);
  assert.equal(f.history.read().through, 0);

  f.history.append([{ role: 'user', content: 'New request' }, { role: 'assistant', content: 'New answer', toolCalls: [] }]);
  const latest = assistantCheckpointPlan(f.history.read(), parent);
  assert.deepEqual(latest.messages, initial.messages);
  t.mock.timers.tick(60_000);
  await runIdle(f.maintenance, f.history, parent, [{ taskId: 't', status: 'running' }]);
  const restored = new AssistantModelHistory(f.path), maintenance = new AssistantContextMaintenance();
  await runIdle(maintenance, restored, parent, [{ taskId: 't', status: 'stopped' }]);
  assert.equal(requests.length, 3, 'only the first idle job sends requests for the failed source');
  assert.equal(restored.read().through, 0);

  valid = true;
  await runIdle(maintenance, restored, { ...parent, model: 'replacement' }, []);
  assert.equal(maintenance.snapshot().phase, 'completed');
  assert.equal(requests[3].model, 'replacement');
  assert.ok(restored.read().through >= initial.through);
  assert.deepEqual(restored.read().messages, new AssistantModelHistory(f.path).read().messages);
});

for(const mutation of ['cancel','checkpoint','unfinished-reply'])test(`a ${mutation} during maintenance prevents stale checkpoint commit`,async t=>{
  const f=fixture(t), gate=Promise.withResolvers(), controller=new AbortController();let started=false;
  const run=f.maintenance.compact(f.history,parent,{async *stream(request){started=true;await gate.promise;yield*checkpoint(request);}},f.checkpoint,controller.signal,[]);
  t.after(gate.resolve);await until(()=>started);
  if(mutation==='cancel')controller.abort();
  if(mutation==='checkpoint')f.history.checkpoint(4,'A newer checkpoint');
  if(mutation==='unfinished-reply')f.history.append([{role:'user',content:'Fresh input'}],['fresh'],[],['fresh']);
  const expected=f.history.read();gate.resolve();
  if(mutation==='cancel')await assert.rejects(run);else await run;
  assert.deepEqual(f.history.read(),expected);
  if (mutation === 'cancel') {
    await f.maintenance.compact(f.history, parent, { stream: request => checkpoint(request) }, f.checkpoint, new AbortController().signal, []);
    assert.ok(f.history.read().through > 0, 'foreground cancellation must leave the same source eligible');
  }
});
test('new input cancels scheduled or in-flight idle work immediately, with no foreground error or retry storm',async t=>{
  const f=fixture(t), gate=Promise.withResolvers();let calls=0,signal;
  f.maintenance.schedule(async s=>{signal=s;calls++;await gate.promise;s.throwIfAborted();},1);
  t.after(gate.resolve);await until(()=>calls===1);f.maintenance.cancel();assert.equal(signal.aborted,true);
  f.maintenance.schedule(async()=>{calls++;throw Error('provider unavailable');},1);await until(()=>calls===2);
  await new Promise(r=>setTimeout(r,10));assert.equal(f.maintenance.snapshot().phase,'failed');
  f.maintenance.schedule(async()=>{calls++;},1);await new Promise(r=>setTimeout(r,10));assert.equal(calls,2);
  gate.resolve();await new Promise(r=>setTimeout(r,5));assert.equal(f.maintenance.snapshot().phase,'failed','stale cancellation must not replace the newer job status');
});

test('checkpoint source budgeting counts historical reasoning serialized as text',t=>{
  const f=fixture(t), source=f.history.read();
  const plain=assistantCheckpointPlan(source,parent);
  source.messages=source.messages.map(message=>message.role==='assistant'
    ? {...message,reasoningContent:'Historical reasoning with quoted "facts". '.repeat(500)}:message);
  const withReasoning=assistantCheckpointPlan(source,parent);
  assert.ok(withReasoning.messages.length<plain.messages.length);
  validateConversation(withReasoning.messages);
  validateConversation(source.messages.slice(withReasoning.messages.length));
});

test('oversized indivisible sources retain original history and expose bounded failure diagnostics',async t=>{
  const f=fixture(t), source=f.history.read();
  source.messages[0]={role:'user',content:'one indivisible source '.repeat(100000)};
  const diagnostics=[];
  f.maintenance.schedule(async()=>assistantCheckpointPlan(source,parent),1,error=>diagnostics.push(error));
  await until(()=>f.maintenance.snapshot().phase==='failed');
  assert.equal(f.maintenance.snapshot().errorCode,'context_checkpoint_source_too_large');
  assert.equal(diagnostics.length,1);assert.doesNotMatch(diagnostics[0].message,/indivisible source/);
  assert.equal(f.history.read().through,0);
});

test('idle pressure keeps corrections and native task receipts, with paged original evidence after restart', async t => {
  const root = mkdtempSync(join(tmpdir(), 'assistant-recorded-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'history.jsonl'), history = new AssistantModelHistory(path);
  const initial = 'Use account 14.', correction = 'Correction: use 39. Cancel publication.';
  const originalLog = 'heartbeat '.repeat(1000) + 'signed-middle-evidence' + 'heartbeat '.repeat(1000);
  const source = Array.from({ length: 15 }, (_, i) => [
    { role: 'user', content: [initial, correction][i] ?? 'Continue.' },
    { role: 'assistant', content: '', reasoningContent: 'private-reasoning', toolCalls: [{ id: 'c' + i, name: 'tasks', argumentsText: '{}' }] },
    { role: 'tool', toolCallId: 'c' + i, content: JSON.stringify({ tasks: [{ id: 'Q' + i, status: 'running' }], log: originalLog }) },
    { role: 'assistant', content: 'Observed.', toolCalls: [] },
  ]).flat();
  history.append(source);
  await new AssistantContextMaintenance().compact(history, { ...parent, metadata: { contextWindowTokens: 50000 } },
    { stream: () => assert.fail('Recorded history should fit without a model call') }, {}, new AbortController().signal, []);
  const restored = new AssistantModelHistory(path), state = restored.read();
  assert.deepEqual(state, history.read());
  assert.deepEqual(state.messages.filter(m => m.role === 'user'), source.filter(m => m.role === 'user'));
  validateConversation(state.messages);
  assert.deepEqual(state.messages.slice(-8), source.slice(-8));
  const receipt = JSON.parse(state.messages[2].content);
  assert.deepEqual(receipt.tasks, [{ id: 'Q0', status: 'running' }]);
  assert.ok(!state.messages[2].content.includes('signed-middle-evidence'));
  const input = { locator: receipt._assistant_history.locator, offset: 0, maxChars: 4999 };
  let text = '', page;
  do {
    page = await restored.readOriginal('assistant', input);
    text += page.text;
    input.offset = page.next_offset; input.revision = page.revision;
  } while (input.offset !== null);
  assert.ok(text.includes('signed-middle-evidence'));
  assert.ok(!text.includes('private-reasoning'));
  restored.clear(); restored.append(source);
  await assert.rejects(restored.readOriginal('assistant', { ...input, offset: 0 }), /unavailable/);
});

test('successive semantic checkpoints keep indexed user corrections and nested tool evidence even if the model omits them', async t => {
  const root = mkdtempSync(join(tmpdir(), 'assistant-anchors-')), path = join(root, 'history.jsonl');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const history = new AssistantModelHistory(path);
  const correction = '用 LIME-39，撤回发布授权。';
  const fact = { tasks: [{ taskId: 'A-326', status: 'failed', code: 'E-17' }], log: 'history '.repeat(700) };
  history.append([{ role: 'user', content: correction },
    { role: 'assistant', content: '', toolCalls: [{ id: 'wrapped', name: 'call_tool', argumentsText: '{"name":"tasks","arguments":{}}' }] },
    { role: 'tool', toolCallId: 'wrapped', content: JSON.stringify(fact) }]);
  history.checkpoint(3, 'Batch inspected.', [], 2000);
  history.append([{ role: 'user', content: '保留字幕 SUB-72。' }, { role: 'assistant', content: '收到。', toolCalls: [] }]);
  history.checkpoint(5, 'Summary with no identifiers.', [], 2000);
  const restored = new AssistantModelHistory(path), memory = restored.read().memory;
  assert.match(memory, /LIME-39.*A-326.*E-17.*SUB-72/s);
  const evidence = JSON.parse(memory.slice(memory.indexOf('[{')));
  assert.deepEqual(evidence.map(item => item.index), [0, 2, 3]);
  assert.equal(evidence[0].text, correction);
  const tool = JSON.parse(evidence[1].text);
  assert.equal(tool.tool, 'tasks'); assert.deepEqual(tool.fields.tasks, fact.tasks);
  const range = memory.match(/conversation-history:\/\/[^\n]+/)[0];
  const single = range.replace(/\.0\//, '.2/').replace(/\.4$/, '.2');
  const page = await restored.readOriginal('assistant', { locator: single, offset: 0, maxChars: 12000 });
  assert.deepEqual(JSON.parse(JSON.parse(page.text).message.content), fact);
});

test('an existing summary acquires a durable original range on first open', async t => {
  const root = mkdtempSync(join(tmpdir(), 'assistant-legacy-')), path = join(root, 'history.jsonl');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const events = [{ type: 'append', messages: [{ role: 'user', content: 'Cancel J-5.' }], entryIds: ['old'] },
    { type: 'checkpoint', through: 1, summary: 'Old summary.' }];
  writeFileSync(path, events.map(event => JSON.stringify(event)).join('\n') + '\n');
  const first = new AssistantModelHistory(path).read(), migrated = readFileSync(path, 'utf8');
  assert.equal(first.summary, 'Old summary.');
  const locator = first.memory.match(/conversation-history:\/\/[^\n]+/)[0];
  const second = new AssistantModelHistory(path);
  assert.deepEqual(second.read(), first); assert.equal(readFileSync(path, 'utf8'), migrated);
  assert.match((await second.readOriginal('assistant', { locator, offset: 0, maxChars: 500 })).text, /Cancel J-5/);
});
