// @desktop-test {"feature":["","--sidebar-layout","--management","--attachments","--submission","--shortcuts","--timeline","--message-actions","--character","--markdown"]}
// Production React controls/theme in an isolated hidden Electron renderer. No accounts or real microphone.
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), electron = require('electron');
const { launchElectronFixture, runElectronFixture } = require('./helpers/electron-test-lifecycle.cjs');
if (typeof electron === 'string') {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  if (process.argv.includes('--character')) env.CARDBUSH_ASSISTANT_UI_CASE = 'character';
  if (process.argv.includes('--submission')) env.CARDBUSH_ASSISTANT_UI_CASE = 'submission';
  if (process.argv.includes('--shortcuts')) env.CARDBUSH_ASSISTANT_UI_CASE = 'shortcuts';
  if (process.argv.includes('--timeline')) env.CARDBUSH_ASSISTANT_UI_CASE = 'timeline';
  if (process.argv.includes('--management')) env.CARDBUSH_ASSISTANT_UI_CASE = 'management';
  if (process.argv.includes('--attachments')) env.CARDBUSH_ASSISTANT_UI_CASE = 'attachments';
  if (process.argv.includes('--message-actions')) env.CARDBUSH_ASSISTANT_UI_CASE = 'message-actions';
  if (process.argv.includes('--markdown')) env.CARDBUSH_ASSISTANT_UI_CASE = 'markdown';
  if (process.argv.includes('--sidebar-layout')) env.CARDBUSH_ASSISTANT_UI_CASE = 'sidebar-layout';
  const directory = fs.mkdtempSync(path.resolve('tmp/assistant-ui-'));
  // Keep the native bundler in Node so Electron can close its Windows I/O loop cleanly.
  buildFixture(directory, env.CARDBUSH_ASSISTANT_UI_CASE).then(async () => {
    process.exitCode = await launchElectronFixture(electron, [__filename, directory], env);
  }).catch(error => { console.error(error); process.exitCode = 1; });
} else {
  runRendererFixture();
}

