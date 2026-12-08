// @desktop-test {"layer":"application","release":[""]}
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { launchElectronFixture } = require('./helpers/electron-test-lifecycle.cjs');

async function runDesktop() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cardbush-asset-ui-'));
  try {
    const env = { ...process.env, CARDBUSH_ASSET_TEST_ROOT: root };
    for (const key of ['ELECTRON_RUN_AS_NODE','NODE_OPTIONS','CARDBUSH_ELECTRON_DEV_SERVER_URL','CARDBUSH_DEVELOPMENT_RUNTIME']) delete env[key];
    for (const key of ['APPDATA','LOCALAPPDATA','HOME','USERPROFILE','CODEX_HOME','TEMP','TMP']) {
      env[key] = path.join(root,'environment',key);
      fs.mkdirSync(env[key],{recursive:true});
    }
    process.exitCode = await launchElectronFixture(require('electron'),[__filename],env);
  } finally {
    assert.equal(path.dirname(root),os.tmpdir());
    fs.rmSync(root,{recursive:true,force:true,maxRetries:5});
  }
}

function exerciseApp() {
  const { app, dialog, shell, BrowserWindow } = require('electron');
  const root = process.env.CARDBUSH_ASSET_TEST_ROOT;
  assert.ok(path.isAbsolute(root) && path.basename(root).startsWith('cardbush-asset-ui-'));
  for (const key of ['userData','sessionData','appData','temp','desktop','documents','downloads','logs']) {
    const dir = path.join(root,key);
    fs.mkdirSync(dir,{recursive:true});
    app.setPath(key,dir);
  }
  const repo = path.resolve(__dirname,'..');
  app.setAppPath(repo);
  shell.writeShortcutLink = () => false;
  app.on('browser-window-created', (_event, window) => { window.show = window.showInactive = () => {}; });
  const source = path.join(root,'desktop','prop.gd');
  fs.writeFileSync(source,'extends Node3D\n');
  dialog.showOpenDialog = async (_owner,options) => ({canceled:false,filePaths:options.properties.includes('openDirectory')
    ? [path.join(root,'documents')] : [source]});
  process.chdir(root);
  require(path.join(repo,'dist-electron/main.js'));
  async function until(check,description) {
    const deadline = Date.now()+30_000;
    while (Date.now()<deadline) {
      const result = await check();
      if (result) return result;
      await delay(80);
    }
    throw Error('Missing '+description);
  }
  app.whenReady().then(async () => {
    const window = await until(()=>BrowserWindow.getAllWindows().find(win=>/index\.html/.test(win.webContents.getURL()) && !win.webContents.isLoadingMainFrame()),'desktop renderer');
    const evaluate = code=>window.webContents.executeJavaScript(code).catch(error=>{ throw new Error(code,{cause:error}); });
    const waitFor = selector=>until(()=>evaluate(`!!document.querySelector(${JSON.stringify(selector)})`),selector);
    const click = async selector=>{
      await waitFor(selector);
      await evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
    };
    const projects = ['observatory','observatory-2'].map(dir=>({
      id:dir, title:'Environment art for the mountain observatory', rootPath:path.join(root,dir),
    }));
    for (const project of projects) fs.mkdirSync(project.rootPath);
    await evaluate(`localStorage.setItem('cardbush_projects',${JSON.stringify(JSON.stringify(projects))});
      localStorage.setItem('cardbush_language_mode','zh'); localStorage.setItem('cardbush_theme_mode','dark');`);
    const reload = async () => {
      const loaded = new Promise(resolve=>window.webContents.once('did-finish-load',resolve));
      window.webContents.reload();
      await loaded;
    };
    const readCaption = () => evaluate(`(() => {
      const frame = document.querySelector('.window-frame');
      const edge = getComputedStyle(frame, '::before');
      return { height:frame.getBoundingClientRect().height, fill:edge.backgroundColor, mask:edge.maskImage,
        edgeHeight:parseFloat(edge.height), shadow:edge.boxShadow, hitTesting:edge.pointerEvents };
    })()`);
    const openAssetsFromAssistant = async () => {
      await click('[data-nav-section="assistant"]');
      await waitFor('[data-conversation-titlebar=assistant] .assistant-view');
      const assistant = await readCaption();
      await click('[data-nav-section="assets"]');
      await waitFor('.asset-tools');
      const assets = await readCaption();
      assert.deepEqual(assets, assistant, 'the asset library and Assistant share the entire caption surface');
      assert.equal(assets.height, 32, 'compact desktop caption at default zoom');
      assert.equal(assets.shadow, 'none');
      assert.equal(assets.hitTesting, 'none');
      if (await evaluate("matchMedia('(prefers-reduced-transparency: reduce), (forced-colors: active)').matches")) {
        assert.equal(assets.mask, 'none');
      } else {
        assert.match(assets.mask, /linear-gradient/);
        assert.ok(assets.edgeHeight > assets.height, 'only the paint extends into the page');
      }
      assert.ok(await evaluate(`(() => {
        const page=document.querySelector('.asset-library'), rect=page.getBoundingClientRect();
        return page.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + 2));
      })()`), 'the faded edge leaves the top of the asset page interactive');
    };
    await reload();
    await openAssetsFromAssistant();
    const filter = '.asset-filters [role=combobox]', menu = '.asset-filters [role=listbox]:popover-open';
    const key = key => evaluate(`document.querySelector('${filter}').dispatchEvent(new KeyboardEvent('keydown',
      {key:${JSON.stringify(key)},bubbles:true,cancelable:true}))`);
    await click(filter);
    await waitFor(menu);
    const menuColor = () => evaluate(`getComputedStyle(document.querySelector('${menu}')).backgroundColor`);
    const darkMenu = await menuColor();
    assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll('${menu} [role=option] small'),node=>node.textContent)`),
      projects.map(project=>project.rootPath),'same-name projects show their distinct paths');
    assert.equal(await evaluate(`document.querySelector('${menu} [aria-selected=true]').value`),'');
    await key('End'); await key('Escape');
    assert.equal(await evaluate(`document.querySelector('${filter}').value`),'','Escape cancels the pending selection');
    await key('ArrowDown'); await key('End'); await key('Enter');
    assert.equal(await evaluate(`document.querySelector('${filter}').value`),projects[1].rootPath);
    await click(filter);
    await waitFor(menu);
    assert.ok(await evaluate(`(() => {
      const trigger=document.querySelector('${filter}'), label=trigger.querySelector('span');
      const list=document.querySelector('${menu}'), active=document.getElementById(trigger.getAttribute('aria-activedescendant'));
      return label.scrollWidth>label.clientWidth && active===list.querySelector('[aria-selected=true]') &&
        active.value===trigger.value && active.querySelector('svg:last-child') &&
        Math.abs(list.getBoundingClientRect().left-trigger.getBoundingClientRect().left)<=1;
    })()`),'long names stay within the trigger, and reopening highlights the checked project');
    await key('Escape');
    await click('.asset-tools .asset-primary:not(:disabled)');
    await waitFor('form.asset-inspector [role=combobox]');
    assert.equal(await evaluate("document.querySelector('form.asset-inspector [role=combobox]').value"),projects[1].rootPath);
    await click('form.asset-inspector button[type="submit"]:not(:disabled)');
    await waitFor('aside.asset-inspector');
    assert.equal(await evaluate("document.querySelector('.asset-inspector h2').textContent"),'prop.gd');
    await waitFor('.asset-row .asset-name strong');
    assert.equal(await evaluate("document.querySelector('.asset-row .asset-name strong').textContent"),'prop.gd');
    await click('.asset-actions .asset-primary:not(:disabled)');
    const base = path.join(root,'documents','.cardbush-assets');
    await until(()=>fs.existsSync(base) && fs.readdirSync(base).find(id=>fs.existsSync(path.join(base,id,'v1','prop.gd'))),'retrieved version');
    const [id] = fs.readdirSync(base);
    assert.equal(fs.readFileSync(path.join(base,id,'v1','prop.gd'),'utf8'),'extends Node3D\n');
    const detail = await until(async () => {
      const record = await evaluate(`window.cardbushDesktop.assetLibrary({action:'inspect',asset_id:${JSON.stringify(id)}})`);
      return record.usedBy.length && record;
    },'recorded project reference');
    assert.deepEqual(detail.usedBy,[{project:path.join(root,'documents'),version:1}]);
    assert.equal(detail.submittedBy,'user');
    assert.equal(detail.project,projects[1].rootPath);
    // Editing catalogue information advances a version while old references remain usable.
    await waitFor('.asset-inspector textarea:not([readonly])');
    await evaluate(`{
      const field=document.querySelector('.asset-inspector textarea');
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(field,'Mine lighting');
      field.dispatchEvent(new Event('input',{bubbles:true}));
    }`);
    await click('aside.asset-inspector > button:last-child:not(:disabled)');
    await until(()=>evaluate("document.querySelector('aside.asset-inspector select')?.value==='2'"),'new version in the inspector');
    const old = await evaluate(`window.cardbushDesktop.assetLibrary({action:'inspect',asset_id:${JSON.stringify(id)},version:1})`);
    assert.equal(old.description,'');
    window.setSize(610,650);
    await until(()=>evaluate(`{
      const panel = document.querySelector('.asset-inspector').getBoundingClientRect();
      const parent = document.querySelector('.asset-library').getBoundingClientRect();
      Boolean(parent.width && panel.width >= parent.width-1 && panel.right <= innerWidth);
    }`),'narrow details layout');
    await click('aside.asset-inspector header button');
    await click(filter);
    await waitFor(menu);
    assert.ok(await evaluate(`(() => { const rect=document.querySelector('${menu}').getBoundingClientRect();
      return rect.left>=0 && rect.right<=innerWidth && rect.bottom<=innerHeight; })()`),'narrow filter stays on screen');
    await click(menu+' [role=option][data-index="1"]');
    const empty = require('../src/i18n/locales/zh.json').messages['assets.empty'];
    await until(()=>evaluate(`document.querySelector('.asset-empty strong')?.textContent===${JSON.stringify(empty)}`),'other project has no results');
    await click(filter);
    await click(menu+' [role=option][data-index="2"]');
    const pack = require('../src/i18n/locales/zh.json').messages;
    const setInput = (selector,value)=>evaluate(`{
      const field=document.querySelector(${JSON.stringify(selector)});
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(field,${JSON.stringify(value)});
      field.dispatchEvent(new Event('input',{bubbles:true}));
    }`);
    const categoryButton = key=>'.asset-category-actions button[aria-label="'+pack[key]+'"]';
    const currentCategory = () => evaluate("document.querySelector('.asset-category-trail [aria-current]')?.textContent");
    const makeCategory = async name=>{
      await click(categoryButton('assets.newCategory'));
      await waitFor('.asset-category-form input');
      await setInput('.asset-category-form input',name);
      await click('.asset-category-form button[type=submit]:not(:disabled)');
      await until(async()=>(await currentCategory())===name,'created category '+name);
    };
    await makeCategory('游戏美术');
    await makeCategory('场景道具');
    // Import a second copy as an independent asset directly into the open category.
    await click('.asset-tools .asset-primary:not(:disabled)');
    await waitFor('form.asset-inspector input[required]');
    await setInput('form.asset-inspector input[required]','Lamp');
    await click('form.asset-inspector button[type=submit]:not(:disabled)');
    await until(()=>evaluate("document.querySelector('aside.asset-inspector h2')?.textContent==='Lamp'"),'categorized import');
    assert.ok(await evaluate("document.querySelector('aside.asset-inspector dl').textContent.includes('游戏美术 / 场景道具')"));
    await click('aside.asset-inspector header button');
    await click('.asset-category-trail button');
    await until(()=>evaluate("document.querySelectorAll('.asset-table button.asset-row').length===2"),'root includes both assets');
    await click('.asset-category-actions button[aria-pressed=false]');
    await click('.asset-table button[aria-pressed=false]');
    await click('.asset-table button[aria-pressed=false]');
    await click('.asset-batch-actions [role=combobox]');
    const categories = await evaluate(`window.cardbushDesktop.assetLibrary({action:'categories',project:${JSON.stringify(projects[1].rootPath)}})`);
    const leaf = categories.find(c=>c.name==='场景道具');
    await click('.asset-batch-actions [role=option][value="'+leaf.id+'"]');
    await click('.asset-batch-actions > button:not(:disabled)');
    await until(()=>evaluate("!document.querySelector('.asset-batch-actions')"),'committed batch');
    await click('.asset-category-children button:last-child');
    await until(()=>evaluate("document.querySelectorAll('.asset-table button.asset-row').length===2"),'ancestor contains both classified assets');
    assert.deepEqual(await evaluate("Array.from(document.querySelectorAll('button.asset-row > span:nth-child(2)'),e=>e.textContent)"),
      ['游戏美术 / 场景道具','游戏美术 / 场景道具']);
    await click('.asset-category-children button');
    await click(categoryButton('assets.editCategory'));
    await setInput('.asset-category-form input','关卡道具');
    await click('.asset-category-form [role=combobox]');
    await click('.asset-category-form [role=option][value=""]');
    await click('.asset-category-form button[type=submit]:not(:disabled)');
    await until(async()=>(await currentCategory())==='关卡道具','renamed and moved category');
    const moved = await evaluate(`window.cardbushDesktop.assetLibrary({action:'inspect',asset_id:${JSON.stringify(id)},version:1})`);
    assert.deepEqual(moved.category_path,['关卡道具']);
    assert.deepEqual(moved.versions,[2,1]);
    await click(filter);
    await click(menu+' [role=option][data-index="1"]');
    await until(()=>evaluate("document.querySelector('.asset-category-children')?.children.length===1"),'switching projects clears branches');
    await click(filter);
    await click(menu+' [role=option][value=""]');
    await waitFor('.asset-row .asset-name strong');
    await evaluate("localStorage.setItem('cardbush_theme_mode','light'); localStorage.setItem('cardbush_language_mode','en')");
    await reload();
    await openAssetsFromAssistant();
    await click(filter);
    await waitFor(menu);
    assert.notEqual(await menuColor(),darkMenu,'the project menu follows the theme');
    assert.equal(await evaluate(`document.querySelector('${menu} [aria-selected=true]').textContent`),
      require('../src/i18n/locales/en.json').messages['assets.allProjects']);
    console.log('Asset library desktop passed: project menu, hierarchical browsing, categorized import, batch filing, subtree moves, versioned references, checkout and narrow layout.');
    app.quit();
  }).catch(error => { console.error(error); app.exit(1); });
}

if (process.versions.electron) exerciseApp();
else runDesktop().catch(error => { console.error(error); process.exitCode = 1; });
