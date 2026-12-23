// @desktop-test {"feature":[""]}
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import { basename, dirname, join, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { DesktopAssetLibrary } from '../dist-electron/assetLibrary.mjs';
import { AssetLibrary, CacheChainTracker, InMemoryRuntimeHost } from '@cardbush/bush-runtime';
import { promptContextMetadata, promptModelContent, readUserPrompt, conversationEntrySchema } from '@cardbush/bush-protocol';
import { regionPrompt } from '../src/features/inspector/regionSelection.ts';

async function fixture(t) {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp,'cardbush-preview-selection-'));
  const dataRoot = join(root,'data'), workspace = join(root,'work'), source = join(root,'source');
  const library = new AssetLibrary(join(dataRoot,'asset-library')), desktop = new DesktopAssetLibrary(library);
  t.after(async () => {
    await desktop.dispose();
    assert.equal(dirname(root),temp);
    await rm(root,{recursive:true,force:true,maxRetries:5});
  });
  await mkdir(workspace); await mkdir(join(source,'deck'),{recursive:true});
  const bytes = process.env.CARDBUSH_TEST_PREVIEW_PPTX ? await readFile(process.env.CARDBUSH_TEST_PREVIEW_PPTX) : Buffer.from('original');
  const entry = 'deck/report.pptx';
  await writeFile(join(source,entry),bytes);
  await writeFile(join(source,'notes.txt'),'notes');
  const actor = {scope:'session:owner',creator:'owner',session:'owner',project:''};
  const submission = {name:'report',entry,files:[entry,'notes.txt']};
  const ref = await library.submit(submission,actor,source,'original');
  const open = (ref,path) => desktop.command({action:'open',...ref,path});
  const lookup = target => desktop.command({action:'previewReference',target});
  const target = await open(ref);
  return {source,library,workspace,actor,dataRoot,bytes,entry,ref,submission,open,target,lookup};
}

test('only an opened manifest member receives a pinned reference, including after an update',async t=>{
  const {source,library,actor,bytes,entry,ref,submission,open,target,lookup}=await fixture(t);
  assert.equal(target,await realpath(target),'the preview uses the native path even under an aliased TEMP');
  assert.equal(await lookup(join(source,entry)),null);
  const unopened=join(dirname(dirname(target)),'notes.txt');
  await assert.rejects(lookup(unopened),/asset_selection_expired/);
  await assert.rejects(lookup(join(tmpdir(),relative(await realpath(tmpdir()),unopened))),/asset_selection_expired/);
  const expected={asset:ref,path:entry,sha256:createHash('sha256').update(bytes).digest('hex')};
  assert.deepEqual(await lookup(target),expected);
  const notes=await open(ref,'notes.txt');
  assert.equal((await lookup(notes)).path,'notes.txt');
  await writeFile(join(source,entry),'updated');
  const next=await library.submit({...submission,base:ref},actor,source,'revision');
  const nextTarget=await open(next);
  assert.deepEqual(await lookup(target),expected);
  assert.deepEqual((await lookup(nextTarget)).asset,next);
  assert.equal(basename(target),basename(nextTarget));
  await writeFile(notes,'changed');
  await assert.rejects(lookup(notes),/asset_checkout_modified/);
  assert.equal(library.get(ref.asset_id).usedBy.length,0);
  library.remove(next);
  await assert.rejects(lookup(target),/asset_unavailable/);
});

test('selection appends the immutable identity once, never the preview directory or an authority grant',async t=>{
  const {dataRoot,workspace,library,entry,ref,target,lookup,bytes}=await fixture(t);
  const region={page:'7',pages:[{page:'7',rect:{x:.01,y:.55,width:.26,height:.3}}],custom:true,
    text:'Content generation',locator:'',viewport:{width:1279,height:910}};
  const preview=await lookup(target);
  const prompt=regionPrompt('Check the alignment',target,region,undefined,randomUUID(),preview);
  const content=promptModelContent(prompt), metadata=promptContextMetadata(prompt);
  assert.equal(readUserPrompt(content,metadata).text,prompt.text);
  assert.ok(!content.includes('cardbush-asset-preview-'));
  assert.equal(content.split(ref.asset_id).length,2);
  const payload=JSON.parse(content.split('<preview-selection>\n')[1].split('\n</preview-selection>')[0]);
  assert.deepEqual(payload.asset,ref);
  assert.equal(payload.file,entry);
  assert.equal(payload.page,'7');assert.deepEqual(payload.pages,region.pages);
  assert.equal(payload.sha256,createHash('sha256').update(bytes).digest('hex'));
  assert.deepEqual(conversationEntrySchema.shape.promptContext.parse(prompt.context),prompt.context);
  const plain=regionPrompt('Check',join(workspace,'report.pptx'),region);
  assert.ok(!plain.context[0].asset && !plain.context[0].content.includes('asset_checkout'));

  const seen=[], tracker=new CacheChainTracker();
  const provider={ async *stream(request){
    const base={protocol:'bush.model_event.v1',requestId:request.requestId,createdAt:new Date().toISOString()};
    seen.push(structuredClone(request));
    yield {...base,sequence:0,kind:'text_delta',delta:'Checked.'};
    yield {...base,sequence:1,kind:'response_completed',finishReason:'stop'};
  }};
  const host=new InMemoryRuntimeHost({provider,dataRoot});
  try {
    const tools=await host.sendCommand({kind:'runtime.get_tool_catalog',payload:{}});
    for(const [turnId,body,meta] of [['before','Before'],['selected',content,metadata],['after','After']]){
      const end=await host.runSessionTurn({protocol:'bush.session_turn_request.v1',model:'fixture',sessionId:'other',turnId,
        requestId:turnId,tools,prefixMessages:[],permissionMode:'all_free',
        inputMessages:[{messageId:'user-'+turnId,message:{role:'user',content:body},metadata:meta}],
        metadata:{workspaceDir:workspace,desktopConversation:true,individuation:{habits:false,predictions:false}}});
      assert.equal(end.payload.status,'completed');
    }
    assert.equal(seen.length,3);
    assert.deepEqual(seen.map(r=>!!r.metadata.requireWorkspaceIsolation),[false,true,false]);
    for(const request of seen) {
      const observation=tracker.observe(request);
      assert.equal(observation.frozenPrefixBreak,false);
      assert.equal(observation.parametersChanged,false);
      assert.deepEqual(request.tools,seen[0].tools);
    }
    assert.equal(seen[2].messages.filter(m=>m.content.includes(ref.asset_id)).length,1);
    assert.deepEqual(library.get(ref.asset_id).usedBy,[]);
    assert.throws(()=>library.get(ref.asset_id,ref.version,{session:'other',scope:'session:other',project:'',creator:'other'}),/asset_unavailable/);
  } finally {await host.sendCommand({kind:'runtime.shutdown',payload:{}});}
});