async function buildFixture(directory, scenario) {
  const { build } = await import('vite'), { default: react } = await import('@vitejs/plugin-react');
  const file = value => JSON.stringify(path.resolve(value).replaceAll('\\', '/'));
  const result = await build({ configFile: false, logLevel: 'error', define: { 'process.env.NODE_ENV': '"production"' }, plugins: [react(), {
    name: 'assistant-fixture', enforce: 'pre', resolveId(source, importer) {
      if (source.endsWith('__assistant_fixture__.tsx')) return '\0assistant-fixture.tsx';
      if (source === './assistantBackend' || source.endsWith('/assistantBackend.ts')) return '\0assistant-backend.ts';
      if (source === '../../backend/conversationJournal' && importer?.endsWith('useTaskbarUnread.ts')) return '\0assistant-reply-status.ts';
      if (source === './eventBackend' && importer?.endsWith('useEventExecution.ts')) return '\0assistant-event-backend.ts';
      if (source === '../../backend/api' && importer?.endsWith('useLoopSubagentTasks.ts')) return '\0assistant-task-api.ts';
    }, load(id) {
      if (id === '\0assistant-reply-status.ts') return `
        import {isAssistantPageMessage} from '@cardbush/bush-protocol';
        export async function conversationJournalCommand({after}) {
          const replies = fixture.entries.filter(entry => entry.role === 'assistant' && isAssistantPageMessage(entry));
          const latest = replies.at(-1);
          const position = replies.findIndex(entry => entry.id === after?.id);
          const unread = !after ? 0 : position < 0 ? replies.filter(entry => entry.createdAt > after.at).length : replies.length-position-1;
          if (fixture.holdReplyStatus) {
            fixture.holdReplyStatus = false;
            await new Promise(resolve => { fixture.releaseReplyStatus = resolve; });
          }
          return {unread,generation:fixture.generation??0,latest:latest&&{id:latest.id,at:latest.createdAt}};
        }`;
      if (id === '\0assistant-event-backend.ts') return `export const eventBackend={read:async()=>structuredClone(fixture.eventSnapshot??{events:[],detections:[],permissions:[],solutions:[]})};`;
      if (id === '\0assistant-task-api.ts') return `export async function fetchSubagentTasks(){return structuredClone(fixture.tasks??[]);}`;
      if (id === '\0assistant-backend.ts') return `
        import {splitStreamAttachmentMentions} from ${file('src/shared/chatAttachments.ts')};
        import {assistantInputAttachments} from ${file('src/features/assistant/assistantTimeline.ts')};
        export const assistantBackend={ensure:async()=>({id:'personal-assistant',metadata:{task_dir:${JSON.stringify(directory)}}}),contextVersion:()=>fixture.generation??0,voice:()=>({list:async()=>[],execute:async()=>({})}),
          read:async(after=0)=>{if(fixture.holdRead)await new Promise(resolve=>fixture.releaseRead=resolve);if(fixture.failRead)throw Error('fixture read failed');return {entries:fixture.entries.slice(after),pendingInputs:structuredClone(fixture.pendingInputs??[]),reportIssues:structuredClone(fixture.reportIssues??[]),cursor:fixture.entries.length,reactions:structuredClone(fixture.reactions??{}),busy:fixture.busy,activity:fixture.activity,toolName:fixture.toolName,expression:fixture.expression,error:fixture.runtimeError??'',canRetry:!!fixture.runtimeError&&!fixture.busy,retry:fixture.retry??null,workingTasks:fixture.workingTasks??0,generation:fixture.generation??0,management:structuredClone(fixture.management),activeEvent:structuredClone(fixture.activeEvent),eventNeedsResponse:!!fixture.eventNeedsResponse};},
          react:async(messageId,reaction)=>{if(fixture.failReact)throw Error('fixture reaction failed');fixture.reactions??={};if(reaction)fixture.reactions[messageId]=reaction;else delete fixture.reactions[messageId];return {reactions:structuredClone(fixture.reactions)};},
          answerPermission:async(answer)=>{if(fixture.failPermission)throw Error('Approval connection failed');(fixture.permissionAnswers??=[]).push(answer);fixture.management.permissions=fixture.management.permissions.filter(item=>item.permissionId!==answer.permissionId);},
          stop:async()=>{fixture.stops=(fixture.stops??0)+1;fixture.busy=false;fixture.retry=null;fixture.runtimeError='已停止回复，可以稍后重试。';},
          retry:async(config,reportId)=>{if(reportId){fixture.retriedReport=reportId;fixture.reportIssues=fixture.reportIssues.filter(item=>item.id!==reportId);}else{fixture.retries=(fixture.retries??0)+1;fixture.runtimeError='';fixture.busy=true;}},
          reset:async()=>{fixture.resetCount=(fixture.resetCount??0)+1;fixture.generation=(fixture.generation??0)+1;fixture.entries=[];fixture.reactions={};window.dispatchEvent(new Event('cardbush:assistant-reset'));},
          send:async(text,config,spoken,version,identity,onDispatch)=>{
            onDispatch?.();
            fixture.sendCalls??=[];fixture.sendCalls.push({text,identity,permissionMode:config.permissionMode,subagentPermissionRouting:config.subagentPermissionRouting});
            if(fixture.holdSend)await new Promise(resolve=>fixture.releaseSend=resolve);
            if(version!==(fixture.generation??0))throw Error('fixture context reset');
            if(fixture.failSend)throw Error('fixture send failed');
            if(identity&&fixture.entries.some(entry=>entry.id===identity.id))return;
            fixture.sent.push({text,spoken});const input=splitStreamAttachmentMentions(text);
            const id=identity?.id??'user-'+fixture.sent.length;
            const attachments=(await assistantInputAttachments(input,id)).map(file=>file.type==='image'&&fixture.retainedImage?{...file,path:fixture.retainedImage}:file);
            fixture.entries.push({id,role:'user',content:input.userInput,replyTo:identity?.replyTo,delivery:identity?.delivery,attachments,createdAt:identity?.createdAt??new Date().toISOString(),source:'text',visibility:'conversation'});
            if(identity?.delivery)(fixture.pendingInputs??=[]).push({id:identity.id,text:input.userInput,createdAt:identity.createdAt,delivery:identity.delivery});
            if(fixture.failReadAfterAccept)fixture.failRead=true;
            if(fixture.loseReceipt)throw Error('fixture acknowledgement lost');
            if(fixture.holdReceipt)await new Promise(resolve=>fixture.releaseReceipt=resolve);
          }};`;
      if (id === '\0assistant-fixture.tsx') return `
        import React,{useState} from 'react';import {createRoot} from 'react-dom/client';
        import {ProfileCenter} from ${file('src/features/profile/ProfileCenter.tsx')};
        import {AssistantView} from ${file('src/features/assistant/AssistantView.tsx')};
        import {uiText} from ${file('src/i18n/index.ts')};
        import {ChatSidebar} from ${file('src/features/sidebar/ChatSidebar.tsx')};
        import {WindowSidebarToggle} from ${file('src/components/WindowSidebarToggle.tsx')};
        import {useCompactSidebar} from ${file('src/hooks/useCompactSidebar.ts')};
        import {AssistantStageButton} from ${file('src/features/desktop/AssistantStageButton.tsx')};
        import {useTaskbarUnread} from ${file('src/features/desktop/useTaskbarUnread.ts')};
        import {WindowConversationBar} from ${file('src/features/desktop/WindowConversationBar.tsx')};
        import ${file('src/features/desktop/recentConversationBar.css')};
        import {ApplicationVoiceHost,applicationVoiceSession} from ${file('src/features/voice/VoiceConversation.tsx')};
        import {realtimeConversationSnapshot} from ${file('src/features/voice/realtimeAgentBridge.ts')};
        import {useAssistantProfile} from ${file('src/features/assistant/assistantProfile.ts')};
        import {readAssistantPermissions,useAssistantPermissions} from ${file('src/features/assistant/assistantPermissions.ts')};
        import ${file('src/styles/theme.css')};import ${file('src/styles/app.css')};import ${file('src/features/voice/voice.css')};
        import ${file('src/features/inspector/inspectorWorkspace.css')};
        window.cardbushDesktop={onCapsuleCallPhase:handler=>{fixture.callPhase=handler;return()=>delete fixture.callPhase;},pickAttachments:async()=>['C:/fixture/report.txt'],inspectAttachments:async paths=>paths.map(path=>({path,name:'report.txt',kind:'file',size:100})),
          onAssistantReplyAdded:handler=>{fixture.notifyReply=handler;return()=>delete fixture.notifyReply;},
          setSessionAttentionCount:async count=>{fixture.taskbarCount=count;},
          voice:{settings:async()=>({engine:'cloud',recognitionEngine:'cloud',hasApiKey:true,voice:'female',language:'zh-CN'}),
            cancel:async()=>{},setCallActive:async()=>{},transcribe:async()=>{if(fixture.holdTranscription)await new Promise(resolve=>fixture.releaseTranscription=resolve);return{text:'录音发送也应定位到最新消息'};}}};
        const noop=()=>{};const controls={selectedModel:'fixture',availableModels:[],onModelChange:noop,onConfigureModels:()=>fixture.configure=true,
          referencePlanMode:'off',onReferencePlanModeChange:noop,reasoningLevel:'medium',reasoningLevels:['medium'],reasoningLevelAvailable:false,onReasoningLevelChange:noop,
          skills:[],disabledSkillNames:new Set(),onToggleSkill:noop};
        window.fixture={sent:[],entries:[
          {id:'u',role:'user',content:'帮我整理一下重点。',source:'text',visibility:'conversation',createdAt:new Date().toISOString()},
          {id:'legacy-speech',role:'user',content:'不应显示的旧版用户转写',source:'voice',visibility:'conversation',createdAt:new Date().toISOString()},
          {id:'hidden-speech',role:'user',content:'不应显示的新版用户转写',source:'voice',visibility:'internal',createdAt:new Date().toISOString()},
          {id:'speech',role:'assistant',content:'这是不应出现在页面上的口头回复。',source:'voice',visibility:'internal',createdAt:new Date().toISOString()},
          {id:'p',originTurnId:'report-parent',role:'assistant',content:'## 今日重点\\n\\n先确认方向，再逐步推进。\\n\\n- 保留关键资料\\n- 后台任务可以继续执行',source:'page',visibility:'conversation',createdAt:new Date().toISOString()},
          {id:'loop',role:'user',content:'不应显示的工具日志',source:'task',visibility:'internal',createdAt:new Date().toISOString()}
        ],busy:false};
        const interval = window.setInterval.bind(window);
        window.setInterval = (callback, delay, ...args) => interval(delay === 2500
          ? (...values) => { if (!fixture.pauseTaskPoll) callback(...values); }
          : callback, delay, ...args);
        window.addEventListener('fixture-tasks', () => window.dispatchEvent(new CustomEvent('cardbush:subagent-dispatch',
          { detail: { parentSessionId: 'personal-assistant' } })));
        if (${scenario === 'sidebar-layout'}) {
          Object.defineProperties(document,{hasFocus:{value:()=>true},hidden:{get:()=>false}});
          const createdAt = new Date(Date.now()+1000).toISOString();
          fixture.publishReply=(id,visibility='conversation')=>{
            fixture.entries.push({id,role:'assistant',content:id,source:'page',visibility,createdAt});
            fixture.notifyReply?.();
          };
        }
        fixture.legacyAvatar=document.createElement('canvas').toDataURL('image/png');
        localStorage.setItem('cardbush_personal_assistant_avatar_v1',fixture.legacyAvatar);
        fixture.callContext=()=>realtimeConversationSnapshot(applicationVoiceSession().target).context;
        fixture.uiText=uiText;
        fixture.callHistory=()=>applicationVoiceSession().target?.historyMessages??[];
        fixture.voiceState=()=>applicationVoiceSession().snapshot();
        function Fixture(){const [language,setLanguage]=useState('zh'),[active,setActive]=useState(true),[theme,setTheme]=useState('dark'),[inspector,setInspector]=useState(false),[portal,setPortal]=useState(false),[target,setTarget]=useState(null),[noticeTarget,setNoticeTarget]=useState(undefined);const profile=useAssistantProfile();
          const permissions=useAssistantPermissions();
          const {drawerLayout,sidebarCollapsed,setSidebarCollapsed}=useCompactSidebar();
          const desktopLayout=${scenario === 'sidebar-layout'};
          const unread=useTaskbarUnread(0,desktopLayout,true);
          fixture.hide=()=>setActive(false);fixture.show=()=>setActive(true);fixture.theme=setTheme;fixture.language=setLanguage;fixture.portal=setPortal;fixture.inspector=setInspector;
          fixture.locateNotice=id=>setNoticeTarget(id?{id}:undefined);
          const [header,showHeader]=useState(false);fixture.showHeader=showHeader;
          const content=<>
            <ChatSidebar language={language} section="assistant" activeConversationId="" projects={[]} conversations={[]} changeReportsByConversation={{}} railCollapsed={desktopLayout&&sidebarCollapsed}
              assistantEntry={<AssistantStageButton language={language} active={active} unread={unread} onOpen={()=>{
                setActive(true); if (drawerLayout) setSidebarCollapsed(true);
              }}/>}
              onSectionChange={noop} onConversationChange={noop} onAddProject={noop} onProjectAction={noop}
              onDeleteConversation={noop} onRenameConversation={async()=>true} onOpenConversationChanges={noop} onOpenSettings={noop} onOpenSearch={noop}/>
            <section className="main-stage">{header&&<WindowConversationBar language={language} assistantName={profile.name} activeView="assistant" conversation={{id:'personal-assistant',title:profile.name}} viewingConversation open={noop}/>}
            <AssistantView active={active} language={language} transcriptVisible={active && !(desktopLayout && drawerLayout && !sidebarCollapsed)}
              noticeTarget={noticeTarget} onNoticeLocated={()=>setNoticeTarget(undefined)}
              composerControls={{...controls,...permissions}} prepare={async()=>{if(fixture.holdPrepare)await new Promise(resolve=>fixture.releasePrepare=resolve);return {sessionId:'personal-assistant',model:'fixture',userInput:'',...readAssistantPermissions()};}} inspectorOpen={inspector} onToggleInspector={()=>{fixture.inspected=true;setInspector(value=>!value);}}
              composerPortalTarget={portal?target:null} subagentObservabilityAvailable browserTabs={[{kind:"browser",tabId:"test-tab",url:"https://example.com",title:"网页参考"}]}/></section>
            {portal&&<aside ref={setTarget} className="inspector-quick-input" style={{position:"fixed",bottom:20,left:300,width:450,zIndex:30}}/>}
          </>;
          return <div className={'app theme-'+theme} style={{height:'100vh',display:'flex',...(desktopLayout?{'--sidebar-width':'362px'}:{})}}><ApplicationVoiceHost><ProfileCenter language={language} ready={false} prepare={noop} settings={noop}>
            {desktopLayout?<main className={'desktop-shell'+(sidebarCollapsed?' sidebar-is-collapsed':'')} data-sidebar-layout={drawerLayout?'drawer':'docked'} style={{width:'100%'}}>
              <WindowSidebarToggle language={language} collapsed={sidebarCollapsed} onToggle={()=>setSidebarCollapsed(value=>!value)}/>{content}
            </main>:content}
          </ProfileCenter></ApplicationVoiceHost></div>;
        }createRoot(document.getElementById('root')).render(<Fixture/>);`;
    },
  }], build: { write: false, minify: false, lib: { entry: path.resolve('src/__assistant_fixture__.tsx'), name: 'AssistantFixture', formats: ['iife'] } } });
  const output = Array.isArray(result) ? result[0].output : result.output;
  fs.mkdirSync(path.join(directory, 'voice'));
  fs.copyFileSync('public/voice/realtime-capture-worklet.js', path.join(directory, 'voice/realtime-capture-worklet.js'));
  fs.writeFileSync(path.join(directory, 'index.html'), `<html><meta charset="utf-8"><style>${output.filter(item => item.type === 'asset' && item.fileName.endsWith('.css')).map(item => item.source).join('\n')}</style><div id="root"></div><script>${output.find(item => item.type === 'chunk').code.replaceAll('</script', '<\\/script')}</script></html>`);
}

