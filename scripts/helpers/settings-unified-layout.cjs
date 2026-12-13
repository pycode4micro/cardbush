const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// Exercise the actual settings pages at both sides of their responsive breakpoints.
module.exports = async ({ goTo, run, until, pause, window: win, root }) => {
  fs.mkdirSync(path.join(root, 'tmp'), { recursive: true });
  await run(`
    const sandboxCommand = cardbushDesktop.productHostCommand;
    const apps = { revision:1, serviceEnabled:true, plugins:['chrome','computer-use','fixture'].map(id => ({
      id, name:id, description:'Capability configuration', source:'bundled', installed:true, enabled:true,
      version:'1.0.0', config:{}, capabilities:[], components:[]
    })) };
    cardbushDesktop.productHostCommand = async command => command.kind === 'apps.get'
      ? {protocol:'cardbush.product_host_ipc.v1',ok:true,value:apps} : command.kind === 'mcp.get'
      ? {protocol:'cardbush.product_host_ipc.v1',ok:true,value:{revision:1,servers:[]}} : sandboxCommand(command);
    cardbushDesktop.readBrowserConfiguration = async () => ({ revision:1, startPage:'https://www.google.com/' });
    cardbushDesktop.sshConnections = { list:async () => [{id:'fixture',name:'Development server',host:'fixture.invalid',username:'developer',port:22,defaultDirectory:'/workspace',authentication:'agent',status:'connected'}] };
    cardbushDesktop.managePluginRuntime = async action => {
      if (action !== 'list') throw Error('Layout must not change managed runtimes');
      return [{kind:'python', active:'3.12.16', versions:['3.12.16','3.12.1']}, {kind:'node', active:'24.22.3', versions:['24.22.3']}];
    };
    settingsProps.projects=[];
    settingsProps.settings.proxy={mode:'none',httpProxy:'',httpsProxy:'',noProxy:''};
    renderSettings();
  `);
  const trackLayout = `(() => {
    const content = document.querySelector('.settings-content');
    const viewport = content.getBoundingClientRect();
    const track = content.querySelector('.settings-track').getBoundingClientRect();
    const entries = [...content.querySelectorAll('.settings-directory button')].map(button => button.getBoundingClientRect());
    return {
      width: track.width, left: track.left, right: track.right,
      gutters: [track.left - viewport.left, viewport.right - track.right],
      overflow: content.scrollWidth > content.clientWidth + 1,
      twoColumns: entries.length > 1 && entries[1].x > entries[0].x &&
        Math.abs(entries[1].y - entries[0].y) <= 1 && Math.abs(entries[1].right - track.right) <= 1,
      singleColumn: entries.length > 1 && entries.every(entry => Math.abs(entry.left - track.left) <= 1) &&
        entries[1].y >= entries[0].bottom,
    };
  })()`;
  const assertCentered = (layout, label) => {
    assert.ok(Math.abs(layout.gutters[0] - layout.gutters[1]) <= 1, `${label}: centered within the settings pane`);
    assert.equal(layout.overflow, false, `${label}: no horizontal page overflow`);
  };
  const showOverview = async () => {
    await run("document.querySelector('[data-settings-overview]')?.click()");
    await until("!!document.querySelector('.settings-directory')");
  };
  const waitForLayout = () => until(`!document.querySelector('.settings-track[data-page-entering]') &&
    document.querySelector('.sidebar').getAnimations().every(animation => animation.playState==='finished')`);
  win.setContentSize(1920, 1030);
  await until('innerWidth===1920');
  for (const [collapsed, theme, language] of [[true, 'bright', 'zh'], [false, 'dark', 'en']]) {
    await run(`settingsTheme=${JSON.stringify(theme)};settingsProps.language=${JSON.stringify(language)};renderSettings()`);
    if (collapsed !== await run('settingsSidebarState.collapsed')) {
      await run("document.querySelector('.window-sidebar-toggle').click()");
      await until(`settingsSidebarState.collapsed===${collapsed}`);
    }
    await showOverview();
    await waitForLayout();
    const overview = await run(trackLayout);
    assertCentered(overview, 'Wide overview');
    assert.ok(overview.twoColumns && overview.width >= 900 && overview.width <= 1000, 'wide overview uses two bounded columns');
    if (collapsed) fs.writeFileSync(path.join(root, 'tmp/settings-maximized-overview.png'), (await win.webContents.capturePage()).toPNG());
    await goTo('models');
    await waitForLayout();
    const models = await run(trackLayout);
    assertCentered(models, 'Wide model settings');
    assert.ok(Math.abs(models.left - overview.left) <= 1 && Math.abs(models.right - overview.right) <= 1,
      'the overview and model settings align to the same edges: ' + JSON.stringify({ overview, models }));
    if (collapsed) fs.writeFileSync(path.join(root, 'tmp/settings-maximized-models.png'), (await win.webContents.capturePage()).toPNG());
  }

  const pages = ['appearance', 'general', 'notifications', 'voice', 'profile', 'summary_for_user', 'browser', 'computer-use', 'models', 'shortcuts', 'usage', 'ssh', 'runtime', 'terminal', 'plugin-runtimes', 'proxy', 'cache', 'diagnostics', 'mcp'];
  const inspect = `(() => {
    const content = document.querySelector('.settings-content');
    const visible = node => node.getBoundingClientRect().width > 0 && node.getBoundingClientRect().height > 0;
    const cards = [...content.querySelectorAll('.settings-category-section')].filter(visible);
    return {
      overflow:content.scrollWidth > content.clientWidth + 1,
      repeatedHeadings: cards.flatMap(card => {
        const label = card.querySelector('[data-settings-section] strong').textContent.trim();
        return [...card.querySelectorAll('.category-settings-body :is(h1,h2,h3)')].filter(visible)
          .map(node => node.textContent.trim()).filter(title => title === label);
      }),
      cards:cards.map(node=>({ radius:getComputedStyle(node).borderRadius, background:getComputedStyle(node).backgroundColor })),
      overflowControls:[...content.querySelectorAll('input,textarea,select,button')].filter(visible).filter(node=>{
        const card=node.closest('.settings-card,.settings-surface,.plugin-installed-section,.plugin-featured-section');
        if(!card) return false;
        const a=node.getBoundingClientRect(), b=card.getBoundingClientRect();
        return a.left < b.left-1 || a.right > b.right+1;
      }).map(node=>node.getAttribute('aria-label') || node.textContent.trim() || node.className),
      overlappingRows:[...content.querySelectorAll('.settings-select-row,.settings-switch,.settings-radio,.keyboard-settings-row')].filter(visible).filter(row=>{
        const [a,b]=[...row.children].filter(visible).map(node=>node.getBoundingClientRect());
        return a && b && Math.min(a.right,b.right)>Math.max(a.left,b.left)+1 && Math.min(a.bottom,b.bottom)>Math.max(a.top,b.top)+1;
      }).map(row=>row.textContent.slice(0,60))
    };
  })()`;
  for (const [width, theme, language] of [[1200, 'dark', 'zh'], [760, 'bright', 'en'], [480, 'dark', 'en']]) {
    win.setContentSize(width, 850);
    await until(`innerWidth===${width}`);
    await run(`settingsTheme=${JSON.stringify(theme)};settingsProps.language=${JSON.stringify(language)};renderSettings()`);
    let reference;
    for (const page of pages) {
      await goTo(page);
      if (width < 900 && await run("!settingsSidebarState.collapsed")) {
        await run("document.querySelector('.window-sidebar-toggle').click()");
        await until("settingsSidebarState.collapsed");
      }
      await pause(100);
      await run("document.querySelector('.settings-content').scrollTop=0");
      const state = await run(inspect);
      assert.deepEqual(state.repeatedHeadings, [], `${page} at ${width}px: the disclosure already supplies the section heading`);
      assert.equal(state.overflow, false, `${page} at ${width}px: no horizontal page overflow`);
      assert.deepEqual(state.overflowControls, [], `${page} at ${width}px: controls stay inside their cards`);
      assert.deepEqual(state.overlappingRows, [], `${page} at ${width}px: labels and controls do not overlap`);
      assert.ok(state.cards.length, `${page}: settings use grouped cards`);
      if (page === 'plugin-runtimes') {
        await until("document.querySelectorAll('.runtime-versions [role=combobox]').length===2");
        const rows = await run(`Array.from(document.querySelectorAll('.runtime-row'), row =>
          Array.from(row.querySelectorAll('button:not([role=option]),input[type=text]')).filter(el=>el.checkVisibility()).map(el=>{
            const r=el.getBoundingClientRect(); return {x:r.x,y:r.y,w:r.width,h:r.height,label:el.getAttribute('aria-label') || el.innerText};
          }))`);
        assert.equal(rows.length,2);
        for (const row of rows) {
          assert.equal(row.length,4);
          assert.ok(row.every(control=>control.label && control.w>=72), 'all controls have room and a label: '+JSON.stringify(row));
          assert.ok(row.every((control,i)=>Math.abs(control.x-rows[0][i].x)<1), 'runtime controls align in both rows');
          if(width===1200) assert.ok(row.every(control=>Math.abs(control.y-row[0].y)<1),'all version controls share a line');
          if(width===480) assert.ok(row[2].y>=row[0].y+row[0].h, 'install wraps under current version');
        }
      }
      if (page === 'appearance') reference = state.cards[0];
      for (const card of state.cards) assert.deepEqual(card, reference, `${page}: card surface matches Appearance`);
      if (['general', 'notifications', 'profile', 'browser', 'models', 'shortcuts', 'ssh', 'mcp', 'usage', 'runtime', 'terminal', 'plugin-runtimes', 'diagnostics'].includes(page)) {
        fs.writeFileSync(path.join(root, `tmp/settings-unified-${page}-${width}.png`), (await win.webContents.capturePage()).toPNG());
      }
      if (page === 'proxy') {
        await run("document.getElementById('proxy-tab-plugins').click()"); await pause(100);
        const proxy = await run(inspect);
        assert.equal(proxy.overflow, false, 'plugin proxies fit the settings column');
        assert.deepEqual(proxy.overflowControls, [], 'plugin proxy controls fit their cards');
        fs.writeFileSync(path.join(root, `tmp/settings-unified-proxy-${width}.png`), (await win.webContents.capturePage()).toPNG());
      }
    }
    await showOverview();
    await waitForLayout();
    const overview = await run(trackLayout);
    assertCentered(overview, `${width}px overview`);
    if (width < 900) assert.ok(overview.singleColumn, 'narrow overview keeps the categories in a single column');
  }
  console.log('Unified settings layout passed: centered overview and models at 1920px with both sidebar states, responsive columns, and 19 pages without overlap or overflow.');
};
