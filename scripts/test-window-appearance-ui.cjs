const { readSourceFile } = require('./helpers/read-source-file.cjs');
// Isolated native window: actual shell components and appearance hook, no
// product profile, Runtime, model calls, or changes to desktop wallpaper.
const { app, BrowserWindow, ipcMain, nativeTheme } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { mainWindowFrameOptions, resolveWindowAppearance, WindowAppearanceController } = require('../dist-electron/windowAppearance.js');
const root = path.resolve(__dirname, '..');
const preview = process.argv.includes('--preview');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const backgrounds = { dark: '#1a1a1a', bright: '#f5f3ef' };

async function bundleViews() {
  const { build } = await import('vite');
  const { default: react } = await import('@vitejs/plugin-react');
  const files = [
    'src/features/appearance/windowAppearance.ts', 'src/components/WindowFrame.tsx', 'src/components/WindowSidebarToggle.tsx',
    'src/components/TopBar.tsx', 'src/features/sidebar/ChatSidebar.tsx',
    'src/features/desktop/AssistantStageButton.tsx',
    'src/features/chat/WelcomeComposer.tsx', 'src/features/composer/Composer.tsx', 'src/features/desktop/RecentConversationBar.tsx', 'src/features/sidebar/WorkspaceChatNavigation.tsx',
  ];
  const result = await build({
    configFile: false, logLevel: 'error', plugins: [react(), {
      name: 'window-material-fixture',
      resolveId: id => id.endsWith('__window_material__.ts') ? '\0window-material' : undefined,
      load: id => id === '\0window-material' ? files.map(file => `export * from ${JSON.stringify(path.join(root, file))};`).join('\n') : undefined,
    }],
    build: { write: false, minify: false,
      lib: { entry: path.join(root, '__window_material__.ts'), formats: ['cjs'] },
      rolldownOptions: { external: /^react(?:-dom)?(?:\/|$)/, output: { codeSplitting: false } },
    },
  });
  return (Array.isArray(result) ? result : [result]).flatMap(item => item.output)
    .find(item => item.type === 'chunk').code;
}

