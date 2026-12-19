import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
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

test('opening a library version preserves names and dependencies without checking it out or granting arbitrary path access',async t=>{
  const {a,b,store,call}=await fixture(t);
  await writeFile(join(a,'report.html'),'report');
  await writeFile(join(a,'tex','notes.txt'),'notes');
  const ref=await call(a,'asset_submit',{name:'report',entry:'report.html',files:['report.html','tex/notes.txt']});
  const entry=await store.openFile(ref,b);
  assert.equal(entry,join(b,ref.asset_id,'v1','report.html'));
  assert.equal(await readFile(join(dirname(entry),'tex','notes.txt'),'utf8'),'notes');
  assert.equal(await readFile(await store.openFile(ref,b,'tex/notes.txt'),'utf8'),'notes');
  assert.deepEqual(store.get(ref.asset_id).usedBy,[]);
  for (const name of ['../report.html','other.html',join(a,'report.html')])
    await assert.rejects(store.openFile(ref,b,name),/asset_unavailable/);
  await writeFile(entry,'local edit');
  await assert.rejects(store.openFile(ref,b),/asset_checkout_modified/);
  assert.equal(await readFile(entry,'utf8'),'local edit');
});

test('desktop renames and replacements retain project, creator and history, removal hides the head but keeps pinned references',async t=>{
  const {a,b,store,call}=await fixture(t);
  await writeFile(join(a,'book.xlsx'),'first');
  const original=await call(a,'asset_submit',{name:'book',entry:'book.xlsx',files:['book.xlsx']});
  const category=store.saveCategory({project:a,name:'Reports',parent_id:null});
  store.categorize({project:a,category_id:category.id,assets:[{...original,category_id:null}]});
  const renamed=store.edit(original,'finance',['accounting'],true,'Ledger');
  assert.throws(()=>store.remove(original),/asset_version_conflict/);
  assert.throws(()=>store.edit(renamed,'',[],true,'   '));
  assert.equal(store.search({query:'Ledger'}).items[0].version,2);
  await writeFile(join(a,'book.xlsx'),'second');
  const updated=await store.replace(renamed,['book.xlsx'],'book.xlsx',a,'replace');
  const head=store.get(original.asset_id);
  assert.deepEqual([head.name,head.project,head.category_id,head.creator,head.tags,head.description,head.shared],
    ['Ledger',a,category.id,'artist',['accounting'],'finance',true]);
  assert.equal(await readFile(await store.openFile(updated,b),'utf8'),'second');
  assert.equal(await readFile(await store.openFile(original,b),'utf8'),'first');
  assert.equal((await call(b,'asset_search',{query:'Ledger'})).items.length,1);
  store.remove(updated);
  assert.equal(store.search({}).items.length,0);
  assert.equal((await call(b,'asset_search',{query:'Ledger'})).items.length,0);
  assert.throws(()=>store.get(original.asset_id),/asset_unavailable/);
  assert.throws(()=>store.edit(updated,'',[],true),/asset_unavailable/);
  assert.throws(()=>store.categorize({project:a,category_id:null,assets:[{...updated,category_id:category.id}]}),/asset_unavailable/);
  await assert.rejects(call(b,'asset_checkout',original),/asset_unavailable/);
  assert.equal(await readFile((await call(b,'asset_checkout',renamed)).entry,'utf8'),'first');
  assert.equal(await readFile(join(a,'book.xlsx'),'utf8'),'second');
});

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

const delivery = {purpose:'delivery'}, temporary = {purpose:'temporary'};
const revise = base => ({purpose:'revision',base});
const output = (path,content,intent) => ({path,sha256:createHash('sha256').update(content).digest('hex'),...intent});
function producer({registry,turn},dir) {
  const context = {sessionId:dir,turn:turn(dir)};
  return (id,files,input = {
    outputs:files.map(f=>f.path),asset_outputs:files.map(({path,sha256,...intent})=>intent),
  },signal) => collectAssetOutputs(registry,context,{_meta:{'cardbush/asset_outputs':files}},input,id,signal);
}

