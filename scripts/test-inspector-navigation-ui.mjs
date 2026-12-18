// @desktop-test {"release":[""]}
import assert from 'node:assert/strict';
import * as i18n from '@cardbush/platform/i18n';
import { build } from 'vite';
import ts from 'typescript';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve, join, sep } from 'node:path';
import { spawnSync } from 'node:child_process';

const sourceModule = { exports: {} };
const compiled = ts.transpileModule(await readFile('src/features/inspector/inspectorTabs.ts', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
new Function('module', 'exports', 'require', compiled)(sourceModule, sourceModule.exports,
  name => { assert.equal(name, '../../i18n'); return i18n; });
const { inspectorTabsReducer: reduce, workSummaryInspectorTab: summaryTab } = sourceModule.exports;
let state = { tabs: [], activeId: '' };
assert.equal(reduce(state, { type: 'activate', id: 'missing' }), state);
for (const tab of [
  { id: 'file', kind: 'resource', detail: { target: 'C:/file.md', title: 'Notes' } },
  { id: 'review', kind: 'review', conversationId: 'a' },
  { id: 'shadow', kind: 'shadow', context: { sessionId: 'a' } },
  summaryTab({ kind: 'turn-history', sessionId: 'a', turnId: 'one' }, 'zh'),
  summaryTab({ kind: 'subagent-task', sessionId: 'a', task: { toolCallId: 'call' } }, 'zh'),
]) state = reduce(state, { type: 'open', tab });
assert.equal(state.tabs.length, 5);
const childId = state.activeId;
state = reduce(state, { type: 'open', tab: summaryTab({ kind: 'subagent-task', sessionId: 'a', task: { taskId: 'assigned', toolCallId: 'call' } }, 'zh') });
assert.equal(state.activeId, childId, 'assigned task identity must not duplicate or remount an open child page');
assert.equal(state.tabs.length, 5);
state = reduce(state, { type: 'open', tab: summaryTab({ kind: 'subagent-task', sessionId: 'a', task: { taskId: 'assigned', childSessionId: 'child-a' } }, 'zh') });
state = reduce(state, { type: 'open', tab: summaryTab({ kind: 'subagent-task', sessionId: 'a', task: { taskId: 'human-followup', childSessionId: 'child-a' } }, 'zh') });
assert.equal(state.activeId, childId, 'a later turn reuses the same child conversation tab');
assert.equal(state.tabs.length, 5);
state = reduce(state, { type: 'open', tab: summaryTab({ kind: 'turn-history', sessionId: 'a' }, 'zh') });
assert.equal(state.tabs.length, 5, 'single and all-turn entry points share the session history tab');
state = reduce(state, { type: 'open', tab: summaryTab({ kind: 'turn-history', sessionId: 'b' }, 'en') });
assert.equal(state.tabs.length, 6, 'different sessions keep separate history');
state = reduce(state, { type: 'close', ids: new Set(['history:b']) });
assert.equal(state.activeId, childId, 'closing the last tab selects its neighbor');
state = reduce(state, { type: 'open', tab: { id: 'file', kind: 'resource', detail: { target: 'C:/file.md' } } });
assert.equal(state.tabs[0].detail.title, 'Notes');
state = reduce(state, { type: 'close', ids: new Set(['file', 'review', 'shadow']) });
assert.equal(state.activeId, 'history:a', 'batch close leaves a valid selected page');
state = reduce(state, { type: 'close', ids: new Set(state.tabs.map(tab => tab.id)) });
assert.deepEqual(state, { tabs: [], activeId: '' });
const appSource = await readFile('src/App.tsx', 'utf8');
assert.doesNotMatch(appSource, /\[workSummaryInspector|displayedWorkSummaryInspector|active && displayedReviewConversation/);
assert.match(appSource, /const inspectorWorkspaceId = workspacePage \? PERSONAL_TAB_WORKSPACE : conversationInspectorWorkspaceId;/, 'the personal workspace and side panel have different owners');
assert.match(appSource, /const inspectorSplitPage = workspacePage \? undefined : splitPage\(section\);[\s\S]*?useInspectorTabs\(inspectorWorkspaceId, inspectorSplitPage\)/, 'only conversation panels use split-page visibility');
assert.match(appSource, /<InspectorTabPages tabs=\{retainedInspectorTabs\}/, 'inactive conversations keep their mounted pages');
assert.match(appSource, /startPage=\{<InspectorActions [^>]*tabId=\{tab\.id\}/, 'start-page actions receive the clicked tile ID even in split view');
assert.match(appSource, /reviewConversationsById\.get\(tab\.conversationId\)/);

const parent = resolve('tmp');
await mkdir(parent, { recursive: true });
const directory = await mkdtemp(join(parent, 'inspector-navigation-'));
const local = file => resolve(file).replaceAll('\\', '/');
const source = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { useInspectorTabs } from '${local('src/hooks/useInspectorTabs.ts')}';
import { inspectorResourceTab, unusedInspectorStart } from '${local('src/features/inspector/inspectorTargets.ts')}';
import { newBrowserTab } from '${local('src/features/browser/browserStartPage.ts')}';
import { workSummaryInspectorTab } from '${local('src/features/inspector/inspectorTabs.ts')}';
import { InspectorTabPages } from '${local('src/features/inspector/InspectorTabPages.tsx')}';
import { InspectorActions } from '${local('src/features/inspector/InspectorActions.tsx')}';
import { InspectorHistoryButtons, inspectorHistoryActions } from '${local('src/features/inspector/InspectorHistoryButtons.tsx')}';
import { useWindowHistoryInput } from '${local('src/features/navigation/useWindowHistoryInput.ts')}';
import { InspectorTileFrame } from '${local('src/features/inspector/InspectorTileFrame.tsx')}';
import { InspectorWebview } from '${local('src/features/inspector/InspectorWebview.tsx')}';
import { WorkSummaryInspector } from '${local('src/features/chat/WorkSummaryInspector.tsx')}';
import { ConversationChangeDialog } from '${local('src/features/sidebar/ChatSidebar.tsx')}';
import { ShadowWindow } from '${local('src/ShadowWindow.tsx')}';
import '${local('src/styles/theme.css')}';
import '${local('src/styles/app.css')}';
const messages = Array.from({length:9},(_,i) => [
  {id:'u'+i,role:'user',content:'第 '+i+' 轮：检查构建与输出结果',turnId:'turn-'+i},
  {id:'m'+i,role:'assistant',content:'已完成',turnId:'turn-'+i,createdAt:'2026-09-11T15:26:00Z',
    loopHistory:[{id:'l'+i,role:'assistant',content:('执行记录 '+i+'：检查文件、验证构建、整理结果。\\n\\n').repeat(8)}]}
]).flat();
const reports = [{id:'report',messageId:'m',turnId:'turn-1',createdAt:'2026-09-11T15:26:00Z',fileCount:2,additions:2,deletions:0,
  files:['first.ts','second.ts'].map(name=>({path:'C:/fixture/'+name,additions:1,deletions:0,diff:'@@ -0,0 +1 @@\\n+const value = 1;',lines:[{kind:'addition',text:'const value = 1;'}]}))}];
window.taskReads=0; window.fileReads=0; window.shadowCreates=0; window.shadowDeletes=0;
window.runtimeTask = {protocol:'bush.subagent_task.v1',taskId:'child',parentSessionId:'a',parentTurnId:'first',childSessionId:'child-session',
  status:'running',revision:1,prompt:'独立任务',inheritContext:true,inheritedMessageCount:0,usage:{},createdAt:'2026-09-11T14:00:00Z',updatedAt:'2026-09-11T14:00:00Z'};
window.fixtureClient = {
  listSessions:async()=>[{sessionId:'a',turns:[{turnId:'first',status:'completed'}]}],
  getSubagentTask:async()=>{window.taskReads++;return structuredClone(window.runtimeTask);},
  getSession:async id=>({sessionId:id,revision:1,metadata:{title:'源会话'},turns:[],supersededMessageIds:[]}),
  createSession:async()=>{window.shadowCreates++;}, deleteSession:async()=>{window.shadowDeletes++;},
  getLiveSession:async id=>({sessionId:id,revision:1,metadata:{title:'源会话'},turns:[{turnId:'first',turnSequence:1,messages:[]}],supersededMessageIds:[]}),
  getConversationSession:async()=>null,
};
window.cardbushDesktop = {
  readWorkspaceDirectory:async()=>({entries:['first.ts','second.ts'].map(name=>({name,path:'C:/fixture/'+name,kind:'file'}))}),
  readTextPreview:async()=>{window.fileReads++;return {content:'# 本地文件\\n\\n预览内容',truncated:false,encoding:'utf-8'};},
};
const noop=()=>{};
const shortcuts={};
window.conversationHistory=[];
function Harness() {
  const tabs=useInspectorTabs();
  const handles=React.useRef({});
  const [nav,setNav]=React.useState({});
  const [layout,setLayout]=React.useState(null);
  useWindowHistoryInput({onBack:()=>window.conversationHistory.push('back'),onForward:()=>window.conversationHistory.push('forward'),
    onInspectorHistory:(direction,id=tabs.activeId)=>{
      const tab=tabs.tabs.find(tab=>tab.id===id);
      if (tab) inspectorHistoryActions({tab,navigation:nav[id],handle:handles.current[id],onStep:tabs.stepStartHistory})[direction]?.();
    }},shortcuts);
  const updateNav=React.useCallback((id,value)=>setNav(previous=>({...previous,[id]:value})),[]);
  const [language,setLanguage]=React.useState('zh');
  const [currentSession,setSession]=React.useState('a');
  const [liveReports,setReports]=React.useState(reports);
  const openHistory=(turnId,sessionId=currentSession)=>tabs.openTab(workSummaryInspectorTab({kind:'turn-history',sessionId,turnId},language));
  const openReview=(initialFilePath='')=>tabs.openTab({id:'review:a',kind:'review',conversationId:'a',title:'审查',initialFilePath,selectionRequestId:crypto.randomUUID()});
  const openShadow=()=>tabs.openTab({id:'shadow:a',kind:'shadow',title:'Shadow',context:{windowId:'shadow:a',sessionId:'a',sourceTurnId:'',title:'源会话',language:'zh',theme:'dark',accentColor:'#6699ff',themeVariables:{},modelConfig:{id:'fixture'},reasoningLevel:'medium',projectDir:'',initialMode:'readonly'}});
  const openResource=(id,target)=>tabs.openTab({id,kind:'resource',detail:{target,title:id}});
  const openDefault=()=>tabs.openTab({...inspectorResourceTab(newBrowserTab(language),'shared'),defaultStart:true});
  const openFile=()=>tabs.openResource(inspectorResourceTab({target:'C:/from-chat.md'},'shared'),'shared',unusedInspectorStart(tabs.tabs,nav));
  window.navigation={...tabs,openHistory,openReview,openShadow,openResource,setLayout,setLanguage,setSession,refreshReports:()=>setReports(current=>structuredClone(current))};
  return <div className="app theme-dark" style={{display:'flex',height:'100vh'}}>
    <main id="conversation-scroll" style={{flex:1,overflow:'auto',height:'100%'}}><button id="outside">会话区</button>
      <button id="empty-pane" onClick={openDefault}>Open pane</button><button id="chat-file" onClick={openFile}>from-chat.md</button>
      <div style={{height:2400}}>当前会话：{currentSession}</div></main>
    <aside id="right-inspector" className="right-inspector" style={{width:520,flex:'0 0 520px','--side-panel-width':'520px'}}>
      <div className="right-inspector-viewport"><div className="right-inspector-content">
      <header className="right-inspector-toolbar with-tabs">
        <div className="right-inspector-tabs" role="tablist">{tabs.tabs.map(tab=><button key={tab.id} data-tab={tab.id} role="tab" aria-selected={tab.id===tabs.activeId} onClick={()=>{tabs.activateTab(tab.id);}}>{tab.kind}</button>)}</div>
        <button id="add" className="right-inspector-new-tab" onClick={()=>openResource(crypto.randomUUID(),'about:blank')}>+</button>
      </header>
      {!layout && tabs.activeTab && <div className="right-inspector-navigation"><InspectorHistoryButtons tab={tabs.activeTab}
        language={language} navigation={nav[tabs.activeId]} handle={handles.current[tabs.activeId]} onStep={tabs.stepStartHistory}/></div>}
      <div className="right-inspector-body"><InspectorTabPages tabs={tabs.tabs} activeId={tabs.activeId} layout={layout} onActivate={tabs.activateTab}
        renderFrame={tab=><InspectorTileFrame tab={tab} language={language} navigation={nav[tab.id]} handle={handles.current[tab.id]} onStep={tabs.stepStartHistory} onSwap={noop}/>}>{(tab,active)=>
        tab.kind==='history'||tab.kind==='subagent'?<WorkSummaryInspector active={active} language={language} detail={tab.detail} messages={messages}/>
        :tab.kind==='resource'?<InspectorWebview key={tab.detail.target} ref={handle=>{handles.current[tab.id]=handle;}} identity={tab.id}
          target={tab.detail.target} source={tab.detail.target} language={language} onOpenTarget={noop} onNavigationStateChange={updateNav}
          onLeaveStartPage={tab.forwardPage?()=>tabs.stepStartHistory(tab.id,'discard-forward'):undefined}
          startPage={<InspectorActions language={language} tabId={tab.id} filesAvailable shadowUnavailableReason=""
            onOpenHistory={id=>tabs.navigateStartPage(id,[workSummaryInspectorTab({kind:'turn-history',sessionId:currentSession},language)])} onOpenReview={()=>openReview()}
            onOpenFiles={id=>tabs.navigateStartPage(id,[{id:'file',kind:'resource',detail:{target:'C:/fixture.md'}}])} onOpenShadow={openShadow}/>}/>
        :tab.kind==='shadow'?<ShadowWindow embedded context={tab.context}/>
        :<ConversationChangeDialog embedded language={language} conversation={{id:tab.conversationId,title:'审查源会话',preview:'',updatedAt:'',projectDir:'C:/fixture'}} reports={liveReports}
           initialFilePath={tab.initialFilePath} selectionRequestId={tab.selectionRequestId}
           notice="" revertingChangeId="" revertedChangeIds={new Set()} onClose={noop} onRevert={async()=>{}} onRevertAll={async()=>{}}/>
      }</InspectorTabPages></div>
      </div></div>
    </aside>
  </div>;
}
createRoot(document.getElementById('root')).render(<React.StrictMode><Harness/></React.StrictMode>);
`;
try {
  const result = await build({configFile:false,logLevel:'silent',define:{'process.env.NODE_ENV':'"development"'},plugins:[{
    name:'inspector-navigation-fixture',enforce:'pre',
    resolveId(id) {
      if(id.endsWith('__inspector_navigation__.tsx')) return '\0inspector-navigation.tsx';
      if(id.endsWith('runtime-client/ElectronRuntimeSession')) return '\0inspector-runtime';
      if(id.endsWith('/SubagentConversation')) return '\0child-navigation-view.tsx';
    },
    load(id) {
      if(id==='\0inspector-navigation.tsx') return source;
      if(id==='\0inspector-runtime') return 'export function createDesktopRuntimeSession(){return {dispose(){},client:window.fixtureClient};}';
      // This suite exercises tab ownership and polling. The real transcript,
      // composer and streaming transport have their own conversation UI suite.
      if(id==='\0child-navigation-view.tsx') return `import React from 'react';
        import { subagentTaskPresentation } from '${local('src/features/subagents/subagentTaskPresentation.ts')}';
        export function SubagentConversation({task,language}) {return <section className="subagent-conversation"><header className="subagent-conversation-heading"><small>{subagentTaskPresentation(task,language).label}</small></header></section>;}`;
    },
  }],build:{outDir:directory,emptyOutDir:true,minify:false,lib:{entry:resolve('__inspector_navigation__.tsx'),formats:['es']}}});
  const outputs=(Array.isArray(result)?result:[result]).flatMap(item=>item.output);
  const entry=outputs.find(item=>item.type==='chunk'&&item.isEntry);
  assert.ok(entry);
  const css=outputs.filter(item=>item.type==='asset'&&item.fileName.endsWith('.css'));
  await writeFile(join(directory,'index.html'),`<!doctype html><html lang="zh"><head><meta charset="utf-8">${css.map(item=>`<link rel="stylesheet" href="${item.fileName}">`).join('')}</head><body><div id="root"></div><script type="module" src="${entry.fileName}"></script></body></html>`);
  const require=createRequire(import.meta.url);
  const env={...process.env}; delete env.ELECTRON_RUN_AS_NODE; delete env.NODE_OPTIONS;
  const run=spawnSync(require('electron'),['scripts/test-inspector-navigation-ui-worker.cjs',directory],{env,windowsHide:true,stdio:'inherit',timeout:45_000});
  assert.equal(run.status,0,String(run.error??'Inspector navigation UI failed'));
} finally {
  assert.ok(directory.startsWith(parent+sep+'inspector-navigation-'));
  await rm(directory,{recursive:true,force:true,maxRetries:10,retryDelay:100});
}
