import { loadPluginSearchPackages } from '../dist-electron/pluginSearchPackages.mjs';
import { registerMcpDiscovery, ToolRegistry } from '@cardbush/bush-runtime';
import { CardbushAppsConfigStore } from '@cardbush/product-host';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import JSZip from 'jszip';
import { PluginMarketplaceService, githubSource, extractPluginArchive } from '../dist-electron/pluginMarketplaces.js';
import { loadProductPluginCatalog, loadEnabledProductPluginMcpServers, loadEnabledProductPluginSkillRoots } from '../dist-electron/productPlugins.js';

const parent = resolve(tmpdir()), root = await mkdtemp(join(parent, 'cardbush-market-test-'));
const sha = 'a'.repeat(40), newerSha = 'b'.repeat(40);
const native = {name:'native-example',version:'1.0.0',description:'Native fixture',skills:'./skills',mcpServers:{echo:{command:process.execPath,args:['${CODEX_PLUGIN_ROOT}/server.js']}}};
const claude = {name:'claude-example',version:'2.0.0',description:'Claude fixture',author:{name:'Fixture'},skills:['./skill-pack'],mcpServers:'.mcp.json'};
const nativeMarket={name:'native-market',interface:{displayName:'Native market'},plugins:[
 {name:native.name,source:{source:'local',path:'./plugins/native-example'},policy:{installation:'AVAILABLE',authentication:'ON_INSTALL'},category:'Tests'},
 {name:'unavailable',source:{source:'local',path:'./plugins/no'},policy:{installation:'NOT_AVAILABLE',authentication:'ON_INSTALL'},category:'Tests'},
 {name:'unsupported-source',source:{source:'unknown'},policy:{installation:'AVAILABLE',authentication:'ON_INSTALL'},category:'Tests'},
]};
const claudeMarket={name:'claude-market',owner:{name:'Fixture'},plugins:[
 {name:claude.name,source:'./plugins/claude-example',category:'Tests'},
 {name:'hook-example',source:{source:'git-subdir',url:'https://github.com/fixture/claude.git',path:'./plugins/hook-example',sha}},
]};
const archive = new JSZip();
archive.file('fixture/plugins/native-example/.codex-plugin/plugin.json',JSON.stringify(native));
archive.file('fixture/plugins/native-example/skills/greet/SKILL.md','---\nname: greet\ndescription: Say hello\n---\nGreet the user.');
archive.file('fixture/plugins/native-example/server.js','console.log("fixture only");');
archive.file('fixture/plugins/native-example/.editor/skills','../skills',{unixPermissions:0o120777});
archive.file('fixture/plugins/claude-example/.claude-plugin/plugin.json',JSON.stringify(claude));
archive.file('fixture/plugins/claude-example/skill-pack/task/SKILL.md','---\nname: task\ndescription: Perform task\n---\nUse the task reference.');
archive.file('fixture/plugins/claude-example/skills/default-task/SKILL.md','---\nname: default-task\ndescription: Default task\n---\nKeep the default skills alongside custom roots.');
archive.file('fixture/plugins/claude-example/.mcp.json',JSON.stringify({mcpServers:{echo:{command:'node',args:['${CLAUDE_PLUGIN_ROOT}/server.js']}}}));
archive.file('fixture/plugins/claude-example/server.js','console.log("fixture only");');
archive.file('fixture/plugins/hook-example/.claude-plugin/plugin.json',JSON.stringify({name:'hook-example',version:'1.0.0',hooks:{hooks:{Stop:[{hooks:[{type:'prompt',prompt:'Check task'}]}]}}}));
const archiveBytes=await archive.generateAsync({type:'nodebuffer',platform:'UNIX'});
let offline=false, currentSha=sha;
const requests=[];
const fetcher=async input=>{
 const url=String(input);requests.push(url);
 if(offline)throw Error('offline fixture');
 if(url.startsWith('https://api.github.com/'))return Response.json({sha:currentSha});
 if(url.startsWith('https://codeload.github.com/'))return new Response(archiveBytes);
 if(url.includes('/fixture/native/')&&url.endsWith('/.agents/plugins/marketplace.json'))return Response.json(nativeMarket);
 if(url.includes('/fixture/claude/')&&url.endsWith('/.claude-plugin/marketplace.json'))return Response.json(claudeMarket);
 if(url.startsWith('https://raw.githubusercontent.com/')){
  const file=archive.file('fixture/'+new URL(url).pathname.split('/').slice(4).join('/'));
  if(file)return new Response(await file.async('nodebuffer'));
 }
 return new Response('',{status:404});
};
const options={dataRoot:join(root,'plugin-marketplaces'),userPluginRoot:join(root,'installed'),bundledPluginRoot:resolve('assets/plugins'),fetch:fetcher};
const replacements=[];
const service=new PluginMarketplaceService({...options,replacePlugin:async(id,replace)=>{replacements.push(id);return replace();}});
try{
 assert.deepEqual(githubSource('owner/repo@release/test'),{repo:'owner/repo',ref:'release/test'});
 assert.deepEqual(githubSource('https://github.com/owner/repo.git#v1'),{repo:'owner/repo',ref:'v1'});
 assert.throws(()=>githubSource('https://github.com.evil.test/owner/repo'));
 assert.throws(()=>githubSource('https://user:pass@github.com/owner/repo'));
 assert.equal((await service.sources())[0].builtin,true);
 assert.equal(requests.length,0,'listing sources never fetches or installs remote packages');
 const source=await service.addGitHub('fixture/native');
 const catalog=await service.catalog(source.id);
 assert.equal(catalog.displayName,'Native market');
 assert.equal(catalog.entries[0].available,true);
 const requestsBeforeSearch = requests.length;
 const searchRoots = [{ path: options.bundledPluginRoot, source: 'bundled' }, { path: options.userPluginRoot, source: 'user' }];
 const searchConfig = join(root, 'search-config.json');
 const registry = new ToolRegistry();
 registerMcpDiscovery(registry, undefined, undefined, () => loadPluginSearchPackages(searchRoots, searchConfig));
 const search = registry.resolve('search_plugins');
 const request = { sessionId: 'local-discovery', turnId: 'turn', tools: registry.definitions(), metadata: {} };
 const find = async (name, mode) => {
   const result = await search.execute({ input: search.decodeInput({ query: name, mode }), turn: { request } });
   return result.matches.filter(card => card.kind === 'plugin' && card.name === name);
 };
 for (const mode of ['plugins', 'all']) {
   assert.deepEqual(await find(native.name, mode), [], 'a cached marketplace listing is not a local package');
   assert.equal((await find('chrome', mode))[0]?.source, 'bundled', 'optional bundled packages are discoverable');
 }
 assert.equal(requests.length, requestsBeforeSearch, 'searching package metadata requires no new download');
 assert.equal(catalog.entries[1].available,false);
 assert.equal(catalog.entries[2].available,false,'unsupported entry does not break the whole catalog');
 // Transient resets are retried once; persistent raw-host failures use the pinned GitHub Contents API.
 let rawAttempts=0;
 const fallback=new PluginMarketplaceService({...options,dataRoot:join(root,'fallback'),fetch:async input=>{
  const url=String(input);
  if(url.includes('/commits/'))return Response.json({sha});
  if(url.includes('raw.githubusercontent.com')){rawAttempts++;throw Error('net::ERR_CONNECTION_RESET');}
  if(url.includes('/contents/.agents/plugins/marketplace.json?ref='+sha))return Response.json({encoding:'base64',content:Buffer.from(JSON.stringify(nativeMarket)).toString('base64')});
  throw Error('Unexpected fallback request: '+url);
 }});
 const fallbackSource=await fallback.addGitHub('fixture/native');
 assert.equal((await fallback.catalog(fallbackSource.id)).entries.length,3);
 assert.equal(rawAttempts,2,'network retries are bounded');
 assert.deepEqual(await loadProductPluginCatalog([{path:options.userPluginRoot,source:'user'}]),[]);
 const [preview,duplicatePreview]=await Promise.all([service.preview(source.id,native.name),service.preview(source.id,native.name)]);
 assert.equal(preview.token,duplicatePreview.token,'simultaneous previews share one pinned metadata result');
 const [inspecting,installing]=await Promise.all([service.preview(source.id,native.name,'exclusive'),service.preview(source.id,native.name,'exclusive')]);
 assert.equal(new Set([preview.token,inspecting.token,installing.token]).size,3,'management operations own their tokens independently of UI reads');
 await Promise.all([service.discardPreview(inspecting.token),service.discardPreview(installing.token)]);
 assert.equal(preview.validation,'metadata');
 assert.equal(requests.filter(url=>url.startsWith('https://codeload.github.com/')).length,0,'preview only reads small metadata files');
 assert.equal(preview.format,'openai');assert.equal(preview.revision,sha);assert.equal(preview.issues.length,0);
 assert.equal(preview.components.filter(item=>item.kind==='skill').length,1);
 assert.equal(preview.components.filter(item=>item.kind==='mcp').length,1);
 assert.deepEqual(await loadProductPluginCatalog([{path:options.userPluginRoot,source:'user'}]),[],'preview stays outside installed catalog');
 currentSha=newerSha;
 const readsBeforeInstall=requests.length;
 const installed=await service.install(preview.token);
 assert.equal(installed.id,native.name);
 for (const mode of ['plugins', 'all']) {
   const cards = await find(native.name, mode);
   assert.deepEqual(cards.map(card => [card.source, card.installed, card.version]), [['user', true, native.version]]);
 }
 const store = new CardbushAppsConfigStore(searchConfig, { loadCatalog: excluded => loadProductPluginCatalog(searchRoots, excluded) });
 await store.write({ serviceEnabled: true, plugins: [{ id: native.name, installed: true, enabled: false }] });
 assert.equal((await find(native.name, 'plugins'))[0]?.enabled, false, 'disabled installed packages remain discoverable');
 await store.write({ serviceEnabled: true, plugins: [{ id: native.name, installed: false, enabled: false }] });
 assert.deepEqual(await find(native.name, 'all'), [], 'an uninstalled user package is excluded even if files remain');
 assert.equal(await readFile(join(options.userPluginRoot,native.name,'.editor/skills/greet/SKILL.md'),'utf8'),await readFile(join(options.userPluginRoot,native.name,'skills/greet/SKILL.md'),'utf8'));
 assert.deepEqual(requests.slice(readsBeforeInstall),[`https://codeload.github.com/fixture/native/zip/${sha}`],'install downloads the pinned snapshot without looking up a moved branch');
 assert.equal(JSON.parse(await readFile(join(options.userPluginRoot,native.name,'.cardbush-marketplace.json'),'utf8')).revision,sha);
 await assert.rejects(service.install(preview.token),/expired/);
 assert.deepEqual(replacements,[],'first installation does not stop any existing service');
 const updatePreview=await service.preview(source.id,native.name);
 await service.install(updatePreview.token);
 assert.deepEqual(replacements,[native.name],'marketplace update runs the runtime replacement lifecycle');
 const roots=[{path:options.userPluginRoot,source:'user'}],configPath=join(root,'missing-apps.json');
 assert.equal((await loadEnabledProductPluginSkillRoots(roots,configPath)).length,1);
 const servers=await loadEnabledProductPluginMcpServers(roots,configPath);
 assert.equal(servers[0].transport.args[0],join(options.userPluginRoot,native.name)+'/server.js');
 assert.ok(!servers[0].transport.args[0].includes('preview-'),'MCP path expands to installed root');
 currentSha=sha;
 const other=await service.addGitHub('fixture/claude');
 const claudeCatalog=await service.catalog(other.id);
 assert.equal(claudeCatalog.entries[0].available,true,'Claude catalogs need not declare OpenAI installation policies');
 const adapted=await service.preview(other.id,claude.name);
 assert.equal(adapted.format,'claude');assert.equal(adapted.issues.length,0);
 assert.equal(adapted.components.filter(item=>item.kind==='skill').length,1,'metadata reports declared skill paths; directory discovery happens during installation');
 await service.install(adapted.token);
 const adaptedManifest=JSON.parse(await readFile(join(options.userPluginRoot,claude.name,'.claude-plugin/plugin.json'),'utf8'));
 assert.equal(adaptedManifest.name,claude.name);
 assert.equal(adaptedManifest.mcpServers,'.mcp.json','the original declaration remains unchanged');
 assert.ok(await readFile(join(options.userPluginRoot,claude.name,'skill-pack/task/SKILL.md'),'utf8'));
 assert.ok(!(await readdir(join(options.userPluginRoot,claude.name))).includes('.codex-plugin'),'no converted manifest is generated');
 assert.equal((await loadEnabledProductPluginSkillRoots(roots,configPath)).length,3,'original skill roots are loaded without copied skill packages');
 const blocked=await service.preview(other.id,'hook-example');
 assert.equal(blocked.issues.length,0,'prompt hooks are parsed and skipped under the OpenAI contract');
 await service.install(blocked.token);
 assert.equal(requests.filter(url=>url===`https://codeload.github.com/fixture/claude/zip/${sha}`).length,2,'archives are streamed to disk per installation, not retained in the memory cache');
 assert.ok((await readdir(options.userPluginRoot)).includes('hook-example'));
 // Same name from a second source is reviewable but cannot replace the first plugin.
 const conflictSource=await service.addGitHub('fixture/native@v1');
 const conflict=await service.preview(conflictSource.id,native.name);
 assert.equal(requests.filter(url=>url===`https://codeload.github.com/fixture/native/zip/${sha}`).length,2,'repeat and conflicting previews never download another archive');
 assert.ok(conflict.issues.some(issue=>issue.code==='collision'));
 await assert.rejects(service.install(conflict.token),/not compatible/);
 currentSha=newerSha;
 await Promise.all([service.catalog(source.id),service.catalog(source.id,true)]);
 assert.equal((await service.preview(source.id,native.name)).revision,newerSha);
 assert.equal(requests.filter(url=>url===`https://codeload.github.com/fixture/native/zip/${newerSha}`).length,0,'refreshing previews a new commit without downloading its archive');
 currentSha=sha;
 // Rate limiting is not a connectivity failure: do not fan out to another endpoint.
 let limitedReads=0;
 const limited=new PluginMarketplaceService({...options,dataRoot:join(root,'limited'),fetch:async input=>{
  if(String(input).includes('/commits/'))return Response.json({sha});
  limitedReads++;assert.ok(String(input).includes('raw.githubusercontent.com'));
  return new Response('',{status:429,headers:{'Retry-After':'120'}});
 }});
 await assert.rejects(limited.addGitHub('fixture/native'),/market-rate-limit:/);
 await assert.rejects(limited.addGitHub('fixture/native'),/market-rate-limit:/);
 assert.equal(limitedReads,1,'cooldown covers repeated operations without Contents API fallback');
 // Persisted catalog remains available offline, clearly marked stale.
 offline=true;
 const restarted=new PluginMarketplaceService(options);
 const cached=await restarted.catalog(source.id,true);
 assert.equal(cached.cached,true);assert.match(cached.error,/offline/);
 assert.equal((await restarted.catalog(source.id)).cached,true,'cached status survives subsequent reads');
 await restarted.remove(source.id);
 assert.ok((await readdir(options.userPluginRoot)).includes(native.name),'removing a market never uninstalls its plugins');
 await assert.rejects(restarted.preview(source.id,native.name),/removed/);
 offline=false;
 // Local marketplaces use the repository root, not .agents/plugins, for relative paths.
 const local=join(root,'local');await mkdir(join(local,'.agents/plugins'),{recursive:true});
 await mkdir(join(local,'plugins/local-example/.codex-plugin'),{recursive:true});
 await writeFile(join(local,'.agents/plugins/marketplace.json'),JSON.stringify({name:'local',plugins:[{name:'local-example',source:'./plugins/local-example',policy:{installation:'AVAILABLE',authentication:'ON_INSTALL'}}]}));
 await writeFile(join(local,'plugins/local-example/.codex-plugin/plugin.json'),JSON.stringify({name:'local-example',version:'1.0.0',mcpServers:{example:{type:'http',url:'https://example.test/mcp'}}}));
 const localSource=await service.addLocal(local),localPreview=await service.preview(localSource.id,'local-example');
 await service.install(localPreview.token);
 assert.ok((await readdir(options.userPluginRoot)).includes('local-example'));
 // Archive extraction rejects traversal, Windows aliases, broken links and decompression overflow.
 for(const [name,unixPermissions] of [['../escape.txt',undefined],['CON.txt',undefined],['link',0o120777]]){
  const zip=new JSZip();zip.file('repo/plugin/'+name,'payload',{unixPermissions});
  await assert.rejects(extractPluginArchive(await zip.generateAsync({type:'nodebuffer',platform:'UNIX'}),'plugin',join(root,'unsafe-'+Math.random())));
 }
 const big=new JSZip();big.file('repo/plugin/large',Buffer.alloc(17*1024*1024));
 await assert.rejects(extractPluginArchive(await big.generateAsync({type:'nodebuffer',compression:'DEFLATE'}),'plugin',join(root,'oversize')),/size limit/);
 console.log('Plugin marketplaces passed: native and Claude catalogs, pinned acquisition, staged install, Skills/MCP discovery, incompatible components, collisions, offline cache, local paths and archive bounds.');
}finally{
 assert.ok(root.startsWith(parent+sep+'cardbush-market-test-'));
 await rm(root,{recursive:true,force:true,maxRetries:3});
}