test('producer intents take precedence over names and revisions preserve ownership and classification',async t=>{
  const f=await fixture(t), {a,store,call}=f, capture=producer(f,a);
  const scratch=join(a,'final.xlsx'), path=join(a,'_tmp_dump.xlsx'), newer=join(a,'different.xlsx');
  await writeFile(scratch,'work'); await writeFile(path,'original'); await writeFile(newer,'revised');
  const files=[output(scratch,'work',temporary),output(path,'original',delivery)];
  const result=await capture('mixed',files);
  assert.equal(result.assets.length,1);
  assert.deepEqual(await capture('mixed',files),result);
  assert.equal(store.get(result.assets[0].asset_id).entry,'_tmp_dump.xlsx');
  assert.equal(await readFile(scratch,'utf8'),'work');
  assert.deepEqual(await capture('scratch',[files[0]]),{assets:[]});
  const category=store.saveCategory({project:a,name:'Sales',parent_id:null});
  const ref=await call(a,'asset_submit',{name:'Monthly',description:'Monthly report',tags:['ops'],category_id:category.id,
    entry:'_tmp_dump.xlsx',files:['_tmp_dump.xlsx'],base:result.assets[0]});
  const intent=revise(ref), args={output:newer,asset_outputs:[intent]};
  const update=()=>capture('convert',[output(newer,'revised',intent)],args);
  const changed=await update();
  assert.deepEqual(changed,{assets:[{asset_id:ref.asset_id,version:3}]});
  assert.deepEqual(await update(),changed);
  const latest=store.get(ref.asset_id);
  assert.deepEqual(latest.versions,[3,2,1]);
  assert.deepEqual([latest.name,latest.entry,latest.creator,latest.submittedBy,latest.description,latest.tags,latest.category_id],
    ['Monthly','different.xlsx','artist','artist','Monthly report',['ops'],category.id]);
  assert.equal(store.get(ref.asset_id,1).files[0].sha256,files[1].sha256);
  assert.equal(store.search({}).items.length,1);
});

test('producer metadata cannot change an admitted intent, substitute a path or invent an update',async t=>{
  const f=await fixture(t), {a,b,store}=f, capture=producer(f,a);
  const path=join(a,'a.txt'), other=join(a,'b.txt');
  await writeFile(path,'A'); await writeFile(other,'B');
  const file=output(path,'A',delivery), second=output(other,'B',temporary);
  const {assets:[base]}=await capture('seed',[file]);
  const update=revise(base), revision={...file,...update};
  const pair={outputs:[path,other],asset_outputs:[delivery,temporary]};
  for (const [files,input] of [
    [[file],{output:path,asset_outputs:[temporary]}],
    [[revision],{output:path}],
    [[revision],{output:path,asset_outputs:[revise({...base,version:2})]}],
    [[output(path,'A')],{output:path,asset_outputs:[update]}],
    [[{...file,purpose:'unknown'}]], [[{...file,base}]], [[{...file,purpose:'revision'}]],
    [[{...file,shared:true}],{output:path,asset_outputs:[delivery]}],
    [[file],pair], [[second,file],pair], [[file,{...second,...delivery}],pair],
    [[file,{...second,path}]], [[revision,{...second,...update}]],
    [[file,output(join(b,'elsewhere.txt'),'B',temporary)]],
  ]) {
    const result=await capture('bad',files,input);
    assert.ok(result.error,JSON.stringify(files));
    assert.deepEqual(result.assets,[]);
  }
  assert.deepEqual(store.search({}).items.map(item=>item.version),[1]);
});

test('read-only MCP results and explicit Agent restrictions cannot publish workspace files',async t=>{
  const {registry,a,store,turn,call}=await fixture(t);
  const path=join(a,'notes.txt'); await writeFile(path,'notes');
  const result=()=>({_meta:{'cardbush/asset_outputs':[output(path,'notes',delivery)]}});
  const input={output:path,asset_outputs:[delivery]};
  const name='mcp__sample__inspect';
  registry.register({definition:{name,description:'Inspect',inputSchema:{type:'object'}},
    manifest:{effect_kind:'observation',operation:'sample.inspect',owner:'runtime',risk:'low',dispatch_scope:'session',mutating:false},
    visibleToChild:true,decodeInput:x=>x,execute:result,
    mcpHook:{server:'sample',tool:'inspect',readOnly:true,call:result}});
  assert.deepEqual(await call(a,name,input),result());
  for (const restriction of [{registeredAgentReadOnly:true},{childToolAllowlist:[name]},{disabledTools:['asset_submit']},
    {pluginCommandDisallowedTools:['asset_submit']},{agentThreadServiceTurn:true},{teamEventTurn:true}]) {
    const ctx={sessionId:a,turn:turn(a)};
    Object.assign(ctx.turn.request.metadata,restriction);
    const receipt=await collectAssetOutputs(registry,ctx,result(),input,'blocked');
    assert.deepEqual(receipt,{assets:[],error:'asset_unavailable'});
  }
  assert.equal(store.search({}).items.length,0);
});

