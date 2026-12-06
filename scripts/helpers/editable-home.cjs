const assert = require('node:assert/strict');
const { createServer } = require('node:http');

module.exports = async function verifyBoard({win, js, wait, click, reload, capture}) {
  const requests = [];
  const site = createServer((req, res) => {
    requests.push({url:req.url, cookie:req.headers.cookie, referer:req.headers.referer});
    res.writeHead(200, {'Content-Type':'text/html'});
    res.end('<button onclick="this.textContent=7">6</button><a href="/next">Next</a>');
  });
  await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + site.address().port;
  const done = '[data-home-action=done]', add = '[data-home-action=add]';
  const visible = selector => wait(`document.querySelector(${JSON.stringify(selector)})?.checkVisibility()`);
  const edit = () => require('./open-home-editor.cjs')(js, visible, click);
  const activePage = '.right-inspector-tab-page[data-page-visible=true]';
  const showWidgets = async () => {
    if (await js(`!!document.querySelector('${activePage} .inspector-widgets-page')`)) return;
    const entry=activePage+' [data-inspector-action=widgets]';
    const startTab = await js(`document.querySelector('${activePage} .inspector-start-tools')?.closest('[data-inspector-page-id]').dataset.inspectorPageId`);
    await visible(entry); await click(entry);
    await visible(activePage+' .inspector-widgets-page');
    const original = '[data-inspector-page-id="'+startTab+'"]';
    assert.ok(await js(`!!document.querySelector('${original} .inspector-start-tools') && !document.querySelector('${original} .home-board')`),'opening widgets retains the original start page');
    assert.equal(await js(`!!document.querySelector('${activePage} :is(.inspector-start-tools,.inspector-bookmark-library,.desktop-shelf)')`),false,'the destination contains only widgets');
  };
  const openBoard = async () => {
    await visible('[data-nav-section=tabs]');
    if (!await js("!!document.querySelector('.desktop-shell[data-page=tabs]')")) await click('[data-nav-section=tabs]');
    await visible(activePage);
    await showWidgets();
  };
  const liveOrEditor = ':is(.home-board[data-editing=true], .right-inspector-tab-page[data-page-visible=true] .home-board)';
  const web = liveOrEditor+' .home-block[data-kind=web]', html = liveOrEditor+' .home-block[data-kind=html]:not([data-home-block="html:local-check"])';
  const order = '[...document.querySelectorAll("[data-home-block]")].filter(node=>node.checkVisibility({visibilityProperty:true})).map(node=>node.dataset.homeBlock)';
  async function field(selector, value, tag = 'HTMLInputElement') {
    await js(`(() => {const node=document.querySelector(${JSON.stringify(selector)});
      Object.getOwnPropertyDescriptor(${tag}.prototype,'value').set.call(node,${JSON.stringify(value)});
      node.dispatchEvent(new Event('${tag === 'HTMLSelectElement' ? 'change' : 'input'}',{bubbles:true}))})()`);
  }
  const mouse = (type, x, y) => win.webContents.debugger.sendCommand('Input.dispatchMouseEvent', {
    type, x, y, button:'left', buttons:type === 'mouseReleased' ? 0 : 1, clickCount:1,
  });
  async function resize(edge, dx, dy, cancel = false) {
    const selector = web + ' [data-home-resize=' + edge + ']';
    const {x,y,step} = await js(`(async()=>{const handle=document.querySelector('${selector}');
      handle.scrollIntoView({block:'center',behavior:'instant'}); await new Promise(requestAnimationFrame);
      const r=handle.getBoundingClientRect();
      if (document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)!==handle) throw Error('Resize grip obscured: '+document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)?.outerHTML.slice(0,200));
      const board=handle.closest('.home-board'); return {x:r.x+r.width/2,y:r.y+r.height/2,
        step:(board.clientWidth+parseFloat(getComputedStyle(board).columnGap))/12};})()`);
    await mouse('mousePressed',x,y);
    await mouse('mouseMoved',x+dx*step,y+dy);
    await wait(`!!document.querySelector('${web}').style.getPropertyValue('--resize-height')`);
    if (cancel) {
      win.webContents.sendInputEvent({type:'keyDown',keyCode:'Escape'});
      win.webContents.sendInputEvent({type:'keyUp',keyCode:'Escape'});
    }
    await mouse('mouseReleased',x+dx*step,y+dy);
    await wait(`!document.querySelector('${web}').style.getPropertyValue('--resize-height')`);
  }
  try {
    // The full Home suite finishes at a narrow breakpoint; resizing columns
    // requires the same wide layout as this fixture's standalone entry.
    win.setContentSize(1340,850);
    await wait('innerWidth===1340');
    win.webContents.debugger.attach();
    await win.webContents.session.cookies.set({url:origin, name:'home_fixture', value:'private', sameSite:'lax'});
    await openBoard();
    await visible(activePage+' .inspector-widgets-empty');
    const selectedTab = () => js("document.querySelector('[data-inspector-tab-id] [role=tab][aria-selected=true]').closest('[data-inspector-tab-id]').dataset.inspectorTabId");
    const widgetsId = await selectedTab();
    const startId = await js("document.querySelector('.inspector-start-tools').closest('[data-inspector-page-id]').dataset.inspectorPageId");
    await click('[data-inspector-tab-id="'+startId+'"] .right-inspector-tab-select');
    await showWidgets();
    assert.equal(await selectedTab(),widgetsId,'reopening from the start page selects the existing widgets tab');
    assert.equal(await js(`document.querySelectorAll('[data-inspector-tab-id^="widgets:"]').length`),1);

    assert.equal(await js("!!document.querySelector('.right-inspector-start-actions .home-board')"),false,'the start page has only an entry to the board');
    await edit();
    assert.deepEqual(await js(order), [],'a fresh library shows no retired Home sections');
    await click(add); await click('[data-home-html=local-check]');
    await click('[data-home-add=web]');
    await field('dialog [name=address]', 'file:///fixture');
    await click('dialog[open] [type=submit]');
    await wait('!!document.querySelector("dialog [aria-invalid=true]")');
    await field('dialog [name=address]', origin); await field('dialog [name=title]', 'Board website');
    await click('dialog[open] [type=submit]'); await wait('!!document.querySelector('+JSON.stringify(web)+')');
    await field(web+' select', '8', 'HTMLSelectElement');
    await field(web+' label:nth-of-type(2) select', '480', 'HTMLSelectElement');
    await field(web+' [name=column]', '3', 'HTMLSelectElement');
    await resize('corner',-1,-40,true);
    assert.equal(await js(`document.querySelector('${web} select').value`),'8','Escape cancels the width preview');
    await resize('corner',-2,-36);
    assert.deepEqual(await js(`[...document.querySelectorAll('${web} select')].map(el=>el.value)`),['6','444','3']);
    const before = await js(order);
    await click(web+' [data-home-action=earlier]');
    const key = before.at(-1);
    assert.equal((await js(order)).at(-2), key);
    await click(web+' [data-home-action=later]');
    await js(`(() => { const body=document.querySelector('${web} .home-block-body');body.scrollIntoView({block:'center'});
      const box=body.getBoundingClientRect();const source=document.elementFromPoint(box.x+box.width/2,box.y+box.height/2);
      if (!source?.draggable) throw Error('Card body does not accept drag');
      const target=document.querySelector('[data-home-block="html:local-check"]');
      const dataTransfer=new DataTransfer();
      source.dispatchEvent(new DragEvent('dragstart',{bubbles:true,dataTransfer}));
      target.dispatchEvent(new DragEvent('dragover',{bubbles:true,cancelable:true,dataTransfer}));
      target.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer})); })()`);
    assert.equal((await js(order))[0], key, 'drag and keyboard-accessible buttons reorder the same layout');
    await click(add);
    await click('[data-home-add=html]');
    await field('.component-import input:not([type=file])','Board counter');
    await field('.component-import textarea',`<button onclick="this.textContent=42">41</button><a href="${origin}/widget-link" target="_blank"><span>Schedule</span></a>`, 'HTMLTextAreaElement');
    await click('.component-import [type=submit]');
    await wait('!!document.querySelector("[data-kind=html]") && !document.querySelector("dialog[open]")');
    assert.equal(requests.length, 0, 'layout editing keeps remote pages unloaded');
    await capture('home-layout-edit');
    const saved = await js(order);
    await click(done); await openBoard();
    await js(`document.querySelector('${web}').scrollIntoView()`);
    const standalone = () => require('electron').webContents.getAllWebContents().find(w=>w.getType()==='webview' && w.getURL()===origin+'/');
    const poll = async (condition, label) => {
      for (let i=0;i<120;i++) {if (await condition()) return; await new Promise(resolve=>setTimeout(resolve,50));}
      throw Error(label);
    };
    await poll(()=>standalone()?.executeJavaScript('window.top===self && !!document.querySelector("button")'),'saved website opens directly in the card');
    assert.equal(await js(`!!document.querySelector('${web} iframe')`),false);
    const website=standalone();
    assert.equal(await website.executeJavaScript('document.querySelector("button").click();document.querySelector("button").textContent'),'7');
    assert.deepEqual(await website.executeJavaScript('[typeof cardbushDesktop,typeof require]'),['undefined','undefined']);
    assert.equal(await js(`!!document.querySelector('${web} .component-embed-bar')`),false);
    await website.executeJavaScript('document.querySelector("a").click()');
    await poll(() => website.getURL().endsWith('/next'), 'same-site links work in the website card');
    await poll(()=>website.executeJavaScript('document.readyState==="complete" && !!document.querySelector("button")'),'linked website ready');
    await website.executeJavaScript('document.querySelector("button").click();void 0');
    const loaded=requests.length;
    for (const section of ['assistant','chat']) {
      await click('[data-nav-section='+section+']');
      await wait(`document.querySelector('.desktop-shell')?.dataset.page==='${section}' && document.querySelector('.right-inspector-tab-page:has(.home-board)')?.dataset.pageVisible==='false'`);
      assert.equal(website.isDestroyed(),false,'standalone website remains live behind '+section);
      await openBoard();
      assert.equal(website.getURL(),origin+'/next','return preserves in-page navigation instead of reopening the configured URL');
      assert.equal(await website.executeJavaScript('document.querySelector("button").textContent'),'7','standalone website keeps its document state');
      assert.equal(requests.length,loaded,'switching sections does not request the standalone website again');
    }
    assert.equal(requests[0].referer, undefined);
    assert.ok(requests.every(request => !request.cookie));
    await js(`document.querySelector('${html}').scrollIntoView()`);
    await wait('!!document.querySelector("[data-kind=html] iframe")');
    const custom = async () => {
      for (const frame of win.webContents.mainFrame.framesInSubtree) {
        if (frame.url === 'about:srcdoc' && await frame.executeJavaScript('!!document.querySelector("a[href$=widget-link]")')) return frame;
      }
    };
    await poll(custom, 'custom HTML visible');
    const widget = await custom();
    assert.equal(await widget.executeJavaScript('document.querySelector("button").click();document.querySelector("button").textContent'),'42');
    await widget.executeJavaScript('document.querySelector("a").click()');
    assert.ok(!requests.some(req=>req.url === '/widget-link'),'widget scripts cannot open tabs on their own');
    win.focus();
    await js(`document.querySelector('${html} iframe').scrollIntoView({block:'center',behavior:'instant'})`);
    let point;
    await poll(async () => {
      const link = await widget.executeJavaScript('(()=>{const r=document.querySelector("a").getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()');
      point = await js(`(()=>{const r=document.querySelector('${html} iframe').getBoundingClientRect();return {x:r.x+${link.x},y:r.y+${link.y}}})()`);
      await win.webContents.debugger.sendCommand('Input.dispatchMouseEvent',{type:'mouseMoved',...point});
      return widget.executeJavaScript('document.querySelector("a").matches(":hover")');
    },'pointer reaches the widget link after the panel and scroller settle');
    await mouse('mousePressed',point.x,point.y); await mouse('mouseReleased',point.x,point.y);
    await wait("document.querySelector('#right-inspector')?.checkVisibility()");
    await poll(()=>requests.some(req=>req.url === '/widget-link'),'user link opens the target URL in the built-in browser');
    assert.equal(widget.url,'about:srcdoc','the component remains on Home');
    await reload(); await openBoard(); await visible(web);
    assert.deepEqual(await js(order),saved,'all placements and hidden sections survive a restart');
    assert.deepEqual(await js(`(()=>{const s=document.querySelector('${web}').style;return [s.getPropertyValue('--block-span'),s.getPropertyValue('--block-height'),s.getPropertyValue('--block-column')]})()`),['6','444px','3']);
    win.setMinimumSize(420,400); win.setSize(520,640);
    await wait('innerWidth < 550');
    await wait(`Math.abs(document.querySelector('${web}').getBoundingClientRect().width - document.querySelector('.home-board').getBoundingClientRect().width) < 2`);
    await edit();
    await resize('corner',1,-20);
    assert.deepEqual(await js(`[...document.querySelectorAll('${web} select')].map(el=>el.value)`),['6','424','3'],'single-column height changes preserve wide screen span');
    await click(web+' [data-home-action=remove]');
    assert.ok(!(await js(order)).includes(key));
    await click(done); await openBoard();
    await visible(activePage+' .home-board[data-editing=false]');
    assert.equal(await js("!!document.querySelector('.right-inspector-start-actions [data-home-action]')"),false);
    win.setContentSize(1180,760);
    await click('[data-nav-section=assistant]');
    await visible('.window-conversation-actions [data-inspector-toggle]');
    await click('.window-conversation-actions [data-inspector-toggle]');
    await showWidgets();
    const sideId=await js(`document.querySelector('${activePage} .inspector-widgets-page').closest('[data-inspector-page-id]').dataset.inspectorPageId`);
    assert.notEqual(sideId,'widgets:personal-tabs','the Assistant side panel owns a separate tab');
    await visible(activePage+' [data-kind=html]');
    assert.deepEqual(await js(order),saved.filter(id=>id!==key),'both workspaces show the same placements');
    console.log('New tab widgets passed: component-only placement, drag/button ordering, sizes, retained website URL/state across Assistant/chat, HTML interaction, sandbox and reload.');
  } finally {
    win.webContents.debugger.detach();
    site.closeAllConnections();
    await new Promise(resolve => site.close(resolve));
  }
};
