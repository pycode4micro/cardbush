// @desktop-test {"layer":"application","feature":[""]}
// Exercise the shipped renderer, worker, navigation and native chrome against an isolated desktop profile.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const electron = require('electron');
const project = path.resolve(__dirname, '..');
if (typeof electron === 'string') {
  const directory = path.join(project, 'tmp'); fs.mkdirSync(directory, {recursive:true});
  const root = fs.mkdtempSync(path.join(directory, 'desktop-home-'));
  const env = {...process.env, APPDATA:root, LOCALAPPDATA:root, USERPROFILE:root, HOME:root,
    CARDBUSH_DEVELOPMENT_RUNTIME:'1', CARDBUSH_ELECTRON_DEV_SERVER_URL:''};
  delete env.ELECTRON_RUN_AS_NODE; delete env.NODE_OPTIONS;
  const run = require('node:child_process').spawnSync(electron,[__filename,root,...process.argv.slice(2)],{cwd:project,env,windowsHide:true,stdio:'inherit',timeout:120000});
  if (run.error) throw run.error;
  assert.equal(run.status,0); console.log(root);
} else verify().catch(error => { console.error(error); electron.app.exit(1); });
async function verify() {
  const {app,BrowserWindow} = electron, root = process.argv[2];
  app.setPath('appData',root); app.setPath('userData',root); app.setAppPath(project);
  const friends = path.join(root,'runtime-state','friends'); fs.mkdirSync(friends,{recursive:true});
  const at = new Date().toISOString();
  const event = {id:'release',logicalKey:'release',origin:'agent',title:'版本发布周报',intent:'整理本周的发布进展',status:'completed',
    archived:false,revision:1,createdAt:at,updatedAt:at,inputs:[],result:{text:'发布准备完成。',turnId:'report',createdAt:at},
    presentation:{summary:'本周完成了桌面端回归验证。',cover:'tide',pages:[{id:'checks',title:'验证结果',layout:'facts',items:[{label:'桌面',text:'已通过'}]},{id:'renderer',parentId:'checks',componentId:'local-check',title:'渲染进程',layout:'article',items:[{label:'回归',text:'完成'}]}]}};
  const watch = {...event, id:'watch', logicalKey:'watch', title:'待回查的事件', status:'watching', updatedAt:'2024-02-01T00:00:00Z',result:undefined};
  const missed = {...event, id:'missed',logicalKey:'missed',title:'过期提醒',status:'expired',updatedAt:'2024-03-11T12:00:00Z',
    result:{text:'上次成功的内容',turnId:'old',createdAt:'2024-03-10T12:00:00Z'},
    receipts:[{turnId:'expired',scheduledAt:'2024-03-11T11:00:00Z',triggeredAt:'2024-03-11T12:00:00Z',expiredAt:'2024-03-11T12:00:00Z'}]};
  const olderEvents = Array.from({length: 30}, (_, index) => ({...event, id: 'older-' + index, logicalKey: 'older-' + index,
    title: '历史事件 ' + index, updatedAt: '2020-01-01T00:00:00Z'}));
  fs.writeFileSync(path.join(friends,'events.json'),JSON.stringify({version:1,events:[event,watch,missed,...olderEvents,{...event,id:'archived',archived:true,title:'Archived fixture'}],
    signals:[],detections:[{id:'watch-timer',eventId:'watch',at:'2099-02-01T00:00:00Z'}]}));
  const scheduler = path.join(root, 'runtime-state', 'scheduler');
  fs.mkdirSync(scheduler, {recursive:true});
  const previous = '2024-03-10T12:00:00Z';
  fs.writeFileSync(path.join(scheduler, 'automations.json'), JSON.stringify({version:1,
    contexts:{original:{title:'原项目',model:'fixture',prefixMessages:[],tools:[],permissionMode:'ask_for_approval',metadata:{},requestCapabilities:{interactiveRequests:true,vision:false}}},
    jobs:[{id:'legacy',name:'已保存的项目检查',prompt:'检查项目',sessionId:'original',trigger:{kind:'once',at:previous},timeZone:'UTC',revision:2,state:'completed',createdAt:previous,lastEventIds:[],
      runs:[{id:'legacy-run',turnId:'legacy-turn',queuedAt:previous,finishedAt:previous,status:'completed',reason:'schedule',summary:'原执行摘要',result:'原始执行结果'},
        {id:'new-run',turnId:'new-turn',queuedAt:at,finishedAt:at,status:'completed',reason:'schedule',summary:'本次摘要',result:'**最新执行全文**'}]},
      {id:'daily',name:'每日运营日报',prompt:'不应显示的任务指令',sessionId:'original',trigger:{kind:'interval',at:previous,seconds:86400},
        timeZone:'Asia/Shanghai',revision:2,state:'paused',createdAt:previous,lastEventIds:[],
        runs:[{id:'daily-run',turnId:'daily-turn',queuedAt:previous,finishedAt:previous,status:'failed',reason:'schedule',
          summary:'context_compaction_failed',error:'context_compaction_failed'}]}]}));
  require(path.join(project,'dist-electron','bootstrap.js'));
  const sleep = ms => new Promise(resolve => setTimeout(resolve,ms));
  async function until(fn,label) { const end=Date.now()+20000; while(Date.now()<end){ const value=await fn(); if(value)return value; await sleep(100); } throw Error('Timed out: '+label); }
  const win = await until(() => BrowserWindow.getAllWindows()[0],'main window');
  const js = code => win.webContents.executeJavaScript(code).catch(error => { throw new Error(`Renderer failed: ${code}`, {cause:error}); });
  const wait = code => until(() => js(code),code);
  const click = selector => js('document.querySelector('+JSON.stringify(selector)+').click()');
  const active = name => wait('!!document.querySelector('+JSON.stringify('[data-desktop-page="'+name+'"]:not([data-page-visible="false"])')+')');
  const eventButton = (selector, title) => `Array.from(document.querySelectorAll(${JSON.stringify(selector)})).find(node => node.textContent.includes(${JSON.stringify(title)}))`;
  const openEventMenu = async (button, keyboard = false) => {
    const trigger = keyboard ? "new KeyboardEvent('keydown',{bubbles:true,cancelable:true,shiftKey:true,key:'F10'})"
      : "new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:160,clientY:200})";
    await js(`${button}.dispatchEvent(${trigger});void 0`);
    await wait("!!document.querySelector('[data-sidebar-menu-item=delete]')");
  };
  const capture = async name => {await sleep(260);fs.writeFileSync(path.join(root,name+'.png'), (await win.webContents.capturePage()).toPNG());};
  win.setSize(1340,850); win.show();
  const assistant = () => wait("document.querySelector('.desktop-shell[data-page=assistant] .assistant-view')?.checkVisibility()");
  const openEvents = async () => {
    await js("window.dispatchEvent(new KeyboardEvent('keydown',{key:'t',code:'KeyT',ctrlKey:true,altKey:true,bubbles:true,cancelable:true}))");
    await active('events');
  };
  await assistant();
  assert.equal(await js("!!document.querySelector('[data-nav-section=home]')"),false);
  await js(`localStorage.setItem('cardbush_language_mode','zh');localStorage.setItem('cardbush_theme_mode','light');
    localStorage.setItem('cardbush_projects',JSON.stringify([{id:'test-project',title:'CardBush Desktop',rootPath:${JSON.stringify(root)}}]))`);
  await js("window.cardbushDesktop.homeComponentLibrary('read').then(state=>window.cardbushDesktop.homeComponentLibrary('save',state.revision,[{id:'local-check',width:4,height:200,order:1,title:'回归结果',html:'<output></output>',allowActions:true}]))");
  const reload = () => new Promise(resolve => {win.webContents.once('did-finish-load',resolve);win.webContents.reload();});
  await reload(); await assistant();
  const checkBoard = () => require('./helpers/editable-home.cjs')({win,js,wait,click,reload,capture});
  if (process.argv.includes('--board-only')) { await checkBoard(); app.quit(); return; }
  assert.equal(await js("!!document.querySelector('[data-history-action=forward]')"),false);
  const rail = await js("(()=>{const r=document.querySelector('.desktop-shell>.sidebar').getBoundingClientRect();return [r.top,innerHeight-r.bottom]})()");
  assert.ok(rail.every(n => Math.abs(n)<=1),'full-height sidebar: '+rail);
  assert.equal(await js("!!document.querySelector('.main-stage .feature-panel, .desktop-explore')"), false, 'unvisited pages stay unmounted');
  assert.equal(await js("document.querySelector('.sidebar-nav').firstElementChild?.dataset.navSection"), 'assistant');
  assert.equal(await js("!!document.querySelector('[data-nav-section=explore]')"), false);
  const visitAssistant = async () => {
    await click('[data-nav-section=assistant]');
    await wait("document.querySelector('[data-conversation-titlebar=assistant] .window-conversation-name')?.checkVisibility()");
  };
  win.setMinimumSize(550,380); win.setSize(1000,500);
  await wait('innerHeight < 600');
  const drawer = '.desktop-shell[data-sidebar-layout=drawer]';
  const clickDrawerNavigation = async section => {
    if (await js(`!!document.querySelector('${drawer}.sidebar-is-collapsed')`)) {
      await click('.window-sidebar-toggle');
      await wait(`!!document.querySelector('${drawer}:not(.sidebar-is-collapsed)')`);
    }
    await click(`[data-nav-section=${section}]`);
  };
  await wait(`!!document.querySelector('${drawer}.sidebar-is-collapsed')`);
  await clickDrawerNavigation('projects'); await active('projects');
  await clickDrawerNavigation('events'); await active('events');
  await wait(`!!document.querySelector('${drawer}.sidebar-is-collapsed [data-nav-section=events][aria-current=page]')`);
  const dailyRow = eventButton('.desktop-row', '每日运营日报');
  await wait(`${dailyRow}?.innerText.includes('上下文压缩失败')`);
  assert.ok(await js(`${dailyRow}.innerText.includes('已暂停') && !!${dailyRow}.querySelector('[data-outcome=failed] time')`));
  assert.ok(await js(`${eventButton('.desktop-row',watch.title)}.innerText.includes('暂无执行记录')`));
  assert.equal(await js(`${eventButton('.desktop-row',missed.title)}.innerText.includes('上次成功的内容')`),false);
  await js(dailyRow+'.click()'); await active('event');
  await wait("document.querySelector('.event-outcome[data-outcome=failed] code')?.textContent === 'context_compaction_failed'");
  assert.ok(await js("document.querySelector('.event-outcome').innerText.includes('上下文压缩失败')"));
  assert.equal(await js("document.querySelector('.desktop-library').innerText.includes('不应显示的任务指令')"),false);
  await click('.desktop-event-edit');
  await wait("document.querySelector('.assistant-events-dialog .event-overview h3')?.textContent==='每日运营日报'");
  await click('.assistant-events-dialog .settings-dialog-header button');
  await clickDrawerNavigation('events'); await active('events');
  await js(eventButton('.desktop-row',missed.title)+'.click()'); await active('event');
  await wait("document.querySelector('.event-outcome[data-outcome=expired]')?.innerText.includes('已过期')");
  assert.equal(await js("document.querySelector('.event-outcome').textContent.includes('上次成功的内容')"),false);
  await click('.friends-event-details .event-history summary');
  await wait("document.querySelector('.event-history[open]')?.innerText.includes('上次成功的内容')");
  await clickDrawerNavigation('chat');
  await wait("!!document.querySelector('.desktop-shell[data-page=chat] .chat-panel')");
  await clickDrawerNavigation('assistant');
  await assistant();
  const scroller = "document.querySelector('.desktop-library:not([data-page-visible=\"false\"])')";
  const scrollTo = async value => {
    const position = await js(`(()=>{const el=${scroller};el.scrollTop=${value};return el.scrollTop})()`);
    assert.ok(position > 0, 'the fixture must really scroll');
    return position;
  };
  const atScroll = position => wait(`Math.abs(${scroller}.scrollTop-${position}) < 1`);
  await openEvents();
  await wait("document.querySelector('.desktop-list')?.innerText.includes('版本发布周报')");
  assert.ok(await js(`${eventButton('.desktop-row',event.title)}.innerText.includes('发布准备完成。')`));
  assert.equal(await js("document.querySelector('.desktop-library').innerText.includes('Archived fixture')"),false);
  const listOffset = await scrollTo(420);
  await visitAssistant();
  await click('[data-history-action=back]'); await active('events'); await atScroll(listOffset);
  win.setSize(1340,850);
  await js(`${scroller}.scrollTop=0`);
  await capture('events');
  await js(dailyRow+'.click()'); await active('event');
  await wait("document.querySelector('.event-outcome .event-run-error code')?.textContent==='context_compaction_failed'");
  await capture('failed-run');
  await click('[data-nav-section=events]'); await active('events');
  await js(eventButton('.desktop-list .desktop-row',event.title)+'.click()'); await active('event');
  await click('.desktop-list .desktop-row'); await wait("document.querySelector('.desktop-authored[data-layout=facts]')?.innerText.includes('已通过')");
  await click('.desktop-list .desktop-row'); await wait("document.querySelector('.desktop-authored[data-layout=article]')?.innerText.includes('回归')");
  const widget = await until(async () => {
    const frame = win.webContents.mainFrame.frames.find(frame => frame.url === 'about:srcdoc');
    return frame && await frame.executeJavaScript('Boolean(window.cardbush?.ready)').catch(() => false) ? frame : undefined;
  }, 'event component bridge ready');
  const context = await widget.executeJavaScript('window.cardbush.ready.then(() => window.cardbush.read())');
  assert.deepEqual(Object.keys(context), ['eventPage']);
  assert.equal(context.eventPage.items[0].text, '完成');
  assert.equal(await widget.executeJavaScript("window.cardbush.state.write('fixture').catch(error=>error.message)"), 'CAPABILITY_DENIED');
  assert.equal(await widget.executeJavaScript("window.cardbush.invoke('conversation.send',{text:'fixture'}).catch(error=>error.message)"), 'CAPABILITY_DENIED');
  await click('[data-history-action=back]'); await wait("!!document.querySelector('.desktop-authored[data-layout=facts]')");
  await click('[data-history-action=back]'); await wait("!!document.querySelector('.desktop-detail-heading')");
  await capture('event'); await click('[data-history-action=back]'); await active('events');
  const report = '版本发布周报', savedCheck = '已保存的项目检查';
  await openEventMenu(eventButton('.desktop-row', report));
  await click('[data-sidebar-menu-item=delete]');
  await wait("document.querySelector('.confirm-action-dialog[open]')?.textContent.includes('版本发布周报')");
  await click('.confirm-action-dialog .secondary-button');
  await wait("!document.querySelector('.confirm-action-dialog')");
  await openEventMenu(eventButton('.desktop-row', report));
  await click('[data-sidebar-menu-item=details]');
  await active('event');
  await click('[data-history-action=back]'); await active('events');
  await active('events');
  assert.equal(await js("!!document.querySelector('.desktop-list .calendar-surface')"), false);
  await click('.desktop-list > details > summary');
  await wait("!!document.querySelector('.desktop-list .calendar-surface')");
  await click('.desktop-list .calendar-month-heading button:nth-child(3)');
  const calendarDate = await js("document.querySelector('.desktop-list .calendar-day-button[data-selected=true]').dataset.date");
  await js("Array.from(document.querySelectorAll('.desktop-row')).find(b=>b.textContent.includes('已保存的项目检查')).click()");
  await wait("document.querySelector('.friends-event-details .event-outcome strong')?.textContent==='最新执行全文'");
  assert.equal(await js("document.querySelector('.event-outcome').innerText.includes('原始执行结果')"),false);
  await click('.friends-event-details .event-history summary');
  await wait("document.querySelector('.event-history')?.innerText.includes('原执行摘要')");
  await click('.friends-event-details .event-result-disclosure > summary');
  await wait("document.querySelector('.event-result-disclosure[open]')?.innerText.includes('原始执行结果')");
  await visitAssistant();
  await click('[data-history-action=back]'); await active('event');
  await wait("document.querySelector('.event-history[open] .event-result-disclosure[open]')?.innerText.includes('原始执行结果')");
  assert.equal(await js("document.querySelector('.desktop-library').innerText.includes('检查项目')"), false, 'history does not expose the scheduler prompt');
  assert.equal(await js("document.querySelector('#right-inspector')?.checkVisibility() ?? false"), false, 'reading history stays on the event page');
  await click('[data-history-action=back]'); await active('events');
  await wait(`document.querySelector('.desktop-list details[open] .calendar-day-button[data-selected=true]')?.dataset.date === ${JSON.stringify(calendarDate)}`);
  const savedRow = eventButton('.desktop-list .desktop-row', savedCheck);
  const watchRow = eventButton('.desktop-list .desktop-row', watch.title);
  await openEventMenu(watchRow);
  await click('[data-sidebar-menu-item=pause]');
  await wait(`${watchRow}?.textContent.includes('已暂停')`);
  await openEventMenu(watchRow);
  await click('[data-sidebar-menu-item=resume]');
  await wait(`${watchRow}?.textContent.includes('等待触发')`);
  await openEventMenu(watchRow);
  await click('[data-sidebar-menu-item=archive]');
  await wait(`!${watchRow}`);
  await openEventMenu(savedRow, true);
  assert.equal(await js("!!document.querySelector('[data-sidebar-menu-item=pause]')"), false, 'completed events cannot be paused');
  await click('[data-sidebar-menu-item=delete]');
  await wait("document.querySelector('.confirm-action-dialog[open]')?.textContent.includes('已保存的项目检查')");
  await click('.confirm-action-dialog .danger');
  await wait(`!${savedRow}`);
  await openEventMenu(eventButton('.desktop-row', report));
  await click('[data-sidebar-menu-item=delete]');
  await wait("!!document.querySelector('.confirm-action-dialog[open]')");
  await click('.confirm-action-dialog .danger');
  await wait(`!${eventButton('.desktop-row', report)}`);
  await reload(); await assistant(); await openEvents();
  await wait("document.querySelector('.desktop-list')?.innerText.includes('历史事件')");
  assert.equal(await js(`!!${eventButton('.desktop-row', report)} || !!${eventButton('.desktop-row', savedCheck)}`), false);
  console.log('Home events passed: context menu on event rows, keyboard menu, named delete confirmation, cancellation, and persistent deletion of Assistant and conversation events.');
  const more = '.sidebar-more-apps', flyout = '.sidebar-app-flyout:popover-open';
  const openApps = async () => { await click(more); await wait(`!!document.querySelector('${flyout}')`); };
  const closeApps = async () => {
    await js("document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));void 0");
    await wait(`!document.querySelector('${flyout}')`);
  };
  const hover = async selector => {
    const point = await js(`(()=>{const r=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)};})()`);
    await win.webContents.debugger.sendCommand('Input.dispatchMouseEvent',{type:'mouseMoved', ...point});
  };
  const visibleHoverAnchor = selector => wait(`(() => {
    const el=document.querySelector(${JSON.stringify(selector)}), r=el.getBoundingClientRect();
    return el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)) &&
      !document.querySelector('.desktop-shell > .sidebar').getAnimations().some(animation=>animation.playState==='running');
  })()`);
  const checkSidebarTips = async () => {
    // Deliver a separate initial position so Chromium observes real pointer movement.
    win.focus(); win.webContents.focus();
    await win.webContents.debugger.sendCommand('Input.dispatchMouseEvent',{type:'mouseMoved', x:400, y:250});
    await sleep(100);
    for (const selector of ['.window-sidebar-toggle', '[data-nav-section=tabs]', '.desktop-search', '.sidebar .profile-trigger']) {
      await visibleHoverAnchor(selector);
      await hover(selector);
      await wait(`(() => {
        const button = document.querySelector(${JSON.stringify(selector)});
        const tip = document.querySelector('.global-tooltip:popover-open');
        if (!tip || button.getAttribute('aria-describedby') !== tip.id) return false;
        const bounds = tip.getBoundingClientRect(), anchor = button.getBoundingClientRect();
        const edge = document.querySelector('.desktop-shell > .sidebar').getBoundingClientRect().right;
        const top = Math.max(8, Math.min(innerHeight - bounds.height - 8, anchor.top + (anchor.height - bounds.height) / 2));
        return Math.abs(bounds.left - edge - 8) <= 1 && Math.abs(bounds.top - top) <= 1;
      })()`).catch(async error => {
        const diagnostic = await js(`(() => {
          const b=document.querySelector(${JSON.stringify(selector)}), r=b.getBoundingClientRect();
          const tip=document.querySelector('.global-tooltip');
          return {anchor:b.outerHTML.slice(0,500),hit:document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)?.outerHTML.slice(0,300),
            sidebar:document.querySelector('.desktop-shell').className,focus:document.hasFocus(),tooltip:tip?.outerHTML};
        })()`);
        throw new Error(JSON.stringify(diagnostic),{cause:error});
      });
    }
  };
  win.webContents.debugger.attach('1.3');
  await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', {enabled:true});
  await checkSidebarTips();
  await hover(more); await sleep(350);
  assert.equal(await js(`!!document.querySelector('${flyout}')`), false, 'hovering does not open More apps');
  await openApps();
  assert.equal(await js("!!document.querySelector('[data-sidebar-app=\"builtin:automations\"]')"),false);
  assert.equal(await js("!!document.querySelector('[data-sidebar-app=\"builtin:settings\"]')"), false);
  await hover('[data-sidebar-app="builtin:components"]'); await sleep(350);
  assert.ok(await js(`!!document.querySelector('${flyout}')`),'the list stays open while moving the pointer to it');
  await hover('[data-nav-section=projects]'); await sleep(220);
  assert.ok(await js(`!!document.querySelector('${flyout}')`),'moving the pointer away leaves More apps open');
  await click('[data-sidebar-app="builtin:components"]');
  await wait("!document.querySelector('.desktop-explore,.sidebar-app-flyout:popover-open') && !!document.querySelector('.components-app')");
  await wait("!!document.querySelector('.feature-panel .html-component-frame')");
  await js("window.previousComponentsPage = document.querySelector('.feature-panel .components-app'); void 0");
  await visitAssistant();
  await wait("!previousComponentsPage.checkVisibility() && !previousComponentsPage.querySelector('iframe')");
  await click('[data-history-action=back]');
  await wait("previousComponentsPage.checkVisibility() && !!previousComponentsPage.querySelector('iframe')");
  await openApps();
  assert.equal(await js("!!document.querySelector('.sidebar-app-list > .sidebar-app-search input')"), true);
  await js(`(()=>{const n=document.querySelector('.sidebar-app-search input');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(n,'xyz-no-match');n.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  await wait("!!document.querySelector('.sidebar-app-empty') && !document.querySelector('[data-sidebar-app]')");
  await closeApps(); await openApps();
  await wait("document.querySelector('.sidebar-app-search input')?.value==='xyz-no-match'");
  await closeApps();
  await click('[data-nav-section=projects]');
  await active('projects');
  await wait("!!document.querySelector('.workspace-project-list .project-row')");
  await js("document.querySelector('.workspace-project-list .project-row').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:120,clientY:160}));void 0");
  await js("Array.from(document.querySelectorAll('button')).find(b=>b.textContent.trim()==='项目详情' && b.checkVisibility()).click()");
  await active('project');
  await visitAssistant();
  await click('[data-nav-section=tabs]');
  await wait("document.querySelector('.inspector-start-tools')?.checkVisibility()");
  await click('[data-history-action=back]');
  await wait("!!document.querySelector('.desktop-shell[data-page=assistant]')");
  await click('[data-history-action=back]'); await active('project');
  await visitAssistant();
  await js("localStorage.setItem('cardbush_theme_mode','dark');localStorage.setItem('cardbush_language_mode','en')");
  await reload(); await assistant(); await click('[data-nav-section=projects]');
  await wait("document.querySelector('.theme-dark .desktop-library h1')?.textContent==='Projects'");
  win.setMinimumSize(420,500);win.setSize(650,720);
  await wait("innerWidth < 760"); await capture('home-narrow-dark');
  await checkSidebarTips();
  assert.ok(await js("document.querySelector('.desktop-library').scrollWidth<=document.querySelector('.desktop-library').clientWidth+1"));
  await clickDrawerNavigation('events'); await active('events');
  await wait("document.querySelector('.theme-dark .desktop-library h1')?.textContent==='Events'");
  await wait(`${dailyRow}?.innerText.includes('Context compaction failed')`);
  assert.ok(await js(`${dailyRow}.querySelector('.event-schedule-status').textContent==='Paused'`));
  assert.ok(await js(`${scroller}.scrollWidth<=${scroller}.clientWidth+1`));
  await capture('events-narrow-dark');
  await clickDrawerNavigation('projects'); await active('projects');
  await js("document.querySelector('.sidebar-more-apps').focus();void 0");
  const press = keyCode => {
    win.webContents.sendInputEvent({type:'keyDown',keyCode});
    if (keyCode === 'Enter') win.webContents.sendInputEvent({type:'char',keyCode:'\r'});
    win.webContents.sendInputEvent({type:'keyUp',keyCode});
  };
  press('Enter'); await wait("document.activeElement?.dataset.sidebarApp==='builtin:plugins'");
  press('Down'); await wait("document.activeElement?.dataset.sidebarApp==='builtin:components'");
  assert.ok(await js(`(() => {const r=document.querySelector('${flyout}').getBoundingClientRect();return r.left>=0 && r.right<=innerWidth && r.top>=0 && r.bottom<=innerHeight;})()`));
  await capture('sidebar-apps');
  press('Escape'); await wait("!document.querySelector('.sidebar-app-flyout:popover-open') && document.activeElement.matches('.sidebar-more-apps')");
  win.webContents.debugger.detach();
  console.log('Desktop Home passed: component cards, event detail and history, More apps search, Assistant navigation, project drill-down and narrow layout.');
  await checkBoard();
  app.quit();
}