test('partial captures return durable refs and can retry the missing output without duplicating earlier deliveries',async t=>{
  const f=await fixture(t), {a,store}=f, capture=producer(f,a);
  const first=join(a,'first.txt'),last=join(a,'last.txt');
  await writeFile(first,'one'); await writeFile(last,'changed');
  const files=[output(first,'one',delivery),output(join(a,'skip.txt'),'tmp',temporary),output(last,'two',delivery)];
  const partial=await capture('partial',files);
  assert.equal(partial.error,'asset_source_changed');
  assert.equal(partial.assets.length,1);
  await writeFile(last,'two');
  const complete=await capture('partial',files);
  assert.deepEqual(complete.assets[0],partial.assets[0]);
  assert.deepEqual(complete.assets.map(ref=>store.get(ref.asset_id).entry),['first.txt','last.txt']);
  assert.equal(store.search({}).items.length,2);
});

test('capture checks digests even on receipt reuse and racing writers cannot fork a stale revision',async t=>{
  const f=await fixture(t), {a,store}=f, capture=producer(f,a);
  const path=join(a,'report.txt'); await writeFile(path,'v1');
  const {assets:[base]}=await capture('seed',[output(path,'v1',delivery)]);
  await writeFile(path,'v2');
  assert.equal((await capture('seed',[output(path,'v2',delivery)])).error,'asset_submission_key_conflict');
  assert.equal((await capture('tampered',[output(path,'v1',revise(base))])).error,'asset_source_changed');
  const files=[output(path,'v2',revise(base))];
  const cancelled=await capture('cancel',files,undefined,AbortSignal.abort());
  assert.ok(cancelled.error); assert.deepEqual(cancelled.assets,[]);
  const results=await Promise.all(['first','second'].map(id=>capture(id,files)));
  assert.equal(results.filter(r=>r.error==='asset_version_conflict').length,1);
  assert.deepEqual(results.flatMap(r=>r.assets),[{...base,version:2}]);
  assert.equal((await capture('late',files)).error,'asset_version_conflict');
  assert.deepEqual(store.search({}).items.map(item=>item.version),[2]);
});

test('automatic revisions cannot cross projects, revive removed files, share or drop bundle dependencies',async t=>{
  const f=await fixture(t), {a,b,store,call}=f, capture=producer(f,a);
  const path=join(a,'output.txt'); await writeFile(path,'out');
  await writeFile(join(a,'dep.txt'),'dep'); await writeFile(join(b,'other.txt'),'other');
  const single={name:'entry',entry:'output.txt',files:['output.txt']};
  const outside=await call(b,'asset_submit',{name:'other',entry:'other.txt',files:['other.txt']});
  const removed=await call(a,'asset_submit',single); store.remove(removed);
  const shared=await call(a,'asset_submit',{...single,shared:true});
  const bundle=await call(a,'asset_submit',{...single,files:['output.txt','dep.txt']});
  for (const base of [outside,removed,shared,bundle]) {
    const result=await capture('denied-'+base.asset_id,[output(path,'out',revise(base))]);
    assert.equal(result.error,[shared,bundle].includes(base)?'asset_explicit_submission_required':'asset_unavailable');
    assert.deepEqual(result.assets,[]);
  }
  assert.equal(store.get(bundle.asset_id).fileCount,2);
  assert.deepEqual(store.search({}).items.map(item=>item.version),[1,1,1]);
});

