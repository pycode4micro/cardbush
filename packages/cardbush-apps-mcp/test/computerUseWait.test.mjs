import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';
import { createCardbushAppsServer } from '../dist/index.js';
import { ComputerUseSafetyGuard, validateAccessibilityAction } from '../dist/plugins/computerUseRuntime.js';
import { checkWaitTarget, validateWaitOptions, waitMatcher, WaitPulse } from '../dist/plugins/computerUseWait.js';

const schema = createCardbushAppsServer()._registeredTools.computer_use.inputSchema;
const target = { hwnd: 173, processId: 214, bounds: {x:0,y:0,width:128,height:128},
  visualVerified:true, visualFingerprint:Buffer.alloc(128*128).toString('base64') };
const probe = { hwnd:173, pid:214 };
const element = {kind:'element', automation_id:'save'};
const wait = {action:'wait_for',hwnd:173,state_id:'one',condition:element};
const invoke = {action:'invoke',hwnd:173,state_id:'one',element_index:0,preserve_focus:true,wait_after:element};

test('single desktop tool accepts bounded standalone and post-action waits', () => {
  for(const condition of [element, {kind:'owned_popup'}, {kind:'window',title_pattern:'Open'}, {kind:'window_closed'},
    {kind:'visual_changed'}, {kind:'visual_stable',stable_ms:800}]) {
    assert.ok(schema.safeParse({...wait,condition}).success);
    assert.ok(schema.safeParse({...invoke,wait_after:condition}).success);
  }
  assert.ok(schema.safeParse({...invoke,action:'click'}).success);
  assert.ok(schema.safeParse({...invoke,action:'set_value',value:'text'}).success);
  for (const bad of [{...wait,hwnd:undefined},{...wait,state_id:undefined},{...wait,condition:undefined},
    {...wait,condition:{kind:'element'}}, {...wait,condition:{kind:'element',name:'x',present:false,enabled:true}},
    {...wait,condition:{kind:'visual_stable',stable_ms:1000},timeout_ms:1000},
    {...wait,condition:{kind:'window',title_pattern:'x',pid:132}}, {...wait,display_id:'display'},
    {...wait,wait_after:element}, {...wait,timeout_ms:0}, {...wait,timeout_ms:30001},
    {...invoke,observe_after:false}, {...invoke,settle_ms:0}, {...invoke,condition:element},
    {...invoke,action:'click',element_index:undefined,x:2,y:3}, {...invoke,action:'key',key:'Enter'},
    {...invoke,action:'open_app',app:'example',preserve_focus:undefined}]) {
    assert.equal(schema.safeParse(bad).success,false,JSON.stringify(bad));
  }
  assert.ok(validateWaitOptions({...wait,timeout_ms:Infinity}));
  assert.ok(validateWaitOptions({...invoke,wait_after:{...element,action:'invoke'}}));
});

test('wait calls leave the presented tool contract and input parameters stable', () => {
  const before = JSON.stringify(z.toJSONSchema(schema));
  assert.equal(JSON.parse(before).properties.condition.oneOf.length,6);
  const inputs = [wait,invoke,{...wait,condition:{kind:'window_closed'}}];
  const snapshot = structuredClone(inputs);
  for (const input of inputs) assert.ok(schema.safeParse(input).success);
  assert.deepEqual(inputs,snapshot);
  assert.equal(JSON.stringify(z.toJSONSchema(schema)),before);
  assert.equal(JSON.stringify(z.toJSONSchema(createCardbushAppsServer()._registeredTools.computer_use.inputSchema)),before);
});

