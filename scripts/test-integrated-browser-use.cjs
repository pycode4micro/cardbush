// Real inspector webviews, renderer @ resolution, desktop routing and HTTP MCP. No user profile or model calls.
const assert = require('node:assert/strict');
const path = require('node:path');
const http = require('node:http');
const { app, BrowserWindow, webContents, ipcMain } = require('electron');
const { IntegratedBrowser } = require('../dist-electron/integratedBrowser.js');
const { installInspectorWindowOpen } = require('../dist-electron/inspectorWindowOpen.js');
const directory = path.resolve(process.argv[2]);
app.setPath('userData', path.join(directory, 'profile'));
app.on('window-all-closed', () => {});
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, message) {
  progress(message);
  const end = Date.now() + 12000;
  while (!await check()) { assert.ok(Date.now() < end, message); await pause(30); }
}
let window, endpoint, client, fixture;
const startup = require('./helpers/inspector-startup.cjs')();
let stage = 'Electron startup';
// A new operation counts as progress. Polls within that operation do not.
const deadline = setTimeout(() => {
  console.error('Integrated Browser Use stalled at', stage, startup.report());
  app.exit(1);
}, 35_000);
function progress(label) {
  stage = label;
  deadline.refresh();
}

async function run() {
  await app.whenReady();
  const { BrowserUseRouter, startBrowserUseHost } = await import('../dist-electron/browserUseHost.mjs');
  const { Client, StreamableHTTPClientTransport } = await import('@modelcontextprotocol/client');
  let stalledRequests=0;
  const imageResponses = new Map();
  fixture=http.createServer((req,res)=>{
    if (req.url === '/') startup.mark('httpRequest');
    if (req.url==='/stalled') { stalledRequests++; return; }
    if (req.url==='/redirect-to-article') {
      res.writeHead(302,{Location:'/article/open'});res.end();return;
    }
    if (req.url.startsWith('/image/')) {
      res.writeHead(200,{'Content-Type':'image/svg+xml','Cache-Control':'no-store'});
      res.flushHeaders();
      imageResponses.set(req.url,res);
      return;
    }
    if (req.url==='/article/open'||req.url==='/article/navigate') {
      const slug=req.url.slice('/article/'.length);
      res.writeHead(200,{'Content-Type':'text/html','Cache-Control':'no-store'});
      res.end(`<title>Readable article</title><p>Document evidence ${slug}</p><img src="/image/${slug}">`);
      return;
    }
    const markers = {
      '/source-a': 'Unique evidence from Alpha',
      '/source-b': 'Unique evidence from Beta',
      '/pika-search': 'Pika 2.5 Prompt Guide search result',
      '/runway-guide': 'Runway Gen-4 Video Prompting Guide',
    };
    const sourceMarker = Object.hasOwn(markers,req.url) ? `<p id="source-evidence">${markers[req.url]}</p>` : '';
    res.setHeader('Content-Type','text/html; charset=utf-8');
    res.end(`<title>Same URL browser fixture</title><style>body{margin:24px}button,input{padding:15px}</style>
      <button id="video" onclick="window.clicks++;this.textContent='Video opened'">Play first video</button><input aria-label="Search text" />
      ${sourceMarker}
      ${Array.from({length:30},(_,i)=>`<p>Snapshot row ${i}</p>`).join('')}
      <label>Upload avatar <input id="avatar" type="file" accept=".txt" /></label>
      <input id="documents" type="file" multiple hidden />
      <fieldset disabled><input id="locked" type="file" /></fieldset>
      <input id="schedule" type="radio" hidden /><label for="schedule">Schedule publishing</label>
      <input id="ai-disclosure" type="checkbox" style="opacity:0" /><label for="ai-disclosure">AI disclosure</label>
      <fieldset disabled><input id="disabled-choice" type="checkbox" hidden /></fieldset><label for="disabled-choice">Disabled choice</label>
      <div inert><input id="inert-choice" type="checkbox" hidden /></div><label for="inert-choice">Inert choice</label>
      <script>window.clicks=0;window.uploadEvents=[];window.uploaded=[];
      document.addEventListener('input',e=>{if(e.target.type==='file')uploadEvents.push('input')});
      document.addEventListener('change',async e=>{if(e.target.type==='file'){
        uploadEvents.push('change');const files=Array.from(e.target.files);
        uploaded=await Promise.all(files.map(async f=>({name:f.name,text:await f.text()})));
      }});</script>`);
  });
  await new Promise(resolve=>fixture.listen(0,'127.0.0.1',resolve));
  const url=`http://127.0.0.1:${fixture.address().port}/`, scope='conversation-a', otherScope='conversation-b';
  window=new BrowserWindow({show:false,width:1100,height:800,webPreferences:{preload:path.resolve('dist-electron/preload.js'),
    sandbox:true,contextIsolation:true,nodeIntegration:false,webviewTag:true,backgroundThrottling:false,offscreen:true}});
  installInspectorWindowOpen(window.webContents);
  const browserActions=[];
  const createIntegrated=()=>new IntegratedBrowser({getContents:id=>webContents.fromId(id),defaultOwner:()=>window.webContents,
    action:(ownerId,action)=>{browserActions.push(action);webContents.fromId(ownerId)?.send('inspector:browser-action',action);}});
  let integrated=createIntegrated();
  const externalCalls=[];
  const externalId='a'.repeat(32);
  const external=async(method,params)=>{
    externalCalls.push({method,params});
    if(method==='browser.list')return {connections:[{id:externalId,name:'Fixture Chrome',connected:true}],defaultConnectionId:externalId,selectedConnectionId:externalId};
    if(method==='browser.select')return {connectionId:params.connectionId};
    if(method==='debugger.detachScope')return {released:true};
    if(method==='tabs.list')return [{id:637760547,url,title:'Same URL browser fixture',active:true}];
    throw Error('Unexpected external browser operation: '+method);
  };
  const routesPath=path.join(directory,'routes.json');
  const router=new BrowserUseRouter(integrated,{external,routesPath});
  let register = (event,input) => integrated.register(event.sender,input);
  ipcMain.handle('inspector:browser-register',(event,input)=>{
    startup.mark('register');
    const result = register(event,input);
    startup.mark('registered');
    return result;
  });
  ipcMain.handle('inspector:browser-unregister',(event,input)=>integrated.unregister(event.sender.id,input));
  ipcMain.handle('inspector:browser-action-result',(event,input)=>integrated.acknowledge(event.sender.id,input));
  ipcMain.handle('inspector:browser-bind',(event,input)=>router.bindReferences(event.sender,input.sessionId,input.references));
  ipcMain.handle('browser:open-tab-reference',(event,input)=>router.openReference(input.href,input.reopen,event.sender.id));
  ipcMain.handle('browser:settings-read',()=>({protocol:'cardbush.browser_config.v1',revision:1,startPage:url}));
  ipcMain.handle('browser:frequent-sites',()=>[]);
  await window.loadFile(path.join(directory,'index.html'));
  const ui=code=>window.webContents.executeJavaScript(code).catch(error=>{console.error('Browser fixture evaluation failed:',code.slice(0,300));throw error;});
  await until(()=>ui('Boolean(window.browserFixture)'), 'React inspector did not mount');
  progress('initial navigation and registration');
  const pageId=await startup.open(window.webContents,ui,url);
  progress('runtime launch');
  const guest=webContents.fromId(pageId);
  assert.throws(()=>integrated.register(window.webContents,{tabId:'app',guestWebContentsId:window.webContents.id}),/does not belong/);
  endpoint=await startBrowserUseHost(router,{browserConfigPath:path.join(directory,'browser.json'),artifactsDirectory:path.join(directory,'artifacts')});
  // Verify the actual desktop utility process publishes this endpoint as Browser Use,
  // without launching the external connector or configuring any model provider.
  const { RuntimeUtilityProcessController } = await import('../dist-electron/runtimeHostController.mjs');
  const appsConfigPath=path.join(directory,'apps.json');
  require('node:fs').writeFileSync(appsConfigPath,JSON.stringify({protocol:'cardbush.apps_config.v1',revision:1,serviceEnabled:true,
    plugins:[{id:'chrome',installed:true,enabled:true,config:{connectionMode:'connector'}}]}));
  const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!key.startsWith('CARDBUSH_')&&!['NODE_OPTIONS','ELECTRON_RUN_AS_NODE'].includes(key)));
  let routedLocally=0;
  const runtime=new RuntimeUtilityProcessController({modulePath:path.resolve('dist-electron/runtimeHostWorker.mjs'),
    onStderr:text=>console.error('[runtime-fixture]',text),
    onMcpHostRequest:async(operation,payload)=>{
      if(operation==='network.configuration')return {default:{mode:'manual',httpProxy:'http://unreachable.invalid:8080',httpsProxy:'',noProxy:''},plugins:{}};
      if(operation==='network.route'){assert.equal(payload.mode,'none','desktop Browser Use must bypass plugin proxies');routedLocally++;return '';}
      throw Error('Unexpected desktop operation: '+operation);
    },env:{...env,
    CARDBUSH_MCP_DESKTOP_BRIDGE:'1',CARDBUSH_BROWSER_USE_URL:endpoint.url,CARDBUSH_BROWSER_USE_TOKEN:endpoint.token,
    CARDBUSH_APPS_CONFIG_PATH:appsConfigPath,CARDBUSH_RUNTIME_STATE_ROOT:path.join(directory,'runtime'),
    CARDBUSH_RUNTIME_SKILL_ROOTS:'[]',CARDBUSH_RUNTIME_PLUGIN_ROOTS:'[]'}});
  let operation=0;
  const command=(kind,payload={})=>runtime.command({protocol:'bush.runtime_ipc.v1',type:'command',operationId:`browser-fixture-${++operation}`,command:{kind,payload}});
  try {
    await runtime.start();
    const apply=await command('runtime.apply_mcp_snapshot',{protocol:'bush.mcp_snapshot.v2',snapshotId:'browser-fixture',revision:1,servers:[]});
    assert.equal(apply.ok,true,JSON.stringify(apply));
    await until(async()=>{
      const snapshot=await command('runtime.get_mcp_snapshot');
      assert.equal(snapshot.ok,true,JSON.stringify(snapshot));
      assert.notEqual(snapshot.result.applicationState,'failed',snapshot.result.applicationError);
      if(snapshot.result.applicationState!=='applied')return false;
      assert.deepEqual(snapshot.result.servers.map(server=>server.id),['browser_use']);return true;
    },'Runtime did not publish integrated Browser Use');
    const catalog=await command('runtime.get_tool_catalog');
    assert.equal(catalog.ok,true,JSON.stringify(catalog));
    assert.ok(catalog.result.some(tool=>tool.name==='mcp__browser_use__click'));
    assert.ok(catalog.result.some(tool=>tool.name==='mcp__browser_use__upload_file'),'native uploads are exposed through the real Runtime catalog');
    for (const name of ['scroll', 'handle_dialog', 'list_network_requests']) {
      assert.ok(catalog.result.some(tool => tool.name === 'mcp__browser_use__'+name), name);
    }
    const select=catalog.result.find(tool=>tool.name==='mcp__browser_use__select_browser');
    assert.ok(select);assert.match(JSON.stringify(select.inputSchema),/cardbush/);
    assert.ok(routedLocally>0,'HTTP MCP discovery used the desktop network route');
  } finally { runtime.dispose(); }
  assert.equal((await fetch(endpoint.url,{method:'POST',body:'{}'})).status,403);
  assert.equal((await fetch(endpoint.url,{method:'POST',headers:{Authorization:`Bearer ${endpoint.token}`,Origin:url},body:'{}'})).status,403);
  client=new Client({name:'integrated-browser-regression',version:'1'});
  await client.connect(new StreamableHTTPClientTransport(new URL(endpoint.url),{requestInit:{headers:{Authorization:`Bearer ${endpoint.token}`}}}));
  async function call(name,args={},sessionId=scope){
    progress('MCP ' + name);
    return client.callTool({name,arguments:args,_meta:{cardbush_session_id:sessionId}});
  }
  function success(result){assert.ok(!result.isError,JSON.stringify(result));return result.structuredContent;}
  function failure(result,code){assert.equal(result.isError,true,JSON.stringify(result));assert.equal(result.structuredContent.error.code,code);}
  assert.equal(success(await call('list_pages')).pages[0].id,637760547,'baseline external browser has identical URL');
  const authored=await ui(`browserFixture.reference(${JSON.stringify(scope)},${JSON.stringify(url)})`);
  assert.match(authored.content, /"browser": "cardbush"/);
  assert.match(authored.content, new RegExp('"pageId": '+pageId));
  const externalBefore=externalCalls.length;
  const pages=success(await call('list_pages'));
  assert.equal(pages.pages.length,1);assert.equal(pages.selectedPageId,pageId);assert.equal(pages.pages[0].browser,'cardbush');
  const first=await call('take_snapshot',{limit:3});success(first);
  assert.ok(first.structuredContent.nextCursor,JSON.stringify(first));
  success(await call('take_snapshot',{cursor:first.structuredContent.nextCursor,limit:3}));
  const snapshot=await call('take_snapshot',{query:'Play first video'});success(snapshot);
  const uid=snapshot.content[0].text.match(/uid=(cb_\d+) role=button/)?.[1];assert.ok(uid,snapshot.content[0].text);
  success(await call('click',{uid}));
  await until(()=>guest.executeJavaScript('window.clicks===1'),'Real click did not reach the referenced inspector');
  const uploadPaths=[path.join(directory,'头像 example.txt'),path.join(directory,'second.txt')];
  require('node:fs').writeFileSync(uploadPaths[0],'avatar fixture');
  require('node:fs').writeFileSync(uploadPaths[1],'document fixture');
  const uploadSnapshot=await call('take_snapshot',{query:'Upload avatar'});success(uploadSnapshot);
  const uploadUid=uploadSnapshot.content[0].text.match(/uid=(cb_\d+) role=button/)?.[1];
  assert.ok(uploadUid,uploadSnapshot.content[0].text);
  const upload=success(await call('upload_file',{uid:uploadUid,filePaths:[uploadPaths[0]]}));
  assert.equal(upload.fileSelectionVerified,true);assert.equal(upload.outcomeVerified,false);
  await until(()=>guest.executeJavaScript('uploaded.length===1'),'native file content is readable by the target page');
  assert.deepEqual(await guest.executeJavaScript('uploaded'),[{name:'头像 example.txt',text:'avatar fixture'}]);
  assert.deepEqual(await guest.executeJavaScript('uploadEvents'),['input','change'],'native events fire only once');
  failure(await call('upload_file',{selector:'#avatar',filePaths:uploadPaths}),'upload_multiple_not_allowed');
  failure(await call('upload_file',{selector:'input[type=file]',filePaths:[uploadPaths[0]]}),'upload_target_missing');
  failure(await call('upload_file',{selector:'#locked',filePaths:[uploadPaths[0]]}),'upload_target_invalid');
  assert.deepEqual(await guest.executeJavaScript('uploadEvents'),['input','change'],'invalid target never receives files');
  success(await call('upload_file',{selector:'#documents',filePaths:uploadPaths}));
  await until(()=>guest.executeJavaScript('uploaded.length===2'),'hidden multiple file input accepts both files');
  assert.deepEqual(await guest.executeJavaScript('uploaded.map(f=>f.text)'),['avatar fixture','document fixture']);
  async function nodeUid(selector) {
    const root=await guest.debugger.sendCommand('DOM.getDocument');
    const selected=await guest.debugger.sendCommand('DOM.querySelector',{nodeId:root.root.nodeId,selector});
    return 'cb_'+(await guest.debugger.sendCommand('DOM.describeNode',{nodeId:selected.nodeId})).node.backendNodeId;
  }
  const sample = success(await call('list_network_requests'));
  await guest.executeJavaScript("fetch('/fixture-private?token=sentinel').then(r=>r.text()).then(()=>true)");
  const network = success(await call('wait_for', {conditions:[{kind:'resource', resourceType:'fetch', status:200,
    after:sample.observedAt, timeOrigin:sample.timeOrigin}],timeout:2000}));
  assert.equal(network.observations[0].resource.sameOrigin,true);
  const timings = success(await call('list_network_requests',{resourceType:'fetch',limit:1}));
  assert.equal(timings.items.length,1);
  assert.doesNotMatch(JSON.stringify(timings),/fixture-private|sentinel|token=|https?:/);
  failure(await call('wait_for',{conditions:[{kind:'resource',timeOrigin:sample.timeOrigin-10}]}),'wait_document_changed');
  await guest.executeJavaScript(`const link=document.createElement('a');
    link.id='save-blob';link.download='sample.txt';link.textContent='Save sample';
    link.href=URL.createObjectURL(new Blob(['owned fixture']));document.body.prepend(link);void 0`);
  guest.session.once('will-download', (_event,item,source) => {
    assert.equal(source,guest);
    item.setSavePath(path.join(directory,'saved-blob.txt'));
  });
  const blobUid=await nodeUid('#save-blob');
  failure(await call('click',{uid:blobUid,expect:'new_page'}),'unsupported_click_expectation');
  const clicked = success(await call('click',{uid:blobUid,expect:'download'}));
  assert.match(clicked.download.taskId,/^click-/);
  let completed;
  await until(async () => {
    completed = success(await call('download_status',{taskId:clicked.download.taskId,waitMs:500}));
    return completed.state==='complete';
  },'page-initiated download did not finish');
  assert.equal(require('node:fs').readFileSync(completed.path,'utf8'),'owned fixture');
  const repeated = success(await call('download_status',{taskId:clicked.download.taskId}));
  assert.equal(repeated.path,completed.path);
  assert.equal(repeated.artifacts.length,1);
  await guest.executeJavaScript("document.getElementById('save-blob').remove()");
  // Simulate Chromium withholding input acknowledgement without opening a
  // native dialog on the developer's desktop. Use the real router and MCP.
  const originalCommand = guest.debugger.sendCommand;
  let resolveModal, releaseCount=0;
  guest.debugger.sendCommand = function (command,params) {
    if (command==='Input.dispatchMouseEvent' && params.type==='mouseReleased') {
      releaseCount++;
      return new Promise(resolve=>{
        resolveModal=resolve;
        this.emit('message',{},'Page.javascriptDialogOpening',{type:'confirm',message:'private'});
      });
    }
    if (command==='Page.handleJavaScriptDialog') {
      assert.equal(params.accept,false);
      this.emit('message',{},'Page.javascriptDialogClosed',{});
      resolveModal({});
      return Promise.resolve({});
    }
    return originalCommand.call(this,command,params);
  };
  try {
    const modal = success(await call('click',{uid:await nodeUid('#schedule'),doubleClick:true}));
    assert.equal(modal.postState.status,'dialog_open');
    assert.equal(modal.postState.dialogType,'confirm');
    assert.equal(releaseCount,1);
    failure(await call('press_key',{key:'Enter'}),'browser_dialog_open');
    success(await call('handle_dialog',{action:'dismiss'}));
  } finally {
    guest.debugger.sendCommand=originalCommand;
    resolveModal?.({});
  }
  await guest.debugger.sendCommand('Input.dispatchMouseEvent',{type:'mouseReleased',x:0,y:0,button:'left',clickCount:1});
  for (const id of ['schedule','ai-disclosure']) {
    const receipt=success(await call('click',{uid:await nodeUid('#'+id)}));
    assert.equal(receipt.target,'associated_label');
    assert.equal(await guest.executeJavaScript(`document.getElementById(${JSON.stringify(id)}).checked`),true,'the real label click changes the hidden control');
  }
  for (const id of ['disabled-choice','inert-choice']) {
    const rejected=await call('click',{uid:await nodeUid('#'+id)});
    failure(rejected,'element_not_actionable');
    assert.equal(rejected.structuredContent.error.details.inputDispatched,false);
    assert.match(rejected.structuredContent.error.details.recovery,/Computer Use/);
    assert.equal(await guest.executeJavaScript(`document.getElementById(${JSON.stringify(id)}).checked`),false);
  }
  await guest.executeJavaScript('document.querySelector("#documents").onchange=e=>{e.target.value=""};void 0');
  const consumed=success(await call('upload_file',{selector:'#documents',filePaths:[uploadPaths[0]]}));
  assert.equal(consumed.fileSelectionVerified,false,'a page that consumes/reset files is not reported as safe to retry');
  const screenshot=await call('take_screenshot',{format:'png'});success(screenshot);
  assert.ok(screenshot.content.some(item=>item.type==='image'&&item.data.length>100));
  // Reproduce the Gemini capture request against a narrower real WebView.
  const nativeViewport=await guest.executeJavaScript('({ width: innerWidth, height: innerHeight })');
  await guest.executeJavaScript(`for (const [at,color] of [['left','red'],['right','lime']]) {
    const mark=document.createElement('div');mark.style.cssText='pointer-events:none;position:fixed;top:0;'+at+':0;width:24px;height:16px;z-index:9999;background:'+color;
    document.body.append(mark);
  } void 0`);
  const requestedViewport={width:1280,height:900};
  const wideCapture=await call('take_screenshot',{format:'png',viewport:requestedViewport});
  const wideReceipt=success(wideCapture);
  const sharp=require('sharp');
  const {data:widePixels,info:wideInfo}=await sharp(Buffer.from(wideCapture.content.find(item=>item.type==='image').data,'base64')).removeAlpha().raw().toBuffer({resolveWithObject:true});
  const pixel=(x,y)=>Array.from(widePixels.subarray((y*wideInfo.width+x)*3,(y*wideInfo.width+x)*3+3));
  assert.deepEqual(wideReceipt.requestedViewport,requestedViewport);
  assert.equal(wideReceipt.viewportSource,'embedded_panel');
  assert.deepEqual({width:wideReceipt.viewport.width,height:wideReceipt.viewport.height},nativeViewport);
  assert.deepEqual(pixel(wideInfo.width-18,5),[0,255,0],'capture contains the right edge instead of repeating the left surface');
  assert.deepEqual(pixel(5,5),[255,0,0],'capture contains the left edge');
  assert.deepEqual(await guest.executeJavaScript('({ width: innerWidth, height: innerHeight })'),nativeViewport,'capture leaves the embedded viewport in place');
  failure(await call('resize_page',requestedViewport),'cardbush_viewport_managed');
  await guest.executeJavaScript(`{
    const mark=document.createElement('div');mark.id='capture-bottom';
    mark.style.cssText='position:absolute;left:0;width:32px;height:24px;background:blue;top:'+document.documentElement.scrollHeight+'px';
    document.body.append(mark);
  } void 0`);
  const fullCapture=await call('take_screenshot',{format:'png',fullPage:true});
  const fullReceipt=success(fullCapture);
  assert.ok(fullReceipt.viewport.height<fullReceipt.clip.height,'full-page capture covers the document below the viewport');
  assert.ok(fullReceipt.clip.scale<1,'the complete region fits the native capture surface');
  const {data:fullPixels,info:fullInfo}=await sharp(Buffer.from(fullCapture.content.find(item=>item.type==='image').data,'base64')).removeAlpha().raw().toBuffer({resolveWithObject:true});
  const bottomOffset=((fullInfo.height-4)*fullInfo.width+5)*3;
  assert.deepEqual(Array.from(fullPixels.subarray(bottomOffset,bottomOffset+3)),[0,0,255],'full-page capture contains the bottom of the document');
  assert.equal(externalCalls.length,externalBefore,'@ binding must not issue any further Chrome operation');
  const blockedCommand={scopeId:scope,tabId:pageId,command:'Runtime.evaluate',commandParams:{expression:'new Promise(()=>{})',awaitPromise:true}};
  const abort=new AbortController();
  const blocked=router.request('debugger.command',blockedCommand,{signal:abort.signal});
  setTimeout(()=>abort.abort(),80);
  await assert.rejects(blocked,error=>error.name==='AbortError');
  await assert.rejects(router.request('debugger.command',blockedCommand,{timeoutMs:80}),error=>error.code==='cardbush_browser_timeout');
  success(await call('take_snapshot',{limit:3}));
  assert.equal(await guest.executeJavaScript('window.clicks'),1,'cancellation never repeats a prior action');
  success(await call('select_browser',{connectionId:'cardbush'},otherScope));
  failure(await call('download_status',{taskId:clicked.download.taskId},otherScope),'download_task_missing');
  failure(await call('select_page',{pageId},otherScope),'cardbush_page_not_authorized');
  success(await call('release_browser'));
  assert.equal(guest.debugger.isAttached(),false);
  failure(await call('download_status',{taskId:clicked.download.taskId}),'download_task_missing');
  success(await call('take_snapshot',{limit:3}));
  const assistantChild=await require('./helpers/assistant-browser.cjs')({router,ui,call,success,failure,guest,pageId,url,directory,until});
  assert.equal(externalCalls.length,externalBefore,'assistant delegation never switches to Chrome');
  const selectedBefore = await ui('browserFixture.activeId');
  await ui(`document.querySelector('#conversation-draft').focus(); void 0`);
  const newTab=success(await call('new_page',{url}));
  assert.notEqual(newTab.id,pageId);assert.ok(newTab.tabId.startsWith('browser:'));
  assert.equal(await ui('browserFixture.activeId'), selectedBefore, 'background new_page preserves the user’s selected inspector tab');
  assert.equal(await ui('document.activeElement.id'), 'conversation-draft', 'background creation preserves typing focus');
  assert.equal(newTab.visible, false);
  assert.equal(success(await call('list_pages')).selectedPageId,newTab.id);
  const backgroundSnapshot = await call('take_snapshot',{query:'Play first video'}); success(backgroundSnapshot);
  const backgroundUid = backgroundSnapshot.content[0].text.match(/uid=(cb_\d+) role=button/)?.[1]; assert.ok(backgroundUid);
  const hiddenClick = await call('click',{uid:backgroundUid});
  failure(hiddenClick,'cardbush_page_not_interactive');
  assert.equal(hiddenClick.structuredContent.error.details.inputDispatched,false);
  failure(await call('handle_dialog',{action:'dismiss'}),'cardbush_page_not_interactive');
  assert.equal(await webContents.fromId(newTab.id).executeJavaScript('window.clicks'),0);
  assert.equal(await ui('browserFixture.activeId'), selectedBefore, 'hidden input is rejected without presenting the page');
  assert.equal(await ui('document.activeElement.id'), 'conversation-draft');
  success(await call('select_page',{pageId:newTab.id}));
  assert.equal(await ui('browserFixture.activeId'), selectedBefore);
  success(await call('select_page',{pageId:newTab.id,bringToFront:true}));
  await until(()=>ui(`browserFixture.activeId===${JSON.stringify(newTab.tabId)}`),'Explicit presentation did not select the existing page');
  success(await call('click',{uid:backgroundUid}));
  assert.equal(await webContents.fromId(newTab.id).executeJavaScript('window.clicks'),1);
  // Re-mention an earlier tab after the server has selected a newer one.
  await ui(`browserFixture.reference(${JSON.stringify(scope)},${JSON.stringify(url)})`);
  assert.equal(success(await call('list_pages')).selectedPageId,pageId);
  success(await call('navigate_page',{type:'url',url:url+'next'}));
  await until(()=>guest.getURL()===url+'next','CardBush navigation did not reach the same guest');
  // Closing the selected page in the UI cannot choose another live CardBush tab or Chrome.
  await ui(`browserFixture.closeTabs(new Set([${JSON.stringify(url)}]))`);
  await until(()=>guest.isDestroyed(),'Selected guest did not close');
  const available=success(await call('list_pages'));
  assert.equal(available.selectionState,'missing');
  assert.equal(available.selectedPageId,null);
  assert.equal(available.unavailablePageId,pageId);
  assert.ok(available.pages.some(page=>page.id===newTab.id),'remaining authorized tabs are available for explicit selection');
  failure(await call('evaluate_script',{expression:'document.title'}),'browser_page_missing');
  assert.equal(success(await call('list_pages',{},assistantChild)).selectionState,'missing');
  failure(await call('take_snapshot',{},assistantChild),'browser_page_missing');
  await router.inheritScope('personal-assistant',assistantChild);
  await router.inheritScope('personal-assistant','child-after-close');
  assert.equal(success(await call('list_pages',{},'child-after-close')).selectionState,'missing');
  failure(await call('evaluate_script',{expression:'document.title'},'child-after-close'),'browser_page_missing');
  success(await call('select_page',{pageId:newTab.id}));
  assert.equal(success(await call('list_pages')).selectedPageId,newTab.id,'explicit selection recovers within the existing grants');
  assert.equal(externalCalls.length,externalBefore,'closed targets never fall back to Chrome');
  // An old @ with the same inspector identity cannot retarget a newly created guest.
  const faults = require('./helpers/inspector-registration.cjs');
  await faults({ ui, url, until, setRegister: handler => { register = handler; }, register });
  await until(async()=>{
    const replacement=await ui(`Number(browserFixture.referenceFor(${JSON.stringify(url)})?.pageId)`);
    return replacement && replacement!==pageId && webContents.fromId(replacement)?.getURL()===url;
  },'Replacement page not ready');
  await assert.rejects(router.bindReferences(window.webContents,scope,[{tabId:url,pageId:String(pageId)}]),/closed or replaced/);
  success(await call('select_browser',{connectionId:externalId}));
  assert.equal(success(await call('list_pages')).selectedPageId,637760547);
  success(await call('select_browser',{connectionId:externalId},assistantChild));
  await router.inheritScope('personal-assistant',assistantChild);
  assert.equal(success(await call('list_pages',{},assistantChild)).selectedPageId,637760547,'unchanged parent binding preserves an explicitly selected child browser');
  await ui(`browserFixture.reference('personal-assistant',${JSON.stringify(url)})`);
  await router.inheritScope('personal-assistant',assistantChild);
  assert.notEqual(success(await call('list_pages',{},assistantChild)).selectedPageId,637760547,'a fresh parent reference switches the child back to the intended CardBush tab');
  for (const choice of ['unselected','external']) {
    const parent=`first-browser-${choice}`, child=`${parent}-child`, grandchild=`${child}-child`;
    if(choice==='external')success(await call('select_browser',{connectionId:externalId},parent));
    const beforeCalls=externalCalls.length, beforeActions=browserActions.length;
    assert.deepEqual(await router.inheritScope(parent,child),{inherited:false});
    assert.deepEqual(await router.inheritScope(child,grandchild),{inherited:false});
    success(await call('select_browser',{connectionId:'cardbush'},grandchild));
    assert.deepEqual(success(await call('list_pages',{},grandchild)).pages,[],'UI ancestry grants no existing tabs');
    failure(await call('select_page',{pageId:newTab.id},grandchild),'cardbush_page_not_authorized');
    const previousTab = await ui('browserFixture.activeId');
    const created=success(await call('new_page',{url},grandchild));
    assert.equal(await ui('browserFixture.activeId'), previousTab, 'child-created pages stay in the background');
    const beforeParentRead=externalCalls.length;
    if(choice==='external') {
      assert.equal(success(await call('list_pages',{},parent)).selectedPageId,637760547,'the parent keeps its external browser until it explicitly switches');
      success(await call('select_browser',{connectionId:'cardbush'},parent));
    }
    const parentPages=success(await call('list_pages',{},parent));
    assert.deepEqual(parentPages.pages.map(page=>page.id),[created.id],'the parent reads the exact child-created guest');
    assert.equal(parentPages.selectedPageId,created.id);
    if(choice==='unselected')assert.equal(externalCalls.length,beforeParentRead,'an unbound parent must not default to Chrome after receiving a child page');
    const returnedSnapshot=await call('take_snapshot',{query:'Play first video'},parent);success(returnedSnapshot);
    assert.match(returnedSnapshot.content[0].text,/role=button/,'the parent can read the real child page');
    const returnedUid=returnedSnapshot.content[0].text.match(/uid=(cb_\d+) role=button/)?.[1];assert.ok(returnedUid);
    success(await call('select_page',{pageId:created.id,bringToFront:true},parent));
    success(await call('click',{uid:returnedUid},parent));
    assert.equal(await webContents.fromId(created.id).executeJavaScript('window.clicks'),1,'parent actions reach the original child-created guest');
    failure(await call('select_page',{pageId:created.id},otherScope),'cardbush_page_not_authorized');
    await router.inheritScope(parent,child);
    await router.inheritScope(child,grandchild);
    assert.equal(success(await call('list_pages',{},grandchild)).selectedPageId,created.id,'guidance preserves child selection');
    success(await call('select_page',{pageId:created.id},grandchild));
    success(await call('close_page',{pageId:created.id},grandchild));
    for(const sessionId of [parent,child,grandchild])assert.deepEqual(success(await call('list_pages',{},sessionId)).pages,[],'closing the returned guest clears all delegated views');
    assert.deepEqual(browserActions.slice(beforeActions).filter(action=>action.action!=='inspect').map(action=>[action.action,action.sessionId]),
      [['open',parent],['activate',parent],['close',parent]],'all native actions target the root workspace even without inherited browser grants');
    assert.equal(externalCalls.length,beforeCalls+(choice==='external'?2:0),'only the explicit parent read and switch touch the external browser');
  }
  // Real first-turn transition: @ an existing blank guest, then start a conversation
  // that already has another blank tab. Never substitute a newly created guest.
  await ui(`browserFixture.setWorkspaceId(browserFixture.localInspectorWorkspace('')); void 0`);
  await until(()=>ui(`browserFixture.workspaceId===browserFixture.localInspectorWorkspace('')`),'Draft workspace not selected');
  await ui(`browserFixture.open({target:'about:blank',newTab:true}); void 0`);
  await until(()=>ui(`Boolean(browserFixture.referenceFor(browserFixture.activeId)?.pageId)`),'Draft guest not ready');
  const draftTab=await ui('browserFixture.activeId');
  const draftGuestId=await ui(`browserFixture.navigation[${JSON.stringify(draftTab)}].guestWebContentsId`);
  const firstTurn='first-turn-reference';
  await ui(`browserFixture.setWorkspaceId(browserFixture.localInspectorWorkspace(${JSON.stringify(firstTurn)})); void 0`);
  await until(()=>ui(`browserFixture.workspaceId===browserFixture.localInspectorWorkspace(${JSON.stringify(firstTurn)})`),'Conversation workspace not selected');
  await ui(`browserFixture.open({target:'about:blank',newTab:true}); void 0`);
  await until(()=>ui(`Boolean(browserFixture.referenceFor(browserFixture.activeId)?.pageId)`),'Conversation blank guest not ready');
  await router.bindReferences(window.webContents,firstTurn,[{tabId:draftTab,pageId:String(draftGuestId)}]);
  assert.equal(await ui('browserFixture.activeId'),draftTab,'binding selects the referenced guest instead of the unrelated blank tab');
  const opened=success(await call('navigate_page',{url},firstTurn));
  assert.equal(opened.id,draftGuestId,'first-turn adoption preserves the original native guest');
  assert.equal(opened.visible,true,'navigation reports actual visibility after UI acknowledgement');
  await until(()=>ui(`document.querySelector('.right-inspector-tab-page.active .showing-start-page')===null`),'Start page still covers the navigated guest');
  success(await call('take_screenshot',{format:'png'},firstTurn));
  // A Markdown citation reveals the original guest across workspaces, even
  // after navigation and with another tab on the same URL. It never controls it.
  const cited = success(await call('new_page',{url},firstTurn));
  assert.ok(cited.reference?.startsWith('cardbush-browser://tab?'));
  const citedGuest = webContents.fromId(cited.id);
  success(await call('navigate_page',{type:'url',url:url+'changed'},firstTurn));
  await citedGuest.executeJavaScript('window.referenceProof=123;document.querySelector("input").value="keep typed content";window.scrollTo(0,240)');
  const other = success(await call('new_page',{url,reuseExisting:false},firstTurn));
  const beforeCount = await ui('browserFixture.allTabs.length');
  const originalScroll = await citedGuest.executeJavaScript('window.scrollY');
  await ui(`browserFixture.setWorkspaceId('reference-reader');browserFixture.setCitation(${JSON.stringify(`[AA 榜单](${cited.reference})`)});void 0`);
  await until(()=>ui('!!document.querySelector(".browser-tab-reference a")'),'Markdown tab reference did not render');
  await ui('document.querySelector(".browser-tab-reference a").click()');
  await until(()=>ui(`browserFixture.activeId===${JSON.stringify(cited.tabId)} && browserFixture.snapshot(browserFixture.workspaceId).open`),'Citation did not reveal the original retained tab');
  assert.equal(await ui('browserFixture.allTabs.length'),beforeCount,'citation did not create another guest');
  assert.equal(citedGuest.getURL(),url+'changed','old citation never navigates back to its stored URL');
  assert.deepEqual(await citedGuest.executeJavaScript('[window.referenceProof,document.querySelector("input").value,window.scrollY]'),[123,'keep typed content',originalScroll]);
  assert.equal(success(await call('list_pages',{},firstTurn)).selectedPageId,other.id,'UI navigation does not change the agent target');
  await ui(`browserFixture.closeTabs(new Set([${JSON.stringify(cited.tabId)}]));void 0`);
  await until(()=>citedGuest.isDestroyed(),'Citation fixture guest did not close');
  await ui('document.querySelector(".browser-tab-reference a").click()');
  await until(()=>ui('document.querySelector(".browser-tab-reference-status")?.textContent.includes("标签已关闭")'),'Closed reference did not show its state');
  assert.equal(await ui('browserFixture.allTabs.length'),beforeCount-1,'closed reference never automatically reopens');
  await ui(`browserFixture.openTab({id:${JSON.stringify(cited.tabId)},kind:'resource',detail:{target:${JSON.stringify(url)}}});void 0`);
  await until(()=>ui(`Number(browserFixture.referenceFor(${JSON.stringify(cited.tabId)})?.pageId) > ${cited.id}`),'Replacement guest was not registered');
  await ui(`browserFixture.activateTab(${JSON.stringify(other.tabId)});void 0`);
  assert.equal((await router.openReference(cited.reference,false,window.webContents.id)).status,'missing','old citation rejects a replacement guest with the same tab ID');
  await ui('document.querySelector(".browser-tab-reference a").click()');
  await until(()=>ui('document.querySelector(".browser-tab-reference a")?.getAttribute("aria-busy")==="false"'),'Reference validation did not complete');
  assert.equal(await ui('browserFixture.activeId'),other.tabId,'an expired identity cannot activate its replacement');
  await ui('document.querySelector(".browser-tab-reference-status button").click()');
  await until(()=>ui(`browserFixture.allTabs.length===${beforeCount+1}`),'Explicit Reopen did not create a tab');
  console.log('Tab references passed: real Markdown clicks, same-URL tab identity, cross-workspace reveal, preserved URL/form/scroll/guest, unchanged agent target and explicit-only reopening.');
  // A hidden conversation remains controllable, but it cannot claim visual success.
  await ui(`browserFixture.setWorkspaceId(browserFixture.localInspectorWorkspace('unrelated-current')); void 0`);
  await until(()=>ui(`browserFixture.workspaceId===browserFixture.localInspectorWorkspace('unrelated-current')`),'Unrelated workspace not selected');
  const background=success(await call('select_page',{pageId:draftGuestId},firstTurn));
  assert.equal(background.selected,true);assert.equal(background.active,false);assert.equal(background.visible,false);
  assert.equal(await ui('browserFixture.workspaceId'),'local:'+JSON.stringify('unrelated-current'),'background selection does not steal the user workspace');
  const captureStarted=Date.now();
  const hiddenCapture=await call('take_screenshot',{format:'png'},firstTurn);
  failure(hiddenCapture,'cardbush_page_not_visible');
  assert.equal(hiddenCapture.structuredContent.error.details.inputDispatched,false,'host diagnostics survive the MCP route');
  assert.ok(Date.now()-captureStarted<3000,'hidden screenshot fails before a CDP timeout');
  success(await call('select_browser',{connectionId:'cardbush'},'unrelated-current'));
  assert.equal(await ui('browserFixture.snapshot(browserFixture.workspaceId).open'),false);
  const quietPage=success(await call('new_page',{url},'unrelated-current'));
  assert.equal(await ui('browserFixture.snapshot(browserFixture.workspaceId).open'),false,'creating the first background page does not open a collapsed inspector');
  assert.equal(quietPage.visible,false);
  const quietCount = await ui('browserFixture.allTabs.length');
  const oldSnapshot = success(await call('take_snapshot',{limit:3},'unrelated-current'));
  const reusedPage = success(await call('new_page',{url:url+'reused'},'unrelated-current'));
  assert.equal(reusedPage.reused,true);
  assert.equal(reusedPage.id,quietPage.id);
  assert.equal(reusedPage.visible,false);
  assert.equal(reusedPage.url,url+'reused');
  assert.equal(await ui('browserFixture.allTabs.length'),quietCount);
  failure(await call('take_snapshot',{cursor:oldSnapshot.nextCursor},'unrelated-current'),'snapshot_cursor_expired');
  success(await call('take_snapshot',{query:'Play first video'},'unrelated-current'));
  success(await call('close_page',{pageId:quietPage.id},'unrelated-current'));
  const research = 'shared-source-research', reader = 'shared-source-child', unrelated = 'shared-source-unrelated';
  const sourceA = url+'source-a', sourceB = url+'source-b';
  await router.request('browser.select',{scopeId:research,connectionId:'cardbush'});
  const sharedPage = success(await call('new_page',{url:sourceA},research));
  const otherPage = success(await call('new_page',{url,reuseExisting:false},research));
  await router.inheritScope(research,reader);
  const childPages = success(await call('list_pages',{},reader));
  assert.ok(childPages.pages.some(page=>page.id===sharedPage.id && page.url===sourceA));
  const snapshotArgs = {pageId:sharedPage.id,expectedUrl:sourceA,query:'Unique evidence'};
  const alpha = await call('take_snapshot',snapshotArgs,research);
  assert.equal(success(alpha).url,sourceA);
  assert.match(alpha.content[0].text,/evidence from Alpha/);
  const firstPage = success(await call('take_snapshot',{pageId:sharedPage.id,expectedUrl:sourceA,limit:3},research));
  assert.ok(firstPage.nextCursor);
  success(await call('take_snapshot',{cursor:firstPage.nextCursor,pageId:sharedPage.id,expectedUrl:sourceA,limit:3},research));
  await router.request('browser.select',{scopeId:unrelated,connectionId:'cardbush'});
  failure(await call('take_snapshot',snapshotArgs,unrelated),'browser_page_missing');
  failure(await call('navigate_page',{pageId:sharedPage.id,expectedUrl:sourceA,url:sourceB},unrelated),'browser_page_missing');
  const navigatedByChild = success(await call('navigate_page',{pageId:sharedPage.id,expectedUrl:sourceA,url:sourceB},reader));
  assert.equal(navigatedByChild.currentUrl,sourceB);
  assert.equal(navigatedByChild.targetKey,sharedPage.targetKey,'plain navigation retains the shared tab identity');
  assert.equal(success(await call('list_pages',{},reader)).selectedPageId,otherPage.id);
  const staleRead = await call('take_snapshot',snapshotArgs,research);
  failure(staleRead,'browser_target_changed');
  assert.doesNotMatch(staleRead.content[0].text,/evidence from Beta/);
  failure(await call('take_snapshot',{cursor:firstPage.nextCursor,pageId:sharedPage.id,expectedUrl:sourceA},research),'browser_target_changed');
  failure(await call('navigate_page',{pageId:sharedPage.id,url:sourceA},research),'browser_target_changed');
  const beta = await call('take_snapshot',{...snapshotArgs,expectedUrl:sourceB},reader);
  assert.equal(success(beta).url,sourceB);
  assert.match(beta.content[0].text,/evidence from Beta/);
  assert.doesNotMatch(beta.content[0].text,/evidence from Alpha/);
  assert.equal(success(await call('list_pages',{},research)).selectedPageId,otherPage.id);
  const runwayUrl = url+'runway-guide', pikaUrl = url+'pika-search';
  success(await call('navigate_page',{url:runwayUrl},research));
  const pika = success(await call('navigate_page',{pageId:sharedPage.id,expectedUrl:sourceB,url:pikaUrl},research));
  assert.equal(pika.selected,false);
  const expression = '({ href: location.href, evidence: document.querySelector("#source-evidence").textContent })';
  assert.deepEqual(success(await call('evaluate_script',{expression,resultType:'json'},research)),
    {pageId:otherPage.id,value:{href:runwayUrl,evidence:'Runway Gen-4 Video Prompting Guide'}},'implicit evaluation still reads the selected tab');
  const pikaRead = success(await call('evaluate_script',{pageId:pika.id,expectedUrl:pika.currentUrl,expression,resultType:'json'},research));
  assert.deepEqual(pikaRead,{pageId:sharedPage.id,url:pikaUrl,value:{href:pikaUrl,evidence:'Pika 2.5 Prompt Guide search result'}});
  const staleScript = await call('evaluate_script',{pageId:pika.id,expectedUrl:sourceB,expression:'window.staleScriptRan = true'},research);
  failure(staleScript,'browser_target_changed');
  assert.equal(staleScript.structuredContent.error.details.execution,'not_dispatched');
  assert.equal(await webContents.fromId(pika.id).executeJavaScript('window.staleScriptRan === undefined'),true);
  failure(await call('evaluate_script',{pageId:pika.id,expectedUrl:pikaUrl,expression},unrelated),'browser_page_missing');
  assert.equal(success(await call('list_pages',{},research)).selectedPageId,otherPage.id,'explicit evaluation leaves Runway selected');
  success(await call('close_page',{pageId:sharedPage.id},research));
  success(await call('close_page',{pageId:otherPage.id},research));
  const slowScope='slow-navigation';
  await router.request('browser.select',{scopeId:slowScope,connectionId:'cardbush'});
  // The server only releases the image AFTER the tool and snapshot have both
  // returned. Waiting for the load event or stopping the guest cannot pass.
  const article=success(await call('new_page',{url:url+'redirect-to-article'},slowScope));
  assert.equal(article.requestedUrl,url+'redirect-to-article');
  const guestId=article.id;
  const articleGuest=webContents.fromId(guestId);
  for (const slug of ['open','navigate']) {
    const target=url+'article/'+slug;
    const page=slug==='open'?article:success(await call('navigate_page',{
      pageId:guestId,expectedUrl:article.currentUrl,url:target},slowScope));
    assert.equal(page.id,guestId);
    assert.equal(page.currentUrl,target);
    assert.equal(page.phase,'dom_ready');
    assert.equal(page.loading,true);
    assert.equal(page.reusable,true);
    const args={pageId:guestId,expectedUrl:target};
    const snap=await call('take_snapshot',{...args,roles:['StaticText']},slowScope);
    assert.equal(success(snap).url,target);
    assert.ok(snap.content[0].text.includes('Document evidence '+slug));
    failure(await call('take_snapshot',{...args,expectedUrl:article.requestedUrl},slowScope),'browser_target_changed');
    assert.equal(success(await call('navigate_page',{...args,url:target},slowScope)).phase,'dom_ready');
    assert.equal(articleGuest.isLoadingMainFrame(),true);
    await until(()=>imageResponses.has('/image/'+slug),'The image was never requested');
    const image=imageResponses.get('/image/'+slug);
    assert.equal(image.destroyed,false,'early return must not cancel assets');
    image.end('<svg xmlns="http://www.w3.org/2000/svg" width="3" height="2"/>');
    await until(()=>!articleGuest.isLoadingMainFrame(),'The image did not finish in the background');
    assert.equal(await articleGuest.executeJavaScript('document.images[0].naturalWidth'),3);
  }
  const anchor=url+'article/navigate#details';
  assert.equal(success(await call('navigate_page',{pageId:guestId,url:anchor},slowScope)).currentUrl,anchor);
  assert.equal(success(await call('navigate_page',{pageId:guestId,type:'back'},slowScope)).currentUrl,url+'article/navigate');
  assert.equal(success(await call('navigate_page',{pageId:guestId,type:'back'},slowScope)).currentUrl,article.currentUrl);
  assert.equal(success(await call('navigate_page',{pageId:guestId,type:'forward'},slowScope)).currentUrl,url+'article/navigate');
  const reloaded=success(await call('navigate_page',{pageId:guestId,type:'reload',ignoreCache:true},slowScope));
  assert.equal(reloaded.phase,'dom_ready');
  assert.equal(reloaded.currentUrl,url+'article/navigate');
  success(await call('close_page',{pageId:guestId},slowScope));
  let slowPage;
  await assert.rejects(router.request('tabs.create',{scopeId:slowScope,url:url+'stalled'},{timeoutMs:700}),error=>{
    const state=error.details;
    assert.equal(error.code,'cardbush_browser_timeout');
    assert.equal(state.requestedUrl,url+'stalled');
    assert.match(state.phase,/^(loading|navigation_interrupted)$/);
    assert.equal(state.reusable,true);
    slowPage=state.page;
    return true;
  });
  assert.equal(stalledRequests,1);
  const recovered=success(await call('list_pages',{},slowScope));
  assert.deepEqual(recovered.pages.map(page=>[page.id,page.tabId,page.url]),[[slowPage.id,slowPage.tabId,slowPage.url]]);
  const navigated=success(await call('navigate_page',{url:url+'recovered'},slowScope));
  assert.equal(navigated.id,slowPage.id);
  assert.equal(navigated.phase,navigated.loading?'dom_ready':'loaded');
  assert.equal(navigated.currentUrl,url+'recovered');
  await until(()=>!webContents.fromId(slowPage.id).isLoadingMainFrame(),'Recovery must finish without cancelling the document');
  assert.equal(success(await call('navigate_page',{url:url+'recovered'},slowScope)).phase,'already_at_url');
  await assert.rejects(router.request('tabs.navigate',{scopeId:slowScope,tabId:slowPage.id,action:'url',url:url+'stalled'},
    {timeoutMs:700}),error=>error.code==='cardbush_browser_timeout'&&error.details.pageId===slowPage.id
      &&error.details.currentUrl===url+'recovered'&&error.details.reusable===true);
  assert.equal(stalledRequests,2);
  assert.equal(success(await call('list_pages',{},slowScope)).pages.length,1);
  success(await call('close_page',{pageId:slowPage.id},slowScope));
  await ui(`browserFixture.setWorkspaceId(browserFixture.localInspectorWorkspace(${JSON.stringify(firstTurn)})); void 0`);
  success(await call('select_page',{pageId:draftGuestId,bringToFront:true},firstTurn));
  await until(()=>ui(`browserFixture.activeId===${JSON.stringify(draftTab)}`),'Original selected tab was not restored');
  assert.equal(success(await call('list_pages',{},firstTurn)).pages[0].visible,true);
  success(await call('take_screenshot',{format:'png'},firstTurn));
  // Restart restores browser availability without importing stale or unrelated tabs.
  progress('router restart');
  await router.request('browser.select',{scopeId:scope,connectionId:'cardbush'});
  await router.request('browser.select',{scopeId:assistantChild,connectionId:'cardbush'});
  const externalBeforeRestart=externalCalls.length;
  const beforeRestart=integrated;
  integrated=createIntegrated();
  const restarted=new BrowserUseRouter(integrated,{external,routesPath});
  const emptyPages={pages:[],selectedPageId:null,selectionState:'none'};
  assert.deepEqual(await restarted.request('tabs.list',{scopeId:scope}),emptyPages);
  assert.deepEqual(await restarted.request('tabs.list',{scopeId:assistantChild}),emptyPages);
  assert.deepEqual(await restarted.inheritScope('personal-assistant','new-child-after-restart'),{inherited:false},'missing tabs cannot block unrelated child tasks');
  assert.deepEqual(await restarted.request('tabs.list',{scopeId:'new-child-after-restart'}),emptyPages);
  assert.equal(externalCalls.length,externalBeforeRestart);
  await restarted.request('browser.select',{scopeId:'new-child-after-restart',connectionId:'cardbush'});
  assert.deepEqual(await restarted.request('tabs.list',{scopeId:'new-child-after-restart'}),{pages:[],selectedPageId:null,selectionState:'none'},
    'a child can explicitly select CardBush for new work without requiring a user @ or restoring old grants');
  await assert.rejects(restarted.request('tabs.activate',{scopeId:'new-child-after-restart',tabId:pageId}),error=>error.code==='cardbush_page_not_authorized');
  const recoveredPage=await restarted.request('tabs.create',{scopeId:'new-child-after-restart',url});
  assert.equal((await restarted.request('tabs.list',{scopeId:'new-child-after-restart'})).pages[0].id,recoveredPage.id,
    'a real integrated guest can be created immediately after restart without a user @');
  await assert.rejects(restarted.request('tabs.activate',{scopeId:scope,tabId:recoveredPage.id}),error=>error.code==='cardbush_page_not_authorized');
  assert.equal(externalCalls.length,externalBeforeRestart,'recovery never falls through to Chrome');
  await restarted.request('tabs.close',{scopeId:'new-child-after-restart',tabId:recoveredPage.id});
  integrated=beforeRestart;
  console.log('Passed integrated Browser Use: native guest preservation across first-turn references, confirmed visibility and hidden screenshot guards, background workspace isolation, Runtime discovery, HTTP MCP, uploads, delegation, cancellation, closed/replaced targets and external-browser isolation.');
}
run().then(async()=>{await client?.close();await endpoint?.close();fixture?.closeAllConnections();fixture?.close();window?.destroy();clearTimeout(deadline);app.exit(0);},async error=>{console.error(error);await client?.close().catch(()=>{});await endpoint?.close().catch(()=>{});fixture?.closeAllConnections();fixture?.close();window?.destroy();clearTimeout(deadline);app.exit(1);});