app.whenReady().then(async () => {
  const bundle = await bundleViews();
  const win = new BrowserWindow({
    title: 'CardBush · 窗口材质预览', width: 1180, height: 760, minWidth: 960,
    minHeight: 620, ...mainWindowFrameOptions(process.platform), show: false, backgroundColor: backgrounds.dark,
    webPreferences: { nodeIntegration: true, contextIsolation: false, backgroundThrottling: false,
      partition: 'cardbush-window-material-fixture' },
  });
  win.setMenu(null);
  const errors = [];
  const controller = new WindowAppearanceController(win, process.platform, error => errors.push(String(error)));
  let lastRequest = { theme: 'dark', material: 'auto', themeSource: 'dark' };
  let reducedTransparency = false;
  let delayedReply;
  let delayNext = false;
  const refresh = () => {
    const state = controller.apply(resolveWindowAppearance({
      theme: lastRequest.theme, preference: lastRequest.material,
      platform: process.platform, release: os.release(), reducedTransparency: reducedTransparency || nativeTheme.prefersReducedTransparency,
      highContrast: nativeTheme.shouldUseHighContrastColors || nativeTheme.inForcedColorsMode,
      gpuCompositing: app.getGPUFeatureStatus().gpu_compositing,
    }), backgrounds[lastRequest.theme], lastRequest.captionColor);
    win.webContents.send('fixture:appearance', state);
    return state;
  };
  ipcMain.handle('fixture:theme', async (_event, theme, options) => {
    lastRequest = { theme, ...options };
    nativeTheme.themeSource = options.themeSource;
    const state = refresh();
    if (delayNext) {
      delayNext = false;
      await new Promise(resolve => { delayedReply = resolve; });
    }
    return state;
  });
  ipcMain.on('fixture:window', (_event, action) => {
    if (action === 'close') win.close();
    if (action === 'minimize') win.minimize();
    if (action === 'maximize') win.isMaximized() ? win.unmaximize() : win.maximize();
  });
  nativeTheme.on('updated', refresh);
  const run = async source => {
    try { return await win.webContents.executeJavaScript(source); }
    catch (error) { throw new Error(`${error.message}\nExecuting: ${source}\nRenderer: ${JSON.stringify(await win.webContents.executeJavaScript('window.failures ?? []'))}`); }
  };
  const until = async (condition, label) => {
    for (let i = 0; i < 100; i++) { if (await run(condition)) return; await pause(30); }
    throw Error(`Timed out: ${label}\nRenderer: ${JSON.stringify(await run('window.failures ?? []'))}`);
  };
  win.webContents.session.webRequest.onBeforeRequest((details, done) => {
    if (/^https?:/.test(details.url)) errors.push(`Unexpected network: ${details.url}`);
    done({ cancel: /^https?:/.test(details.url) });
  });
  await win.loadURL('data:text/html,<html><body><div id="root"></div></body></html>');
  const css = ['theme.css', 'app.css', 'windowMaterial.css', 'appearance.css']
    .map(file => readSourceFile(path.join(root, 'src/styles', file), 'utf8')).join('\n');
  const pageStyles = ['desktop/desktopCollection.css', 'desktop/recentConversationBar.css', 'assistant/assistantCharacter.css', 'settings/settingsDirectory.css']
    .map(file => readSourceFile(path.join(root, 'src/features', file), 'utf8')).join('\n');
  await win.webContents.insertCSS(css + '\n' + pageStyles);
  await run(`
    const { ipcRenderer } = require('electron');
    window.failures = [];
    addEventListener('error', event => failures.push(event.message));
    addEventListener('unhandledrejection', event => failures.push(String(event.reason)));
    const values = new Map();
    Object.defineProperty(window, 'localStorage', { value: {
      getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, String(value)),
      removeItem: key => values.delete(key),
    }});
    window.cardbushDesktop = {
      platform: ${JSON.stringify(process.platform)},
      isMaximized: async () => false,
      windowMenuContext: async () => ({}),
      setWindowTheme: (theme, options) => ipcRenderer.invoke('fixture:theme', theme, options),
      onWindowAppearanceChanged: callback => {
        const listener = (_event, state) => callback(state);
        ipcRenderer.on('fixture:appearance', listener);
        return () => ipcRenderer.removeListener('fixture:appearance', listener);
      },
    };
    const React = require(${JSON.stringify(require.resolve('react'))});
    const { createRoot } = require(${JSON.stringify(require.resolve('react-dom/client'))});
    const sourceRequire = require('node:module').createRequire(${JSON.stringify(path.join(root, 'package.json'))});
    const module = { exports: {} };
    new Function('require','module','exports', ${JSON.stringify(bundle)})(sourceRequire, module, module.exports);
    const views = module.exports, h = React.createElement, noop = () => {};
    function Preview() {
      const [theme, setTheme] = React.useState('dark');
      const [material, setMaterial] = React.useState('auto');
      const [themePreference, setThemePreference] = React.useState('dark');
      const [collapsed, setCollapsed] = React.useState(false);
      const [draft, setDraft] = React.useState('');
      const [settings, setSettings] = React.useState(false);
      window.openFixtureSettings = setSettings;
      window.changeAppearance = (nextTheme, nextMaterial = 'auto', nextPreference = nextTheme === 'bright' ? 'light' : nextTheme) => {
        setTheme(nextTheme); setMaterial(nextMaterial); setThemePreference(nextPreference);
      };
      views.useWindowAppearance(theme, themePreference === 'custom' ? 'dark' : themePreference, material, undefined, themePreference === 'custom' ? '#202124' : undefined);
      return h('div', { className: 'app ' + ('theme-' + theme), 'data-desktop-workspace': '', 'data-translucent-sidebar': 'true', 'data-window-material-preference': material, style: { '--sidebar-width':'252px', '--surface': themePreference === 'custom' ? '#202124' : undefined } },
        h(views.WindowFrame, { language:'zh', sidebarCollapsed:collapsed,
          actions:h(views.RecentConversationBar, {language:'zh', notices:[],openNotice:noop}),
          onBack:settings ? () => setSettings(false) : undefined, onError:error => failures.push(String(error)), menus:[{id:'view',label:'视图',items:[
            {id:'theme',label:'切换主题',onSelect:() => changeAppearance(theme === 'dark' ? 'bright' : 'dark', material)},
            {id:'material',label:'切换材质',onSelect:() => setMaterial(material === 'auto' ? 'solid' : 'auto')},
          ]}] }),
        h('main', { className:'desktop-shell' + (collapsed ? ' sidebar-is-collapsed' : ''), 'data-sidebar-layout':'docked','data-settings-visible':settings || undefined },
          h(views.WindowSidebarToggle, {language:'zh',collapsed,onToggle:() => setCollapsed(!collapsed)}),
          h(views.ChatSidebar, { language:'zh', section:'chat', activeConversationId:'', runningConversationIds:new Set(), attentionByConversation:{}, projects:[], conversations:[], changeReportsByConversation:{},
            assistantEntry:h(views.AssistantStageButton,{language:'zh',active:false,onOpen:noop}),
            workspaceNavigation:h(views.WorkspaceChatNavigation,{language:'zh', projectsActive:false, onProjects:noop, onNewChat:noop}),
            railCollapsed:collapsed, onSectionChange:noop, onConversationChange:noop, onCreateConversation:noop, onAddProject:noop, onProjectAction:noop, onDeleteConversation:noop,
            onRenameConversation:async()=>true, onOpenConversationChanges:noop, onOpenSettings:()=>setSettings(true) }),
          h('section', { className: settings ? 'settings-shell' : 'main-stage' }, h('div', { className:settings ? 'settings-content' : 'chat-panel' },
            h(views.TopBar, { title:settings ? '个性化' : '新会话', language:'zh', inspectorOpen:false, onToggleInspector:noop }),
            settings ? h('div', { style:{padding:32} }, '通过视图菜单切换玻璃 / 纯色与浅色 / 深色。') :
            h(views.WelcomeComposer, null, h(views.Composer, { language:'zh', draft, onDraftChange:setDraft, sending:false, stopping:false, guidanceDeliveryMode:'immediate', cancelEnabled:false,
              queuedMessageCount:0, queuedMessagePreview:'', queuedMessages:[], selectedModel:'preview', availableModels:[{id:'preview',provider:'preview',modelName:'CardBush 预览'}],
              goalAvailable:false, referencePlanAvailable:false, referencePlanMode:'off', permissionMode:'full-access', subagentPermissionRouting:'inherit', reasoningLevelAvailable:false, reasoningLevel:'medium', reasoningLevels:[],
              selectedProjectDir:'', availableProjects:[], skills:[], disabledSkillNames:new Set(), onProjectChange:async()=>{}, onToggleSkill:noop, onModelChange:noop, onReferencePlanModeChange:noop,
              onPermissionModeChange:noop, onSubagentPermissionRoutingChange:noop, onReasoningLevelChange:noop, onConfigureModels:noop, onEditQueuedMessage:noop, onGuideQueuedMessage:async()=>{},
              onRemoveQueuedMessage:noop, onSend:async()=>{}, onCancel:async()=>{} }))))));
    }
    createRoot(document.getElementById('root')).render(h(React.StrictMode, null, h(Preview)));
  `);
  await until("document.documentElement.dataset.windowMaterial === 'mica-alt' || document.documentElement.dataset.windowMaterial === 'none'", 'native acknowledgement');
  await pause(400);
  const nativeState = refresh();
  console.log('Native appearance:', JSON.stringify({ ...nativeState, background: win.getBackgroundColor(), gpu: app.getGPUFeatureStatus().gpu_compositing }));
  if (nativeState.material === 'mica-alt') {
    await until("document.documentElement.dataset.windowMaterial === 'mica-alt'", 'Mica');
    // Electron's getter serializes RGB for a normal HWND and drops alpha.
    assert.match(win.getBackgroundColor(), /^#000000(?:00)?$/);
    const paint = selector => run(`(() => {
      const computed = getComputedStyle(document.querySelector(${JSON.stringify(selector)}));
      const context = document.createElement('canvas').getContext('2d');
      context.fillStyle = computed.backgroundColor;
      context.fillRect(0, 0, 1, 1);
      return { alpha: context.getImageData(0, 0, 1, 1).data[3], image: computed.backgroundImage };
    })()`);
    const checkTransparency = async () => {
      for (const selector of ['html','body','#root','.app','.desktop-shell','.window-frame','.sidebar']) {
        const style = await paint(selector);
        assert.equal(style.image, 'none', `${selector} must not cover native material with a gradient`);
        assert.ok(style.alpha < 255, `${selector} must expose native material`);
      }
      const dark = await run("document.documentElement.dataset.startTheme === 'dark'");
      const tint = (await paint('.sidebar')).alpha;
      assert.ok(tint > 0, 'docked sidebar tints native Mica');
      assert.ok(Math.abs(tint - 255 * (dark ? .40 : .52)) <= 1, 'sidebar preserves Mica Alt visibility in both themes');
      assert.equal((await paint('.main-stage')).alpha, 255, 'the reading surface stays opaque');
    };
    await checkTransparency();
    await run("dispatchEvent(new Event('focus')); dispatchEvent(new Event('pageshow')); document.dispatchEvent(new Event('visibilitychange'))");
    await checkTransparency();
    // A stale completion must not reopen transparency after a newer selection.
    delayNext = true;
    await run("changeAppearance('bright')");
    await until("document.documentElement.dataset.startTheme === 'bright' && document.documentElement.dataset.windowMaterial === 'mica-alt'", 'light');
    await checkTransparency();
    reducedTransparency = true; refresh();
    await until("document.documentElement.dataset.windowMaterial === 'none'", 'newer system event');
    delayedReply?.();
    await pause(100);
    assert.equal(await run('document.documentElement.dataset.windowMaterial'), 'none', 'old reply cannot undo a newer system accessibility event');
    reducedTransparency = false; refresh();
    await until("document.documentElement.dataset.windowMaterial === 'mica-alt'", 'newer system restore');
    delayNext = true;
    await run("changeAppearance('dark')");
    await until("document.documentElement.dataset.startTheme === 'dark' && document.documentElement.dataset.windowMaterial === 'mica-alt'", 'pending dark reply');
    await run("changeAppearance('dark','solid')");
    await until("document.documentElement.dataset.windowMaterial === 'none'", 'solid');
    delayedReply?.();
    await pause(100);
    assert.equal(await run('document.documentElement.dataset.windowMaterial'), 'none');
    assert.equal(win.getBackgroundColor().toLowerCase(), backgrounds.dark);
    assert.equal((await paint('.sidebar')).alpha, 255, 'solid mode restores opaque navigation');
    assert.equal(await run("getComputedStyle(document.querySelector('.window-frame'),'::before').backdropFilter"), 'none');
    assert.equal(await run("!!document.querySelector('.recent-art-tint')"), false, 'the header has no simulated artwork backdrop');
    assert.equal(await run("getComputedStyle(document.querySelector('.main-stage')).backgroundImage"), 'none');
    await run("changeAppearance('dark')");
    await until("document.documentElement.dataset.windowMaterial === 'mica-alt'", 'restored');
    reducedTransparency = true; refresh();
    await until("document.documentElement.dataset.windowMaterial === 'none'", 'OS accessibility change');
    reducedTransparency = false; refresh();
    await until("document.documentElement.dataset.windowMaterial === 'mica-alt'", 'OS restored');
    await run("changeAppearance('dark','auto','custom')");
    await until("getComputedStyle(document.querySelector('.app')).getPropertyValue('--surface').trim() === '#202124' && document.documentElement.dataset.windowMaterial === 'mica-alt'", 'custom palette keeps native backdrop');
    await run("changeAppearance(\'dark\')");
    await until("document.documentElement.dataset.windowMaterial === 'mica-alt'", 'preview ready');
  }
  for (const theme of ['dark', 'bright']) {
    await run(`changeAppearance(${JSON.stringify(theme)}); openFixtureSettings(false)`);
    await until("!!document.querySelector('.main-stage')", 'home surface');
    await until(`document.documentElement.dataset.startTheme === ${JSON.stringify(theme)} && document.documentElement.dataset.windowMaterial === ${JSON.stringify(nativeState.material)}`, 'surface material acknowledgement');
    assert.equal(await run('getComputedStyle(document.documentElement).colorScheme'), theme === 'bright' ? 'light' : 'dark', 'native color scheme follows live theme changes');
    const homeSurface = await run("({radius:getComputedStyle(document.querySelector('.main-stage')).borderRadius, background:getComputedStyle(document.querySelector('.main-stage')).backgroundColor})");
    await run('openFixtureSettings(true)'); await until("!!document.querySelector('.settings-content')", 'settings surface');
    // Share the palette and corners; the conversation's right divider belongs to the inspector.
    const settingsSurface = await run("({radius:getComputedStyle(document.querySelector('.settings-content')).borderRadius, background:getComputedStyle(document.querySelector('.settings-content')).backgroundColor})");
    assert.deepEqual(settingsSurface, homeSurface, 'settings uses the same rounded surface as home');
    assert.equal(settingsSurface.radius, '0px', 'workspace pages fill the area below the title bar');
  }
  await run("openFixtureSettings(false); changeAppearance('dark')");
  if (!preview) await require('./helpers/window-titlebar-native.cjs')({ win, run, until, pause, root });
  assert.deepEqual(await run('failures'), []);
  assert.deepEqual(errors, []);
  console.log('Window appearance UI passed: native material, transparent ancestors, opaque reading surface, theme changes, stale replies, accessibility and special themes.');
  if (!preview) {
    win.destroy(); app.exit(0); return;
  }
  // The isolated data: page cannot resolve the production-relative logo URL.
  assert.ok(await run("document.querySelector('.new-chat-input [data-composer-input]') !== null"));
  await run("document.title = 'CardBush · 窗口材质预览'");
  win.show(); win.focus();
  win.on('closed', () => app.exit(0));
  console.log('Preview ready:', JSON.stringify({ visible:win.isVisible(), focused:win.isFocused(), source:win.getMediaSourceId() }));
}).catch(error => { console.error(error); app.exit(1); });
