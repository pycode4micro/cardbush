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
  let pickedFiles = [source];
  fs.writeFileSync(source,'extends Node3D\n');
  dialog.showOpenDialog = async (_owner,options) => ({canceled:false,filePaths:options.properties.includes('openDirectory')
    ? [path.join(root,'documents')] : pickedFiles});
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
    const mesh=path.join(root,'desktop','lantern.obj'), texture=path.join(root,'desktop','textures','lantern_normal.png');
    fs.mkdirSync(path.dirname(texture)); fs.writeFileSync(mesh,'o Lantern\n');
    await require('sharp')({create:{width:512,height:320,channels:3,background:'#437c80'}}).png().toFile(texture);
    pickedFiles=[mesh,texture];
    // Import a bundle directly into the open category.
    await click('.asset-tools .asset-primary:not(:disabled)');
    await waitFor('form.asset-inspector input[required]');
    await setInput('form.asset-inspector input[required]','Lamp');
    await click('form.asset-inspector button[type=submit]:not(:disabled)');
    await until(()=>evaluate("document.querySelector('aside.asset-inspector h2')?.textContent==='Lamp'"),'categorized import');
    assert.ok(await evaluate("document.querySelector('aside.asset-inspector dl').textContent.includes('游戏美术 / 场景道具')"));
    await click('aside.asset-inspector header button');
    const typeFilter='.asset-type-select [role=combobox]', typeMenu='.asset-type-select [role=listbox]:popover-open';
    const pickType=async value=>{await click(typeFilter);await click(typeMenu+' [role=option][value="'+value+'"]');};
    await click(typeFilter); await waitFor(typeMenu);
    const typeMenuColor=()=>evaluate(`getComputedStyle(document.querySelector('${typeMenu}')).backgroundColor`);
    const darkTypes=await typeMenuColor();
    assert.deepEqual(await evaluate(`[...document.querySelectorAll('${typeMenu} [role=option]')].map(o=>o.value)`),
      ['','image','model','document','audio','video','other']);
    await click(typeMenu+' [value="model"]');
    await setInput('.asset-search input','textures/lantern_normal.png');
    await until(()=>evaluate("document.querySelector('.asset-hit')?.textContent==='textures/lantern_normal.png'"),'exact matching dependency');
    const grid='.asset-view-switch [aria-label="'+pack['assets.gridView']+'"]', list='.asset-view-switch [aria-label="'+pack['assets.listView']+'"]';
    await click(grid);
    assert.ok(await evaluate(`document.querySelector('.asset-table[data-view=grid] .asset-name strong').textContent==='Lamp' &&
      document.querySelector('.asset-hit').textContent==='textures/lantern_normal.png' &&
      document.querySelector('.asset-cover svg') && document.querySelector('${typeFilter}').value==='model' &&
      document.querySelector('.asset-search input').value==='textures/lantern_normal.png'`),'switching view preserves scope, type and file evidence; model without cover has a fallback');
    assert.equal(await currentCategory(),'场景道具');
    await click('.asset-items button'); await waitFor('aside.asset-inspector');
    assert.equal(await evaluate("document.querySelector('.asset-inspector details[open] mark')?.textContent"),'textures/lantern_normal.png');
    await click('aside.asset-inspector header button');
    await pickType('image');
    await until(()=>evaluate(`document.querySelector('.asset-empty strong')?.textContent===${JSON.stringify(empty)}`),'a model with a texture is not an image asset');
    await click(list); await pickType(''); await setInput('.asset-search input','');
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
    const parent=categories.find(c=>c.name==='游戏美术'), branch=c=>'.asset-tree button[data-category="'+c.id+'"]';
    const openTree=async()=>{
      if(await evaluate("document.querySelector('.asset-tree-toggle').getBoundingClientRect().width>0 && !document.querySelector('.asset-tree nav').getBoundingClientRect().height")) await click('.asset-tree-toggle');
    };
    await openTree();
    const arrow='.asset-branch:has(button[data-category="'+parent.id+'"]) .asset-branch-arrow';
    if(await evaluate(`document.querySelector('${arrow}').getAttribute('aria-expanded')==='true'`)) await click(arrow);
    assert.equal(await evaluate(`document.querySelector('${branch(leaf)}')`),null);
    await click(arrow); await waitFor(branch(leaf));
    assert.equal(await currentCategory(),pack['assets.allCategories'],'expanding a branch does not change the result scope');
    await click(branch(parent));
    await until(()=>evaluate("document.querySelectorAll('.asset-table button.asset-row').length===2"),'ancestor contains both classified assets');
    assert.deepEqual(await evaluate("Array.from(document.querySelectorAll('button.asset-row > span:nth-child(2)'),e=>e.textContent)"),
      ['游戏美术 / 场景道具','游戏美术 / 场景道具']);
    await openTree();
    await click(branch(leaf));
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
    await until(()=>evaluate("document.querySelector('.asset-tree') && !document.querySelector('.asset-tree [data-category]')"),'switching projects clears branches');
    pickedFiles=[texture];
    await click('.asset-tools .asset-primary:not(:disabled)');
    await click('form.asset-inspector button[type=submit]:not(:disabled)');
    await waitFor('aside.asset-inspector header button'); await click('aside.asset-inspector header button');
    await click(grid);
    await until(()=>evaluate("document.querySelector('.asset-cover img')?.naturalWidth>0"),'visible raster thumbnail decodes');
    assert.ok(await evaluate("document.querySelector('.asset-cover img').naturalWidth<=320"),'grid receives a resized preview');
    await click(list);
    window.setSize(1240,800);
    await until(()=>evaluate("document.querySelector('.asset-tree nav').getBoundingClientRect().width>0 && document.querySelector('.asset-tree-toggle').getBoundingClientRect().width===0"),'wide category tree stays visible');
    assert.ok(await evaluate("document.querySelector('.asset-tree').getBoundingClientRect().right<=document.querySelector('.asset-browser-main').getBoundingClientRect().left"));
    await click(filter);
    await click(menu+' [role=option][value=""]');
    const propRow = 'button.asset-row[aria-label*="prop.gd"]';
    const checkProjectName = async (view, expected) => {
      const cell = `.asset-table[data-view=${view}] ${propRow} > span:nth-child(2)`;
      await waitFor(cell);
      assert.deepEqual(await evaluate(`(() => {
        const cell = document.querySelector('${cell}');
        return [cell.textContent, cell.getAttribute('data-global-tooltip-title') || cell.getAttribute('data-tooltip') || cell.title];
      })()`), [expected, expected], 'project column and tooltip display only the project name');
    };
    await checkProjectName('list', projects[1].title);
    // Keep the assets but remove their project from the desktop's saved list.
    await evaluate(`localStorage.setItem('cardbush_projects',${JSON.stringify(JSON.stringify(projects.slice(0,1)))});
      localStorage.setItem('cardbush_theme_mode','light'); localStorage.setItem('cardbush_language_mode','en')`);
    await reload();
    await openAssetsFromAssistant();
    const folder = path.basename(projects[1].rootPath);
    await checkProjectName('list', folder);
    await click('.asset-view-switch [aria-label="'+require('../src/i18n/locales/en.json').messages['assets.gridView']+'"]');
    await checkProjectName('grid', folder);
    await click(propRow);
    await waitFor('aside.asset-inspector dl dd');
    assert.equal(await evaluate("document.querySelector('aside.asset-inspector dl dd').textContent"),folder);
    await click('aside.asset-inspector header button');
    await click(filter);
    await waitFor(menu);
    assert.notEqual(await menuColor(),darkMenu,'the project menu follows the theme');
    assert.equal(await evaluate(`document.querySelector('${menu} [aria-selected=true]').textContent`),
      require('../src/i18n/locales/en.json').messages['assets.allProjects']);
    await key('Escape'); await click(typeFilter); await waitFor(typeMenu);
    assert.notEqual(await typeMenuColor(),darkTypes,'the type menu follows the desktop theme');
    assert.equal(await evaluate(`document.querySelector('${typeMenu} [value=audio]').textContent`),require('../src/i18n/locales/en.json').messages['assets.typeAudio']);
    console.log('Asset library desktop passed: theme-aware type and project filters, responsive category tree, bundle path hits and manifest, thumbnail and list views, imports, moves, versioned references and checkout.');
    app.quit();
  }).catch(error => { console.error(error); app.exit(1); });
}

if (process.versions.electron) exerciseApp();
else runDesktop().catch(error => { console.error(error); process.exitCode = 1; });
