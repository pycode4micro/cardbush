const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
module.exports = async ({ run, until, pause, window, root }) => {
  for (const file of ['src/features/inspector/inspectorWorkspace.css','src/features/components/components.css']) await window.webContents.insertCSS(fs.readFileSync(path.join(root,file),'utf8'));
  // A textarea exposes LF even when the example came from a CRLF checkout.
  const guide = fs.readFileSync(path.join(root, 'assets/skills/cardbush-docs/references/home-components.md'), 'utf8').replace(/\r\n?/g, '\n');
  const themeCss = guide.split('## Follow the CardBush theme')[1]?.match(/```css\s+([\s\S]*?)```/)?.[1];
  assert.ok(themeCss, 'the Home component guide contains its theme CSS example');
  const themeExample = '<style>' + themeCss + '</style><section class="panel"><h1>HTML component</h1><span class="secondary">Details</span><a href="#draft">Draft</a><textarea id="draft">saved draft</textarea></section>';
  await run(`
    window.componentEvents=[];window.componentReports=[];window.componentSchemes=[];
    // The bookmark fixture uses an embedded favicon; external requests stay forbidden.
    localStorage.setItem('cardbush.browser_site_icons.v1',JSON.stringify([['https://example.test',document.createElement('canvas').toDataURL()]]));
    addEventListener('message',e=>{
      if(e.data?.test==='component-ready')componentReports.push(e.data);
      if(e.data?.test==='component-theme')componentSchemes.push(e.data.scheme);
    });
    window.componentHost={revision:'session-a',sessionId:'session-a',language:'zh',running:false,
      fill:text=>componentEvents.push(['fill',text]),send:async text=>{componentEvents.push(['send',text]);},openBrowser:url=>componentEvents.push(['browser',url])};
    window.componentHtml=${JSON.stringify(themeExample)}+'<script>cardbush.ready.then(async context=>{try {await cardbush.state.write({draft:"kept"}); const results=await Promise.all([cardbush.invoke("conversation.send",{text:"component task"},"once"),cardbush.invoke("conversation.send",{text:"component task"},"once")]); parent.postMessage({test:"component-ready",context,results},"*");}catch(error){parent.postMessage({test:"component-ready",error:error.message},"*");}});</script>';
    window.component={id:'fixture',title:'Fixture',html:componentHtml,allowActions:true,width:6,height:280,order:0};
    window.componentActive=true;
    window.showSurface=()=>renderView(h(views.HtmlComponentContext.Provider,{value:componentHost},h('div',{style:{height:400}},h(views.HtmlComponentSurface,{component,active:componentActive,onHome:true}))));
    showSurface();
  `);
  await until('componentReports.length>0','HTML SDK handshake and actions');
  assert.deepEqual(await run('componentEvents'),[['send','component task']],'duplicate action key submits once');
  assert.equal(await run('componentReports[0].results[0].status'),'accepted');
  assert.equal(await run('JSON.parse(localStorage.getItem("cardbush.component-state.fixture")).draft'),'kept');
  const guest=window.webContents.mainFrame.framesInSubtree.find(frame=>frame.url==='about:srcdoc');
  assert.ok(guest,'HTML runs in its own sandbox frame');
  assert.deepEqual(await guest.executeJavaScript('[typeof require,typeof window.cardbushDesktop]'),['undefined','undefined']);
  assert.equal(await run('document.querySelector(".html-component-frame").sandbox.value'),'allow-scripts');
  assert.equal(await guest.executeJavaScript('fetch("https://example.org/denied").then(()=>false,()=>true)'),true,'undeclared external network remains blocked');
  const palette = () => guest.executeJavaScript(`(() => {
    const panel = getComputedStyle(document.querySelector('.panel'));
    return {
      surface: panel.backgroundColor, text: panel.color, border: panel.borderTopColor,
      muted: getComputedStyle(document.querySelector('.secondary')).color,
      accent: getComputedStyle(document.querySelector('.panel a')).color,
    };
  })()`);
  const dark = await palette();
  await guest.executeJavaScript(`
    document.querySelector('#draft').value = 'keep typing';
    cardbush.subscribe('theme.changed', value => parent.postMessage({test:'component-theme',scheme:value['--cb-color-scheme']}, '*'));
    void 0;
  `);
  await run('window.themedFrame=document.querySelector(".html-component-frame"); window.viewTheme="theme-bright"; showSurface()');
  await until('componentSchemes.at(-1)==="light"', 'the running component receives the light palette');
  const light = await palette();
  for (const key of Object.keys(dark)) assert.notEqual(light[key], dark[key], key+' follows the theme using the guide CSS');
  await run('window.viewTheme="theme-dark"; showSurface()');
  await until('componentSchemes.at(-1)==="dark"', 'the running component receives the dark palette again');
  assert.deepEqual(await palette(), dark);
  assert.equal(await run('themedFrame===document.querySelector(".html-component-frame")'), true, 'theme switching keeps the same document');
  assert.equal(await guest.executeJavaScript('document.querySelector("#draft").value'), 'keep typing', 'theme switching preserves component input');
  assert.equal(await run('componentEvents.length'), 1, 'theme switching does not replay actions');
  const firstColor=await guest.executeJavaScript('getComputedStyle(document.documentElement).color');
  await run('document.querySelector(".app").style.setProperty("--text","rgb(12, 34, 56)"); void 0');
  await until(async () => await guest.executeJavaScript('getComputedStyle(document.documentElement).color') === 'rgb(12, 34, 56)',
    'the live component receives the imported text color');
  assert.notEqual(firstColor,'rgb(12, 34, 56)');
  await run('document.querySelector(".app").style.removeProperty("--text");void 0');
  await run('document.documentElement.dataset.reduceMotion="true";void 0');
  await until(async () => await guest.executeJavaScript('document.documentElement.dataset.reduceMotion') === 'true',
    'the live component receives the reduced motion preference');
  await run('delete document.documentElement.dataset.reduceMotion;void 0');
  await guest.executeJavaScript('location.href="https://example.invalid/component-navigation";void 0');
  await pause();
  assert.equal(guest.url,'about:srcdoc','Electron navigation guard retains the controlled HTML document');
  await guest.executeJavaScript('document.querySelector("#draft").value="unsaved live draft";void 0');
  await run('window.retainedComponent=document.querySelector(".html-component-frame");void 0');
  await run('componentActive=false;showSurface()');await pause();
  assert.equal(await run('retainedComponent===document.querySelector(".html-component-frame")'),true,'hiding Home retains its iframe');
  assert.equal(await guest.executeJavaScript('cardbush.invoke("conversation.send",{text:"editing"}).then(()=>"bad",e=>e.message)'),'INACTIVE_SURFACE');
  assert.equal(await guest.executeJavaScript('cardbush.state.write({draft:"hidden"}).then(()=>"bad",e=>e.message)'),'INACTIVE_SURFACE');
  assert.equal(await run('JSON.parse(localStorage.getItem("cardbush.component-state.fixture")).draft'),'kept','hidden component cannot overwrite stored state');
  await run('componentActive=true;showSurface()');await pause();
  assert.equal(await run('retainedComponent===document.querySelector(".html-component-frame")'),true,'returning Home retains its iframe');
  assert.equal(await guest.executeJavaScript('document.querySelector("#draft").value'),'unsaved live draft','document state survives hide and show');
  assert.equal(await guest.executeJavaScript('cardbush.invoke("conversation.send",{text:"component task"},"once").then(x=>x.status)'),'accepted');
  assert.equal(await run('componentEvents.length'),1,'editing retains action deduplication');
  await guest.executeJavaScript('cardbush.context.revision="stale";void 0');
  assert.equal(await guest.executeJavaScript('cardbush.invoke("conversation.send",{text:"stale"}).then(()=>"bad",e=>e.message)'),'STALE_CONTEXT');
  await run('component={...component,id:"readonly",allowActions:false}; componentReports=[]; showSurface();');
  await until('componentReports.length>0','read-only component callback');
  assert.equal(await run('componentReports[0].error'),'CAPABILITY_DENIED');
  assert.equal(await run('componentEvents.length'),1);
  await run(`
    componentReports=[];
    localStorage.setItem('cardbush.component-state.canvas-a',JSON.stringify({draft:'live component draft'}));
    window.canvasSnapshot={version:1,revision:0,items:[{...component,id:'canvas-a',html:componentHtml,allowActions:true},{...component,id:'canvas-b',title:'Second',order:1,html:'<p>Canvas B</p>'}]};
    views.saveComponents(canvasSnapshot,0);
    window.showComponents=()=>renderView(h(views.HtmlComponentContext.Provider,{value:componentHost},h(views.ComponentsApp,{language:'zh'})));
    showComponents();
  `);
  await until('document.querySelectorAll(".html-component-frame").length===2','component canvas');
  await until('componentReports.length>0','gallery HTML can render and initialize its SDK');
  assert.equal(await run('componentReports[0].error'),'INACTIVE_SURFACE','automatic preview script cannot write live component state');
  const previewGuest=window.webContents.mainFrame.framesInSubtree.find(frame=>frame.url==='about:srcdoc');
  assert.equal(await previewGuest.executeJavaScript('cardbush.context'),null,'gallery does not expose active conversation context');
  for (const [command,args] of [['conversation.send',{text:'preview'}],['composer.fill',{text:'preview'}],['browser.open',{url:'https://example.test/'}]]) {
    assert.equal(await previewGuest.executeJavaScript(`cardbush.invoke(${JSON.stringify(command)},${JSON.stringify(args)}).then(()=>"bad",e=>e.message)`),'INACTIVE_SURFACE',command+' is blocked in gallery');
  }
  assert.equal(await run('componentEvents.length'),1,'gallery scripts do not dispatch conversation or browser actions');
  assert.equal(await run('JSON.parse(localStorage.getItem("cardbush.component-state.canvas-a")).draft'),'live component draft');
  await run(`
    window.outerCancelCount=0;
    renderView(h('dialog',{className:'cancel-test-parent',ref:node=>{if(node&&!node.open)node.showModal()},
      onCancel:views.dialogEventHandler(event=>{event.preventDefault();outerCancelCount++}),style:{width:900,height:650}},
      h(views.HtmlComponentContext.Provider,{value:componentHost},h(views.ComponentsApp,{language:'zh'}))));
  `);
  const importButton = await run(`(()=>{const rect=[...document.querySelectorAll('.components-app > header button')].find(x=>x.textContent==='自定义组件').getBoundingClientRect();return {x:Math.round(rect.x+rect.width/2),y:Math.round(rect.y+rect.height/2)}})()`);
  // A real gesture gives the nested modal its own Chromium CloseWatcher group.
  window.webContents.sendInputEvent({type:'mouseDown',button:'left',clickCount:1,...importButton});
  window.webContents.sendInputEvent({type:'mouseUp',button:'left',clickCount:1,...importButton});
  await until('!!document.querySelector(".component-import:modal")','component import opens');
  await run(`
    {
    const input=document.querySelector('.component-import input:not([type])');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'未保存的组件');
    input.dispatchEvent(new Event('input',{bubbles:true}));
    document.querySelector('.component-import input[type=file]').dispatchEvent(new Event('cancel',{bubbles:true}));
    }
    void 0;
  `);
  await pause();
  assert.equal(await run('!!document.querySelector(".component-import:modal")'),true,'cancelling file selection must retain component import');
  assert.equal(await run('outerCancelCount'),0,'file cancellation does not dismiss the containing dialog either');
  assert.equal(await run('document.querySelector(".component-import input:not([type])").value'),'未保存的组件','file cancellation retains unsaved draft');
  await run(`
    {
    const files=new DataTransfer();files.items.add(new File(['<main>导入内容</main>'],'example.html',{type:'text/html'}));
    const input=document.querySelector('.component-import input[type=file]');input.files=files.files;
    input.dispatchEvent(new Event('change',{bubbles:true}));
    } void 0;
  `);
  await until('document.querySelector(".component-import textarea").value.includes("导入内容")','file import still works');
  await run('document.querySelector(".component-import input[type=file]").dispatchEvent(new Event("cancel",{bubbles:true}));void 0');
  assert.equal(await run('document.querySelector(".component-import textarea").value'),'<main>导入内容</main>','cancel/reselect retains imported HTML');
  await run(`{
    const files=new DataTransfer();files.items.add(new File([JSON.stringify({protocol:'cardbush.html-surface/1',title:'Resources',html:'<canvas></canvas>',resourceDomains:['https://graphics.example.org']})],'graphics.json',{type:'application/json'}));
    const input=document.querySelector('.component-import input[type=file]');input.files=files.files;input.dispatchEvent(new Event('change',{bubbles:true}));
  } void 0;`);
  await until('document.querySelector(".component-import textarea").value==="<canvas></canvas>"','frontend package import');
  assert.equal(await run('document.querySelector(".component-import fieldset")?.textContent.includes("https://graphics.example.org")'),true,'JSON imports retain declared frontend resource origins');
  window.webContents.sendInputEvent({type:'keyDown',keyCode:'Escape'});
  window.webContents.sendInputEvent({type:'keyUp',keyCode:'Escape'});
  await until('!document.querySelector(".component-import")','Escape still closes the component dialog');
  assert.equal(await run('outerCancelCount'),0,'Escape on a nested dialog must not cancel its parent');
  assert.equal(await run('document.querySelector(".cancel-test-parent").open'),true);
  window.webContents.sendInputEvent({type:'keyDown',keyCode:'Escape'});
  window.webContents.sendInputEvent({type:'keyUp',keyCode:'Escape'});
  await until('outerCancelCount===1','the parent still handles its own Escape');
  await run('showComponents()');
  await run(`window.showWidgets = () => renderView(h(views.InspectorWidgetsPage,{language:'zh',active:true,host:componentHost}));
    window.showStart = () => renderView(h(views.InspectorActions,{language:'zh',filesAvailable:false,shadowUnavailableReason:'',onOpenFiles:()=>{},onOpenWidgets:showWidgets,onOpenBookmark:()=>{}}));
    window.showLibrary = showComponents;
    showStart();`);
  await until('!!document.querySelector(".inspector-start-tools")','new tab tools');
  assert.equal(await run('document.querySelectorAll(".home-board, .html-component-frame").length'),0,'no empty widget section');
  const boardClick = async selector => {
    await until('!!document.querySelector('+JSON.stringify(selector)+')','Home control '+selector);
    return run('document.querySelector('+JSON.stringify(selector)+').click()');
  };
  assert.equal(await run('!!document.querySelector("[data-home-action=edit]")'),false);
  await run('showLibrary()');
  await boardClick('[data-home-action=edit]');
  await boardClick('[data-home-action=add]');
  await boardClick('[data-home-html="canvas-a"]');
  await until('document.querySelector("[data-home-html=canvas-a]")?.getAttribute("aria-pressed")==="true"','pin saved');
  await boardClick('[data-home-action=done]');
  await run('showStart()');
  await boardClick('[data-inspector-action=widgets]');
  await until('!!document.querySelector(".inspector-widgets-page .home-board")','pinned widgets open on their own page');
  assert.equal(await run('!!document.querySelector(".inspector-start-tools,.inspector-bookmark-library")'),false);
  assert.equal(await run('!!document.querySelector("[data-kind=native], .desktop-shelf")'),false);
  await run('document.querySelector("[data-kind=html]").scrollIntoView()');
  await until('!!document.querySelector(".html-component-frame")','selected component runs on home');
  await run('showLibrary()');
  await boardClick('[data-home-action=edit]');
  await boardClick('[data-home-action=configure]');
  await until('document.querySelector(".component-import textarea").value === componentHtml','edit the existing HTML');
  await run('document.querySelector(".component-import button[type=submit]").click()');
  await until('!document.querySelector(".component-import")','saved edits');
  await run('localStorage.setItem("cardbush.component-state.canvas-a","{}");views.getComponents().then(state=>views.saveComponents({...state,items:[]},state.revision));');
  assert.equal(await run('localStorage.getItem("cardbush.component-state.canvas-a")'),null,'removing a saved component clears only its state');
  await run('renderView(h(views.BrowserBookmarkButton,{address:"https://example.test/a",title:"Example",language:"zh"}));');
  await until('!!document.querySelector(".inspector-bookmark-button")','bookmark control');
  await run('document.querySelector(".inspector-bookmark-button").click();');
  await until('document.querySelector(".inspector-bookmark-button").getAttribute("aria-pressed")==="true"','bookmark saved');
  await run(`renderView(h(views.InspectorActions,{language:'zh',filesAvailable:false,shadowUnavailableReason:'',onOpenFiles:()=>{},onOpenShadow:()=>{},onOpenBrowser:()=>{},onAddPage:()=>{},onMultiPage:()=>{},onOpenBookmark:url=>componentEvents.push(['bookmark',url])}));`);
  await until('!!document.querySelector("[data-site-view=bookmarks]")','bookmark collection entry');
  await run('document.querySelector("[data-site-view=bookmarks]").click()');
  await until('document.querySelector(".inspector-bookmark-link strong")?.textContent==="Example"','bookmark in empty page');
  await run('document.querySelector(".inspector-bookmark-link").click();');
  assert.deepEqual(await run('componentEvents.at(-1)'),['bookmark','https://example.test/a']);
  await run(`
    window.tileTabs=['a','b'].map(id=>({id,kind:'resource',detail:{target:'about:blank',title:id}}));
    window.tileLayout=views.addPanel(views.addPanel(null,'a'),'b');
    window.showTiles=()=>renderView(h('div',{className:'desktop-shell sidebar-is-collapsed inspector-multi-page',style:{height:650}},h('section',{className:'main-stage'}),h('aside',{className:'right-inspector',style:{'--right-inspector-width':'560px'}},h('div',{className:'right-inspector-body'},h(views.InspectorTabPages,{tabs:tileTabs,activeId:'a',layout:tileLayout,onResize:(p,r)=>{tileLayout=views.resizePanelSplit(tileLayout,p,r);showTiles();},renderFrame:tab=>h('header',null,tab.id)},tab=>h('textarea',{'data-draft':tab.id,defaultValue:'draft '+tab.id}))))));
    showTiles();
  `);
  await until('document.querySelectorAll(".right-inspector-tab-page.active").length===2','two pages visible');
  await run('window.originalPage=document.querySelector("[data-draft=a]");originalPage.value="keep this";');
  await run('tileLayout=views.resizePanelSplit(tileLayout,"",.65);showTiles();');await pause();
  assert.equal(await run('document.querySelector("[data-draft=a]")===originalPage'),true);
  assert.equal(await run('document.querySelector("[data-draft=a]").value'),'keep this');
  const positions=await run(`(()=>{const a=document.querySelector('[data-inspector-page-id=a]').getBoundingClientRect(),b=document.querySelector('[data-inspector-page-id=b]').getBoundingClientRect();return {ratio:a.width/(a.width+b.width),overlap:a.right>b.left+1};})()`);
  assert.ok(Math.abs(positions.ratio-.65)<.01);assert.equal(positions.overlap,false);
  await run('tileLayout=views.swapPanels(tileLayout,"a","b");showTiles();');await pause();
  assert.equal(await run('document.querySelector("[data-draft=a]")===originalPage'),true);
  await run('tileLayout=null;showTiles();');await pause();
  assert.equal(await run('document.querySelectorAll(".right-inspector-tab-page.active").length'),1);
  assert.equal(await run('document.querySelector("[data-draft=a]")===originalPage'),true);
  fs.mkdirSync(path.join(root,'tmp'),{recursive:true});fs.writeFileSync(path.join(root,'tmp','html-component-workspace.png'),(await window.webContents.capturePage()).toPNG());
  console.log('HTML components/workspace UI passed: sandbox SDK, explicit actions, deduplication, stale context, theme, retained resize/cancel state, bookmarks, multi-page partition and stable page DOM.');
  await require('./home-component-graphics.cjs')({run,until,window,root});
};