test('events cannot establish a match without fresh unambiguous evidence', () => {
  const match = waitMatcher(target,{...element,enabled:true,value:'OK',state:'On'});
  const sample = {...probe,available:true,incomplete:false,count:1,visible:true,enabled:true,value:'OK',state:'On'};
  assert.ok(match(sample,0));
  for (const change of [{count:0},{count:2},{visible:false},{enabled:false},{state:'Off'},{value:'ok'},
    {value:undefined},{incomplete:true},{available:false},{closed:true}]) {
    assert.equal(match({...sample,...change},0),false);
  }
  const absent = waitMatcher(target,{...element,present:false});
  assert.ok(absent({...sample,count:0},0));
  assert.equal(absent({...sample,count:0,incomplete:true},0),false);
  assert.equal(absent({...sample,count:0,available:false},0),false);
  for (const change of [{pid:217},{hwnd:987},{pid:undefined}]) {
    assert.throws(()=>match({...sample,...change},0),err=>err.info.code==='window_changed');
  }
  assert.throws(()=>checkWaitTarget({...target,processId:0},element));
  assert.ok(waitMatcher(target,{kind:'window_closed'})({closed:true},0));
  assert.equal(waitMatcher(target,{kind:'owned_popup'})({...probe,matched_hwnd:0},0),false);
});

test('visual checks ignore unrelated changes, invalid frames and stale geometry', () => {
  const region={x:0,y:0,width:32,height:32};
  const condition={kind:'visual_changed',region};
  const match=waitMatcher(target,condition);
  const pixels=Buffer.alloc(128*128);
  pixels.fill(255,128*32);
  const frame={...probe,verified:true,width:128,height:128,fingerprint:pixels.toString('base64')};
  assert.equal(match(frame,0),false);
  pixels.fill(200,0,128*4);
  frame.fingerprint=pixels.toString('base64');
  assert.ok(match(frame,0));
  assert.equal(match({...frame,width:129},0),false);
  assert.equal(match({...frame,verified:false},0),false);
  assert.throws(()=>checkWaitTarget(target,{...condition,region:{...region,x:120}}));
  assert.throws(()=>checkWaitTarget({...target,visualVerified:false},condition));
  assert.throws(()=>checkWaitTarget(target,{...condition,region:{...region,width:1}}));
  const stable=waitMatcher(target,{kind:'visual_stable',stable_ms:400});
  assert.equal(stable(frame,0),false);
  assert.equal(stable({...frame,fingerprint:target.visualFingerprint},399),false);
  assert.equal(stable(frame,401),false);
  assert.equal(stable({...frame,verified:false},799),false);
  assert.equal(stable(frame,801),false);
  assert.ok(stable(frame,1201));
});

test('post-wait and focus flags do not let a model replay an unverified input', () => {
  const guard = new ComputerUseSafetyGuard();
  guard.recordAction('owner',invoke);
  guard.recordAction('owner',{...invoke,wait_after:undefined,preserve_focus:false});
  assert.throws(()=>guard.begin('owner',{...invoke,timeout_ms:10000}),/repeated action/);
  const state = guard.bindObservation('other',target);
  const request={...wait,state_id:state};
  assert.throws(()=>guard.claimObservation('owner',request));
  assert.throws(()=>guard.claimObservation('other',{...request,hwnd:1}));
  assert.equal(guard.claimObservation('other',request).hwnd,173);
  assert.throws(()=>guard.claimObservation('other',request));
  const edit={index:0,enabled:true,patterns:['Value']};
  for (const flags of [{password:true},{readOnly:true},{enabled:false},{offscreen:true}]) {
    assert.throws(()=>validateAccessibilityAction('set_value',{...invoke,value:'new'},{...target,elements:[{...edit,...flags}]}));
  }
});

test('event bursts coalesce and both cancellation and takeover preempt the fallback timer', async () => {
  const pulse = new WaitPulse();
  const controller = new AbortController();
  for(let i=0;i<1000;i++) pulse.notify();
  await pulse.next(10000,controller.signal);
  const second = pulse.next(10000,controller.signal);
  controller.abort(new Error('takeover'));
  await assert.rejects(second);
  await assert.rejects(pulse.next(10000,controller.signal),/takeover/);
  const pending = pulse.next(10000,new AbortController().signal);
  pulse.notify();
  await pending;
});
