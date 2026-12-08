// @desktop-test {"release":[""],"feature":["--background-approval-only","--core-settings","--localization","--marketplace-only","--network-only","--settings-only"]}
import assert from 'node:assert/strict';
import { build } from 'vite';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve, join, sep } from 'node:path';
import { spawnSync } from 'node:child_process';

const parent = resolve('tmp');
await mkdir(parent, { recursive: true });
const directory = await mkdtemp(join(parent, 'plugin-connections-ui-'));
const local = file => resolve(file).replaceAll('\\', '/');
const appearanceNavigation = process.argv.includes('--appearance-navigation');
const coreSettings = process.argv.includes('--core-settings');
const localization = process.argv.includes('--localization');
let source = `
import React from 'react';
import {createRoot} from 'react-dom/client';
import {WindowBackButton} from '${local('src/components/WindowFrame.tsx')}';
import {PluginManagementPanel} from '${local('src/features/plugins/PluginManagementPanel.tsx')}';
import {SettingsFormDialog} from '${local('src/features/settings/SettingsFormDialog.tsx')}';
import {BrowserSettingsPanel} from '${local('src/features/browser/BrowserSettingsPanel.tsx')}';
import {ComputerUseSettingsPanel} from '${local('src/features/computerUse/ComputerUseSettings.tsx')}';
import {Composer as CoreComposer} from '${local('src/features/composer/Composer.tsx')}';
import {ComposerReferenceContext} from '${local('src/features/composer/ComposerReferenceContext.ts')}';
import {promptReferenceMarkdown} from '${local('src/shared/promptReferences.ts')}';
window.promptReferenceMarkdown=promptReferenceMarkdown;
function Composer(props){const [sources,setSources]=React.useState({sessionId:'current',browserTabs:[],messages:[]});window.setFixtureSources=setSources;return <ComposerReferenceContext.Provider value={sources}><CoreComposer {...props}/></ComposerReferenceContext.Provider>}
import {MessageBubble} from '${local('src/features/chatMessages/MessageBubble.tsx')}';
import {McpUserRequests} from '${local('src/features/plugins/McpUserRequests.tsx')}';
import {accountProviders,openAiAccountSummary} from '${local('electron/accountManager.mts')}';
import '${local('src/styles/theme.css')}';
import '${local('src/styles/app.css')}';
import '${local('src/styles/appearance.css')}';
const plugin=(id,name,component,source='bundled')=>({id,name,source,version:'1.0.0',manifestPath:'C:/Fixture Plugins/'+id+'/.codex-plugin/plugin.json',description:name+' tools',longDescription:'',category:'Tools',keywords:id==='personal.tools'?['个人工具']:[],capabilities:[],defaultPrompts:['查看当前状态并说明结果'],config:{},installed:true,enabled:true,brandColor:'#74d2f7',components:[{kind:'mcp',id:component,name,description:'MCP service'}]});
window.fixtureApps={revision:1,serviceEnabled:true,plugins:[plugin('computer-use','Computer Use','cardbush_apps'),plugin('chrome','Chrome','chrome-devtools'),plugin('personal.tools','Personal Tools','echo','user')]};
window.fixtureApps.plugins[1].components[0].name='Chrome Devtools';
for(const plugin of window.fixtureApps.plugins)plugin.logoPath='C:/Fixture Icons/'+plugin.id+'.svg';
window.fixtureApps.plugins[1].components.push({kind:'app',id:'chrome',name:'Chrome',description:'Registered MCP connection',mcp:{registeredAppId:'cardbush_chrome'}});
window.fixtureApps.plugins[2].components[0].mcp={transport:'http',url:'https://fixture.invalid/mcp'};
window.fixtureApps.plugins[2].components.push(...['command','prompt'].map((type,index)=>({kind:'hook',id:'hook-'+type,name:type==='command'?'SessionStart':'Stop',description:'Hook fixture',hook:{definitionHash:'hash-'+index,definition:{event:type==='command'?'SessionStart':'Stop',handler:{type,command:'echo reviewed'}},executable:type==='command'}})));
window.fixtureOverview={revision:2,servers:[{id:'blender',name:'Blender MCP',description:'Blender tools',enabled:true,transport:'stdio'}],snapshot:{protocol:'bush.mcp_snapshot_result.v1',snapshotId:'cardbush-product-mcp',revision:2000001,configurationRevision:2,applicationState:'applied',servers:[{id:'blender',health:'ready',tools:Array.from({length:26},(_,i)=>({remoteName:'tool'+i,runtimeName:'mcp__blender__tool'+i}))}]}};
window.fixtureOverview.snapshot.servers.push({id:'browser_use',health:'ready',tools:Array.from({length:15},(_,i)=>({remoteName:'tool'+i,runtimeName:'mcp__browser_use__tool'+i}))});
window.fixtureReads=0;window.fixtureFailure=false;window.listeners=new Set();window.opened=[];window.externalUrls=[];window.externalOpenFails=false;
window.cardbushDesktop={onCapabilityCatalogChanged:fn=>{listeners.add(fn);return()=>listeners.delete(fn)},openExternal:async url=>{if(externalOpenFails)throw Error('fixture browser unavailable');externalUrls.push(url)}};
window.cardbushDesktop.browser={profiles:async()=>[{id:'chrome:Default',browser:'chrome',name:'Fixture profile'}],importBookmarks:async()=>({bookmarks:[{title:'Fixture favorite',url:'https://favorite.example/'}],skipped:0})};
window.localInstalls=[];window.localNotifications=[];
window.cardbushDesktop.installLocalPlugin=kind=>new Promise((resolve,reject)=>{localInstalls.push(kind);window.finishLocalInstall=resolve;window.failLocalInstall=reject});
window.accountStatus={state:'signed_out',experimental:true};window.accountListeners=new Set();window.accountActions=[];window.accountFailure=false;window.deferCancelledAccount=false;
window.publishAccount=state=>{accountStatus={state,experimental:true};for(const fn of accountListeners)fn()};
Object.assign(window.cardbushDesktop,{
 openAiAccountStatus:async()=>structuredClone(accountStatus),
 onOpenAiAccountChanged:fn=>{accountListeners.add(fn);return()=>accountListeners.delete(fn)},
 openAiAccountAction:async action=>{accountActions.push(action);if(accountFailure)throw Error('OpenAI fixture unavailable');
  if(action==='login'){publishAccount('signing_in');await new Promise((resolve,reject)=>{window.finishOpenAiLogin=resolve;window.failOpenAiLogin=()=>reject(Error('late account failure'))});}
  if(action==='cancel_login'){publishAccount('signed_out');if(!deferCancelledAccount)window.finishOpenAiLogin?.();}
  if(action==='logout')publishAccount('signed_out');return structuredClone(accountStatus);},
});
Object.assign(window.cardbushDesktop,{
 accountsSnapshot:async()=>({providers:accountProviders,accounts:[openAiAccountSummary(accountStatus)],errors:[]}),
 onAccountsChanged:fn=>{accountListeners.add(fn);return()=>accountListeners.delete(fn)},
 accountsAction:async command=>{if(command.providerId!=='openai'||command.accountId!=='openai:default')throw Error('Wrong account');await window.cardbushDesktop.openAiAccountAction(command.action);return window.cardbushDesktop.accountsSnapshot()},
});
window.fixtureCommands=[{id:'native-demo:review',description:'原生命令审查',argumentHint:'[file] [mode]'}];window.sentCommands=[];
window.cardbushDesktop.pluginCommands=async()=>fixtureCommands;
window.mcpRequests=[];window.mcpAnswers=[];window.mcpListeners=new Set();window.authCalls=[];window.authUrls=[];window.fixtureLoginError=false;window.fixtureReconnectWait=false;
window.troubleshootingReads=[];
Object.assign(window.cardbushDesktop,{
 pluginTroubleshootingContext:async(pluginId,componentId)=>{troubleshootingReads.push({pluginId,componentId});if(window.troubleshootingFailure)throw Error('PRIVATE_FAILED_CONTEXT');if(window.troubleshootingWait)await new Promise(resolve=>window.finishTroubleshooting=resolve);const item=fixtureApps.plugins.find(item=>item.id===pluginId);const pluginRoot='C:/Fixture Plugins/'+pluginId;return{capturedAt:'2026-09-15T08:00:00Z',application:'CardBush',pluginId,componentId,version:item.version,source:item.source,manifestPath:item.manifestPath,pluginRoot,pluginEnabled:true,serviceId:'plugin_'+pluginId.replaceAll('.','_')+'_'+componentId,pluginConfigurationRevision:fixtureApps.revision,mcpConfigurationRevision:fixtureOverview.revision,configuredLaunch:{transport:'stdio',command:'node',args:[pluginRoot+'/server.mjs'],cwd:pluginRoot,environmentNames:['API_KEY']}}},
 savePluginConnections:async({pluginId,expectedRevision,connections,secrets})=>{if(window.marketSaveFails)throw Error('fixture activation failed');if(expectedRevision!==fixtureApps.revision)throw Error('revision conflict');const saved=structuredClone(connections);for(const [name,secret] of Object.entries(secrets??{})){saved[name]??={};saved[name].oauth??={};if(secret===null)delete saved[name].oauth.clientSecretRef;else saved[name].oauth.clientSecretRef='a'.repeat(64);}fixtureApps={...fixtureApps,revision:fixtureApps.revision+1,plugins:fixtureApps.plugins.map(item=>item.id===pluginId?{...item,config:{...item.config,mcp_servers:saved}}:item)};return{saved:true,configurationRevision:fixtureApps.revision,connections:saved}},
 mcpRequests:async()=>window.mcpRequests,
 onMcpRequestsChanged:fn=>{mcpListeners.add(fn);return()=>mcpListeners.delete(fn)},
 answerMcpRequest:async(id,answer)=>{mcpAnswers.push({id,answer});window.mcpRequests=window.mcpRequests.filter(item=>item.id!==id);for(const fn of mcpListeners)fn();return true},
 openMcpRequestUrl:async id=>authUrls.push(id),
 mcpConnectionAction:async(id,action)=>{authCalls.push({id,action});if(action==='reconnect'&&fixtureReconnectWait)return new Promise((resolve,reject)=>{window.finishReconnect=resolve;window.failReconnect=()=>reject(Error('late cancelled reconnect failure'))});if(action==='login'&&fixtureLoginError){fixtureOverview={...fixtureOverview,snapshot:{...fixtureOverview.snapshot,servers:fixtureOverview.snapshot.servers.map(server=>server.id===id?{...server,health:'configuration_required',lastError:'Client ID placeholder'}:server)}};throw Error('Client ID placeholder');}if(action==='login')return new Promise(resolve=>{window.finishLogin=resolve});if(action==='cancel_login')window.finishLogin?.();return{}},
 pluginMarketPresentation:async()=>({displayName:'',description:'',logo:'data:image/svg+xml;base64,'+btoa('<svg xmlns="http://www.w3.org/2000/svg" width="36" height="36"><rect width="36" height="36" rx="8" fill="teal"/></svg>'),logoDark:''}),
});
window.showMcpRequests=value=>{window.mcpRequests=value;for(const fn of mcpListeners)fn()};
window.marketSources=[{id:'builtin',kind:'local',location:'bundled',builtin:true}];
window.marketInstalls=0;window.marketSaveFails=false;window.marketSlow=false;window.marketCached=false;window.marketAddFails=false;
window.marketRateLimitUntil=0;window.marketPreviewReads=0;window.marketMissingVariables=false;
window.marketInstallSlow=false;window.marketProgress=null;
window.marketSourceCalls=0;window.marketSourceSlow=false;window.marketLocalCalls=0;
Object.assign(window.cardbushDesktop,{
 pluginMarketSources:async()=>marketSources,
 addPluginMarket:async value=>{marketSourceCalls++;if(marketSourceSlow)await new Promise(resolve=>window.finishMarketSource=resolve);if(marketAddFails)throw Error("Error invoking remote method 'plugins:market-add': Error: net::ERR_CONNECTION_RESET");const source={id:'remote',kind:'github',location:value,ref:'HEAD'};marketSources.push(source);return source},
 addLocalPluginMarket:async()=>{marketLocalCalls++;return null},
 removePluginMarket:async id=>{marketSources=marketSources.filter(source=>source.id!==id)},
 pluginMarketCatalog:async id=>({source:marketSources.find(source=>source.id===id),name:id,displayName:id==='builtin'?'CardBush 精选':'示例市场',fetchedAt:'2026-09-09',cached:marketCached,error:marketCached?'fixture offline':undefined,entries:id==='builtin'?[{name:'chrome',description:'Browser',category:'Tools',available:true}]:[
 {name:'claude-example',description:'Claude Skills 与 MCP',category:'Tools',available:true},
 {name:'hook-example',description:'依赖 Hooks 的插件',category:'Tools',available:true},
 {name:'unavailable',description:'发布者未开放安装',category:'Tools',available:false,unavailableReason:'policy'}]}),
 previewMarketPlugin:async(id,name)=>{marketPreviewReads++;if(marketRateLimitUntil>Date.now())throw Error("Error invoking remote method 'plugins:market-preview': Error: codeload.github.com: Marketplace requests are temporarily rate limited (HTTP 429). [market-rate-limit:"+marketRateLimitUntil+"]");const value={token:'token-'+name,id:name,name,description:'示例插件',version:'1.0.0',developerName:'Fixture',source:'https://github.com/fixture/plugins',revision:'a'.repeat(40),format:'claude',validation:'metadata',components:[{kind:'skill',name:'Example',description:'示例技能'},{kind:'mcp',name:'Echo',description:'MCP service'}],requirements:['node'],issues:name==='hook-example'?[{code:'components',detail:'hooks'}]:[],warnings:marketMissingVariables?[{code:'variables',detail:'FIXTURE_API_KEY'}]:[],updating:false};if(marketSlow)return new Promise(resolve=>{window.finishMarketPreview=()=>resolve(value)});return value},
 installMarketPlugin:async token=>{if(marketInstallSlow){marketProgress={phase:'downloading',downloadedBytes:36*1024*1024,totalBytes:60*1024*1024,cancellable:true};await new Promise((resolve,reject)=>{window.finishMarketInstall=resolve;window.failMarketInstall=reject})}marketInstalls++;marketProgress={phase:'completed',downloadedBytes:60*1024*1024,cancellable:false};if(!fixtureApps.plugins.some(item=>item.id==='claude-example'))fixtureApps={...fixtureApps,plugins:[...fixtureApps.plugins,plugin('claude-example','Claude Example','echo','user')]};return{id:'claude-example',manifestPath:'fixture'}},
 pluginMarketInstallProgress:async()=>marketProgress,
 cancelMarketPluginInstall:async()=>{marketProgress={...marketProgress,phase:'cancelled',cancellable:false};window.failMarketInstall?.(Error('Plugin installation cancelled. [market-cancelled]'));return true},
});
window.refreshFixture=()=>{for(const fn of listeners)fn()};
window.fixtureCatalogReads=0;window.inspectedPaths=[];
window.cardbushDesktop.inspectLocalReference=async path=>{window.inspectedPaths.push(path);return{path,name:path.split('/').at(-1),kind:'file'}};
if(location.hash==='#transcript')window.deferNextAppsRead=true;
const skill={name:'compat:manual',displayName:'手动审查',description:'检查当前修改',defaultPrompt:'请审查当前修改并说明依据。',invocationMode:'manual',path:'fixture/skills/manual/SKILL.md',source:'plugin',sourceId:'compat',sourceLabel:'Compatibility',content:'Review evidence.',packageDir:'fixture',routingHidden:true,requires:[],conflictsWith:[],companionTools:[],blockedTools:[],requiredReads:[],conditionalReads:[],resourceQuickRefs:[]};
const props={language:'zh',initialTab:'plugins',skills:[skill],disabledSkillNames:new Set(),onToggleSkill:()=>{},onReloadSkills:async()=>[skill],onLoadSkillDetail:async()=>skill,onOpenMcp:id=>opened.push(id??'new'),onNotify:message=>localNotifications.push(message)};
function PluginFixture(props){const [unified,setUnified]=React.useState(false);const [presentation,setPresentation]=React.useState('catalog');window.setUnifiedNetwork=setUnified;window.showNetworkCatalog=()=>setPresentation('catalog');return <PluginManagementPanel {...props} key={presentation} presentation={presentation} onOpenNetwork={unified?()=>{opened.push('proxy');setPresentation('network')}:undefined}/>}
function Fixture(){const [composer,setComposer]=React.useState(false);const [draft,setDraft]=React.useState('');const [transcript,setTranscript]=React.useState(location.hash==='#transcript'?JSON.parse(sessionStorage.getItem('transcript-fixture')??'[]'):null);window.showTranscript=messages=>{sessionStorage.setItem('transcript-fixture',JSON.stringify(messages));setTranscript(messages)};window.showComposer=()=>setComposer(true);window.showPlugins=()=>setComposer(false);window.setFixtureDraft=setDraft;window.fixtureDraft=draft;
if(transcript)return <div className="app theme-dark" style={{'--accent':'#78a9ef','--text':'#ecebe5','--text-mid':'#c5c3b9','--text-soft':'#a4a195','--border':'#44433e',background:'#1e1e1b',padding:24,minHeight:'100vh',boxSizing:'border-box'}}>{transcript.map((content,index)=><MessageBubble key={index} message={{id:'fixture-user-'+index,role:'user',content,createdAt:'2026-09-11T12:00:00Z'}} language="zh" sending={false} activeTurnId="" activeAssistantMessageId="" onRegenerate={async()=>{}} onEditUserMessage={async()=>{}} onRetryGuidance={async()=>{}} onRevertChangeReport={async()=>{}}/>)}</div>;
return <div className="app theme-dark" style={{minWidth:0,width:'100%',height:'100vh',overflow:'auto'}}><WindowBackButton language={props.language}/><main style={{padding:26,width:'100%',boxSizing:'border-box'}}>{composer?<Composer language="zh" autoFocus draft={draft} onDraftChange={setDraft} sending={false} selectedModel="fixture" availableModels={[{id:'fixture',provider:'custom',modelName:'fixture',apiKey:'',baseUrl:'',enabled:true}]} referencePlanAvailable={false} referencePlanMode="off" permissionMode="ask_for_approval" subagentPermissionRouting="parent" reasoningLevelAvailable={false} reasoningLevel="medium" reasoningLevels={[]} onModelChange={()=>{}} onReferencePlanModeChange={()=>{}} onPermissionModeChange={()=>{}} onSubagentPermissionRoutingChange={()=>{}} onReasoningLevelChange={()=>{}} onSend={async text=>{sentCommands.push(text);setDraft('')}} onCancel={async()=>{}} disabledSkillNames={new Set()} visualInputAvailable={false} visualInputEnabled={false} onConfigureModels={()=>{}} onToggleSkill={()=>{}} onVisualInputEnabledChange={()=>{}}/>:<PluginFixture {...props} onOpenPrompt={prompt=>{window.openedPrompt=prompt;setDraft(prompt);setComposer(true)}}/>}</main><McpUserRequests language="zh"/></div>}
let fixtureRoot=createRoot(document.getElementById('root'));
fixtureRoot.render(<Fixture/>);
window.remountPlugins=()=>{fixtureRoot.unmount();fixtureRoot=createRoot(document.getElementById('root'));fixtureRoot.render(<Fixture/>)};
`;
if (localization) {
  const { loadProductPluginCatalog } = await import('../dist-electron/productPlugins.js');
  const catalog = await loadProductPluginCatalog([{ path: resolve('assets/plugins'), source: 'bundled' }]);
  source += `
    fixtureApps.plugins = [...${JSON.stringify(catalog)}.map(plugin=>({...plugin,installed:true,enabled:true,config:{}})),fixtureApps.plugins[2]];
    window.setFixtureLanguage=language=>{props.language=language;fixtureRoot.render(<Fixture/>)};
  `;
}
if (coreSettings) {
  source = source.replace('let fixtureRoot=createRoot', `
    import {themeClassNames} from '${local('src/features/appearance/themeRuntime.ts')}';
    import '${local('src/features/settings/settingsLayout.css')}';
    import {SettingsDirectory} from '${local('src/features/settings/SettingsDirectory.tsx')}';
    window.fixtureBrowser={protocol:'cardbush.browser_config.v1',revision:1,startPage:'https://www.google.com/'};
    Object.assign(window.cardbushDesktop,{
      readBrowserConfiguration:async()=>structuredClone(fixtureBrowser),
      updateBrowserConfiguration:async input=>{fixtureBrowser={...fixtureBrowser,startPage:input.startPage,revision:fixtureBrowser.revision+1};return structuredClone(fixtureBrowser)},
      browserConnectorStatus:async()=>structuredClone(window.fixtureConnector),
      setupBrowserConnector:async()=>{Object.assign(window.fixtureConnector,{connectorEnabled:true,lifecycleState:'enabled',bridgeRegistered:false,bridgeRunning:true});window.connectorActions.push('enable')},
      pairBrowserConnector:async input=>{window.connectorActions.push('pair');window.lastPairInput=input;window.fixtureConnector.pendingPairingId='c'.repeat(32);return {code:'CB2.45678.fixture-secret',id:'c'.repeat(32),browser:input.browser,expiresAt:new Date(Date.now()+300000).toISOString()}},
      selectDefaultBrowserConnection:async id=>{window.fixtureConnector.defaultConnectionId=id;window.connectorActions.push('default');return structuredClone(fixtureConnector)},
      revokeBrowserConnection:async id=>{window.fixtureConnector.connections=fixtureConnector.connections.filter(connection=>connection.id!==id);window.connectorActions.push('revoke');return structuredClone(fixtureConnector)},
      copyLegacyBrowserConnectorCleanup:async()=>{window.connectorActions.push('legacy-cleanup')},
      disableBrowserConnector:async()=>{Object.assign(window.fixtureConnector,{connectorEnabled:false,lifecycleState:'disabled',bridgeRegistered:false,bridgeRunning:false,extensionConnected:false,connections:[],defaultConnectionId:''});window.connectorActions.push('disable')},
      removeBrowserConnector:async()=>{Object.assign(window.fixtureConnector,{connectorEnabled:false,lifecycleState:'disabled',bridgeRegistered:false,bridgeRunning:false,extensionConnected:false,connections:[],defaultConnectionId:''});window.connectorActions.push('remove')},
    });
    window.fixtureConnector={connectorEnabled:true,lifecycleState:'enabled',platformSupported:true,nativeHostAvailable:true,extensionConnected:true,bridgeRegistered:true,bridgeRunning:true,activeTabTitle:'当前授权页面',controlledTabCount:1};
    window.fixtureConnections=[{id:'a'.repeat(32),browser:'chrome',label:'Chrome 工作账号',connected:true,controlledTabCount:1},{id:'b'.repeat(32),browser:'edge',label:'Edge 个人账号',connected:true,controlledTabCount:0}];
    Object.assign(window.fixtureConnector,{connections:structuredClone(fixtureConnections),defaultConnectionId:'a'.repeat(32)});
    window.connectorActions=[];
    function CoreFixture(){const [section,setSection]=React.useState('browser'),[theme,setTheme]=React.useState('bright'),[language,setLanguage]=React.useState('zh');window.coreLanguage=setLanguage;window.coreSection=setSection;window.coreTheme=setTheme;return <div className={'app '+themeClassNames(theme==='custom'?'dark':theme)} style={{height:'100vh',...(theme==='custom'?{'--surface':'#201b2c','--surface-strong':'#31273f','--border':'#675679','--text':'#f3eafc','--text-mid':'#cec1db','--text-soft':'#c1afce','--accent':'#d2a9f4'}:{})}}><main className="desktop-shell sidebar-is-collapsed" data-settings-visible>
        <section className="settings-shell"><SettingsDirectory language={language} page={section} active version="1.0.0"
          navigate={setSection} renderSection={id=>id==='browser'?<BrowserSettingsPanel language={language}/>:id==='computer-use'?<ComputerUseSettingsPanel language={language}/>:null}/></section>
      </main></div>}
    let fixtureRoot=createRoot`).replaceAll('fixtureRoot.render(<Fixture/>);','fixtureRoot.render(<CoreFixture/>);');
}
if (appearanceNavigation) {
  source = source.replace('className="app theme-dark"', 'className="app theme-bright"')
    .replace('<main style={{padding:26,width:', '<main className="settings-shell" style={{width:')
    .replace("boxSizing:'border-box'}}>{composer?", "boxSizing:'border-box'}}><section className=\"settings-content\" style={{width:'100%',maxHeight:'80vh',overflow:'auto'}}>{composer?")
    .replace('</main><McpUserRequests', '</section></main><McpUserRequests')
    .replace('<PluginFixture {...props} onOpenPrompt=', '<PluginFixture {...props} renderMcp={(id,dialog)=><SettingsFormDialog className="mcp-server-dialog" title="配置服务器" language="zh" onCancel={dialog.onClose} onSubmit={()=>{}} footer={<button onClick={dialog.onClose} type="button">关闭配置</button>}><div data-fixture-mcp={id??\'new\'}>MCP configuration</div></SettingsFormDialog>} onOpenPrompt=');
}
try {
  const result = await build({configFile:false,logLevel:'silent',define:{'process.env.NODE_ENV':'"production"'},plugins:[{
    name:'plugin-connections-fixture',enforce:'pre',
    resolveId(id,importer){
      if(id.endsWith('__plugin_connections_fixture__.tsx'))return '\0plugin-fixture.tsx';
      if(id==='../../backend/api'&&/(?:Plugin(?:ManagementPanel|McpSettings)\.tsx|CoreCapabilitySettings\.tsx|pluginCatalog\.ts|SettingsHostContext\.ts)$/.test(importer??''))return '\0plugin-fixture-api';
    },
    load(id){
      if(id==='\0plugin-fixture.tsx')return source;
      if(id==='\0plugin-fixture-api')return `
        export const fetchMcpServers=async()=>{throw Error('Unexpected standalone MCP read')};
        export const saveMcpServerConfig=fetchMcpServers,setMcpServerEnabled=fetchMcpServers,deleteMcpServerConfig=fetchMcpServers;
        export async function fetchCardbushAppsConfiguration(){window.fixtureCatalogReads++;if(window.fixtureAppsFailure)throw Error('catalog offline');const value=structuredClone(window.fixtureApps);if(window.deferNextAppsRead){window.deferNextAppsRead=false;await new Promise(resolve=>window.releaseAppsRead=resolve);}return value;}
        export async function saveCardbushAppsConfiguration(value){if(window.marketSaveFails)throw Error('fixture activation failed');if(value.revision!==window.fixtureApps.revision)throw Error('revision conflict');window.fixtureApps={...value,revision:value.revision+1};if(window.proxySyncFails)throw Error('fixture runtime refresh failed');return window.fixtureApps;}
        export async function savePluginSearchResultLimit(limit){window.searchSaveCalls=(window.searchSaveCalls??0)+1;if(window.searchSaveFails)throw Error('fixture search setting failed');if(window.deferSearchSave)await new Promise(resolve=>window.finishSearchSave=resolve);window.fixtureApps={...window.fixtureApps,revision:window.fixtureApps.revision+1,searchResultLimit:limit};return structuredClone(window.fixtureApps);}
        export async function fetchMcpConnectionOverview(){window.fixtureReads++;if(window.fixtureFailure)throw Error('fixture offline');const value=structuredClone(window.fixtureOverview);if(window.fixtureReadDelay)await new Promise(resolve=>setTimeout(resolve,window.fixtureReadDelay));return value;}
        export async function setMcpServerProxy(id,proxy){if(window.proxySaveFails)throw Error('fixture proxy save failed');window.fixtureOverview={...window.fixtureOverview,servers:window.fixtureOverview.servers.map(item=>item.id===id?{...item,proxy}:item)};}
        export async function resetMcpServerProxies(){if(window.proxySaveFails)throw Error('fixture proxy save failed');window.fixtureOverview={...window.fixtureOverview,servers:window.fixtureOverview.servers.map(item=>({...item,proxy:undefined}))};}
        export async function uninstallCardbushPlugin(id){window.uninstallCalls??=[];window.uninstallCalls.push(id);if(window.uninstallFails)throw Error('fixture uninstall failed');if(window.deferUninstall)await new Promise(resolve=>window.finishUninstall=resolve);if(window.uninstallApplyError){window.fixtureApps={...window.fixtureApps,revision:window.fixtureApps.revision+1,plugins:window.fixtureApps.plugins.map(plugin=>plugin.id===id?{...plugin,enabled:false,removalPending:true}:plugin)};throw Error('fixture runtime unavailable');}window.fixtureApps={...window.fixtureApps,revision:window.fixtureApps.revision+1,plugins:window.fixtureApps.plugins.filter(plugin=>plugin.id!==id)};return{configuration:window.fixtureApps};}
      `;
    },
  }],build:{outDir:directory,emptyOutDir:true,minify:false,lib:{entry:resolve('__plugin_connections_fixture__.tsx'),formats:['iife'],name:'PluginFixture'}}});
  const outputs=(Array.isArray(result)?result:[result]).flatMap(item=>item.output);
  const entry=outputs.find(item=>item.type==='chunk'&&item.isEntry);
  const css=outputs.filter(item=>item.type==='asset'&&item.fileName.endsWith('.css'));
  await writeFile(join(directory,'index.html'),`<!doctype html><html><head><meta charset="utf-8">${css.map(item=>`<link rel="stylesheet" href="${item.fileName}">`).join('')}</head><body><div id="root"></div><script src="${entry.fileName}"></script></body></html>`);
  const require=createRequire(import.meta.url),env={...process.env};
  if (process.argv.includes('--settings-only')) env.CARDBUSH_PLUGIN_SETTINGS_ONLY = '1';
  if (process.argv.includes('--network-only')) env.CARDBUSH_PLUGIN_NETWORK_ONLY = '1';
  if (process.argv.includes('--marketplace-only')) env.CARDBUSH_PLUGIN_MARKETPLACE_ONLY = '1';
  if (process.argv.includes('--background-approval-only')) env.CARDBUSH_BACKGROUND_APPROVAL_UI_ONLY = '1';
  delete env.ELECTRON_RUN_AS_NODE;delete env.NODE_OPTIONS;
  const worker = localization ? 'scripts/test-plugin-localization-ui.cjs' : coreSettings ? 'scripts/test-core-settings-ui.cjs' : appearanceNavigation ? 'scripts/test-plugin-appearance-worker.cjs' : 'scripts/test-plugin-connections-ui-worker.cjs';
  const run=spawnSync(require('electron'),[worker,directory],{env,windowsHide:true,stdio:'inherit',timeout:55000});
  assert.equal(run.status,0,String(run.error??'Plugin UI fixture failed'));
} finally {
  assert.ok(directory.startsWith(parent+sep+'plugin-connections-ui-'));
  await rm(directory,{recursive:true,force:true,maxRetries:10,retryDelay:100});
}