test('file discovery finds the owning visible revision before pagination, with exact original paths and bounded evidence',async t=>{
  const {root,a,b,store,call}=await fixture(t);
  const name='LANTERN_É.PNG', files=['scene.obj',...['a','b','c','d','e'].map(dir=>dir+'/'+name)];
  for (const path of files) { await mkdir(dirname(join(a,path)),{recursive:true}); await writeFile(join(a,path),'fixture'); }
  const published={name:'Dock light',entry:files[0],files,shared:true};
  let ref=await call(a,'asset_submit',published);
  await call(a,'asset_submit',{...published,name:'Private draft',shared:false});
  await call(a,'asset_submit',{name:'Newer object',entry:files[0],files:[files[0]],shared:true});
  assert.notEqual((await call(b,'asset_search',{limit:1})).items[0].asset_id,ref.asset_id);
  // Existing catalogs gain the current manifest index on open, without access to the original workspace.
  const db=new DatabaseSync(join(root,'library','catalog.sqlite'));
  try {db.exec('DROP TABLE asset_paths');} finally {db.close();}
  const match=await call(b,'asset_search',{query:name.normalize('NFD').toLowerCase(),media_type:'model',limit:1});
  assert.equal(match.nextOffset,null);
  assert.deepEqual(match.items.map(h=>h.asset_id),[ref.asset_id]);
  assert.equal(match.items[0].more_matched_paths,true);
  assert.deepEqual(match.items[0].matched_paths,files.slice(1,5));
  const pathQuery={query:'Dock B\\'+name,media_type:'model'};
  const hit=(await call(b,'asset_search',pathQuery)).items[0];
  assert.deepEqual(hit.matched_paths,[files[2]]);
  assert.deepEqual(store.search({...pathQuery,project:a},undefined,'exact').items,[hit]);
  assert.deepEqual((await call(b,'asset_search',{...pathQuery,media_type:'image'})).items,[]);
  const old=ref;
  ref=await call(a,'asset_submit',{...published,base:ref,files:[files[0]]});
  assert.deepEqual((await call(b,'asset_search',{query:name})).items,[]);
  assert.deepEqual((await call(b,'asset_search',old)).files.map(f=>f.path),files);
  assert.equal((await call(b,'asset_search',{kind:'obj',query:'Dock'})).items[0].version,ref.version);
});

test('media type facets partition assets by their entry and keep custom kind search',async t=>{
  const {a,call}=await fixture(t);
  const entries={image:'cover.PSD',model:'object.glb',document:'brief.xlsx',audio:'loop.WAV',video:'clip.webm',other:'grade.cube'};
  for (const entry of Object.values(entries)) {
    await writeFile(join(a,entry),'sample');
    await call(a,'asset_submit',{name:entry,entry,files:[entry],kind:'production'});
  }
  for (const [media_type,entry] of Object.entries(entries)) {
    const {items}=await call(a,'asset_search',{media_type,kind:'production'});
    assert.deepEqual(items.map(row=>[row.entry,row.media_type]),[[entry,media_type]]);
  }
});

test('thumbnail browsing scales a bundled TIFF cover and degrades gracefully on an unreadable cover',async t=>{
  const {a,call,store}=await fixture(t);
  const {default:sharp}=await import('sharp');
  const input={entry:'asset.fbx',preview:'tex/cover.tif',files:['asset.fbx','tex/cover.tif'],name:'Environment prop'};
  await writeFile(join(a,input.entry),'fixture');
  await sharp({create:{width:800,height:400,channels:3,background:'#305f80'}}).tiff().toFile(join(a,input.preview));
  const ref=await call(a,'asset_submit',input);
  const thumb=await store.preview(ref.asset_id,ref.version,true);
  assert.match(thumb,/^data:image\/webp;base64,/);
  assert.equal(await store.preview(ref.asset_id,ref.version),thumb,'the inspector can show the same TIFF cover');
  const {width,height}=await sharp(Buffer.from(thumb.split(',')[1],'base64')).metadata();
  assert.deepEqual([width,height],[320,160]);
  await writeFile(join(a,input.preview),'unsupported bytes');
  const next=await call(a,'asset_submit',{...input,base:ref});
  assert.equal(await store.preview(next.asset_id,next.version,true),null);
  assert.equal((await call(a,'asset_search',{query:'tex/cover.tif'})).items[0].version,next.version);
});

