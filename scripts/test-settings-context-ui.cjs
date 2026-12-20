const { readSourceFile } = require('./helpers/read-source-file.cjs');
// Real components in isolated Chromium; no product profile or external requests.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const root = path.resolve(__dirname, '..');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
app.disableHardwareAcceleration();

app.whenReady().then(async () => {
  const { build } = await import('vite');
  const result = await build({ configFile: false, logLevel: 'warn', plugins: [{
    name: 'settings-context-fixture',
    enforce: 'pre',
    resolveId: id => id.endsWith('__settings_context_test__.ts') ? '\0settings-context-fixture' : undefined,
    load: id => id === '\0settings-context-fixture' ? [
      'src/features/SettingsView.tsx', 'src/features/composer/Composer.tsx', 'src/features/chat/GitBranchMenu.tsx', 'src/features/chat/TaskWorkspaceBar.tsx',
      'src/features/settings/conversationStyle.ts', 'src/features/composer/ComposerReferenceContext.ts', 'src/features/conversationHost.ts',
      'src/features/settings/individuation.ts',
      'src/features/settings/SettingsHostContext.ts', 'src/features/settings/settingsNavigation.ts', 'src/i18n/index.ts',
      'src/features/appearance/appearancePreferences.ts', 'src/features/appearance/useAppearanceRuntime.ts',
      'src/features/notificationSound.ts',
      'src/features/shortcuts/keyboardShortcuts.ts',
      'src/components/WindowFrame.tsx', 'src/components/WindowSidebarToggle.tsx', 'src/components/SidebarResizer.tsx',
      'src/components/GlobalTooltip.tsx',
      'src/hooks/useSoftPanelPresence.ts', 'src/features/sidebar/ChatSidebar.tsx',
    ].map(file => `export * from ${JSON.stringify(path.join(root, file))};`).join('\n')
      : undefined,
  }], build: { write: false, minify: false,
    lib: { entry: path.join(root, '__settings_context_test__.ts'), formats: ['cjs'] },
    rolldownOptions: { external: /^react(?:-dom)?(?:\/|$)/, output: { codeSplitting: false } },
  } });
  const bundle = (Array.isArray(result) ? result : [result]).flatMap(item => item.output).find(item => item.type === 'chunk').code;
  const win = new BrowserWindow({ show: false, width: 1200, height: 850,
    webPreferences: { nodeIntegration: true, contextIsolation: false, offscreen: true, backgroundThrottling: false, partition: 'settings-context-test' } });
  const capture = win.webContents.capturePage.bind(win.webContents);
  win.webContents.capturePage = async (rect, options) => {
    for (let attempt = 0; ; attempt++) {
      try { return await capture(rect, { stayHidden: true, ...options }); }
      catch (error) {
        if (attempt >= 2 || !String(error).includes('UnknownVizError')) throw error;
        // A hidden offscreen surface may be between compositor frames after resize.
        win.webContents.invalidate(); await pause(120);
      }
    }
  };
  const errors = [];
  win.webContents.session.webRequest.onBeforeRequest((details, done) => {
    const external = /^https?:/.test(details.url);
    if (external) errors.push('Unexpected network request: ' + details.url);
    done({ cancel: external });
  });
  const run = async code => { try { return await win.webContents.executeJavaScript(code); } catch (error) { console.error('Renderer evaluation failed:', code.slice(0, 800)); throw error; } };
  const until = async code => {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (await run(code)) return;
      await pause(25);
    }
    throw Error('Timed out: ' + code + '\n' + await run('document.body.innerText') + '\nRenderer errors: ' + JSON.stringify(await run('failures')));
  };
  const tap = async selector => {
    await until('!!document.querySelector(' + JSON.stringify(selector) + ')');
    await run('document.querySelector(' + JSON.stringify(selector) + ').click(); void 0');
  };
  const overview = async () => {
    if (await run("!!document.querySelector('[data-settings-overview]')")) await tap('[data-settings-overview]');
    await until("!!document.querySelector('.settings-directory')");
  };
  const goTo = async id => {
    const leaf = '[data-settings-section="' + id + '"]';
    if (!await run('!!document.querySelector(' + JSON.stringify(leaf) + ')')) {
      await overview();
      if (await run('!!document.querySelector(' + JSON.stringify('.settings-directory [data-settings-target="' + id + '"]') + ')')) {
        await tap('.settings-directory [data-settings-target="' + id + '"]');
      } else {
        if (await run("!!document.querySelector('.settings-search button')")) await tap('.settings-search button');
        const group = await run('views.settingsDestination(' + JSON.stringify(id) + ').category.id');
        await tap('[data-settings-target="' + group + '"]');
      }
    }
    await until('!!document.querySelector(' + JSON.stringify(leaf) + ')');
    if (!await run('document.querySelector(' + JSON.stringify(leaf) + ').getAttribute("aria-expanded")==="true"')) await tap(leaf);
  };
  const click = async label => {
    const id = await run('document.querySelector(".settings-shell:not(.settings-inactive)") && Object.keys(views.settingsLabels).find(id => views.uiText(settingsProps.language)(views.settingsLabels[id]) === ' + JSON.stringify(label) + ')');
    if (id) return goTo(id);
    return run('Array.from(document.querySelectorAll("button")).find(button => button.checkVisibility() && button.textContent.trim() === ' + JSON.stringify(label) + ').click()');
  };
  const choose = async (selector, value) => {
    await run(`document.querySelector(${JSON.stringify(selector)}).click()`);
    await until("!!document.querySelector('.settings-dropdown-popover:popover-open')");
    await run(`Array.from(document.querySelectorAll('.settings-dropdown-popover:popover-open [role=option]')).find(option => option.value === ${JSON.stringify(value)}).click()`);
  };
  const edit = (selector, value, textarea = false) => run(`(() => {
    const input = document.querySelector(${JSON.stringify(selector)});
    Object.getOwnPropertyDescriptor(${textarea ? 'HTMLTextAreaElement' : 'HTMLInputElement'}.prototype, 'value').set.call(input, ${JSON.stringify(value)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  try {
    await win.loadURL('data:text/html,<html><body><div id="root"></div></body></html>');
    const componentCss = (Array.isArray(result) ? result : [result]).flatMap(item => item.output)
      .filter(item => item.type === 'asset' && item.fileName.endsWith('.css')).map(item => String(item.source)).join('\n');
    await win.webContents.insertCSS(componentCss + '\n' + ['src/styles/theme.css', 'src/styles/app.css', 'src/styles/appearance.css'].map(file => readSourceFile(path.join(root, file), 'utf8')).join('\n'));
    await run(`
      window.failures = []; window.usageReads = 0;
      crypto.randomUUID = require('node:crypto').randomUUID;
      window.usageFixture = { startedAt:'2025-09-12T00:00:00Z', promptTokens:59446000, completionTokens:515000, totalTokens:59961000,
        promptCacheHitTokens:0, promptCacheMissTokens:59446000, requestCount:206, conversationCount:38, activeDays:38, longestStreak:38,
        activity:Array.from({length:38}, (_, index) => {const day = new Date(); day.setDate(day.getDate() - index); return {date:[day.getFullYear(), String(day.getMonth()+1).padStart(2,'0'), String(day.getDate()).padStart(2,'0')].join('-'), tokens:(1 + index % 8) * 25103, requests:1};}) };
      addEventListener('error', event => failures.push(event.message));
      addEventListener('unhandledrejection', event => failures.push(String(event.reason)));
      for (const name of ['localStorage', 'sessionStorage']) {
        const values = new Map();
        Object.defineProperty(window, name, { value: { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, String(value)), removeItem: key => values.delete(key) } });
      }
      const React = require(${JSON.stringify(require.resolve('react'))});
      const { createRoot } = require(${JSON.stringify(require.resolve('react-dom/client'))});
      const sourceRequire = require('node:module').createRequire(${JSON.stringify(path.join(root, 'package.json'))});
      const module = { exports: {} };
      new Function('require', 'module', 'exports', ${JSON.stringify(bundle)})(sourceRequire, module, module.exports);
      const views = module.exports, h = React.createElement, reactRoot = createRoot(document.getElementById('root'));
      window.file = { path: 'C:/Users/fixture/AppData/Roaming/cardbush/AGENTS.md', content: '请使用中文，并核对交付结果。', revision: 'one' };
      window.failSave = false; window.checkouts = []; window.proxyWrites = []; window.proxyFail = false;
      window.cardbushDesktop = {
        setProxy: async value => { if (proxyFail) throw Error('fixture proxy apply failed'); proxyWrites.push(structuredClone(value)); },
        productHostCommand: async command => {
          if (!command.kind.startsWith('sandbox.')) throw Error('Unexpected fixture command: ' + command.kind);
          sandboxCalls.push(command.kind);
          if (command.kind === 'sandbox.install') { if (sandboxFail) throw Error('fixture install denied'); sandboxStatus = { ...sandboxStatus, state:'ready', installed:true, enabled:true, canInstall:false }; }
          if (command.kind === 'sandbox.update') sandboxStatus = { ...sandboxStatus, enabled:command.enabled };
          return { protocol:'cardbush.product_host_ipc.v1', ok:true, value:structuredClone(sandboxStatus) };
        },
        usageStatistics: async () => { usageReads++; return structuredClone(usageFixture); },
        readGlobalInstructions: async () => ({ ...file }),
        saveGlobalInstructions: async (content, revision) => {
          if (failSave) throw Error('fixture disk write failed');
          if (revision !== file.revision) throw Error('AGENTS.md changed; reload it before saving.');
          file = { ...file, content, revision: revision + '-saved' }; return { ...file };
        },
        gitInfo: async () => ({ branch: 'main' }), gitBranches: async () => ['main', 'preview'],
        gitCheckout: async (root, branch) => { checkouts.push({ root, branch }); return { branch }; },
      };
      window.sandboxCalls = []; window.sandboxFail = false;
      window.sandboxStatus = { platform:'linux', state:'missing', installed:false, enabled:false, managed:false, canInstall:true, installer:'fixture' };
      const noop = () => {};
      window.fixtureModel = { id: 'fixture', provider: 'deepseek', modelName: 'deepseek-v4.1-flash-expires-on-0910', baseUrl: 'https://api.deepseek.com', apiKey: '', hasApiKey: true, maxContextTokens: 400000, maxCompletionTokens: 128000 };
      window.settingsProps = { active: true, onReady: noop, language: 'zh', languageMode: 'zh', systemLanguage: 'zh', themePreference: 'dark',
        settings: { conversationStyle: views.readConversationStyle(), managedModelConfigs: [fixtureModel, { ...fixtureModel, id: 'vision', modelName: 'deepseek-v4-flash-vision-exp' }], terminal: { runtime: 'powershell' }, browser: {}, proxy: { mode:'none', httpProxy:'', httpsProxy:'', noProxy:'' }, thinking: {visible:true}, guidance: {deliveryMode:'queue'}, user: {}, font: {} },
        selectedModel: 'fixture', availableModels: [fixtureModel], backendCapabilities: {terminalRuntimes:['powershell','wsl'], runtimeAssetResetCategories:[], browserPrivacyMode:false, reasoningStream:true}, runtimeBusy: false, conversations: [], skills: [], disabledSkillNames: new Set(),
        initialSection: 'instructions', initialPluginTab: 'plugins',
        windowMaterial: 'auto', onWindowMaterialChange: value => { settingsProps.windowMaterial = value; renderSettings(); },
        onThemePreferenceChange: value => { settingsProps.themePreference = value; renderSettings(); },
        onLanguageModeChange: value => { settingsProps.languageMode = value; renderSettings(); },
        onSettingsChange: fn => { settingsProps.settings = fn(settingsProps.settings); localStorage.setItem(views.APPEARANCE_STORAGE_KEY, JSON.stringify(views.normalizeAppearance(settingsProps.settings.appearance))); views.saveConversationStyle(settingsProps.settings.conversationStyle); renderSettings(); }, onUseModel: noop, onSidebarWidthChange: noop,
        onToggleSkill: noop, onReloadSkills: async () => [], onLoadSkillDetail: async () => null,
        visualInputAvailable: true, visualInputEnabled: false, onVisualInputEnabledChange: value => { settingsProps.visualInputEnabled = value; renderSettings(); },
      };
      function SettingsLayout() {
        const [collapsed, setCollapsed] = React.useState(false);
        const [width, setWidth] = React.useState(272);
        const [active, setActive] = React.useState(true);
        window.settingsSidebarState = { collapsed, width, active };
        window.setSettingsActive = setActive;
        window.restoreSidebarWidth = () => setWidth(272);
        const appearance = views.normalizeAppearance(settingsProps.settings.appearance);
        const theme = window.settingsTheme || (settingsProps.themePreference === 'light' ? 'bright' : settingsProps.themePreference === 'dark' ? 'dark' : matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'bright');
        views.useAppearanceRuntime(appearance);
        const variables = views.appearanceVariables(appearance, theme, settingsProps.settings.importedThemeStyle, settingsProps.settings.font.family);
        return h('div', { className: 'app theme-' + theme, 'data-translucent-sidebar': appearance.translucentSidebar, 'data-pointer-cursor': appearance.pointerCursor, 'data-diff-indicators': appearance.diffIndicators, style: { width: '100vw', height: '100vh', minWidth: 0, '--sidebar-width': width + 'px', ...variables } },
          h(views.GlobalTooltip),
          h('header', { className: 'window-frame window-drag' }, h(views.WindowBackButton, { language:'zh', fallback:active ? ()=>setActive(false) : undefined })),
          h('main', { className: 'desktop-shell' + (collapsed ? ' sidebar-is-collapsed' : ''), 'data-settings-visible':active || undefined, 'data-sidebar-layout':innerWidth <= 760 ? 'drawer' : 'docked' },
            h(views.WindowSidebarToggle, { language:'zh', collapsed, onToggle:() => setCollapsed(value => !value) }),
            h(views.ChatSidebar, { showSessionGroups:true, railCollapsed:collapsed, onExpandRail:() => setCollapsed(false),
              language:'zh', section:'chat', activeConversationId:'', projects:settingsProps.projects || [], conversations:settingsProps.conversations, changeReportsByConversation:{},
              onSectionChange:noop, onConversationChange:id => window.sidebarOpenedConversations?.push(id), onCreateConversation:noop, onAddProject:noop,
              onProjectAction:(action, project) => settingsProps.onProjectAction?.(action, project), onDeleteConversation:noop, onRenameConversation:noop, onOpenConversationChanges:noop,
              onOpenSettings:() => setActive(true),
              onOpenArchives:() => { settingsProps.initialSection = 'cache'; setActive(true); renderSettings(); },
            }),
            !collapsed && h(views.SidebarResizer, { key:active ? 'settings' : 'workspace', language:'zh', width, onWidthChange:setWidth,
              onCollapse:() => setCollapsed(true) }),
            h(views.SettingsView,{...settingsProps,active}),
            h('section', { className:'main-stage' }, h('button', { onClick:() => setActive(true) }, '打开设置'))));
      }
      window.renderSettings = () => reactRoot.render(h(SettingsLayout));
      window.composerProps = { language: 'zh', draft: '', onDraftChange: noop, sending: false, selectedModel: 'fixture', availableModels: [fixtureModel],
        referencePlanAvailable: true, referencePlanMode: 'auto', permissionMode: 'ask_for_approval', subagentPermissionRouting: 'user', reasoningLevelAvailable: false, reasoningLevel: 'high', reasoningLevels: [],
        onModelChange: noop, onReferencePlanModeChange: value => { composerProps.referencePlanMode = value; renderComposer(); }, onPermissionModeChange: noop, onSubagentPermissionRoutingChange: noop,
        onReasoningLevelChange: noop, onSend: async () => {}, onCancel: async () => {}, skills: [{ name: 'Fixture skill', path: 'C:/fixture/skills/fixture/SKILL.md', description: 'Retained skill', descriptionZh: '保留的技能' }], disabledSkillNames: new Set(), onConfigureModels: noop, onToggleSkill: noop };
      window.styleFixture = views; window.composerSession = ''; window.composerHost = undefined;
      window.renderComposer = () => reactRoot.render(h('div', { className: 'app theme-dark', style: { minWidth: 0, width: '100vw', height: '100vh', display: 'flex', alignItems: 'end', padding: '36px' } }, h(views.ConversationHostContext.Provider, { value: composerHost }, h(views.ComposerReferenceContext.Provider, { value: {sessionId:composerSession, browserTabs:[], messages:[]} }, h(views.Composer, composerProps)))));
      window.renderWorkspace = busy => reactRoot.render(h(views.TaskWorkspaceBar, { sessionId: '', projectDir: 'D:/fixture', language: 'zh', busy, gitAvailable: true, onChanged: async () => {} }));
      window.renderGit = disabled => reactRoot.render(h(views.GitBranchMenu, { language: 'zh', activeProjectDir: 'D:/fixture', disabled }));
      renderSettings();
    `);
    await until("document.querySelector('#global-agent-instructions')?.value.includes('中文')");
    if (process.env.CARDBUSH_SETTINGS_CASE === 'navigation') {
      await overview();
      assert.equal(await run("document.querySelectorAll('.settings-directory > button').length"), 6);
      assert.equal(await run("document.querySelectorAll('.sidebar').length"), 1);
      await run("document.querySelector('.settings-search input').focus()");
      await edit('.settings-search input', '缓存');
      await until("!!document.querySelector('.settings-directory [data-settings-target=cache]')");
      // Chromium's native search cancel button is not exposed in the DOM.
      const inputEnd = await run(`(() => {
        const box = document.querySelector('.settings-search input').getBoundingClientRect();
        return { x: Math.floor(box.right - 6), y: Math.floor(box.top + box.height / 2) };
      })()`);
      win.webContents.sendInputEvent({ type: 'mouseMove', ...inputEnd });
      await pause(80);
      for (const type of ['mouseDown', 'mouseUp']) win.webContents.sendInputEvent({ type, ...inputEnd, button: 'left', clickCount: 1 });
      await pause(80);
      assert.equal(await run("document.querySelector('.settings-search input').value"), '缓存', 'clicking inside search must not hit a second clear button');
      const clearLabel = await run("views.uiText(settingsProps.language)('settingsView.clearSearch')");
      assert.deepEqual(await run("Array.from(document.querySelectorAll('.settings-search button'), b => b.getAttribute('aria-label'))"), [clearLabel]);
      await run("document.querySelector('.settings-search button').focus()");
      await tap('.settings-search button');
      await until("document.querySelector('.settings-search input').value === '' && !document.querySelector('.settings-search button')");
      assert.equal(await run("document.activeElement === document.querySelector('.settings-search input')"), true, 'clearing returns focus to search');
      assert.equal(await run("document.querySelectorAll('.settings-directory > button').length"), 6);
      await edit('.settings-search input', 'Python');
      await until("!!document.querySelector('.settings-search-empty')");
      await tap('.settings-search button');
      await tap('[data-settings-target=environment]');
      assert.deepEqual(await run("Array.from(document.querySelectorAll('[data-settings-section]'), b => b.dataset.settingsSection)"), ['runtime','terminal'], 'no empty section without a desktop runtime manager');
      await overview();
      await tap('[data-settings-target=preferences]');
      await choose('[name=language-mode] + [role=combobox]', 'system');
      await choose('[name=guidance-delivery-mode] + [role=combobox]', 'immediate');
      await tap('[data-settings-section=general]'); await tap('[data-settings-section=general]');
      assert.equal(await run("document.querySelector('[name=guidance-delivery-mode]').value"), 'immediate');
      await click('通知'); await until("!!document.querySelector('#notification-sound-volume')");
      await overview(); await edit('.settings-search input', '语言');
      await until("!!document.querySelector('.settings-directory [data-settings-target=general]')");
      await edit('.settings-search input', '没有这项设置'); await until("!!document.querySelector('.settings-search-empty')");
      await run("setSettingsActive(false)"); await until("!!document.querySelector('.settings-inactive')");
      await run("settingsProps.initialSection='overview';setSettingsActive(true);renderSettings()");
      await until("document.querySelector('.settings-search input')?.value === ''");
      await run("settingsProps.initialSection='shortcuts';renderSettings()");
      await until("document.querySelector('[data-settings-section=shortcuts]')?.getAttribute('aria-expanded')==='true'");
      assert.deepEqual(await run('failures'), []); assert.deepEqual(errors, []);
      console.log('Settings directory, disclosure state, search, reopening and direct destinations passed.');
      win.destroy(); app.exit(0); return;
    }
    if (process.env.CARDBUSH_SETTINGS_CASE === 'version') {
      const expectedVersion = process.env.VITE_CARDBUSH_APP_VERSION || require('../package.json').version;
      await run(`Object.defineProperty(navigator, 'clipboard', { configurable:true,
        value:{ writeText:async value => { window.copiedEnvironment=value; } } });
        void 0;`);
      await goTo('diagnostics');
      for (const language of ['zh', 'en']) {
        const label = language === 'zh' ? '版本' : 'Version';
        await run(`settingsProps.language=${JSON.stringify(language)}; window.copiedEnvironment=''; renderSettings();`);
        const displayedVersion = `[...document.querySelectorAll('.info-row')].find(row=>row.querySelector('span')?.textContent===${JSON.stringify(label)})?.querySelector('strong')?.textContent`;
        await until(`${displayedVersion}===${JSON.stringify(expectedVersion)}`);
        await click(language === 'zh' ? '复制环境信息' : 'Copy environment');
        await until('!!window.copiedEnvironment');
        assert.equal(await run('copiedEnvironment.split("\\n")[0]'), `CARDBUSH_VERSION=${expectedVersion}`);
      }
      assert.deepEqual(await run('failures'), []); assert.deepEqual(errors, []);
      console.log(`About version UI passed: ${expectedVersion}, Chinese/English display and copied environment.`);
      win.destroy(); app.exit(0); return;
    }
    if (process.env.CARDBUSH_SETTINGS_CASE === 'layout') {
      await require('./helpers/settings-unified-layout.cjs')({ run, until, goTo, click, pause, window: win, root });
      assert.deepEqual(await run('failures'), []); assert.deepEqual(errors, []);
      win.destroy(); app.exit(0); return;
    }
    if (process.env.CARDBUSH_SETTINGS_CASE === 'styles') {
      await require('./helpers/settings-conversation-styles.cjs')({ run, until, click, choose, edit, pause, window: win, root });
      assert.deepEqual(await run('failures'), []); assert.deepEqual(errors, []);
      console.log('Conversation styles UI passed: library CRUD, migration, defaults, chat scopes, command selection, language and narrow layout.');
      return;
    }
    if (process.env.CARDBUSH_SETTINGS_CASE === 'individuation') {
      await goTo('summary_for_user');
      await until("!!document.querySelector('.summary-settings')");
      const checkbox = title => `Array.from(document.querySelectorAll('.settings-switch')).find(label => label.querySelector('strong').textContent === ${JSON.stringify(title)}).querySelector('input')`;
      const habitTitle = await run("views.uiText(settingsProps.language)('settingsSummaryPanel.rememberAndUseHabits')");
      const predictionTitle = await run("views.uiText(settingsProps.language)('settingsSummaryPanel.predictUserMessages')");
      for (const title of [habitTitle, predictionTitle]) assert.equal(await run(`${checkbox(title)}.checked`), false);
      await run(`${checkbox(habitTitle)}.click()`);
      await until('settingsProps.settings.individuation?.habits === true');
      assert.equal(await run(`${checkbox(predictionTitle)}.checked`), false);
      await run(`${checkbox(predictionTitle)}.click()`);
      await until('settingsProps.settings.individuation?.predictions === true');
      await run(`${checkbox(habitTitle)}.click()`);
      await until('settingsProps.settings.individuation?.habits === false');
      await run('styleFixture.saveIndividuation(settingsProps.settings.individuation); settingsProps.settings.individuation=styleFixture.readIndividuation(); renderSettings()');
      assert.deepEqual(await run('settingsProps.settings.individuation'), {
        habits: false, predictions: true, eventTokenThreshold:10000, habitTokenThreshold:10000, recallMode:'context',
      });
      fs.mkdirSync(path.join(root, 'tmp'), { recursive: true });
      fs.writeFileSync(path.join(root, 'tmp/settings-individuation.png'), (await win.webContents.capturePage()).toPNG());
      await run("settingsProps.language='en'; renderSettings()");
      await until("document.body.innerText.includes(views.uiText(settingsProps.language)(views.settingsLabels.summary_for_user))");
      const englishPredictionTitle = await run("views.uiText(settingsProps.language)('settingsSummaryPanel.predictUserMessages')");
      assert.notEqual(englishPredictionTitle, predictionTitle);
      assert.equal(await run(`${checkbox(englishPredictionTitle)}.checked`), true);
      assert.deepEqual(await run('failures'), []); assert.deepEqual(errors, []);
      console.log('Individuation settings UI passed: default off, independent switches, persistence and bilingual labels.');
      win.destroy(); app.exit(0); return;
    }
    if (process.env.CARDBUSH_SETTINGS_CASE === 'appearance') {
      // The offscreen window never receives OS focus. Let Chromium apply its
      // normal :focus and :focus-visible rules to real mouse and Tab events.
      const debuggerClient = win.webContents.debugger;
      debuggerClient.attach();
      try {
        await debuggerClient.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
        await require('./helpers/settings-appearance.cjs')({ run, until, click, choose, edit, pause, window: win, root });
      } finally { debuggerClient.detach(); }
      assert.deepEqual(await run('failures'), []); assert.deepEqual(errors, []);
      console.log('Appearance UI passed: live palettes/fonts/sizes, independent modes, persistence, motion, diff indicators, pointer, reset and responsive layout.');
      return;
    }
    if (process.env.CARDBUSH_SETTINGS_CASE === 'notification-sound') {
      await run('window.notificationSoundTest = views; void 0');
      await require('./helpers/settings-notification-sound.cjs')({ run, until, overview, click, edit, window: win, root });
      assert.deepEqual(await run('failures'), []); assert.deepEqual(errors, []);
      return;
    }
    if (process.env.CARDBUSH_SETTINGS_CASE === 'plugin-runtimes') {
      await run(`
        window.runtimeRequests = [];
        const installed = [{kind:'node',versions:[]},{kind:'python',versions:[]}];
        window.cardbushDesktop.managePluginRuntime = async (action, kind, version) => {
          runtimeRequests.push([action,kind,version]);
          const item = installed.find(r => r.kind === kind);
          if (action === 'install') { item.active='3.12.1'; item.versions=[item.active]; }
          if (action === 'update') { item.active='3.12.2'; item.versions.push(item.active); }
          if (action === 'use') item.active=version;
          return structuredClone(installed);
        };
        void 0;
      `);
      await goTo('runtime');
      assert.deepEqual(await run("Array.from(document.querySelectorAll('[data-settings-section]'), el => el.dataset.settingsSection)"),
        ['runtime', 'terminal', 'plugin-runtimes']);
      assert.deepEqual(await run('runtimeRequests'), [], 'sandbox checks do not load managed runtimes');
      await goTo('terminal');
      assert.deepEqual(await run("Array.from(document.querySelectorAll('[name=terminal-runtime]'), e=>e.value)"), ['powershell', 'wsl']);
      await tap('[name=terminal-runtime][value=wsl]');
      await until("settingsProps.settings.terminal.runtime === 'wsl'");
      assert.deepEqual(await run('runtimeRequests'), [], 'terminal selection does not load managed runtimes');
      await overview();
      await edit('.settings-search input', '运行环境');
      await until("document.querySelector('.settings-directory button:only-child')?.dataset.settingsTarget === 'environment'");
      for (const keyword of ['Python', 'Node.js', '插件运行环境']) {
        await edit('.settings-search input', keyword);
        await until("!!document.querySelector('[data-settings-target=plugin-runtimes]')");
        assert.equal(await run("document.querySelectorAll('.settings-directory button').length"), 1, keyword);
      }
      await tap('[data-settings-target=plugin-runtimes]');
      await until("runtimeRequests.length > 0 && !!document.querySelector('[data-runtime=python] input[type=text]')");
      assert.equal(await run("!!document.querySelector('.settings-sandbox-status, [name=terminal-runtime]')"),false,'deep link mounts only the selected controls');
      await edit('[data-runtime=python] input[type=text]', '3..12');
      await until("!!document.querySelector('[data-runtime=python] button:disabled') && !!document.querySelector('[data-runtime=python] [role=alert]')");
      await edit('[data-runtime=python] input[type=text]', '');
      await until("!document.querySelector('[data-runtime=python] button:disabled')");
      assert.ok(await run("runtimeRequests.every(r => r[0] === 'list')"));
      await click('安装并使用');
      await until("!!document.querySelector('[name=plugin-runtime-python]') || document.querySelector('.settings-content')?.textContent.includes('3.12.1')");
      await click('更新当前系列');
      await until("document.querySelector('.settings-content')?.textContent.includes('3.12.2')");
      assert.ok(await run("runtimeRequests.some(r=>r[0]==='update' && r[1]==='python')"));
      await choose('[name=plugin-runtime-python] + [role=combobox]', '3.12.1');
      await until("document.querySelector('[name=plugin-runtime-python]')?.value === '3.12.1'");
      assert.ok(await run("runtimeRequests.some(r=>r[0]==='use' && r[1]==='python' && r[2]==='3.12.1')"));
      await edit('[data-runtime=node] input[type=text]', '24');
      await tap('[data-runtime=node] button.secondary-button');
      await until("runtimeRequests.some(r=>r[0]==='install' && r[1]==='node' && r[2]==='24')");
      assert.deepEqual(await run("runtimeRequests.filter(r=>r[0]==='install').map(r=>r[1])"),['python','node']);
      assert.deepEqual(await run('failures'), []); assert.deepEqual(errors, []);
      console.log('Plugin runtime settings passed: offline opening, explicit installation, update and switching back.');
      return;
    }
    if (process.env.CARDBUSH_SETTINGS_CASE === 'sandbox') {
      await goTo('runtime');
      await until("document.querySelector('.settings-sandbox-status')?.textContent === '未安装'");
      assert.deepEqual(await run('sandboxCalls'), ['sandbox.get'], 'opening settings must never install');
      await run('sandboxStatus.canInstall = false'); await click('重新检测');
      await until("document.querySelector('.settings-content')?.textContent.includes('未检测到支持的安装方式')");
      assert.equal(await run("Array.from(document.querySelectorAll('button')).find(b => b.textContent === '安装沙盒')?.disabled"), true, 'unsupported installation keeps a visible disabled button');
      await click('安装沙盒');
      assert.equal(await run("sandboxCalls.includes('sandbox.install')"), false);
      await run('sandboxStatus.canInstall = true'); await click('重新检测');
      await until("Array.from(document.querySelectorAll('button')).find(b => b.textContent === '安装沙盒')?.disabled === false");
      await run('sandboxFail = true'); await click('安装沙盒');
      await until("document.querySelector('.settings-card:has(.settings-sandbox-status) [role=alert]')?.textContent.includes('fixture install denied')");
      assert.equal(await run('sandboxStatus.enabled'), false);
      await run('sandboxFail = false'); await click('安装沙盒');
      await until("document.querySelector('.settings-sandbox-status')?.textContent.includes('已启用')");
      assert.equal(await run("document.querySelector('.settings-switch input').checked"), true);
      await run("document.querySelector('.settings-switch input').click()");
      await until("document.querySelector('.settings-sandbox-status')?.textContent.includes('已关闭')");
      await click('重新检测');
      await until("!Array.from(document.querySelectorAll('button')).find(b => b.textContent === '重新检测')?.disabled");
      assert.equal(await run('sandboxStatus.enabled'), false);
      await run("settingsProps.agentId='legacy-route'; settingsProps.agentConnections=[{id:'legacy-route',name:'Old route'}]; settingsProps.initialSection='runtime'; renderSettings()");
      await until("!!document.querySelector('.settings-sandbox-status')");
      assert.equal(await run("document.querySelector('.settings-target')===null"),true);
      assert.equal(await run("document.querySelector('.settings-switch input').disabled"),false,'shared settings retain the local policy control');
      assert.deepEqual(await run('failures'), []); assert.deepEqual(errors, []);
      console.log('Sandbox settings UI passed: detection-only opening, explicit install, failure retention, automatic enable, opt-out, shared remote page and managed policy.');
      return;
    }
    if (process.env.CARDBUSH_SETTINGS_CASE === 'agents') {
      fs.mkdirSync(path.join(root, 'tmp'), { recursive: true });
      await require('./helpers/settings-agents.cjs')({ run, until, click, choose, edit, window: win, root });
      assert.deepEqual(await run('failures'), []); assert.deepEqual(errors, []);
      win.destroy(); app.exit(0); return;
    }
    if (process.env.CARDBUSH_SETTINGS_CASE === 'mcp-dialog') {
      await require('./helpers/settings-mcp-dialog.cjs')({ run, until, click, edit, choose, window: win, root });
      assert.deepEqual(await run('failures'), []); assert.deepEqual(errors, []);
      return;
    }
    if (process.env.CARDBUSH_SETTINGS_CASE === 'updates') {
      await require('./helpers/settings-updates.cjs')({ run, until, goTo, edit, tap });
      assert.deepEqual(await run('failures'), []); assert.deepEqual(errors, []);
      win.destroy(); app.exit(0); return;
    }
    if (process.env.CARDBUSH_SETTINGS_CASE === 'models') {
      fs.mkdirSync(path.join(root, 'tmp'), { recursive: true });
      await require('./helpers/settings-models.cjs')({ run, until, click, edit, window: win, root });
      assert.deepEqual(await run('failures'), []); assert.deepEqual(errors, []);
      win.destroy(); app.exit(0); return;
    }
    if (process.env.CARDBUSH_SETTINGS_CASE === 'archives') {
      fs.mkdirSync(path.join(root, 'tmp'), { recursive: true });
      await require('./helpers/settings-archives.cjs')({ run, until, window: win, root, click, edit });
      assert.deepEqual(await run('failures'), []);
      assert.deepEqual(errors, []);
      win.destroy(); app.exit(0); return;
    }
    if (process.env.CARDBUSH_SETTINGS_CASE === 'maintenance') {
      fs.mkdirSync(path.join(root, 'tmp'), { recursive: true });
      await require('./helpers/settings-maintenance.cjs')({ run, until, window: win, root, click });
      win.destroy(); app.exit(0); return;
    }
    await require('./helpers/settings-sidebar.cjs')({ run, until, pause, window: win, root, goTo, overview });
    await edit('#global-agent-instructions', '全局偏好：先确认事实。', true);
    await run('failSave = true'); await click('保存');
    await until("document.querySelector('[role=alert]')?.textContent.includes('disk write failed')");
    assert.equal(await run('file.content'), '请使用中文，并核对交付结果。');
    assert.equal(await run("document.querySelector('#global-agent-instructions').value"), '全局偏好：先确认事实。');
    await run('failSave = false'); await click('保存');
    await until("document.querySelector('[role=status]')?.textContent.includes('已保存')");
    assert.equal(await run('file.content'), '全局偏好：先确认事实。');
    fs.mkdirSync(path.join(root, 'tmp'), { recursive: true });
    fs.writeFileSync(path.join(root, 'tmp/settings-global-instructions.png'), (await win.webContents.capturePage()).toPNG());

    await require('./helpers/settings-conversation-styles.cjs')({ run, until, click, choose, edit, pause, window: win, root });
    await run('renderSettings()');
    await until("!!document.querySelector('.settings-content')");

    await overview();
    const categoryIds = ['preferences', 'personal', 'connections', 'tools', 'environment', 'data'];
    const directoryIds = "Array.from(document.querySelectorAll('.settings-directory [data-settings-target]'), el => el.dataset.settingsTarget)";
    assert.deepEqual(await run(directoryIds), categoryIds, 'all six categories are reachable');
    await click('快捷键');
    await until("document.querySelectorAll('[data-shortcut-row]').length === views.shortcutDefinitions.length");
    assert.deepEqual(await run("Array.from(document.querySelectorAll('[data-shortcut-row]'), item => item.dataset.shortcutRow).sort()"), await run("views.shortcutDefinitions.map(item => item.id).sort()"), 'all registered shortcuts are configurable without duplicate rows');
    assert.equal(await run("document.querySelector('[data-settings-section=shortcuts][aria-expanded=true] strong').textContent.trim()"), '快捷键');
    await pause(100);
    fs.writeFileSync(path.join(root, 'tmp/settings-keyboard-full.png'), (await win.webContents.capturePage()).toPNG());
    assert.equal(await run("document.querySelector('.usage-stat-grid')"), null, 'personalization does not load usage statistics');
    assert.equal(await run('usageReads'), 0, 'unrelated pages must not fetch the full usage history');
    assert.equal(await run("document.querySelector('[name=theme-mode]')"), null, 'appearance is separate from conversation preferences');
    await overview(); await edit('.settings-search input', '浏览器');
    await until("document.querySelectorAll('.settings-directory button').length === 2");
    assert.deepEqual(await run("Array.from(document.querySelectorAll('.settings-directory button'), item => item.dataset.settingsTarget)"), ['mcp', 'browser'], 'browser search includes its dedicated settings and plugins');
    await click('插件');
    await until("document.querySelector('[data-settings-section=mcp]')?.getAttribute('aria-expanded')==='true'");
    assert.equal(await run("document.querySelector('.settings-search input')"), null);
    await click('网络代理');
    await until("!!document.querySelector('#proxy-panel-models .settings-dropdown-trigger')");
    await choose('#proxy-panel-models .settings-dropdown-trigger', 'manual');
    await edit('#proxy-panel-models .plugin-proxy-fields input', 'http://127.0.0.1:7890');
    assert.equal(await run('proxyWrites.length'), 0, 'editing manual addresses cannot switch the live route');
    await run('proxyFail=true'); await click('保存代理设置');
    await until("document.querySelector('#proxy-panel-models [role=alert]')?.textContent.includes('fixture proxy apply failed')");
    assert.equal(await run('settingsProps.settings.proxy.mode'), 'none', 'failed application cannot be shown as saved');
    await run('proxyFail=false'); await click('保存代理设置');
    await until("settingsProps.settings.proxy.mode==='manual'");
    assert.equal(await run('proxyWrites.length'), 1);
    assert.equal(await run('proxyWrites[0].httpProxy'), 'http://127.0.0.1:7890');
    await until("document.querySelector('#proxy-panel-models .settings-dropdown-trigger')?.value==='manual'");
    await until("document.querySelector('#proxy-panel-models .plugin-proxy-fields input')?.value==='http://127.0.0.1:7890'");
    await pause(120);
    fs.writeFileSync(path.join(root, 'tmp/network-proxy-default.png'), (await win.webContents.capturePage()).toPNG());
    assert.equal(await run("document.querySelector('.settings-content').textContent.includes('Cookie')"), false, 'browser privacy is not part of proxy settings');
    assert.equal(await run("document.querySelectorAll('.settings-page-tabs button').length"), 2, 'models and plugins share the network entry');
    await run("document.querySelector('#proxy-tab-models').dispatchEvent(new KeyboardEvent('keydown', {key:'ArrowRight', bubbles:true}))");
    await until("!!document.querySelector('#proxy-panel-plugins .plugin-network-page')");
    assert.equal(await run("document.querySelector('#proxy-panel-plugins .plugin-search-settings, #proxy-panel-plugins .plugin-back')"), null, 'network settings have no duplicate plugin navigation');
    await run("document.querySelector('#proxy-tab-plugins').dispatchEvent(new KeyboardEvent('keydown', {key:'Home', bubbles:true}))");
    await until("!!document.querySelector('#proxy-panel-models .settings-dropdown-trigger')");
    if (process.env.CARDBUSH_SETTINGS_CASE === 'network') {
      assert.equal(await run("document.querySelector('#proxy-panel-models .settings-dropdown-trigger').value"), 'manual', 'saved route survives leaving the page');
      await run("settingsProps.language='en'; settingsTheme='bright'; renderSettings()");
      win.setContentSize(760, 850);
      await until("document.querySelector('#proxy-tab-models')?.textContent==='App default'");
      await run("document.querySelector('.window-sidebar-toggle').click()");
      await until("settingsSidebarState.collapsed");
      await pause(150);
      assert.equal(await run("document.querySelector('#proxy-panel-models').scrollWidth <= document.querySelector('#proxy-panel-models').clientWidth + 1"), true, 'proxy editor fits the narrow English layout');
      fs.writeFileSync(path.join(root, 'tmp/network-proxy-default-en.png'), (await win.webContents.capturePage()).toPNG());
      assert.deepEqual(await run('failures'), []); assert.deepEqual(errors, []);
      console.log('Network settings UI passed: draft isolation, failed-save retention, host application, persisted fields, tabs and narrow English layout.');
      win.destroy(); app.exit(0); return;
    }
    await click('常规');
    await until("!!document.querySelector('[name=language-mode]')");
    await click('外观');
    await until("!!document.querySelector('[name=theme-mode]')");
    assert.equal(await run("document.querySelector('[name=language-mode]') !== null"), false, 'language is in General');
    assert.equal(await run("document.querySelector('.settings-disclosure').open"), false, 'advanced appearance stays collapsed');
    for (const theme of ['light', 'system', 'dark']) {
      await run('document.querySelector(\'[name=theme-mode][value=' + theme + ']\').click()');
      await until(`settingsProps.themePreference === ${JSON.stringify(theme)}`);
    }
    await pause(120);
    fs.writeFileSync(path.join(root, 'tmp/settings-appearance-reorganized.png'), (await win.webContents.capturePage()).toPNG());
    await run("document.querySelector('[name=theme-mode][value=system]').click()");
    await until("settingsProps.themePreference === 'system'");
    assert.equal(await run("document.querySelectorAll('.settings-content select').length"), 0, 'settings no longer use native select popups');
    await click('使用统计');
    await until("!!document.querySelector('.usage-stat-grid') && document.querySelector('.usage-stat-grid').getAttribute('aria-busy') === 'false'");
    assert.equal(await run('usageReads'), 1, 'usage loads only when its page opens');
    assert.equal(await run("document.querySelector('.usage-stat').dataset.globalTooltipTitle"), '59,961,000', 'usage retains the supplied totals');
    assert.equal(await run("document.querySelectorAll('.usage-settings > .settings-card').length"), 2, 'usage shares the settings cards for overview and activity');
    assert.equal(await run("document.querySelectorAll('.usage-heatmap-cell').length"), 371);
    assert.equal(await run("getComputedStyle(document.querySelector('.usage-heatmap-cell.entering')).animationName"), 'usage-cell-enter');
    await pause(900);
    win.webContents.debugger.attach('1.3');
    await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
    await until('document.hasFocus()');
    await run("document.querySelector('.usage-heatmap-cell[tabindex=\"0\"]').scrollIntoView({block:'center'})");
    await pause(80);
    await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', {type:'keyDown',key:'Tab',code:'Tab',windowsVirtualKeyCode:9});
    await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', {type:'keyUp',key:'Tab',code:'Tab',windowsVirtualKeyCode:9});
    await run("document.querySelector('.usage-heatmap-cell[tabindex=\"0\"]').focus({preventScroll:true})");
    const focusedDay = await run("document.activeElement.getAttribute('aria-label')");
    await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', {type:'keyDown',key:'ArrowLeft',code:'ArrowLeft',windowsVirtualKeyCode:37});
    await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', {type:'keyUp',key:'ArrowLeft',code:'ArrowLeft',windowsVirtualKeyCode:37});
    await until(`document.activeElement.matches('.usage-heatmap-cell') && document.activeElement.getAttribute('aria-label') !== ${JSON.stringify(focusedDay)}`);
    assert.match(await run("document.activeElement.getAttribute('aria-label')"), /Token/, 'keyboard navigation retains the accessible daily usage description');
    assert.equal(await run("document.querySelectorAll('[role=tooltip]').length"), 0, 'accessible labels alone do not create implicit tooltips');
    await pause(140);
    fs.writeFileSync(path.join(root, 'tmp/settings-usage-reorganized.png'), (await win.webContents.capturePage()).toPNG());
    await run("document.activeElement.blur()");
    await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: false });
    win.webContents.debugger.detach();
    await run(`usageFixture.costs = { priced:2, unpriced:204, missing:3, partial:1, writes:170, low:1, high:2, tools:0.01,
      recent:[{ id:'task-' + 'x'.repeat(90), model:'fixture', source:'openai_api', latest:new Date().toISOString(),
      tokens:1200, priced:2, receipts:2, missing:3, low:1.01, high:2.01 }] }; dispatchEvent(new Event('focus'))`);
    await until("!!document.querySelector('.usage-costs details')");
    assert.match(await run("document.querySelector('.usage-costs-total').innerText"), /1\.01.*2\.01/);
    await run("document.querySelector('.usage-costs summary').click(); settingsProps.language='en'; renderSettings()");
    await until("document.body.innerText.includes(views.uiText('en')('usageCosts.title'))");
    assert.match(await run("document.querySelector('.usage-costs-row').innerText"), /fixture/);
    await run("settingsProps.language='zh'; settingsTheme = 'bright'; renderSettings()"); await pause(150);
    fs.writeFileSync(path.join(root, 'tmp/settings-usage-light.png'), (await win.webContents.capturePage()).toPNG());
    win.setContentSize(760, 720); await pause(150);
    assert.equal(await run("document.querySelector('.usage-settings').scrollWidth <= document.querySelector('.usage-settings').clientWidth + 1"), true, 'usage fits a narrow settings column');
    assert.equal(await run("getComputedStyle(document.querySelector('.usage-stat-grid')).gridTemplateColumns.split(' ').length"), 2);
    fs.writeFileSync(path.join(root, 'tmp/settings-usage-narrow.png'), (await win.webContents.capturePage()).toPNG());
    win.setContentSize(1200, 850); await run("settingsTheme = 'dark'; renderSettings()"); await pause(100);
    // Failed reads must keep the last recorded totals, then recover on retry.
    await run("window.readUsageNormally = cardbushDesktop.usageStatistics; cardbushDesktop.usageStatistics = async () => { throw Error('fixture unavailable'); }; dispatchEvent(new Event('focus'));");
    await until("!!document.querySelector('.usage-load-error')");
    assert.equal(await run("document.querySelector('.usage-stat').dataset.globalTooltipTitle"), '59,961,000');
    await run("cardbushDesktop.usageStatistics = readUsageNormally; void 0"); await click('重试');
    await until("!document.querySelector('.usage-load-error')");

    await require('./helpers/settings-models.cjs')({ run, until, click, edit, window: win, root });
    win.setContentSize(1100, 800);
    await require('./helpers/settings-maintenance.cjs')({ run, until, window: win, root, click });
    await overview(); await edit('.settings-search input', '不存在的设置');
    await until("!!document.querySelector('.settings-search-empty')");
    await run("document.querySelector('.settings-search input').dispatchEvent(new KeyboardEvent('keydown', { key:'Escape', bubbles:true }))");
    await until("document.querySelectorAll('.settings-directory button').length === 6");
    assert.deepEqual(await run(directoryIds), categoryIds, 'clearing search restores all categories');
    await run('renderComposer()');
    await until("!!document.querySelector('.composer-surface')");
    await run("Array.from(document.querySelectorAll('button')).find(button => button.getAttribute('aria-label') === '添加' || button.title === '添加').click()");
    await until("!!document.querySelector('.composer-add-menu')");
    assert.deepEqual(await run("Array.from(document.querySelectorAll('.composer-add-menu button strong'), node=>node.textContent)"), ['文件和文件夹', '简洁输入模式', 'Source', '任务计划', '个性化记忆']);
    assert.doesNotMatch(await run("document.querySelector('.composer-add-menu').textContent"), /Skills|Git|项目上下文|视觉功能/);
    await run("document.querySelector('.composer-add-menu [aria-label=任务计划]').click()");
    await until("composerProps.referencePlanMode === 'off'");
    fs.writeFileSync(path.join(root, 'tmp/composer-add-menu.png'), (await win.webContents.capturePage()).toPNG());
    await run('renderWorkspace(false)');
    await until("!!document.querySelector('.task-workspace-branches')");
    await run("document.querySelector('.task-workspace-details').open = true; document.querySelector('.task-workspace-branches').open = true");
    await until("document.querySelectorAll('.branch-list button').length === 2");
    assert.equal(await run("document.querySelectorAll('.branch-list button')[1].disabled"), false, 'Git remains usable before the first turn');
    await run('renderWorkspace(true)');
    await until("document.querySelectorAll('.branch-list button')[1].disabled");
    await run('renderGit(true)');
    await until("document.querySelectorAll('.branch-list button').length === 2");
    assert.equal(await run("Array.from(document.querySelectorAll('.branch-list button')).every(button => button.disabled)"), true);
    await run('renderGit(false)');
    await until("document.querySelectorAll('.branch-list button')[1]?.disabled === false");
    await run("document.querySelectorAll('.branch-list button')[1].click()");
    await until('checkouts.length === 1');
    assert.deepEqual(await run('checkouts[0]'), { root: 'D:/fixture', branch: 'preview' });
    assert.deepEqual(await run('failures'), []);
    assert.deepEqual(errors, []);
    console.log('Settings context UI passed: grouped navigation, custom dropdowns and keyboard selection, blue controls, recorded usage with animation/keyboard access/error recovery, responsive layout, saved styles, model limits and retained composer/Git operations.');
  } finally { win.destroy(); }
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
