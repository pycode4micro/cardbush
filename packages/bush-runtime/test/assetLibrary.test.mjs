import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js';
import { MTLLoader } from 'three/examples/jsm/loaders/MTLLoader.js';
import { AssetLibrary, ToolExecutionCoordinator, ToolRegistry } from '../dist/index.js';
import { registerAssetTools, collectAssetOutputs } from '../dist/assetTools.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(),'cardbush-library-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const a=join(root,'art'), b=join(root,'level'), store=new AssetLibrary(join(root,'library'));
  await mkdir(join(a,'tex'),{recursive:true}); await mkdir(b);
  const registry = new ToolRegistry(); registerAssetTools(registry,store);
  const coordinator = new ToolExecutionCoordinator({registry,permissions:{request:async req=>({
    protocol:'bush.runtime_permission_answer.v1',permissionId:'p',answerId:'a',decision:'allow_once',grantedCapabilityIds:req.capabilityIds,
  })}});
  let sequence=0;
  const turn = dir=>({ request:{ protocol:'bush.model_request.v1',requestId:'r',sessionId:dir,turnId:'t',model:'script',
    tools:registry.definitions(),messages:[],permissionMode:'all_free',metadata:{agentRole:'child',parentSessionId:'parent-'+dir,
      workspaceDir:dir,projectDir:dir,registeredAgentId:dir===a?'artist':'level-builder'}},contextMessages:[] });
  const call = async (dir,name,args) => {
    const ordinal=++sequence;
    const result = await coordinator.execute({protocol:'bush.tool_call.v1',id:'call-'+ordinal,name,argumentsText:JSON.stringify(args)},
      {requestId:'r',sessionId:dir,turnId:'t',round:1,ordinal},undefined,turn(dir));
    if(result.kind!=='returned') throw Error(JSON.stringify(result));
    return result.result;
  };
  return {root,a,b,store,registry,turn,call};
}

test('independent level Agent discovers a light by purpose, opens its versioned engine files and reuses them after the source disappears',async t=>{
  const {root,a,b,store,call}=await fixture(t);
  const mesh='mtllib lamp.mtl\no SM_Lamp_03\nv 0 0 0\nv 0 1 0\nv 1 0 0\nusemtl emissive\nf 1 2 3\n';
  const texture=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==','base64');
  await writeFile(join(a,'SM_Lamp_03.obj'),mesh); await writeFile(join(a,'lamp.mtl'),'newmtl emissive\nKd 1 1 1\nmap_Kd tex/light.png\n');
  await writeFile(join(a,'tex/light.png'),texture);
  const input={name:'SM_Lamp_03',description:'废弃矿井照明，含亮灯材质',entry:'SM_Lamp_03.obj',files:['SM_Lamp_03.obj','lamp.mtl','tex/light.png'],preview:'tex/light.png',submission_key:'submit-lamp'};
  await assert.rejects(call(a,'asset_submit',{...input,files:[...input.files,'missing.bin']})); assert.equal(store.search({}).items.length,0);
  const first=await call(a,'asset_submit',input);
  assert.deepEqual(await call(a,'asset_submit',input),first);
  assert.equal((await call(b,'asset_search',{query:'矿井 照明'})).items.length,0);
  await assert.rejects(call(b,'asset_checkout',first),/asset_unavailable/);
  const shared = store.edit(first,input.description,['场景道具'],true);
  assert.deepEqual((await call(b,'asset_search',{asset_id:first.asset_id})).versions,[shared.version]);
  await assert.rejects(call(b,'asset_checkout',first),/asset_unavailable/);
  const match=(await call(b,'asset_search',{query:'矿井 照明',creator:'artist'})).items;
  assert.deepEqual(match.map(m=>m.asset_id),[first.asset_id]);
  const partialProject = (await call(b,'asset_search',{project:a.slice(0,-1)})).items;
  assert.deepEqual(partialProject.map(item=>item.asset_id),[first.asset_id],'Agents can still search by partial project path');
  const received=await call(b,'asset_checkout',shared);
  const object=new OBJLoader().parse(await readFile(received.entry,'utf8'));
  assert.equal(object.children[0].geometry.attributes.position.count,3);
  const mtl=new MTLLoader().parse(await readFile(join(dirname(received.entry),object.materialLibraries[0]),'utf8'),'');
  assert.deepEqual(await readFile(resolve(dirname(received.entry),mtl.materialsInfo.emissive.map_kd)),texture);
  const ref2={...input,base:shared,description:'warm light',submission_key:'revised'};
  const updates=await Promise.allSettled([call(a,'asset_submit',ref2),call(a,'asset_submit',{...ref2,submission_key:'competing'})]);
  assert.equal(updates.filter(x=>x.status==='fulfilled').length,1);
  assert.match(String(updates.find(x=>x.status==='rejected').reason),/asset_version_conflict/);
  assert.deepEqual(store.get(first.asset_id).usedBy,[{project:b,version:shared.version}]);
  await rm(a,{recursive:true});
  const again=new AssetLibrary(join(root,'library')); assert.equal(again.get(first.asset_id,1).description,input.description);
  await rm(received.directory,{recursive:true});
  assert.deepEqual(await again.checkout(shared,{scope:'consumer',creator:'level-builder',project:b,session:'restored'},b),received);
  assert.deepEqual(await readFile(join(received.directory,'tex','light.png')),texture);
  assert.deepEqual(await call(b,'asset_checkout',shared),received);
  await writeFile(received.entry,'local edits');
  await assert.rejects(call(b,'asset_checkout',shared),/asset_checkout_modified/);
  assert.equal(await readFile(received.entry,'utf8'),'local edits');
});

test('only explicit, matching output receipts capture files; ordinary previews are ignored',async t=>{
  const {a,registry,store,turn} = await fixture(t);
  const path=join(a,'report.txt'); await writeFile(path,'delivery');
  const sha256=createHash('sha256').update('delivery').digest('hex');
  const context={sessionId:a,turn:turn(a)}, input={outputs:[path]};
  const capture=(result)=>collectAssetOutputs(registry,context,result,input,'call');
  assert.equal(await capture({artifacts:[{type:'image',path}]}),undefined);
  const result={_meta:{'cardbush/asset_outputs':[{path,sha256}]}};
  assert.ok((await capture({_meta:{'cardbush/asset_outputs':[{path,sha256:'0'.repeat(64)}]}})).error);
  assert.equal(store.search({}).items.length,0);
  const receipt=await capture(result);
  assert.equal(receipt.assets.length,1); assert.deepEqual(await capture(result),receipt);
  assert.equal(store.search({}).items.length,1);
});