test('legacy entries remain unclassified; catalog placement is atomic and independent of versions, paths and checkout',async t=>{
  const {root,a,b,store,call}=await fixture(t);
  await writeFile(join(a,'report.txt'),'original');
  const input={name:'经营分析',entry:'report.txt',files:['report.txt']};
  const old=await call(a,'asset_submit',input), second=await call(a,'asset_submit',{...input,name:'核对底稿'});
  // Reopen the catalog with only the pre-category tables on disk.
  const db=new DatabaseSync(join(root,'library','catalog.sqlite'));
  try { db.exec('DROP TABLE asset_placement; DROP TABLE asset_categories'); } finally { db.close(); }
  const library=new AssetLibrary(join(root,'library'));
  assert.deepEqual(new Set(library.search({category_id:null}).items.map(r=>r.asset_id)),new Set([old.asset_id,second.asset_id]));
  const category=(name,parent_id=null,project=a)=>library.saveCategory({project,name,parent_id});
  const ops=category('运营'), reports=category('报表',ops.id), sales=category('销售',reports.id), archive=category('归档');
  const other=category('运营',null,b);
  assert.throws(()=>category('运营'),/asset_category_duplicate/);
  assert.throws(()=>category('外部',other.id),/asset_category_unavailable/);
  assert.throws(()=>library.saveCategory({...ops,project:a,parent_id:sales.id}),/asset_category_cycle/);
  assert.throws(()=>library.categorize({project:b,category_id:other.id,assets:[{...old,category_id:null}]}),/asset_unavailable/);
  const batch=(assets,id)=>library.categorize({project:a,category_id:id,assets});
  const unplaced=[old,second].map(ref=>({...ref,category_id:null}));
  batch(unplaced,sales.id);
  assert.deepEqual(library.search({category_id:null}).items,[]);
  assert.deepEqual(new Set(library.search({category_id:ops.id}).items.map(r=>r.asset_id)),new Set([old.asset_id,second.asset_id]));
  assert.throws(()=>batch([{...old,category_id:sales.id},{...second,category_id:archive.id}],null),/asset_placement_conflict/);
  assert.equal(store.get(old.asset_id).category_id,sales.id,'a later stale selection rolls back the whole batch');
  library.saveCategory({...reports,project:a,parent_id:archive.id,name:'历年报表'});
  assert.equal(library.search({category_id:ops.id}).items.length,0);
  assert.deepEqual(store.get(old.asset_id,1).category_path,['归档','历年报表','销售']);
  assert.deepEqual(store.get(old.asset_id).versions,[1]);
  await writeFile(join(a,'report.txt'),'next revision');
  const revised=await call(a,'asset_submit',{...input,base:old});
  assert.equal(store.get(old.asset_id).category_id,sales.id);
  assert.throws(()=>batch([{...old,category_id:sales.id}],null),/asset_version_conflict/);
  batch([{...revised,category_id:sales.id}],null);
  assert.equal(store.get(old.asset_id,1).category_id,null);
  assert.deepEqual(store.get(old.asset_id).versions,[2,1]);
  const checked=await call(a,'asset_checkout',old);
  assert.equal(await readFile(checked.entry,'utf8'),'original');
});

test('Agents browse direct children, submit to their own category, and discover only shared branches of other projects',async t=>{
  const {a,b,store,call}=await fixture(t);
  const make=(name,parent_id=null)=>store.saveCategory({project:a,parent_id,name});
  const art=make('美术'), scene=make('场景',art.id), prop=make('道具',scene.id), hidden=make('未公开',art.id);
  make('概念',null);
  const browse=(dir,fields={})=>call(dir,'asset_search',{action:'categories',...fields});
  const first=await browse(a,{limit:1}), next=await browse(a,{limit:1,offset:first.nextOffset});
  assert.equal(first.nextOffset,1); assert.equal(next.nextOffset,null);
  assert.notEqual(first.items[0].id,next.items[0].id);
  assert.deepEqual(new Set((await browse(a,{parent_id:art.id})).items.map(c=>c.id)),new Set([scene.id,hidden.id]));
  assert.deepEqual((await browse(b,{project:a})).items,[]);
  await writeFile(join(a,'lamp.obj'),'lamp');
  const input={name:'灯',entry:'lamp.obj',files:['lamp.obj']};
  const shared=await call(a,'asset_submit',{...input,category_id:prop.id,shared:true});
  await call(a,'asset_submit',{...input,category_id:hidden.id});
  await call(a,'asset_submit',{...input,category_id:prop.id});
  assert.deepEqual((await browse(b,{project:a})).items.map(c=>c.id),[art.id]);
  assert.deepEqual((await browse(b,{project:a,parent_id:art.id})).items.map(c=>c.id),[scene.id]);
  assert.deepEqual((await browse(b,{project:a,parent_id:scene.id})).items.map(c=>c.id),[prop.id]);
  assert.deepEqual((await call(b,'asset_search',{category_id:art.id,query:'灯'})).items.map(r=>r.asset_id),[shared.asset_id]);
  assert.deepEqual((await call(b,'asset_search',{asset_id:shared.asset_id})).category_path,['美术','场景','道具']);
  await writeFile(join(b,'lamp.obj'),'other lamp');
  await assert.rejects(call(b,'asset_submit',{...input,category_id:prop.id}),/asset_category_unavailable/);
  store.edit(shared,'',[],false);
  assert.deepEqual((await browse(b,{project:a})).items,[]);
});
