const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const { pathToFileURL } = require('node:url');
const { app, BrowserWindow, ipcMain, Menu, protocol, net } = require('electron');
const ts = require('typescript');
const { buildFileContextMenu } = require('../dist-electron/fileContextMenu.js');
const { localFileSystemPathFromProtocolUrl } = require('../dist-electron/localFileProtocol.js');
const directory = path.resolve(process.argv[2]);
app.setPath('userData', path.join(directory, 'profile')); app.disableHardwareAcceleration();
protocol.registerSchemesAsPrivileged([{ scheme: 'cardbush-file', privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true } }]);
const interactivePicker = process.platform === 'win32' && process.argv.includes('--system-picker');
const deadline = setTimeout(() => app.exit(1), 25000);
app.on('window-all-closed', () => {}); // The test owns the transition between its visible and offscreen windows.
const pause = () => new Promise(resolve => setTimeout(resolve, 25));
async function verifyInteractiveSystemChooser() {
  const extension = '.cbp' + require('node:crypto').randomBytes(4).toString('hex');
  const file = path.join(directory, '临时图片 #1' + extension);
  fs.writeFileSync(file, 'system picker fixture');
  const owner = new BrowserWindow({ show: false, width: 420, height: 180, title: 'CardBush Open With test' });
  const abort = new AbortController();
  try {
    await owner.loadURL('data:text/html;charset=utf-8,<button autofocus>Open With test</button>');
    owner.show();
    owner.focus();
    const { openWindowsFileWithChooser } = require('../dist-electron/windowsApplicationShortcuts.js');
    const observe = require('node:util').promisify(require('node:child_process').execFile);
    const probe = path.join(__dirname, 'helpers/cancel-test-system-picker.ps1');
    const handle = owner.getNativeWindowHandle();
    const hwnd = (handle.length === 8 ? handle.readBigUInt64LE() : handle.readUInt32LE()).toString();
    const observation = observe('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', probe, extension, hwnd], { windowsHide: true, signal: abort.signal });
    await Promise.race([require('node:events').once(observation.child.stdout, 'data'), observation]);
    await Promise.all([observation, openWindowsFileWithChooser(file, handle, 'zh', abort.signal)]);
    console.log('Windows system Open With displayed the test extension and closed successfully.');
  } finally { abort.abort(); owner.destroy(); }
}
async function verifyNativeChooser(win, file) {
  const cp = require('node:child_process');
  const { openWindowsFileWithChooser } = require('../dist-electron/windowsApplicationShortcuts.js');
  const execFile = cp.execFile;
  const handle = win.getNativeWindowHandle();
  const report = path.join(directory, 'shell-call.json');
  let result = 0;
  cp.execFile = (exe, args, options, callback) => {
    const script = Buffer.from(args.at(-1), 'base64').toString('utf16le');
    const call = '[CardBushOpenWith]::SHOpenWithDialog([IntPtr]::new([long]$request.owner), [ref]$info)';
    assert.ok(script.includes(call));
    assert.ok(args.includes('-STA'));
    // Exercise the packaged bridge up to its native modal call; CI has no interactive desktop.
    const probe = [
      "$method = [CardBushOpenWith].GetMethod('SHOpenWithDialog')",
      '$dll = $method.GetCustomAttributes([Runtime.InteropServices.DllImportAttribute], $false)[0]',
      '$call = @{ dll = $dll.Value; owner = $request.owner; file = $info.file; flags = $info.flags; className = $info.className }',
      '[IO.File]::WriteAllText($env:CARDBUSH_TEST_CALL, ($call | ConvertTo-Json -Compress))',
      '$result = [int]$env:CARDBUSH_TEST_RESULT',
    ].join('\n');
    const instrumented = script.replace('$result = ' + call, () => probe);
    return execFile(exe, [...args.slice(0, -1), Buffer.from(instrumented, 'utf16le').toString('base64')],
      { ...options, env: { ...process.env, CARDBUSH_TEST_CALL: report, CARDBUSH_TEST_RESULT: String(result) } }, callback);
  };
  try {
    await openWindowsFileWithChooser(file, handle, 'zh');
    const call = JSON.parse(fs.readFileSync(report, 'utf8'));
    assert.equal(call.dll, 'shell32.dll');
    assert.equal(call.owner, (handle.length === 8 ? handle.readBigUInt64LE() : handle.readUInt32LE()).toString());
    assert.equal(call.file, file);
    assert.equal(call.flags, 4); // OAIF_EXEC
    assert.equal(call.className, null);
    result = 0x800704c7 | 0;
    await openWindowsFileWithChooser(file, handle, 'zh');
    result = 0x80070057 | 0;
    await assert.rejects(openWindowsFileWithChooser(file, handle, 'zh'), /0x80070057/);
  } finally { cp.execFile = execFile; }
}
app.whenReady().then(async () => {
  if (interactivePicker) await verifyInteractiveSystemChooser();
  protocol.handle('cardbush-file', request => net.fetch(pathToFileURL(localFileSystemPathFromProtocolUrl(request.url)).href));
  const win = new BrowserWindow({ show: false, width: 1050, height: 1000, webPreferences: { nodeIntegration: true, contextIsolation: false, backgroundThrottling: false, offscreen: true } });
  const menus = [], actions = [], errors = []; let failCopy = false, failChooser = false, holdMenu = false, closeMenu;
  // Exercise the real IPC handler and Windows clipboard helper while keeping the user's clipboard intact.
  const main = fs.readFileSync('electron/main.ts', 'utf8'), ast = ts.createSourceFile('main.ts', main, ts.ScriptTarget.Latest, true);
  const functions = ['normalizeShellPath', 'copyLocalFileToClipboard', 'copyWindowsFileToClipboard', 'openFileWithChooser'].map(name => ast.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name).getText(ast));
  const ipcHandler = ast.statements.find(node => ts.isExpressionStatement(node) && ts.isCallExpression(node.expression) && node.expression.expression.getText(ast) === 'ipcMain.handle' && node.expression.arguments[0]?.text === 'shell:file-context-menu');
  const source = ts.transpileModule([...functions, ipcHandler.getText(ast)].join('\n'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  const dependencies = { fs, path, process: { env: process.env, platform: 'win32' }, localPath: require('@cardbush/platform').localPath, BrowserWindow, ipcMain, mainWindow: win, shadowWindows: new Map(), buildFileContextMenu,
    nativeText: require('@cardbush/platform/i18n').uiText, nativeUiLanguage: 'zh',
    showWindowPopupMenu: (target, menu) => {
      menu.popup({ window: target });
      return holdMenu ? new Promise(resolve => { closeMenu = resolve; }) : Promise.resolve();
    },
    localPathFromProtocolUrl: localFileSystemPathFromProtocolUrl,
    Menu: { buildFromTemplate: items => { const menu = Menu.buildFromTemplate(items); menus.push(menu); return { popup() {} }; } },
    clipboard: { writeText: value => actions.push(['path', value]) },
    runHostCommand: async options => { actions.push(['file', options.executable, options.args, options.env.CARDBUSH_CLIPBOARD_TARGET]); assert.equal(options.timeoutMs, 5000); assert.equal(options.maxOutputBytes, 16 * 1024); return { exitCode: failCopy ? 1 : 0, stderr: '' }; },
    openUiPreview: value => actions.push(['open', value]),
    openWindowsFileWithChooser: (value, owner) => {
      assert.deepEqual(owner, win.getNativeWindowHandle());
      if (failChooser) throw Error('Native chooser failed');
      actions.push(['with', value]);
    },
    shell: { showItemInFolder: value => actions.push(['reveal', value]) }, showWindowError: (_, title, message) => errors.push({ title, message }),
  };
  new Function(...Object.keys(dependencies), source)(...Object.values(dependencies));
  ipcMain.handle('test:error', (_, error) => errors.push(error));
  const read = code => win.webContents.executeJavaScript(code), until = async predicate => { const end = Date.now() + 5000; while (!await predicate()) { if (Date.now() > end) throw Error('Media menu condition timed out'); await pause(); } };
  const context = async selector => { const before = menus.length; await read(`(()=>{const element=document.querySelector(${JSON.stringify(selector)});element.scrollIntoView({block:'center'});element.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true}));})()`); await until(() => menus.length > before); return menus.at(-1); };
  const invoke = async (menu, label) => { const item = menu.items.find(item => item.label === label); assert.ok(item?.enabled, label); item.click(); await pause(); };
  try {
    await win.loadFile(path.join(directory, 'ui', 'index.html'));
    await until(() => read('document.querySelector(".message-image-preview img")?.naturalWidth>0'));
    const files = await read('files');
    assert.equal(await read('Boolean(document.querySelector(".message-media-path"))'), false);
    const visible = await read('document.body.innerText');
    assert.ok(!visible.includes(directory), 'media never adds an absolute path to the visible transcript');
    assert.ok(visible.indexOf('视频说明') < visible.indexOf('海报说明') && visible.indexOf('海报说明') < visible.indexOf('音频说明'), 'surrounding prose retains its order');
    const menu = await context('.message-image-preview');
    for (const label of ['复制文件', '复制路径', '打开方式...']) assert.ok(menu.items.some(item => item.label === label && item.enabled), label);
    assert.equal(menu.items.some(item => item.label === '复制图片'), false);
    await invoke(menu, '复制文件');
    const copied = actions.at(-1); assert.equal(copied[0], 'file'); assert.equal(copied[3], files.image);
    assert.ok(copied[2].includes('-STA')); assert.match(copied[2].at(-1), /SetFileDropList/); assert.ok(!copied[2].at(-1).includes(files.image), 'paths travel as environment data, never shell code');
    await invoke(menu, '复制路径'); assert.deepEqual(actions.at(-1), ['path', files.image]);
    await invoke(menu, '打开方式...'); assert.deepEqual(actions.at(-1), ['with', path.win32.normalize(files.image)]);
    failChooser = true;
    await invoke(menu, '打开方式...'); await until(() => errors.at(-1)?.message === 'Native chooser failed');
    assert.equal(errors.pop().title, require('@cardbush/platform/i18n').uiText('zh')('native.fileOperationFailed'));
    failChooser = false;
    await until(() => read('Boolean(document.querySelector(\'a.local-file-reference[href$="drawing.mjs"]\'))'));
    const scriptMenu = await context('a.local-file-reference[href$="drawing.mjs"]');
    await invoke(scriptMenu, '打开方式...');
    assert.deepEqual(actions.at(-1), ['with', path.win32.normalize(files.script)]);
    for (const [selector, expected] of [['.message-video-player', files.video], ['.message-audio-player', files.audio], ['.message-file-attachment', files.document]]) {
      const fileMenu = await context(selector); await invoke(fileMenu, '复制文件'); assert.equal(actions.at(-1)[3], expected);
    }
    await read('document.querySelector(".message-image-preview").click()');
    await until(() => read('document.querySelector(".image-preview-stage img")?.naturalWidth>0'));
    const previewMenu = await context('.image-preview-stage img');
    await invoke(previewMenu, '复制路径'); assert.deepEqual(actions.at(-1), ['path', files.image]);
    assert.equal(previewMenu.items.some(item => item.label === '复制图片'), false);
    await invoke(previewMenu, '复制文件'); assert.equal(actions.at(-1)[3], files.image);
    failCopy = true; const currentUrl = win.webContents.getURL();
    await invoke(previewMenu, '复制文件'); await until(() => errors.length > 0);
    assert.match(errors.at(-1).message, /Copy file exited/); assert.equal(win.webContents.getURL(), currentUrl);
    assert.ok(await read('Boolean(document.querySelector(".image-preview-dialog"))'), 'operation errors keep the current preview and app intact');
    failCopy = false;
    await read('document.querySelector(".image-preview-close").click();setMode("remote")');
    await until(() => read('document.querySelector(".image-preview-stage img")?.naturalWidth>0'));
    const beforeRemote = menus.length;
    await read(`document.querySelector('.image-preview-stage img').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true}))`);
    await pause();
    assert.equal(menus.length, beforeRemote, 'images without a local file do not open an empty file menu');
    await read('setMode("inspector")'); await until(() => read('document.querySelector(".inspector-media-preview img")?.naturalWidth>0'));
    await invoke(await context('.inspector-media-preview img'), '复制文件'); assert.equal(actions.at(-1)[3], files.image);
    const beforeMissing = menus.length;
    await read(`cardbushDesktop.showFileContextMenu(${JSON.stringify(path.join(directory, 'missing.png'))})`);
    await until(() => menus.length > beforeMissing);
    assert.equal(menus.at(-1).items.find(item => item.label === '复制文件').enabled, false);
    assert.equal(menus.at(-1).items.find(item => item.label === '复制路径').enabled, true);
    holdMenu = true;
    const beforeHeld = menus.length;
    await read('window.fileMenuSettled = false; void cardbushDesktop.showFileContextMenu(files.document).then(() => { fileMenuSettled = true; })');
    await until(() => menus.length > beforeHeld); await pause();
    assert.equal(await read('fileMenuSettled'), false, 'file-menu IPC must remain pending while the native popup is open');
    closeMenu();
    await until(() => read('fileMenuSettled'));
    if (process.platform === 'win32') await verifyNativeChooser(win, files.image);
    console.log('Media file menus passed: real chat/preview/inspector right clicks, copy-file only, no path captions, native file-drop routing, open-with, remote images, missing files and error dialogs without navigation.');
  } finally { win.destroy(); clearTimeout(deadline); }
}).then(() => app.exit(0), error => { console.error(error); clearTimeout(deadline); app.exit(1); });
