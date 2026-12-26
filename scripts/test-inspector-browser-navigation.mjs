// @desktop-test {"release":["","--browser-use","--browser-ui","--browser-chrome","--browser-audio","--web-apps"],"feature":["--browser-favicons","--browser-popups"]}
import assert from 'node:assert/strict';
import { build } from 'vite';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve, join, sep } from 'node:path';
import { spawnSync } from 'node:child_process';

const parent = resolve('tmp');
await mkdir(parent, { recursive: true });
const directory = await mkdtemp(join(parent, 'inspector-browser-'));
const local = file => resolve(file).replaceAll('\\', '/');
const source = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { createPortal } from 'react-dom';
import { InspectorWebview } from '${local('src/features/inspector/InspectorWebview.tsx')}';
import { InspectorTabPages } from '${local('src/features/inspector/InspectorTabPages.tsx')}';
import { addPanel, panelRects, resizePanelSplit, swapPanels } from '${local('src/features/inspector/panelLayout.ts')}';
import { InspectorTileFrame } from '${local('src/features/inspector/InspectorTileFrame.tsx')}';
import { BrowserBookmarkButton } from '${local('src/features/inspector/BrowserBookmarkButton.tsx')}';
import { RightInspectorResizer } from '${local('src/components/RightInspectorResizer.tsx')}';
import { useInspectorTabs } from '${local('src/hooks/useInspectorTabs.ts')}';
import { localInspectorWorkspace } from '${local('src/features/inspector/inspectorSessions.ts')}';
import { useSoftPanelPresence } from '${local('src/hooks/useSoftPanelPresence.ts')}';
import { InspectorActions } from '${local('src/features/inspector/InspectorActions.tsx')}';
import { InspectorTabStrip } from '${local('src/features/inspector/InspectorTabStrip.tsx')}';
import { InspectorTabLock } from '${local('src/features/inspector/InspectorTabLock.tsx')}';
import { useInspectorTabStrip } from '${local('src/hooks/useInspectorTabStrip.ts')}';
import { BrowserSiteIcon } from '${local('src/features/browser/BrowserSiteIcon.tsx')}';
import { BrowserTabAudioButton } from '${local('src/features/browser/BrowserTabAudioButton.tsx')}';
import { BrowserMenu } from '${local('src/features/browser/BrowserMenu.tsx')}';
import { BrowserInstallButton } from '${local('src/features/browser/BrowserInstallButton.tsx')}';
import { ApplicationLauncher } from '${local('src/features/appCenter/ApplicationLauncher.tsx')}';
import { SidebarApplications } from '${local('src/features/sidebar/SidebarApplications.tsx')}';
import { installWebApplication } from '${local('src/features/appCenter/appCenterStore.ts')}';
import { ConversationHostContext } from '${local('src/features/conversationHost.ts')}';
import { toggleBrowserBookmark, importBrowserBookmarks } from '${local('src/features/inspector/useBrowserBookmarks.ts')}';
import { newBrowserTab } from '${local('src/features/browser/browserStartPage.ts')}';
import { useInspectorBrowserActions } from '${local('src/features/inspector/useInspectorBrowserActions.ts')}';
import { useWindowHistoryInput } from '${local('src/features/navigation/useWindowHistoryInput.ts')}';
import { useKeyboardShortcuts, saveKeyboardShortcuts } from '${local('src/features/shortcuts/useKeyboardShortcuts.ts')}';
import { inspectorHistoryActions } from '${local('src/features/inspector/InspectorHistoryButtons.tsx')}';
import { useBrowserTabReferences } from '${local('src/features/browser/useBrowserTabReferences.ts')}';
import { MarkdownContent } from '${local('src/features/chatMessages/MessageBubble.tsx')}';
import { inspectorBrowserReferences } from '${local('src/features/composer/ComposerReferenceContext.ts')}';
import { promptReferenceMarkdown } from '${local('src/shared/promptReferences.ts')}';
import { bindLocalBrowserReferences, resolvePromptReferenceContext } from '${local('src/backend/promptReferenceContext.ts')}';
import '${local('src/styles/theme.css')}';
import '${local('src/styles/app.css')}';
window.openedLinks=[];
window.toolClicks=[];
window.conversationHistory=[];
window.saveKeyboardShortcuts=saveKeyboardShortcuts;
function Harness() {
  const [workspaceId,setWorkspaceId]=React.useState('shared');
  const tabs=useInspectorTabs(workspaceId), refs=React.useRef({});
  const [navigation,setNavigation]=React.useState({});
  const shortcuts=useKeyboardShortcuts();
  useWindowHistoryInput({onBack:()=>conversationHistory.push('back'),onForward:()=>conversationHistory.push('forward'),
    onInspectorHistory:(direction,id=tabs.activeId)=>{
      const tab=tabs.tabs.find(tab=>tab.id===id);
      if (tab) inspectorHistoryActions({tab,navigation:navigation[id],handle:refs.current[id]})[direction]?.();
    }},shortcuts.overrides);
  const strip=useInspectorTabStrip(tabs.activeId,tabs.tabs.length);
  const [address,setAddress]=React.useState('');
  const [layout,setLayout]=React.useState(null);
  const [covered,setCovered]=React.useState(false);
  const quickInput=React.useCallback(()=>{window.inputActions=(window.inputActions||0)+1;},[]);
  const [width,setWidth]=React.useState(820);
  const [language,setLanguage]=React.useState('zh');
  const [citation,setCitation]=React.useState('');
  const [tabContext,setTabContext]=React.useState(null);
  const inspectorOpen=tabs.open,setInspectorOpen=tabs.setOpen;
  const presence=useSoftPanelPresence(inspectorOpen,240,{keepMounted:true});
  const open=React.useCallback(detail=>{
    setInspectorOpen(true);
    window.openedLinks.push(detail.target);
    tabs.openTab({id:detail.newTab ? crypto.randomUUID() : detail.target,kind:'resource',detail});
  },[tabs.openTab]);
  const update=React.useCallback((id,state)=>setNavigation(current=>({...current,[id]:state})),[]);
  useBrowserTabReferences({tabs:tabs.allTabs,workspaceId,ownerOfTab:tabs.ownerOfTab,visible:id=>tabs.tabs.some(tab=>tab.id===id),
    select:tabs.activateTab,show:workspace=>tabs.setOpen(true,workspace),navigate:async workspace=>{setWorkspaceId(workspace);return true;}});
  React.useEffect(()=>{const receive=event=>open(event.detail);window.addEventListener('cardbush:open-inspector',receive);return()=>window.removeEventListener('cardbush:open-inspector',receive)},[open]);
  window.browserFixture={...tabs,workspaceId,setWorkspaceId,localInspectorWorkspace,open,navigation,layout,setLayout,addPanel,resizePanelSplit,swapPanels,setCovered,setWidth,setLanguage,setInspectorOpen,toggleBrowserBookmark,importBrowserBookmarks,installWebApplication,setCitation};
  useInspectorBrowserActions({workspaceId,snapshot:tabs.snapshot,bind:tabs.bindBrowserTabs,open:tabs.openTab,activate:tabs.activateTab,
    close:(id,workspace)=>tabs.closeTabs(new Set([id]),workspace),show:workspace=>tabs.setOpen(true,workspace),
    workspace:sessionId=>workspaceId==='shared'?'shared':localInspectorWorkspace(sessionId ?? '')});
  window.browserFixture.referenceFor = tabId => inspectorBrowserReferences(tabs.tabs,navigation).find(tab=>tab.tabId===tabId);
  window.browserFixture.reference = async (sessionId,tabId) => {
    const reference=window.browserFixture.referenceFor(tabId);
    if(!reference)throw Error('Reference unavailable');
    return resolvePromptReferenceContext(promptReferenceMarkdown(reference)+' Click the first video.',sessionId,undefined,'en',undefined,undefined,undefined,bindLocalBrowserReferences);
  };
  const active=navigation[tabs.activeId];
  React.useEffect(()=>setAddress(active?.url==='about:blank'?'':active?.url||''),[active?.url,tabs.activeId]);
  return <div className="app theme-bright" style={{height:'100vh','--window-frame-height':'0px'}}>
    <ConversationHostContext.Provider value={{id:'browser-fixture',plugins:[],pluginCommands:[]}}>
    <ApplicationLauncher language={language} onNavigate={app=>open({target:app.target,title:app.title})}/>
    <main className={'desktop-shell sidebar-is-collapsed window-restored'+(layout?' inspector-multi-page':'')+(covered?' inspector-covered':'')}>
    <section className="main-stage"><div style={{width:'80%',margin:'40px auto'}}><input id="conversation-draft" defaultValue="Keep this draft" style={{width:'100%'}}/>
      {${process.argv.includes('--web-apps')} && <SidebarApplications language={language}/>}
      {citation && <MarkdownContent content={citation} language="zh"/>}</div></section>
    {(presence.mounted || tabs.allTabs.length > 0) && <aside id="right-inspector" className={'right-inspector soft-panel-motion '+(presence.visible?'soft-panel-visible':'soft-panel-hidden')}
      inert={!presence.visible} aria-hidden={!presence.visible} style={{'--right-inspector-width':width+'px'}}>
    <RightInspectorResizer width={width} windowMaximized={false} onWidthChange={setWidth} onExpand={()=>setCovered(true)} softVisible={presence.visible} label="Resize workspace"/>
    <div className="right-inspector-viewport"><div className="right-inspector-content">
      <header className="right-inspector-toolbar with-tabs"><InspectorTabStrip language={language} stripRef={strip.ref} onNewTab={()=>open(newBrowserTab(language))}>
      {tabs.tabs.map(tab=><div className={'right-inspector-tab'+(tab.id===tabs.activeId?' active':'')} key={tab.id} data-inspector-tab-id={tab.id}
        onContextMenu={event=>{event.preventDefault();setTabContext({id:tab.id,x:Math.min(event.clientX,innerWidth-196),y:event.clientY});}}>
        <button role="tab" aria-selected={tab.id===tabs.activeId} className="right-inspector-tab-select" data-tab={tab.id}
          title={(navigation[tab.id]?.title||tab.detail.title||tab.id)+'\\n'+(navigation[tab.id]?.url||tab.detail.target)} onClick={()=>tabs.activateTab(tab.id)}>
          <BrowserSiteIcon url={navigation[tab.id]?.url||tab.detail.target} icon={navigation[tab.id]?.faviconUrl} icons={navigation[tab.id]?.faviconUrls} revision={navigation[tab.id]?.faviconRevision}/>
          <span className="right-inspector-tab-title">{navigation[tab.id]?.title||tab.detail.title||tab.id}</span>
        </button><BrowserTabAudioButton navigation={navigation[tab.id]} handle={refs.current[tab.id]} language={language} title={navigation[tab.id]?.title||tab.id}/>
        <button className="right-inspector-tab-close" aria-label="关闭标签页" onClick={()=>tabs.closeTabs(new Set([tab.id]))}>×</button></div>)}
      </InspectorTabStrip><BrowserMenu language={language} navigation={active} handle={refs.current[tabs.activeId]} onNavigate={url=>open({target:url,newTab:true})} onSettings={()=>toolClicks.push('browser-settings')}/></header>
      {tabContext && createPortal(<div className="right-inspector-tab-context-menu" role="menu" style={{left:tabContext.x,top:tabContext.y}}>
        <InspectorTabLock contextMenu language={language} locked={tabs.lockedIds.has(tabContext.id)}
          onToggle={()=>{tabs.toggleLock(tabContext.id);setTabContext(null);}}/>
        <BrowserTabAudioButton contextMenu language={language} title={navigation[tabContext.id]?.title||tabContext.id}
          navigation={navigation[tabContext.id]} handle={refs.current[tabContext.id]} onAction={()=>setTabContext(null)}/>
        <div role="separator"/>
        <button role="menuitem" onClick={()=>{tabs.closeTabs(new Set([tabContext.id]));setTabContext(null);}}>关闭标签页</button>
      </div>,document.querySelector('.app') ?? document.body)}
      <nav><button id="new-tab" onClick={()=>open(newBrowserTab(language))}>新标签页</button>
      <button id="back" disabled={!active?.canGoBack} onClick={()=>refs.current[tabs.activeId]?.goBack()}>后退</button>
      <button id="forward" disabled={!active?.canGoForward} onClick={()=>refs.current[tabs.activeId]?.goForward()}>前进</button>
      <button id="external" onClick={()=>window.cardbushDesktop.openExternal(active?.url||tabs.tabs.find(tab=>tab.id===tabs.activeId)?.detail.target)}>外部打开</button>
      <output id="address">{active?.url}</output></nav>
      <div className="right-inspector-navigation"><form className="right-inspector-address editable" onSubmit={event=>{event.preventDefault();refs.current[tabs.activeId]?.navigate(address);}}>
        <input aria-label="Address" placeholder="搜索或输入网址" value={address} onChange={event=>setAddress(event.target.value)}/>
        <BrowserInstallButton language={language} navigation={active}/>
        <BrowserBookmarkButton address={active?.url||''} title={active?.title||''} language={language}/>
      </form></div>
      <div className="right-inspector-body"><InspectorTabPages tabs={tabs.allTabs} activeId={tabs.activeId} layout={layout} language="zh" visible={inspectorOpen}
        onActivate={tabs.activateTab}
        onResize={(path,ratio)=>setLayout(current=>resizePanelSplit(current,path,ratio))}
        renderFrame={tab=><InspectorTileFrame tab={tab} language={language} navigation={navigation[tab.id]} handle={refs.current[tab.id]} onSwap={(from,x,y)=>{
          const bounds=document.querySelector('.right-inspector-tab-pages').getBoundingClientRect();
          const px=(x-bounds.left)/bounds.width,py=(y-bounds.top)/bounds.height;
          const to=Object.entries(panelRects(layout)).find(([id,r])=>id!==from&&px>=r.x&&px<=r.x+r.width&&py>=r.y&&py<=r.y+r.height)?.[0];
          if(to)setLayout(current=>swapPanels(current,from,to));
        }}/>}>{tab=>
        <InspectorWebview ref={value=>{refs.current[tab.id]=value;}} identity={tab.id} target={tab.detail.target} source={tab.detail.target}
          onQuickInput={covered&&tab.id===tabs.activeId?quickInput:undefined}
          startPage={<InspectorActions language={language} filesAvailable
            onOpenReview={()=>toolClicks.push('review')} onOpenFiles={()=>toolClicks.push('files')}
            onAddPage={()=>toolClicks.push('add-page')} onOpenBookmark={url=>refs.current[tab.id]?.navigate(url)}/>}
          language={language} onOpenTarget={open} onNavigationStateChange={update} onActivate={id=>{if(layout)tabs.activateTab(id);}}/>
      }</InspectorTabPages></div>
    </div></div>
    </aside>}
    </main>
    </ConversationHostContext.Provider>
  </div>;
}
createRoot(document.getElementById('root')).render(<React.StrictMode><Harness/></React.StrictMode>);
`;
try {
  const result = await build({ configFile: false, logLevel: 'silent', define: { 'process.env.NODE_ENV': '"development"' }, plugins: [{
    name: 'inspector-browser-fixture', enforce: 'pre',
    resolveId(id) { if (id.endsWith('__inspector_browser__.tsx')) return '\0inspector-browser.tsx'; },
    load(id) { if (id === '\0inspector-browser.tsx') return source; },
  }], build: { outDir: directory, emptyOutDir: true, minify: false, lib: { entry: resolve('__inspector_browser__.tsx'), formats: ['es'] } } });
  const outputs = (Array.isArray(result) ? result : [result]).flatMap(item => item.output);
  const entry = outputs.find(item => item.type === 'chunk' && item.isEntry);
  assert.ok(entry);
  const css = outputs.filter(item => item.type === 'asset' && item.fileName.endsWith('.css'));
  await writeFile(join(directory, 'index.html'), `<!doctype html><html><head><meta charset="utf-8">${css.map(item => `<link rel="stylesheet" href="${item.fileName}">`).join('')}</head><body><div id="root"></div><script type="module" src="${entry.fileName}"></script></body></html>`);
  const require = createRequire(import.meta.url), env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE; delete env.NODE_OPTIONS;
  // The real fixture server lives on loopback, including native icon fetches.
  const existingBypass = env.NO_PROXY ?? env.no_proxy;
  delete env.no_proxy;
  env.NO_PROXY = ['127.0.0.1', 'localhost', existingBypass].filter(Boolean).join(',');
  const integrated = process.argv.includes('--browser-use');
  const worker = integrated ? 'scripts/test-integrated-browser-use.cjs' : 'scripts/test-inspector-browser-navigation.cjs';
  // Final process bound, independent of the integrated worker's progress watchdog.
  const run = spawnSync(require('electron'), [worker, directory, ...process.argv.slice(2).filter(arg => ['--browser-ui', '--browser-chrome', '--browser-audio', '--browser-favicons', '--browser-popups', '--web-apps'].includes(arg))], { env, windowsHide: true, stdio: 'inherit', timeout: integrated ? 150_000 : 60_000 });
  assert.equal(run.status, 0, String(run.error ?? 'Browser navigation regression failed'));
} finally {
  assert.ok(directory.startsWith(parent + sep + 'inspector-browser-'));
  await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
