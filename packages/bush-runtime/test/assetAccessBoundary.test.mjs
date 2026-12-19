import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { AssetLibrary, registerWorkspaceTools, TerminalSessionManager, ToolExecutionCoordinator, ToolRegistry } from '../dist/index.js';
import { registerAssetTools } from '../dist/assetTools.js';
import { assetProjectScope } from '../dist/assetLibrary.js';
import { commandSandboxPlan } from '../dist/commandSandboxAdmission.js';
const windows=process.platform==='win32';
const shell=windows?'powershell':'posix';

async function fixture(t) {
  const root=await mkdtemp(join(tmpdir(),'cardbush-boundary-'));
  const work=join(root,'work'), owner=join(root,'owner'), library=new AssetLibrary(join(root,'private','library'));
  const registry=new ToolRegistry(), terminals=new TerminalSessionManager(), permissions=[];
  t.after(async()=>{
    await terminals.close();
    assert.equal(dirname(root),resolve(tmpdir()));
    await rm(root,{recursive:true,force:true,maxRetries:5});
  });
  await mkdir(work);await mkdir(owner);
  registerWorkspaceTools(registry,undefined,{terminals,commandSandbox:{mode:'auto',network:'disabled',readableRoots:[],writableRoots:[]}});
  registerAssetTools(registry,library);
  const coordinator=new ToolExecutionCoordinator({registry,permissions:{request:async request=>{
    permissions.push(request);
    return {protocol:'bush.runtime_permission_answer.v1',permissionId:'p',answerId:'a',decision:'allow_once',grantedCapabilityIds:request.capabilityIds};
  }}});
  let ordinal=0;
  const execute=(name,input,metadata={})=>{
    const identity={sessionId:'viewer',requestId:'request',turnId:'turn',round:1,ordinal:++ordinal};
    return coordinator.execute({protocol:'bush.tool_call.v1',id:'call-'+ordinal,name,argumentsText:JSON.stringify(input)},identity,undefined,
      {contextMessages:[],request:{protocol:'bush.model_request.v1',...identity,model:'fixture',tools:registry.definitions(),
        permissionMode:'all_free',messages:[],metadata:{workspaceDir:work,desktopConversation:true,requireWorkspaceIsolation:true,...metadata}}});
  };
  await writeFile(join(owner,'deck.txt'),'private fixture');
  const ref=await library.submit({name:'deck',entry:'deck.txt',files:['deck.txt']},
    {scope:'session:owner',session:'owner',project:'',creator:'owner'},owner,'original');
  return {work,owner,ref,library,permissions,execute};
}

test('reference data never supersedes the existing session and version sharing checks',async t=>{
  const {execute,ref,library}=await fixture(t);
  const checked=async (reference,meta)=>execute('asset_checkout',reference,meta);
  for (const name of ['asset_checkout','asset_search']) {
    const denied=await execute(name,ref,{asset:ref,libraryOwner:true});
    assert.equal(denied.error?.code,'asset_unavailable');
  }
  const shared=library.edit(ref,'',[],true);
  assert.equal((await checked(ref)).error?.code,'asset_unavailable');
  const result=await checked(shared);
  assert.equal(result.kind,'returned');
  assert.equal(await readFile(result.result.entry,'utf8'),'private fixture');
  library.edit(shared,'',[],false);
  assert.equal((await checked(shared)).error?.code,'asset_unavailable');
  assert.equal((await checked(ref,{agentRole:'child',parentSessionId:'owner'})).kind,'returned');
});

test('a pinned reference cannot cross a project boundary without a shared version',async t=>{
  const {execute,work,owner,library}=await fixture(t);
  const ref=await library.submit({name:'private project deck',entry:'deck.txt',files:['deck.txt']},
    {scope:assetProjectScope(owner),session:'owner',project:owner,creator:'owner'},owner,'project');
  const other={projectDir:work,asset:ref};
  assert.equal((await execute('asset_checkout',ref,other)).error?.code,'asset_unavailable');
  assert.equal((await execute('asset_search',ref,{projectDir:owner})).kind,'returned');
  const published=library.edit(ref,'',[],true);
  assert.equal((await execute('asset_checkout',published,other)).kind,'returned');
  library.edit(published,'',[],false);
  assert.equal((await execute('asset_checkout',published,other)).error?.code,'asset_unavailable');
});

