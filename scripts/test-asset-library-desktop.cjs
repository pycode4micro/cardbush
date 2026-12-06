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
    await click('[data-nav-section="assets"]');
    await click('.asset-tools .asset-primary:not(:disabled)');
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
    console.log('Asset library desktop passed: sidebar, native import, versioned edits, checkout, project reference and narrow layout.');
    app.quit();
  }).catch(error => { console.error(error); app.exit(1); });
}

if (process.versions.electron) exerciseApp();
else runDesktop().catch(error => { console.error(error); process.exitCode = 1; });