function runRendererFixture() {
const { app, BrowserWindow } = electron;
const directory = process.argv[2];
if (!directory) throw Error('Run this fixture with node scripts/test-assistant-ui.cjs');
app.setPath('userData', path.join(directory, 'profile')); app.disableHardwareAcceleration();
app.commandLine.appendSwitch('force-device-scale-factor', '1');
app.commandLine.appendSwitch('use-fake-device-for-media-stream');
app.commandLine.appendSwitch('use-fake-ui-for-media-stream');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
// The full suite also traverses every character state and tool via the real polling feed.
// Individual UI assertions retain their short deadline; allow time for the cumulative cases.
const deadline = setTimeout(() => { console.error('Assistant UI suite exceeded its total time budget'); app.exit(1); }, process.env.CARDBUSH_ASSISTANT_UI_CASE ? 55000 : 95000);
runElectronFixture(app, async () => {
  if (process.env.CARDBUSH_ASSISTANT_UI_CASE === 'attachments') electron.protocol.handle('cardbush-file', async request => {
    const target = path.resolve(decodeURIComponent(new URL(request.url).pathname).replace(/^\/(?=[a-z]:)/i, ''));
    if (!target.startsWith(path.resolve(directory) + path.sep)) return new Response('', { status: 403 });
    if (path.basename(target) === 'retained-portrait.png') await pause(450);
    return electron.net.fetch(require('node:url').pathToFileURL(target).href);
  });
  const win = new BrowserWindow({ show: false, width: 1120, height: 800, webPreferences: { sandbox: true, contextIsolation: true, backgroundThrottling: false, offscreen: true } });
  win.webContents.setAudioMuted(true);
  win.webContents.session.setPermissionCheckHandler((_,permission)=>permission==='media');
  win.webContents.session.setPermissionRequestHandler((_,permission,callback)=>callback(permission==='media'));
  const errors = []; win.webContents.on('console-message', event => { if (event.level === 'error') errors.push(event.message); });
  const read = code => win.webContents.executeJavaScript(code).catch(error => { throw Error(code + '\n' + error + '\n' + errors.join('\n')); });
  const until = async code => { for (let i = 0; i < 150; i++) { if (await read(code)) return; await pause(30); } throw Error('UI timed out: ' + code + '\nVoice: ' + JSON.stringify(await read('fixture.voiceState()')) + '\n' + await read('document.body.innerText') + errors.join('\n')); };
  const click = selector => read(`document.querySelector(${JSON.stringify(selector)}).click();void 0`);
  const fill = (selector, value) => read(`(()=>{const n=document.querySelector(${JSON.stringify(selector)});Object.getOwnPropertyDescriptor(n instanceof HTMLTextAreaElement?HTMLTextAreaElement.prototype:HTMLInputElement.prototype,'value').set.call(n,${JSON.stringify(value)});n.dispatchEvent(new Event('input',{bubbles:true}));})();`);
  try {
    await win.loadFile(path.join(directory, 'index.html')); await until('document.querySelectorAll(".assistant-message").length===2');
    if (process.env.CARDBUSH_ASSISTANT_UI_CASE === 'sidebar-layout') {
      const geometry = () => read(`Object.fromEntries(['.desktop-shell', '.sidebar', '.main-stage', '.assistant-view',
        '.assistant-message', '.composer-surface', '.composer-actions'].map(selector => {
          const {left,right}=document.querySelector(selector).getBoundingClientRect();return [selector,{left,right}];
        }))`);
      const fits = bounds => {
        const stage = bounds['.main-stage'];
        for (const selector of ['.assistant-view', '.assistant-message', '.composer-surface', '.composer-actions']) {
          assert.ok(bounds[selector].left >= stage.left - 1 && bounds[selector].right <= stage.right + 1,
            selector + ' fits the current conversation width ' + JSON.stringify(bounds));
        }
      };
      for (const width of [1098, 761, 1279]) {
        win.setSize(width, 760);
        await until(`innerWidth===${width} && document.querySelector('.desktop-shell').dataset.sidebarLayout==='drawer' && document.querySelector('.desktop-shell').classList.contains('sidebar-is-collapsed')`);
        const collapsed = await geometry(); fits(collapsed);
        await click('.window-sidebar-toggle');
        await until("document.querySelector('.sidebar').getBoundingClientRect().width >= 361");
        const expanded = await geometry(); fits(expanded);
        assert.ok(Math.abs(expanded['.assistant-view'].left - expanded['.sidebar'].right) <= 2, 'chat starts next to the expanded drawer');
        await click('.window-sidebar-toggle');
        await until("document.querySelector('.sidebar').getBoundingClientRect().width <= 49");
        const reopenedTrack = await geometry(); fits(reopenedTrack);
        assert.ok(Math.abs(reopenedTrack['.assistant-view'].left - collapsed['.assistant-view'].left) <= 1, 'closing restores the full chat track');
      }
      const badge = '.sidebar-assistant-unread';
      await until('JSON.parse(localStorage.getItem("cardbush_assistant_read_receipt"))?.id==="p"');
      await read('fixture.hide(); void 0');
      await until('!document.querySelector(".sidebar-assistant").hasAttribute("aria-current")');
      await read('fixture.holdReplyStatus=true;fixture.publishReply("parallel-one");void 0');
      await until('typeof fixture.releaseReplyStatus==="function"');
      await read(`fixture.publishReply("parallel-two");fixture.publishReply("parallel-three");
        fixture.publishReply("internal-child-notice","internal");fixture.notifyReply();fixture.releaseReplyStatus();void 0`);
      await until(`document.querySelector("${badge}")?.textContent.trim()==="3"&&fixture.taskbarCount===3`);
      assert.equal(await read(`getComputedStyle(document.querySelector("${badge}")).position`), 'absolute', 'collapsed badge sits on the Assistant icon');
      await click('.window-sidebar-toggle');
      await until(`document.querySelector('.sidebar').getBoundingClientRect().width>=361&&getComputedStyle(document.querySelector("${badge}")).position!=='absolute'`);
      assert.equal(await read(`document.querySelector("${badge}").textContent.trim()`), '3', 'expanding the drawer preserves the unread count');
      assert.ok(await read(`document.querySelector('.sidebar-assistant-name').getBoundingClientRect().right<=document.querySelector("${badge}").getBoundingClientRect().left`), 'expanded badge fits to the right of the Assistant name');
      assert.match(await read('document.querySelector(".sidebar-assistant").ariaLabel'), /3 条未读消息/);
      await read('fixture.language("en");void 0');
      await until('document.querySelector(".sidebar-assistant").ariaLabel.includes("3 unread")');
      await click('.sidebar-assistant');
      await until(`!document.querySelector("${badge}")&&fixture.taskbarCount===0`);
      await until('document.querySelector(".assistant-view").textContent.includes("parallel-three")');
      assert.deepEqual(errors, []);
      console.log('Assistant drawer layout and shared unread badge passed, including parallel replies, both sidebar modes, localization and clearing after opening.');
      return;
    }
    if (['character', 'submission', 'shortcuts', 'timeline', 'management', 'attachments', 'message-actions', 'markdown'].includes(process.env.CARDBUSH_ASSISTANT_UI_CASE)) {
      await require('./helpers/assistant-' + process.env.CARDBUSH_ASSISTANT_UI_CASE + '.cjs')({ read, until, fill, click, pause, win, directory });
      assert.deepEqual(errors, []); return;
    }
    if (process.env.CARDBUSH_ASSISTANT_UI_CASE === 'scroll') {
      await read('sessionStorage.setItem("cardbush_scroll_debug","true")');
      try { await require('./helpers/assistant-scroll.cjs')({ read, until, fill, click, pause, win, directory }); }
      finally { fs.writeFileSync(path.join(directory, 'scroll-diagnostics.json'), JSON.stringify(await read('window.__cardbushScrollDebug??[]'), null, 2)); }
      assert.deepEqual(errors, [], 'scrolling must not produce renderer errors or resize observer loops');
      console.log('Assistant scroll UI passed. Diagnostics: ' + directory);
      return;
    }
    assert.equal(await read('document.body.innerText.includes("口头回复")||document.body.innerText.includes("工具日志")||document.body.innerText.includes("用户转写")'), false);
    await until('document.querySelector(".assistant-message-assistant h2")');
    await read('fixture.busy=true;fixture.retry={attempt:2,maxAttempts:3,nextRetryMs:1000,code:"ECONNRESET",createdAt:new Date().toISOString()};void 0');
    await until('document.querySelector(".assistant-view .conversation-connection-notice")?.textContent.includes("ECONNRESET")');
    assert.ok(await read('document.querySelector(".assistant-view .conversation-connection-notice").textContent.includes("第 2 次")'));
    assert.equal(await read('document.querySelectorAll(".assistant-message").length'),2,'retry keeps the conversation visible');
    assert.equal(await read('document.querySelectorAll(".assistant-messages .assistant-typing-bubble>span").length'),3,'working appears as a three-dot chat bubble');
    assert.ok(await read('document.querySelector(".assistant-typing-bubble").getAttribute("aria-label").includes("正在回复")'));
    await until('Number(getComputedStyle(document.querySelector(".assistant-view .conversation-connection-notice")).opacity)>.99');
    assert.ok(await read('(()=>{const n=document.querySelector(".assistant-view .conversation-connection-notice"),r=n.getBoundingClientRect();return r.height>30&&r.top>=48&&r.bottom<innerHeight&&document.elementFromPoint(r.left+r.width/2,r.top+r.height/2)?.closest(".conversation-connection-notice")===n;})()'),'retry notice is visible below the header');
    await read('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
    fs.writeFileSync(path.join(directory,'assistant-retry.png'),(await win.webContents.capturePage()).toPNG());
    assert.equal(await read('!!document.querySelector(".assistant-activity-row button")'),false,'waiting only shows the typing bubble');
    await read('fixture.busy=false;fixture.retry=null;fixture.runtimeError="fixture reply failed";void 0');
    await until('!document.querySelector(".assistant-typing-bubble")&&document.querySelector(".runtime-status-action")');
    await click('.runtime-status-action');
    await until('document.querySelector(".assistant-typing-bubble")&&!document.querySelector(".runtime-status-banner")');
    assert.equal(await read('fixture.retries'),1);
    assert.equal(await read('document.querySelectorAll(".assistant-message").length'),2,'retry must not duplicate the user message');
    await read('fixture.busy=false;fixture.retry=null;void 0');
    await until('!document.querySelector(".assistant-view .conversation-connection-notice")');
    await until('!document.querySelector(".assistant-typing-bubble")');
    await read('fixture.reportIssues=[{id:"old-report",messageIds:["u"],taskIds:[],error:"模型返回了空汇报"}];void 0');
    await until('document.querySelector(".assistant-messages [data-report-id=old-report] button")?.textContent==="重试汇报"');
    assert.equal(await read('document.querySelector(".assistant-messages [data-report-id=old-report]").previousElementSibling?.dataset.messageId'), 'u');
    assert.equal(await read('!!document.querySelector(".assistant-view > .runtime-status-banner")'), false);
    await click('.assistant-messages [data-report-id=old-report] button');
    await until('fixture.retriedReport==="old-report"&&!document.querySelector("[data-report-id=old-report]")');
    await read(`fixture.tasks=[{taskId:'failed-report-task',origin:'subagent',parentSessionId:'personal-assistant',parentTurnId:'report-parent',status:'completed',terminal:true,createdAt:new Date().toISOString()}];
      fixture.reportIssues=[{id:'child-report',messageIds:[],taskIds:['failed-report-task'],error:'Child report failed'},
        {id:'unlinked-report',messageIds:[],taskIds:['unknown-task'],error:'Unlinked report failed'}];
      window.dispatchEvent(new Event('fixture-tasks'));void 0`);
    await until('document.querySelectorAll(".assistant-messages [data-report-id]").length === 2');
    assert.equal(await read('document.querySelector(".assistant-messages [data-report-id=child-report]").previousElementSibling.dataset.messageId'), 'p');
    await click('.assistant-messages [data-report-id=child-report] button');
    await until('fixture.retriedReport === "child-report" && !document.querySelector("[data-report-id=child-report]")');
    await click('.assistant-messages [data-report-id=unlinked-report] button');
    await until('fixture.retriedReport === "unlinked-report" && !document.querySelector("[data-report-id]")');
    await read("fixture.tasks=[];window.dispatchEvent(new Event('fixture-tasks'));void 0");
    assert.equal(await read('!!document.querySelector(".assistant-composer-dock .composer-stack.simple")'), true);
    assert.equal(await read('!!document.querySelector(".assistant-composer-dock .permission-center-button")'), false);
    const openPermissions = async () => {
      await click('.assistant-composer-dock .composer-tools .tool-chip');
      await until('document.querySelector(".composer-add-menu")');
      await read('[...document.querySelectorAll(".composer-add-action")].find(row=>row.querySelector("strong")?.textContent===fixture.uiText("zh")("composer.permissions")).click();void 0');
      await until('document.querySelector(".permission-mode-list")');
    };
    await openPermissions();
    assert.equal(await read('!!document.querySelector(".permission-mode-row.mode-all_free.active")'), true);
    assert.equal(await read('document.querySelector(".subagent-routing-switch").classList.contains("mode-parent")'), true);
    await click('.permission-mode-row.mode-ask_for_approval');
    await openPermissions();
    assert.equal(await read('!!document.querySelector(".permission-mode-row.mode-ask_for_approval.active")'), true);
    await click('.subagent-routing-switch button:first-child');
    await until('document.querySelector(".subagent-routing-switch").classList.contains("mode-user")');
    await click('.subagent-routing-switch button:last-child');
    await click('.permission-mode-row.mode-all_free');
    assert.equal(await read('document.querySelector(".assistant-view .topbar").getBoundingClientRect().height'),48,'shared header height');
    assert.deepEqual(await read(`(() => {
      const bar = document.querySelector('.assistant-view .topbar');
      const {left, width} = bar.getBoundingClientRect();
      return {
        showsIdentity: !!bar.querySelector('h1, .assistant-character'),
        rightAligned: [...bar.querySelectorAll('button')].map(button => button.getBoundingClientRect().left > left + width / 2)
      };
    })()`), {showsIdentity: false, rightAligned: [true, true]}, 'Assistant leaves the header identity area empty and keeps both actions at the right');
    assert.ok(await read('Math.abs(document.querySelector(".composer-surface").getBoundingClientRect().width-704)<1'),'shared default input width');
    assert.ok(await read('Math.abs(innerHeight-document.querySelector(".composer-surface").getBoundingClientRect().bottom-20)<1'),'shared bottom inset');
    await click('[data-inspector-toggle]');assert.equal(await read('fixture.inspected'),true);await until('!!document.querySelector(".assistant-view .topbar [data-inspector-toggle][aria-expanded=true]")');
    await read('fixture.inspector(false);void 0');await until('document.querySelector("[data-inspector-toggle]")');
    const summaryWindowSize = win.getSize();
    const summaryPanel = '.assistant-view .conversation-work-summary.soft-panel-visible';
    win.setSize(1417, summaryWindowSize[1]);
    await until('document.querySelector(".assistant-chat").clientWidth >= 1100');
    await until(`!!document.querySelector('${summaryPanel}')`);
    await until(`document.querySelector('.assistant-view .composer-surface').getBoundingClientRect().right <
      document.querySelector('${summaryPanel}').getBoundingClientRect().left`);
    await until(`Math.abs(document.querySelector('.assistant-chat').getBoundingClientRect().right -
      document.querySelector('${summaryPanel}').getBoundingClientRect().right - 16) <= 1`);
    assert.equal(await read(`document.querySelector('${summaryPanel}').textContent.includes('工作摘要')`), false);
    win.setSize(...summaryWindowSize);
    await until('!document.querySelector(".conversation-work-summary")');
    await click('[data-work-summary-toggle]');await until('document.querySelector(".conversation-work-summary.soft-panel-visible")');
    await read('document.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}));void 0');await until('!document.querySelector(".conversation-work-summary")');
    await fill('.assistant-composer-dock textarea','@网页参考');await until('document.querySelector(".composer-command-palette")?.textContent.includes("网页参考")');
    await fill('.assistant-composer-dock textarea','');
    await fill('.assistant-composer-dock textarea','快速输入仍属于助手');await read('fixture.portal(true);void 0');
    await until('document.querySelector(".inspector-quick-input textarea")');
    assert.equal(await read('document.querySelectorAll(".composer-stack").length'),1,'quick input moves the same composer');
    assert.equal(await read('document.querySelector(".inspector-quick-input textarea").value'),'快速输入仍属于助手');
    await until('document.querySelector(".quick-input-status")?.textContent.includes("已回复")');
    await read('fixture.busy=true;void 0');await until('document.querySelector(".quick-input-status")?.textContent.includes("正在处理")');
    await click('.quick-input-status');await until('document.querySelector(".quick-input-transcript .assistant-message")');
    assert.equal(await read('document.querySelectorAll(".quick-input-transcript .assistant-typing-bubble>span").length'),3,'quick transcript shares the live typing bubble');
    assert.equal(await read('!!document.querySelector(".inspector-quick-input textarea")'),true,'Assistant preview opens above its quick composer');
    assert.equal(await read('fixture.busy'),true,'expanding leaves Assistant running');
    await read('fixture.busy=false;fixture.portal(false);void 0');
    await until('document.querySelector(".assistant-composer-dock textarea")');
    assert.equal(await read('document.querySelector(".assistant-composer-dock textarea").value'),'快速输入仍属于助手');
    await fill('.assistant-composer-dock textarea','');

    assert.equal(await read('document.querySelectorAll(".assistant-message-arriving").length'), 0, 'history does not animate on load');
    await read(`fixture.entries.push(
      {id:'call-user',role:'user',content:'通话记忆用户内容',source:'voice',visibility:'internal',createdAt:new Date().toISOString()},
      {id:'call-reply',role:'assistant',content:'通话记忆回答内容',source:'voice',visibility:'internal',createdAt:new Date().toISOString()});void 0`);
    await until('fixture.callHistory().some(item=>item.content.includes("通话记忆回答内容"))');
    assert.equal(await read('document.body.innerText.includes("通话记忆")'), false);
    assert.equal(await read('fixture.callHistory().some(item=>item.content.includes("通话记忆用户内容"))'), true, 'speech remains in authoritative conversation history');
    assert.equal(await read('fixture.callContext().some(item=>item.text.includes("通话记忆"))'), false, 'Realtime owns its speech journal and must not import those transcripts twice');
    assert.equal(await read('document.querySelectorAll(".assistant-message").length'), 2);
    assert.equal(await read('document.querySelectorAll(".assistant-message-arriving").length'), 0, 'private transcripts do not animate the page');
    await fill('.assistant-composer-dock textarea', '继续聊聊'); await click('.assistant-composer-dock .send-button[aria-label="发送"]');
    await until('document.querySelectorAll(".assistant-message-user").length===2'); assert.equal(await read('fixture.sent.length'), 1);
    assert.equal(await read('getComputedStyle(document.querySelector(".assistant-message-row:last-child .assistant-message-user>div")).animationName'), 'assistant-bubble-send');
    await require('./helpers/assistant-character.cjs')({read,until,fill,click,pause,win,directory});
    assert.equal(await read('document.querySelectorAll(".assistant-message").length'), 3);
    const dark = await read('getComputedStyle(document.querySelector(".assistant-view")).color');
    await read('fixture.theme("bright");void 0'); await until(`getComputedStyle(document.querySelector('.assistant-view')).color!==${JSON.stringify(dark)}`);
    assert.ok(await read('document.querySelector(".assistant-composer-dock").getBoundingClientRect().bottom<=innerHeight'));
    win.webContents.invalidate(); await pause(500);
    fs.writeFileSync(path.join(directory, 'assistant-light.png'), (await win.webContents.capturePage()).toPNG());
    await read('fixture.theme("dark");void 0'); win.webContents.invalidate(); await pause(500);
    fs.writeFileSync(path.join(directory, 'assistant-dark.png'), (await win.webContents.capturePage()).toPNG());
    await read('fixture.entries=[];fixture.busy=false;void 0');
    await until('document.querySelectorAll(".assistant-message").length===0');
    await until('document.querySelector(".assistant-welcome svg[data-icon=card]")');
    assert.notEqual(await read('document.querySelector(".assistant-welcome img")?.src'), await read('fixture.legacyAvatar'), 'the welcome screen also ignores saved static avatars');
    await fill('.assistant-composer-dock textarea', '清空后继续'); await click('.assistant-composer-dock .send-button[aria-label="发送"]');
    await until('document.querySelectorAll(".assistant-message-user").length===1');
    await click('.assistant-composer-dock .model-select'); assert.equal(await read('fixture.configure'), true);
    await click('.assistant-composer-dock .composer-tools .tool-chip');
    await read('Array.from(document.querySelectorAll(".composer-popover button")).find(n=>n.textContent.includes("文件和文件夹")).click();void 0');
    await until('document.querySelector(".composer-file-strip")?.textContent.includes("report.txt")');
    await fill('.assistant-composer-dock textarea', '看看这个文件');
    await read('fixture.failSend=true;void 0'); await click('.assistant-composer-dock .send-button[aria-label="发送"]');
    await until('document.querySelector(".assistant-view .runtime-status-banner")?.textContent.includes("fixture send failed")');
    assert.equal(await read('document.querySelector(".assistant-composer-dock textarea").value'), '看看这个文件');
    assert.ok(await read('document.querySelector(".composer-file-strip")?.textContent.includes("report.txt")'), 'failed send retains attachments');
    await read('fixture.failSend=false;void 0'); await click('.assistant-composer-dock .send-button[aria-label="发送"]');
    await until('document.querySelectorAll(".assistant-message-user").length===2');
    assert.ok(await read('fixture.sent.at(-1).text.includes("@C:/fixture/report.txt")'));
    assert.equal(await read('document.querySelector(".assistant-message-row:last-child .assistant-message-user .message-file-attachment strong").textContent'), 'report.txt');
    assert.equal(await read('document.querySelector(".assistant-composer-dock textarea").value'), '');
    await read('fixture.entries.push({id:"spoken-user",role:"user",content:"换成绿色封面",source:"voice",voiceMode:"realtime",visibility:"conversation",createdAt:new Date().toISOString()}, {id:"spoken-reply",role:"assistant",content:"我会用绿色",source:"voice",voiceMode:"realtime",visibility:"conversation",createdAt:new Date().toISOString()});void 0');
    await until('document.querySelectorAll(".assistant-messages [data-message-id=spoken-user]").length===1 && document.querySelectorAll(".assistant-messages [data-message-id=spoken-reply]").length===1');
    assert.equal(await read('document.querySelector(".assistant-messages").textContent.includes("通话记忆")'),false,'previously private transcripts stay private');
    await read('fixture.entries.push({id:"received",role:"assistant",content:"已读文件。",createdAt:new Date().toISOString(),source:"page",visibility:"conversation"});void 0');
    await until('document.querySelector(".assistant-message-assistant.assistant-message-arriving")');
    assert.equal(await read('getComputedStyle(document.querySelector(".assistant-message-assistant>div")).animationName'), 'assistant-bubble-receive');
    win.setSize(640, 720); await pause(150);
    assert.ok(await read('document.documentElement.scrollWidth<=innerWidth'));
    assert.ok(await read('document.querySelector(".assistant-composer-dock").getBoundingClientRect().bottom<=innerHeight'));
    win.webContents.debugger.attach('1.3');
    await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [{ name:'prefers-reduced-motion', value:'reduce' }] });
    await read('document.querySelector(".assistant-message-assistant").classList.add("assistant-message-arriving");void 0');
    assert.equal(await read('getComputedStyle(document.querySelector(".assistant-message-assistant>div")).animationName'), 'none');
    win.webContents.debugger.detach();
    win.setSize(1120,800);await until('innerWidth===1120');await pause(150);
    const menu=async()=>{await read(`document.querySelector('[data-nav-section=assistant]').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:100,clientY:95}));void 0`);await until('document.querySelector(".sidebar-context-menu")');};
    const choose=label=>read(`Array.from(document.querySelectorAll('.sidebar-context-menu button')).find(button=>button.textContent.trim()===${JSON.stringify(label)}).click();void 0`);
    await menu();assert.deepEqual(await read('Array.from(document.querySelectorAll(".sidebar-context-menu button"), button => button.dataset.sidebarMenuItem)'), ['assistant-reset','assistant-rename','assistant-floating','assistant-microphone','assistant-output']);
    await choose('麦克风静音');assert.equal(await read('JSON.parse(localStorage.cardbush_personal_assistant_v1).microphoneMuted'),true);
    await menu();await choose('播报静音');assert.equal(await read('JSON.parse(localStorage.cardbush_personal_assistant_v1).outputMuted'),true);
    await menu();assert.ok(await read('document.querySelector(".sidebar-context-menu").textContent.includes("恢复播报")'));
    await choose('取消麦克风静音');assert.equal(await read('JSON.parse(localStorage.cardbush_personal_assistant_v1).microphoneMuted'),false);
    assert.equal(await read('JSON.parse(localStorage.cardbush_personal_assistant_v1).outputMuted'),true,'mute controls are independent');
    await menu();await choose('重命名');await until('document.querySelector(".assistant-rename-dialog[open]")');
    await fill('.assistant-rename-dialog input','Nova');await click('.assistant-rename-dialog button[type=submit]');
    await until('document.querySelector(".assistant-view").getAttribute("aria-label")==="Nova"');
    assert.ok(await read('!!document.querySelector(\'[data-nav-section=assistant][aria-label*="Nova"]\')'));
    await menu();win.webContents.invalidate();await pause(100);
    fs.writeFileSync(path.join(directory,'assistant-context-menu.png'),(await win.webContents.capturePage()).toPNG());
    await choose('重置上下文');await until('document.querySelector(".confirm-action-dialog[open]")');
    await click('.confirm-action-dialog .secondary-button');assert.equal(await read('fixture.resetCount??0'),0);
    await menu();await choose('重置上下文');await until('document.querySelector(".confirm-action-dialog[open]")');
    await click('.confirm-action-dialog .danger');await until('document.querySelectorAll(".assistant-message").length===0');
    assert.equal(await read('fixture.resetCount'),1);
    assert.equal(await read('fixture.callContext().length'),0);
    assert.equal(await read('JSON.parse(localStorage.cardbush_personal_assistant_v1).name'),'Nova');
    assert.equal(await read('JSON.parse(localStorage.cardbush_personal_assistant_v1).targetAgent'),'');
    assert.equal(await read('JSON.parse(localStorage.cardbush_personal_assistant_v1).outputMuted'),true);

    await read('fixture.entries.push(...Array.from({length:18},(_,i)=>({id:"history-"+i,role:i%2?"assistant":"user",content:"历史测试段落 "+i+"\\n\\n"+"用于检查滚动和输入框避让。".repeat(12),source:i%2?"page":"text",visibility:"conversation",createdAt:new Date().toISOString()})));void 0');
    await until('document.querySelectorAll(".assistant-message").length===18');await pause(400);
    await read('const list=document.querySelector(".assistant-messages");list.dispatchEvent(new WheelEvent("wheel",{deltaY:-500,bubbles:true}));list.scrollTop=0;void 0');
    await until('document.querySelector(".scroll-bottom").getAttribute("aria-hidden")==="false"');
    await read('fixture.entries.push({id:"while-reading",role:"assistant",content:"新到达的资料",source:"page",visibility:"conversation",createdAt:new Date().toISOString()});void 0');
    await until('document.querySelectorAll(".assistant-message").length===19');await pause(100);
    assert.ok(await read('document.querySelector(".assistant-messages").scrollTop<5'),'incoming messages do not pull the reader away');
    // Dictation fills a draft; its explicit send uses the ordinary submission path.
    await fill('.assistant-composer-dock textarea','文字发送定位');await click('.assistant-composer-dock .send-button[aria-label="发送"]');
    await until('fixture.sent.at(-1).text==="文字发送定位"');
    await until('document.querySelector(".scroll-bottom").getAttribute("aria-hidden")==="true"');
    await read('(()=>{const list=document.querySelector(".assistant-messages");list.dispatchEvent(new WheelEvent("wheel",{deltaY:-500,bubbles:true}));list.scrollTop=0;fixture.holdTranscription=true;})()');
    await until('document.querySelector(".scroll-bottom").getAttribute("aria-hidden")==="false"');
    const sentBeforeDictation=await read('fixture.sent.length');
    await click('.assistant-composer-dock .voice-dictation-button');await until('fixture.voiceState().phase==="recording"');
    await pause(400);await click('.assistant-composer-dock .voice-dictation-stop');await until('typeof fixture.releaseTranscription==="function"');
    assert.equal(await read('document.querySelector(".voice-dictation-control").dataset.engaged'), 'true', 'transcription stays attached to the ordinary composer');
    assert.equal(await read('!!document.querySelector(".voice-floating-composer,.voice-mini,.voice-dialog")'),false,'transcription does not switch to an overlay');
    await read('fixture.holdTranscription=false;fixture.releaseTranscription();void 0');
    await until('document.querySelector(".assistant-composer-dock textarea").value==="录音发送也应定位到最新消息"');
    assert.equal(await read('fixture.sent.length'),sentBeforeDictation,'dictation never sends before the user submits');
    await click('.assistant-composer-dock .send-button[aria-label="发送"]');
    await until('fixture.sent.at(-1).text==="录音发送也应定位到最新消息"');
    assert.equal(await read('fixture.sent.at(-1).spoken'),false);
    await until('document.querySelector(".scroll-bottom").getAttribute("aria-hidden")==="true"');
    await until('document.activeElement===document.querySelector(".assistant-composer-dock textarea")');
    assert.ok(await read('document.querySelector(".assistant-message-row:last-child").getBoundingClientRect().bottom<document.querySelector(".composer-surface").getBoundingClientRect().top'),'recorded message clears the input after layout settles');
    await click('.scroll-bottom');await until('document.querySelector(".scroll-bottom").getAttribute("aria-hidden")==="true"');
    assert.ok(await read('document.querySelector(".assistant-message-row:last-child").getBoundingClientRect().bottom<document.querySelector(".composer-surface").getBoundingClientRect().top'),'last bubble clears the input');
    await require('./helpers/assistant-scroll.cjs')({ read, until, fill, click, pause, win, directory });
    for (const width of [1440, 800, 1120]) {
      win.setSize(width,800); await until('innerWidth===' + width); await pause(200);
      const [row, input] = await read('[".assistant-message-row",".composer-surface"].map(selector=>{const {left,width}=document.querySelector(selector).getBoundingClientRect();return {left,width}})');
      assert.ok(Math.abs(input.width-row.width)<2 && Math.abs(input.left-row.left)<2,
        'docked input aligns with the conversation at ' + width + ': ' + JSON.stringify({row,input}));
    }
    await read('fixture.portal(true);void 0');await until('document.querySelector(".inspector-quick-input textarea")');
    await fill('.inspector-quick-input textarea','覆盖模式继续向助手发送');await click('.inspector-quick-input .send-button[aria-label="发送"]');
    await until('fixture.sent.at(-1).text==="覆盖模式继续向助手发送"');
    assert.equal(await read('fixture.sent.at(-1).spoken'),false);
    await read('fixture.portal(false);void 0');await until('document.querySelector(".assistant-composer-dock textarea")');
    assert.equal(await read('document.querySelector(".assistant-composer-dock textarea").value'),'');
    // Assistant dispatches in Runtime. Prove the journal drives the real task feed
    // while its periodic refresh is paused and no renderer dispatch is emitted.
    await read(`fixture.pauseTaskPoll=true;fixture.workingTasks=1;
      fixture.tasks=[{taskId:'task-visible',origin:'subagent',parentSessionId:'personal-assistant',childSessionId:'child-execution',parentTurnId:'voice_turn_fixture',agentName:'桌面整理',requestPrompt:'整理桌面应用清单',status:'running',terminal:false,createdAt:new Date().toISOString(),remote:{agentId:'ssh-1',taskId:'remote-task'}}];
      window.addEventListener('cardbush:open-work-summary-inspector',e=>fixture.taskDetail=e.detail);void 0`);
    const badge = 'document.querySelector("[data-work-summary-toggle] .work-summary-badge")';
    const summaryRow = '.work-summary-subagent-task';
    const transcriptRows = 'document.querySelectorAll(".assistant-messages .assistant-message-row").length';
    await until(`${badge}?.textContent === "1" && ${badge}.hasAttribute("data-spinning")`);
    await read('fixture.busy=true;fixture.activity="working";fixture.toolName="await";void 0');
    await until('document.querySelector(".assistant-messages .assistant-background-progress")?.textContent.includes("子线程已接手")');
    assert.equal(await read('document.querySelector(".assistant-messages .assistant-typing-bubble")'), null);
    await read('fixture.busy=false;fixture.activity=undefined;fixture.toolName=undefined;void 0');
    await until('!document.querySelector(".assistant-messages .assistant-background-progress")');
    assert.equal(await read(`getComputedStyle(${badge}, "::after").animationName`), 'cardbush-spin');
    assert.equal(await read(`${transcriptRows} === document.querySelectorAll(".assistant-messages [data-message-id]").length`), true);
    const rowCount = await read(transcriptRows);
    await click('[data-work-summary-toggle]');
    await until('document.querySelector(".work-summary-subagents .work-summary-count")');
    assert.equal(await read(`document.querySelectorAll("${summaryRow}").length`), 0);
    assert.equal(await read('document.querySelector(".work-summary-thread-states [data-status=running]").textContent'), '运行中');
    await click('.work-summary-subagents .work-summary-count');
    await until(`document.querySelector("${summaryRow} .work-summary-subagent-status")?.textContent === "运行中"`);
    assert.equal(await read(`document.querySelector("${summaryRow} strong").textContent`), '桌面整理');
    await click(summaryRow);
    assert.equal(await read('fixture.taskDetail.kind'), 'subagent-task');
    assert.equal(await read('fixture.taskDetail.task.childSessionId'), 'child-execution');
    assert.equal(await read('fixture.taskDetail.task.requestPrompt'), '整理桌面应用清单');
    assert.equal(await read('fixture.taskDetail.task.remote.agentId'), 'ssh-1', 'execution inspector receives remote routing unchanged');
    await click('.work-summary-subagents .work-summary-count');
    await until('document.querySelector(".work-summary-task-history:popover-open")');
    await read(`fixture.firstSummaryRow = document.querySelector('${summaryRow}'); const first=fixture.tasks[0];fixture.tasks.push({...first,taskId:'task-queued',childTurnId:'child-next-turn',requestPrompt:'用户补充：两台都是 Ubuntu',createdAt:new Date(Date.parse(first.createdAt)+1).toISOString(),raw:{queuedAfterTaskId:first.taskId}});window.dispatchEvent(new Event('fixture-tasks'));void 0`);
    await read(`fixture.tasks[0]={...fixture.tasks[0],status:'completed',terminal:true};window.dispatchEvent(new Event('fixture-tasks'));void 0`);
    await until(`document.querySelector("${summaryRow} .work-summary-subagent-status")?.textContent === fixture.uiText("zh")("queue.parentWaitingTurn")`);
    assert.equal(await read('document.querySelector(".work-summary-thread-states [data-status=queued]").textContent'),
      await read('fixture.uiText("zh")("automationPanel.queued")'));
    assert.equal(await read(`document.querySelectorAll("${summaryRow}").length`), 1, 'queued continuations share the original child conversation');
    assert.equal(await read(`document.querySelector("${summaryRow}") === fixture.firstSummaryRow`), true);
    assert.equal(await read(`document.querySelector("${summaryRow} strong").textContent`), '桌面整理');
    assert.equal(await read(`${badge}.textContent`), '1');
    assert.equal(await read(`${badge}.hasAttribute("data-spinning")`), false);
    await read(`fixture.tasks[1]={...fixture.tasks[1],raw:{...fixture.tasks[1].raw,executionStartedAt:new Date().toISOString()}};window.dispatchEvent(new Event('fixture-tasks'));void 0`);
    await until(`${badge}?.hasAttribute("data-spinning") && document.querySelector("${summaryRow} .work-summary-subagent-status").textContent === "运行中"`);
    await read(`fixture.tasks=fixture.tasks.map(task=>({...task,status:'completed',terminal:true,completedAt:new Date().toISOString()}));fixture.workingTasks=0;void 0`);
    await until(`document.querySelector("${summaryRow} .work-summary-subagent-status")?.textContent === "已完成" && !${badge}`);
    assert.equal(await read(transcriptRows), rowCount, 'dispatch, continuations and completion add no transcript rows');
    assert.equal(await read('document.querySelector("[data-work-summary-toggle]").getAttribute("aria-label")'), '显示或隐藏工作摘要');
    await read(`fixture.tasks.push({taskId:'task-new',childSessionId:'child-new',agentName:'新子任务',origin:'subagent',
      parentSessionId:'personal-assistant',parentTurnId:'next-turn',status:'running',terminal:false,
      createdAt:new Date(Date.parse(fixture.tasks[1].completedAt)+1).toISOString()});window.dispatchEvent(new Event('fixture-tasks'));void 0`);
    await until(`${badge}?.textContent === "1" && ${badge}.hasAttribute("data-spinning")`);
    assert.equal(await read(`document.querySelector("${summaryRow} strong").textContent`), '新子任务');
    assert.deepEqual(await read(`Object.fromEntries([...document.querySelectorAll('.work-summary-thread-states li')]
      .map(item => [item.dataset.status, item.textContent.trim()]))`), { running: '1 项运行中', completed: '1 项已完成' });
    assert.equal(await read('document.querySelector("[data-work-summary-toggle]").getAttribute("aria-label")'), '显示或隐藏工作摘要（1 个子线程运行中或排队）');
    await until('document.querySelector(".work-summary-task-history:popover-open .work-summary-subagent-status.complete")');
    await click('.work-summary-task-history:popover-open .work-summary-subagent-task:has(.work-summary-subagent-status.complete)');
    assert.equal(await read(`${badge}.textContent`), '1', 'opening a finished child leaves the active count intact');
    await read(`fixture.tasks[2]={...fixture.tasks[2],status:'completed',terminal:true,completedAt:new Date().toISOString()};window.dispatchEvent(new Event('fixture-tasks'));void 0`);
    await until(`!${badge}`);
    await click('[data-work-summary-toggle]');
    await until('!document.querySelector(".conversation-work-summary")');
    await read(`document.querySelector('[data-work-summary-toggle]').dispatchEvent(new PointerEvent('pointerover',{bubbles:true,pointerType:'mouse'}));void 0`);
    await until('document.querySelector(".conversation-work-summary.soft-panel-visible .work-summary-subagents .work-summary-count")');
    assert.equal(await read('document.querySelector(".work-summary-subagents .work-summary-section-title span").textContent'), "2",
      'summary counts both completed child conversations');
    assert.equal(await read('document.querySelector(".work-summary-thread-states").textContent'), '已完成',
      'a shared status does not repeat the total');
    assert.equal(await read('document.querySelectorAll(".work-summary-subagent-list .work-summary-subagent-status.complete").length'), 0,
      'the overview shows the count without individual children');
    await read('fixture.pauseTaskPoll=false;void 0');
    await click('[data-work-summary-toggle]');
    await until('document.querySelector("[data-work-summary-toggle]").getAttribute("aria-expanded")==="true"');
    await read('document.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}));void 0');
    await until('!document.querySelector(".conversation-work-summary")');
    await menu();await choose('重置上下文');await until('document.querySelector(".confirm-action-dialog[open]")');
    await click('.confirm-action-dialog .danger');await until('document.querySelectorAll(".assistant-messages .assistant-message-row").length===0');
    await read(`fixture.entries.push({id:'after-task-reset',role:'user',content:'重新开始',source:'text',visibility:'conversation',createdAt:new Date().toISOString()});void 0`);
    await until('document.querySelectorAll(".assistant-message").length===1');
    await click('[data-work-summary-toggle]');
    await until('document.querySelector(".conversation-work-summary.soft-panel-visible")');
    assert.equal(await read('document.querySelectorAll(".work-summary-subagents, .work-summary-team-runs, .work-summary-subagent-task").length'), 0, 'reset does not resurrect earlier tasks or Team runs in the summary');
    await click('[data-work-summary-toggle]');
    await require('./helpers/assistant-reference-bubbles.cjs')({read,until,fill,click,pause,win,directory});
    await require('./helpers/assistant-markdown.cjs')({read,until,win});
    assert.deepEqual(errors, []);
    await read('fixture.busy=true;fixture.runtimeError="";fixture.holdSend=true;fixture.holdReceipt=true;fixture.releaseSend=null;fixture.releaseReceipt=null;void 0');
    await until('document.querySelector(".assistant-typing-bubble")');
    await fill('.assistant-composer-dock textarea','补充信息立即进入当前任务');
    await click('.assistant-composer-dock .send-button');
    await until('typeof fixture.releaseSend==="function"');
    assert.equal(await read('fixture.sendCalls.at(-1).identity.delivery'),'insert','Assistant defaults to immediate guidance');
    assert.equal(await read('fixture.sendCalls.at(-1).permissionMode'),'all_free');
    assert.equal(await read('fixture.sendCalls.at(-1).subagentPermissionRouting'),'parent');
    const guidanceRow = 'document.querySelector(".assistant-messages [data-message-id="+fixture.sendCalls.at(-1).identity.id+"]")';
    await until(`${guidanceRow}?.querySelector('.assistant-message-delivery')`);
    assert.equal(await read(`${guidanceRow}.querySelector('.assistant-message-arriving')`), null, 'immediate guidance skips the send animation');
    assert.equal(await read('document.querySelector(".assistant-composer-dock .runtime-queue-item")'), null, 'immediate guidance goes directly to the transcript');
    await read(`fixture.guidanceRow=${guidanceRow};fixture.holdSend=false;fixture.releaseSend();void 0`);
    await until(`typeof fixture.releaseReceipt==="function" && !${guidanceRow}?.querySelector('.assistant-message-delivery')`);
    assert.equal(await read('fixture.pendingInputs.at(-1).delivery'), 'insert');
    assert.equal(await read('document.querySelector(".assistant-composer-dock .runtime-queue-item")'), null, 'the pending journal receipt does not move guidance above the input');
    assert.equal(await read(`${guidanceRow}===fixture.guidanceRow`), true, 'journal reconciliation keeps the same bubble');
    await read('fixture.holdReceipt=false;fixture.releaseReceipt();fixture.pendingInputs=[];fixture.busy=false;void 0');
    await until('!document.querySelector(".assistant-messages .assistant-typing-bubble")');
    assert.equal(await read(`${guidanceRow}===fixture.guidanceRow`), true, 'consuming the guidance keeps the same bubble');
    await read(`fixture.entries.push({id:'queued-follow-up',role:'user',source:'text',visibility:'conversation',delivery:'queue',content:'等本轮结束再处理',createdAt:new Date().toISOString()});
      fixture.pendingInputs=[{id:'queued-follow-up',text:'等本轮结束再处理',createdAt:fixture.entries.at(-1).createdAt,delivery:'queue'}];void 0`);
    await until('document.querySelector(".assistant-composer-dock [data-queue-item-id=queued-follow-up]")');
    assert.equal(await read('document.querySelector(".assistant-messages [data-message-id=queued-follow-up]")'), null, 'an explicitly queued follow-up stays in the queue');
    console.log('Assistant UI passed: shared header/docking, inspector/summary, browser references, portal draft, responsive input alignment, scroll follow, simple Composer, file picker/send/retry, dictation draft, Markdown, private speech, model settings, history, bubble/reduced-motion animations and responsive themes. Screenshots: ' + directory);
  } finally { win.destroy(); clearTimeout(deadline); }
});
}