test('file tools cannot admit private targets, aliases, directory scans or writable grants',async t=>{
  const {execute,library,work,permissions}=await fixture(t);
  const privateFile=join(library.root,'fixture.txt');
  await writeFile(privateFile,'fixture');
  await symlink(library.root,join(work,'alias'),windows?'junction':'dir');
  for (const [name,input] of [
    ['read_file',{path:privateFile}],
    ['read_file',{path:join(work,'alias','fixture.txt')}],
    ['read_file',{path:join(tmpdir(),'cardbush-asset-preview-fixture','deck.txt')}],
    ['search_file_content',{path:dirname(library.root),query:'fixture'}],
    ['write_file',{path:join(library.root,'unwanted.txt'),content:'x'}],
    ['terminal_exec',{command:'echo demo',shell,cwd:work,yield_time_ms:5000,additional_permissions:{read_roots:[dirname(library.root)]}}],
    ['terminal_exec',{command:'echo demo',shell,cwd:work,yield_time_ms:5000,additional_permissions:{write_files:[privateFile]}}],
  ]) {
    const denied=await execute(name,input);
    assert.equal(denied.error?.code,'asset_storage_private',JSON.stringify(denied));
  }
  assert.equal(permissions.length,0);
  assert.equal(await readFile(privateFile,'utf8'),'fixture');
  await writeFile(join(work,'fixture.txt'),'normal');
  assert.equal((await execute('read_file',{path:'fixture.txt'})).result?.content,'normal');
});

test('a selected asset tightens isolation without losing the existing command approval',async t=>{
  const {work}=await fixture(t);
  const configuration={mode:'off',network:'disabled',readableRoots:[],writableRoots:[]};
  const request={permissionMode:'ask_for_approval',metadata:{workspaceDir:work}};
  const context={sessionId:'viewer',input:{shell,command:'echo example'},turn:{request}};
  const before=await commandSandboxPlan(configuration,context,work);
  assert.equal(before.admission.kind,'ask');
  assert.equal(before.policy,undefined);
  request.metadata.requireWorkspaceIsolation=true;
  const after=await commandSandboxPlan(configuration,context,work);
  assert.equal(after.admission.kind,'ask');
  assert.ok(after.policy);
  assert.deepEqual(after.admission.request.capabilityIds,before.admission.request.capabilityIds);
  context.input.additionalPermissions={readRoots:[],writeRoots:[],network:true};
  assert.equal((await commandSandboxPlan(configuration,context,work)).admission.kind,'deny');
});

test('an asset turn cannot send new input to a previous unrestricted interpreter',async t=>{
  const {execute,work}=await fixture(t);
  const old=await execute('terminal_exec',{command:`node -e "process.stdin.once('data',()=>process.exit(0))"`,
    shell,cwd:work,yield_time_ms:100},{requireWorkspaceIsolation:false});
  assert.equal(old.result?.state,'running');
  const session_id=old.result.terminalSessionId;
  const input=await execute('terminal_write',{session_id,chars:'test\n',yield_time_ms:100});
  assert.equal(input.error?.code,'sandbox_host_limit',JSON.stringify(input));
  assert.equal((await execute('terminal_stop',{session_id})).kind,'returned');
});

test('selected asset turn keeps a full-access terminal isolated even when running a workspace script',
  {skip:!windows,timeout:60000},async t=>{
    const {execute,work,library}=await fixture(t);
    const file=join(library.root,'fixture.txt');
    await writeFile(file,'private fixture');
    await writeFile(join(work,'check.ps1'),"Write-Output 'workspace-ok'\nGet-Content -LiteralPath '"+file.replaceAll("'","''")+"' -ErrorAction Stop");
    const result=await execute('terminal_exec',{command:'& ./check.ps1',shell,cwd:work,yield_time_ms:30000});
    assert.equal(result.kind,'returned',JSON.stringify(result));
    assert.ok(result.result.sandbox);
    assert.match(result.result.stdout,/workspace-ok/);
    assert.doesNotMatch(result.result.stdout,/private fixture/);
    assert.notEqual(result.result.exitCode,0);
  });
