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
    // The native picker supplies full paths. Keep the inherited spelling of TEMP
    // for application-created previews, including a Windows runner's 8.3 alias.
    const env = { ...process.env, CARDBUSH_ASSET_TEST_ROOT: fs.realpathSync.native(root) };
    for (const key of ['ELECTRON_RUN_AS_NODE','NODE_OPTIONS','CARDBUSH_ELECTRON_DEV_SERVER_URL','CARDBUSH_DEVELOPMENT_RUNTIME']) delete env[key];
    for (const key of ['APPDATA','LOCALAPPDATA','HOME','USERPROFILE','CODEX_HOME','TEMP','TMP']) {
      env[key] = path.join(root,'environment',key);
      fs.mkdirSync(env[key],{recursive:true});
    }
    process.exitCode = await launchElectronFixture(require('electron'),[__filename],env);
    if (!process.exitCode) assert.deepEqual(fs.readdirSync(env.TEMP).filter(name=>name.startsWith('cardbush-asset-preview-')),[],
      'desktop shutdown removes temporary preview copies');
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
    const contextAction = async (selector,key,labels)=>{
      await waitFor(selector);
      await evaluate(`document.querySelector(${JSON.stringify(selector)}).dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true}))`);
      const item = '.sidebar-context-menu [data-sidebar-menu-item="'+key+'"]';
      await waitFor(item);
      assert.equal(await evaluate(`document.querySelector('${item} span').textContent`),labels['assets.'+key]);
      await click(item);
    };
    const pack = require('../src/i18n/locales/zh.json').messages;
    const importSelection = async selector=>{
      await click('form.asset-inspector button[type=submit]:not(:disabled)');
      await until(()=>evaluate(`!document.querySelector('.asset-inspector') && !!document.querySelector(${JSON.stringify(selector)})`),
        'import returns to browsing without showing properties');
    };
    const projects = ['observatory','observatory-2'].map(dir=>({
      id:dir, title:'Environment art for the mountain observatory', rootPath:path.join(root,dir),
    }));
    for (const project of projects) fs.mkdirSync(project.rootPath);
    await waitFor('[data-nav-section="assistant"]');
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
    await waitFor(menu+' [role=option][data-index="2"]');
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
    await importSelection('button.asset-row[aria-label*="prop.gd"]');
    await contextAction('.asset-items button','properties',pack);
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
    assert.ok(await evaluate("!document.querySelector('.asset-row-heading,.asset-category-actions [aria-pressed]')"),'empty project has no unused table or batch controls');
    await click(filter);
    await click(menu+' [role=option][data-index="2"]');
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
      assert.ok(await evaluate("!document.querySelector('.asset-category-actions,.asset-batch-actions')"),'only the category editor is visible');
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
    await importSelection('button.asset-row[aria-label*="Lamp"]');
    await contextAction('button.asset-row[aria-label*="Lamp"]','properties',pack);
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
      document.querySelector('.asset-cover .local-file-type-icon.model svg') && document.querySelector('${typeFilter}').value==='model' &&
      document.querySelector('.asset-search input').value==='textures/lantern_normal.png'`),'switching view preserves scope, type and file evidence; model without cover has a fallback');
    assert.equal(await currentCategory(),'场景道具');
    await contextAction('.asset-items button','properties',pack); await waitFor('aside.asset-inspector');
    assert.equal(await evaluate("document.querySelector('.asset-inspector details[open] mark')?.textContent"),'textures/lantern_normal.png');
    await click('aside.asset-inspector header button');
    await pickType('image');
    await until(()=>evaluate(`document.querySelector('.asset-empty strong')?.textContent===${JSON.stringify(empty)}`),'a model with a texture is not an image asset');
    await click(list); await pickType(''); await setInput('.asset-search input','');
    await click('.asset-category-trail button');
    await until(()=>evaluate("document.querySelectorAll('.asset-table button.asset-row').length===2"),'root includes both assets');
    await click('.asset-category-actions button[aria-pressed=false]');
    await waitFor('.asset-batch-actions');
    assert.ok(await evaluate("!document.querySelector('.asset-category-actions,.asset-category-form,.asset-batch-actions [role=combobox]')"),'batch mode waits for selection');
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
    await importSelection('button.asset-row[aria-label*="lantern_normal.png"]');
    await click(grid);
    await until(()=>evaluate("document.querySelector('.asset-cover img')?.naturalWidth>0"),'visible raster thumbnail decodes');
    assert.ok(await evaluate("document.querySelector('.asset-cover img').naturalWidth<=320"),'grid receives a resized preview');
    await click(list);
    window.setSize(1240,800);
    await until(()=>evaluate("document.querySelector('.asset-tree nav').getBoundingClientRect().width>0 && document.querySelector('.asset-tree-toggle').getBoundingClientRect().width===0"),'wide category tree stays visible');
    assert.ok(await evaluate("document.querySelector('.asset-tree').getBoundingClientRect().right<=document.querySelector('.asset-browser-main').getBoundingClientRect().left"));
    const docx = require('docx'), book = new (require('exceljs').Workbook)(), slides = new (require('pptxgenjs'))();
    const sample = ext=>path.join(root,'desktop','项目进展 #1.'+ext);
    fs.writeFileSync(sample('docx'),await docx.Packer.toBuffer(new docx.Document({sections:[{children:[new docx.Paragraph('Library document')]}]})));
    book.addWorksheet('Progress').addRow(['Library sheet',42]);
    await book.xlsx.writeFile(sample('xlsx'));
    slides.addSlide().addText('Library slides',{x:1,y:1,w:6,h:1});
    await slides.writeFile({fileName:sample('pptx')});
    const formats = [['docx','document'],['xlsx','sheet'],['pptx','slides']];
    const officeRow = ext=>'button.asset-row[aria-label$=".'+ext+'"]';
    for (const [ext,tone] of formats) {
      pickedFiles=[sample(ext)];
      await click('.asset-tools .asset-primary:not(:disabled)');
      await importSelection(officeRow(ext));
      await waitFor(officeRow(ext)+' .local-file-type-icon.'+tone);
    }
    await click(grid);
    for (const [ext,tone] of formats) await waitFor(officeRow(ext)+' .asset-cover .local-file-type-icon.'+tone+' svg');
    assert.equal(await evaluate("new Set(Array.from(document.querySelectorAll('.asset-cover .local-file-type-icon:is(.document,.slides,.sheet)'),el=>getComputedStyle(el).color)).size"),3);
    assert.ok(await evaluate("Array.from(document.querySelectorAll('.asset-cover svg')).every(el=>el.getBoundingClientRect().width>=28)"));
    await click(list);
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
    const english = require('../src/i18n/locales/en.json').messages;
    await contextAction(propRow,'properties',english);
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
    await key('Escape');
    await evaluate(`document.querySelector('${propRow}').dispatchEvent(new KeyboardEvent('keydown',{key:'F2',bubbles:true,cancelable:true}))`);
    await waitFor('.asset-rename input');
    await setInput('.asset-rename input','Cancel this name');
    await evaluate("document.querySelector('.asset-rename input').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}))");
    await contextAction(propRow,'rename',english);
    await waitFor('.asset-rename input');
    assert.ok(await evaluate("document.activeElement===document.querySelector('.asset-rename input') && !document.querySelector('.asset-inspector')"));
    await setInput('.asset-rename input','Renamed prop');
    await click('.asset-rename button[type=submit]:not(:disabled)');
    const renamedRow='button.asset-row[aria-label*="Renamed prop"]';
    await waitFor(renamedRow);
    await contextAction(renamedRow,'properties',english);
    await waitFor('aside.asset-inspector select');
    assert.equal(await evaluate("document.querySelector('aside.asset-inspector select').value"),'3');
    await click('aside.asset-inspector header button');
    pickedFiles=[texture];
    await contextAction(renamedRow,'replace',english);
    await click('form.asset-inspector button[type=submit]:not(:disabled)');
    await waitFor(renamedRow+' .asset-cover img');
    await contextAction(renamedRow,'properties',english);
    await until(()=>evaluate("document.querySelector('aside.asset-inspector select')?.value==='4'"),'replacement published as a new version');
    await click('aside.asset-inspector header button');
    await contextAction(renamedRow,'remove',english);
    await click('dialog.confirm-action-dialog .secondary-button');
    await waitFor(renamedRow+':not(:disabled)');
    await evaluate(`document.querySelector('${renamedRow}').dispatchEvent(new KeyboardEvent('keydown',{key:'Delete',bubbles:true,cancelable:true}))`);
    await click('dialog.confirm-action-dialog .danger');
    await until(()=>evaluate(`!document.querySelector('${renamedRow}') && document.querySelectorAll('button.asset-row').length===5`),'deletion updates filtered results');
    assert.equal(fs.readFileSync(source,'utf8'),'extends Node3D\n');
    assert.equal(fs.readFileSync(path.join(base,id,'v1','prop.gd'),'utf8'),'extends Node3D\n');
    const imageRow='button.asset-row[aria-label*="lantern_normal.png"]';
    await click(imageRow);
    await until(()=>evaluate("document.querySelector('.inspector-image-open img')?.naturalWidth===512"),'single click opens the full image in the existing inspector');
    assert.ok(await evaluate("!document.querySelector('.asset-inspector')"),'single click does not open metadata');
    await contextAction(imageRow,'properties',english);
    await waitFor('aside.asset-inspector dl');
    assert.ok(await evaluate("!document.querySelector('.inspector-image-open')?.getBoundingClientRect().width"),'details do not compete with preview');
    await click('aside.asset-inspector header button');
    await click('.asset-view-switch [aria-label="'+english['assets.listView']+'"]');
    await click(imageRow);
    await until(()=>evaluate("document.querySelector('.asset-items button:not(:disabled)') && document.querySelector('.inspector-image-open img')?.getBoundingClientRect().width>0"),'list opens the same right panel');
    assert.equal(await evaluate("document.querySelectorAll('.inspector-image-open').length"),1,'reopening a version reuses its preview');
    for (const [ext] of formats) {
      await click(officeRow(ext)+':not(:disabled)');
      const expected = ext==='xlsx' ? 'document.querySelector("[data-region-grid]")?.cardbushRegionCells?.().some(c=>c.text==="Library sheet")'
        : 'document.body.innerText.includes("Library '+(ext==='docx'?'document':'slides')+'")';
      await until(()=>evaluate(`Array.from(document.querySelectorAll('.right-inspector-preview.ready webview')).find(w=>w.getBoundingClientRect().width && w.src.includes('.${ext}'))?.executeJavaScript(${JSON.stringify(expected)})`),
        ext+' preview renders the original document in the inspector');
    }
    console.log('Asset library desktop passed: theme-aware filters, responsive categories, bundle search, thumbnails, Office and image previews, properties, rename, replacement, deletion and versioned checkout.');
    app.quit();
  }).catch(error => { console.error(error); app.exit(1); });
}

if (process.versions.electron) exerciseApp();
else runDesktop().catch(error => { console.error(error); process.exitCode = 1; });
