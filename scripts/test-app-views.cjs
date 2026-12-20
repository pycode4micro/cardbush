const { readSourceFile } = require('./helpers/read-source-file.cjs');
const { runElectronFixture } = require('./helpers/electron-test-lifecycle.cjs');
// Actual extracted views in isolated Chromium: no product profile, real files,
// network requests, model calls or Runtime subscriptions.
const { app, BrowserWindow, protocol } = require('electron');
if (process.env.CARDBUSH_APP_VIEWS_CASE === 'agent-file-preview') {
  protocol.registerSchemesAsPrivileged([{ scheme: 'cardbush-agent', privileges: {
    standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true,
  } }]);
}
if (process.env.CARDBUSH_APP_VIEWS_CASE === 'review-preview') {
  protocol.registerSchemesAsPrivileged([{ scheme: 'cardbush-file', privileges: {
    standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true,
  } }]);
}
// Xvfb runners have no hardware GPU. Exercise graphics through SwiftShader,
// and keep other offscreen fixtures on the software compositor.
if (process.env.CI === 'true' && process.platform === 'linux') {
  if (process.env.CARDBUSH_APP_VIEWS_CASE === 'html-components') {
    app.commandLine.appendSwitch('use-gl', 'angle');
    app.commandLine.appendSwitch('use-angle', 'swiftshader');
    app.commandLine.appendSwitch('enable-unsafe-swiftshader');
  } else app.disableHardwareAcceleration();
}
// CI Windows Server disables system animations. Motion regressions need an
// explicit baseline; reduced-motion cases below still use media emulation.
app.commandLine.appendSwitch('force-prefers-no-reduced-motion');
// Viewport assertions use CSS pixels regardless of the developer's Windows DPI.
app.commandLine.appendSwitch('force-device-scale-factor', '1');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const ts = require('typescript');
const root = path.resolve(__dirname, '..');
const pause = (ms = 120) => new Promise(resolve => setTimeout(resolve, ms));

async function buildViews() {
  const { appViewFiles } = await import('./helpers/app-view-sources.mjs');
  const moved = new Set(appViewFiles.slice(1).map(file => path.resolve(root, file)));
  const graph = new Map();
  for (const file of moved) {
    const dependencies = [];
    graph.set(file, dependencies);
    const source = ts.createSourceFile(file, readSourceFile(file, 'utf8'), ts.ScriptTarget.Latest, true);
    for (const node of source.statements.filter(ts.isImportDeclaration)) {
      const spec = node.moduleSpecifier.text;
      if (!spec.startsWith('.')) continue;
      const target = path.resolve(path.dirname(file), spec);
      assert.notEqual(target, path.join(root, 'src/App'), 'views must not import their composition root');
      if (target.endsWith(path.join('hooks', 'useCardbushChat'))) {
        assert.equal(node.importClause?.isTypeOnly, true, 'view imports of Hook types must be erased');
      }
      if (!node.importClause?.isTypeOnly) {
        const dependency = [target + '.tsx', target + '.ts'].find(candidate => moved.has(candidate));
        if (dependency) dependencies.push(dependency);
      }
      assert.ok(!/[\\/]packages[\\/].*[\\/]src[\\/]/.test(target), 'views must not reach into Runtime internals');
    }
  }
  const visit = (file, ancestors = new Set()) => {
    assert.ok(!ancestors.has(file), `circular view dependency: ${file}`);
    for (const dependency of graph.get(file)) visit(dependency, new Set([...ancestors, file]));
  };
  for (const file of moved) visit(file);
  const appSource = ts.createSourceFile('App.tsx', readSourceFile(path.join(root, 'src/App.tsx'), 'utf8'), ts.ScriptTarget.Latest, true);
  const rootNames = new Set(appSource.statements.map(node =>
    (ts.isVariableStatement(node) ? node.declarationList.declarations[0].name : node.name)?.text));
  for (const name of ['ChatPanel', 'WelcomeComposer', 'TopBar', 'InspectorWebview', 'InteractionCard',
    'AppErrorBoundary', 'CopyToastHost', 'ProjectRenameDialog', 'FeaturePanel', 'useInspectorWorkspace',
    'readInitialAppSettings', 'normalizeAppSettings', 'persistAppSettings', 'readManagedModelConfigs',
    'normalizeManagedModelConfigs', 'readProjectItems', 'readInitialThemePreference']) {
    assert.ok(!rootNames.has(name), `${name} must have one owner outside App`);
  }
  const { build } = await import('vite');
  const { default: react } = await import('@vitejs/plugin-react');
  const entryId = '\0app-view-test.ts';
  const exports = [...appViewFiles.slice(1), 'src/features/sidebar/ChatSidebar.tsx', 'src/features/sidebar/WorkspaceChatNavigation.tsx', 'src/features/chat/QuickContextRail.tsx',
    'src/features/pre_test/QuickContextPreTest.tsx',
    ...(process.env.CARDBUSH_APP_VIEWS_CASE === 'terminal-task' ? ['src/features/tools/TerminalTaskStatus.tsx'] : []),
    ...(process.env.CARDBUSH_APP_VIEWS_CASE === 'runtime-readiness' ? [
      'src/shared/useRuntimeStartupStatus.ts', 'src/features/composer/Composer.tsx',
      'src/features/composer/ComposerReferenceContext.ts', 'src/features/composer/ComposerPresentationContext.ts',
      'src/features/conversationHost.ts',
    ] : []),
    ...(process.env.CARDBUSH_APP_VIEWS_CASE === 'inspector-layouts' ? [
      'src/features/inspector/InspectorLayoutDialog.tsx', 'src/features/inspector/savedInspectorLayouts.ts',
      'src/hooks/useInspectorTabs.ts',
    ] : []),
    ...(process.env.CARDBUSH_APP_VIEWS_CASE === 'inspector-sessions' ? [
      'src/hooks/useInspectorTabs.ts', 'src/features/inspector/inspectorSessions.ts',
      'src/hooks/useCardbushChat.ts',
      'src/features/inspector/InspectorTabLock.tsx', 'src/features/inspector/panelLayout.ts',
      'src/features/inspector/ConversationInspector.tsx',
      'src/features/inspector/useInspectorBrowserActions.ts', 'src/hooks/useSoftPanelPresence.ts',
    ] : []),
    'src/components/SidebarResizer.tsx', 'src/components/RightInspectorResizer.tsx',
    'src/hooks/useCapabilityCatalogRefresh.ts',
    ...(process.env.CARDBUSH_APP_VIEWS_CASE === 'html-lifecycle' ? ['src/shared/windowVisibility.ts'] : []),
    ...(process.env.CARDBUSH_APP_VIEWS_CASE === 'inspector-cover' ? [
      'src/features/composer/ComposerPortalContext.ts', 'src/features/inspector/InspectorTabPages.tsx',
      'src/features/inspector/InspectorTileFrame.tsx', 'src/features/inspector/panelLayout.ts',
      'src/components/CompactSidebarBackdrop.tsx',
      'src/features/inspector/InspectorCoverControls.tsx',
      'src/features/inspector/useInspectorCoverMenu.tsx',
      'src/features/navigation/WindowBackTarget.tsx',
      'src/features/chatMessages/ImagePreviewDialog.tsx',
    ] : []),
    ...(process.env.CARDBUSH_APP_VIEWS_CASE === 'html-components' ? [
      'src/shared/dialogEvents.ts',
      'src/features/conversationHost.ts',
      'src/features/components/ComponentsApp.tsx', 'src/features/components/HtmlComponentSurface.tsx',
      'src/features/inspector/InspectorWidgetsPage.tsx',
      'src/features/components/HtmlComponentContext.ts', 'src/features/components/componentStore.ts',
      'src/features/composer/Composer.tsx', 'src/features/composer/ComposerReferenceContext.ts',
      'src/features/inspector/InspectorTabPages.tsx', 'src/features/inspector/InspectorTileFrame.tsx',
      'src/features/inspector/panelLayout.ts', 'src/features/inspector/BrowserBookmarkButton.tsx',
      'src/features/inspector/useBrowserBookmarks.ts', 'src/features/composer/ComposerPortalContext.ts',
    ] : []),
    ...(['composer-presentation', 'composer-layout', 'composer-reference-sizing', 'first-submission', 'composer-paste-stability'].includes(process.env.CARDBUSH_APP_VIEWS_CASE) ? [
      'src/features/components/componentStore.ts', 'src/features/components/componentModel.ts', 'src/features/composer/composerStyle.ts',
      'src/features/composer/ComposerPortalContext.ts',
      'src/features/components/ComponentsApp.tsx',
      'src/features/components/HtmlComponentContext.ts',
      'src/features/composer/Composer.tsx',
    ] : []),
    ...(process.env.CARDBUSH_APP_VIEWS_CASE === 'composer-reference-sizing' ? [
      'src/shared/promptReferences.ts', 'src/features/composer/PromptReferenceLink.tsx',
    ] : []),
    ...(!process.env.CARDBUSH_APP_VIEWS_CASE || ['team-composer', 'composer-input', 'queue', 'background-input'].includes(process.env.CARDBUSH_APP_VIEWS_CASE) ? [
      'src/shared/promptReferences.ts', 'src/features/composer/PromptReferenceLink.tsx',
      'src/features/composer/Composer.tsx', 'src/features/composer/ComposerPromptInput.tsx',
      'src/features/composer/ComposerReferenceContext.ts', 'src/features/conversationHost.ts',
      'src/features/team/teamWorkspaceStore.ts', 'src/features/chat/WorkSummaryInspector.tsx',
      'src/backend/promptReferenceContext.ts', 'src/features/inspector/inspectorTabs.ts',
      'src/hooks/useCardbushChat.ts',
    ] : []),
    ...(process.env.CARDBUSH_APP_VIEWS_CASE === 'session-scroll' ? ['src/hooks/useConversationHistoryPages.ts'] : []),
    ...(process.env.CARDBUSH_APP_VIEWS_CASE === 'composer-memory' ? [
      'src/features/settings/SettingsSummaryPanel.tsx', 'src/features/settings/useAppSettings.ts',
      'src/features/settings/individuation.ts', 'src/features/composer/composerStyle.ts',
    ] : []),
    ...(process.env.CARDBUSH_APP_VIEWS_CASE === 'composer-prediction' ? [
      'src/features/composer/Composer.tsx', 'src/features/composer/ComposerReferenceContext.ts',
      'src/features/composer/ComposerPresentationContext.ts', 'src/features/settings/individuation.ts',
      'src/features/assistant/AssistantComposer.tsx',
    ] : []),
    ...(!process.env.CARDBUSH_APP_VIEWS_CASE || ['model-reasoning', 'conversation-models'].includes(process.env.CARDBUSH_APP_VIEWS_CASE) ? [
      'src/hooks/useCardbushChat.ts', 'src/features/settings/conversationModel.ts',
      'src/features/assistant/useAssistantModel.ts',
    ] : []),
    ...(process.env.CARDBUSH_APP_VIEWS_CASE === 'pasted-text' ? [
      'src/features/composer/Composer.tsx', 'src/features/composer/ComposerReferenceContext.ts', 'src/features/conversationHost.ts',
    ] : []),
    ...(process.env.CARDBUSH_APP_VIEWS_CASE === 'ssh-review' ? ['src/features/chat/GitBranchMenu.tsx', 'src/features/chatMessages/LocalFileReferenceLink.tsx', 'src/features/chatMessages/fileReferences.ts'] : []),
    ...(process.env.CARDBUSH_APP_VIEWS_CASE === 'ssh' ? ['src/features/ssh/SshConnectionsPanel.tsx', 'src/features/ssh/WorkspaceLocationPicker.tsx'] : []),
    'src/hooks/useSoftPanelPresence.ts',
    ...(process.env.CARDBUSH_APP_VIEWS_CASE === 'compact-window' ? [
      'src/hooks/useCompactSidebar.ts', 'src/components/CompactSidebarBackdrop.tsx', 'src/features/SettingsView.tsx',
    ] : []),
    'src/features/chatMessages/MessageBubble.tsx',
    ...(process.env.CARDBUSH_APP_VIEWS_CASE === 'assistant-feedback' ? [
      'src/features/messageFeedback.ts', 'src/features/settings/individuation.ts', 'src/features/conversationHost.ts',
    ] : []),
    'src/features/appearance/useVisualThemeContext.ts',
    'src/features/chatMessages/FileMemoReference.tsx',
    ...(process.env.CARDBUSH_APP_VIEWS_CASE === 'agent-file-preview' ? [
      'src/features/conversationHost.ts', 'src/features/inspector/ConversationHostPreview.tsx',
      'src/features/agents/useAgentConversationHost.tsx', 'src/features/agents/agentConversationBackend.ts',
    ] : []),
    ...(process.env.CARDBUSH_APP_VIEWS_CASE === 'media-reveal' ? [
      'src/features/chatMessages/InlineMedia.tsx',
    ] : []),
    ...(process.env.CARDBUSH_APP_VIEWS_CASE === 'loop-previews' ? [
      'src/backend/runtimeSessionMessageProjection.ts',
      'src/backend/runtimeHistoryToolExecution.ts', 'src/backend/runtimeChat.ts',
    ] : []),
    'src/features/tools/WorkspaceChangeStateContext.ts',
    'src/features/tools/toolChangeReports.ts',
    'src/features/sidebar/reviewCommentModel.ts',
    ...(process.env.CARDBUSH_APP_VIEWS_CASE === 'shadow-state' ? ['src/ShadowWindow.tsx', 'src/features/inspector/inspectorPageVisibility.ts'] : []),
    'src/features/inspector/InspectorErrorBoundary.tsx',
    'src/features/composer/queueOrdering.ts',
    'src/features/settings/SettingsKeyboardPanel.tsx',
    'src/features/shortcuts/useKeyboardShortcuts.ts',
    'src/features/shortcuts/keyboardShortcuts.ts',
    'src/components/GlobalTooltip.tsx',
    ...(process.env.CARDBUSH_APP_VIEWS_CASE === 'delete-focus' ? ['src/components/confirmAction.tsx', 'src/i18n/index.ts', 'src/shared/conversationDraft.ts', 'src/features/settings/conversationModel.ts'] : []),
    ...(process.env.CARDBUSH_APP_VIEWS_CASE === 'more-apps' ? [
      'src/features/appCenter/ApplicationLauncher.tsx', 'src/features/appCenter/appCenterStore.ts', 'src/features/sidebar/SidebarApplications.tsx',
      'src/features/browser/browserSiteIcons.ts',
      'src/features/conversationHost.ts',
    ] : []),
    ...(process.env.CARDBUSH_APP_VIEWS_CASE === 'page-navigation' ? [
      'src/features/navigation/PageNavigation.tsx', 'src/features/plugins/PluginManagementPanel.tsx',
      'src/features/navigation/usePageScroll.ts',
      'src/features/plugins/PluginWorkspace.tsx', 'src/features/plugins/pluginNavigationRequests.ts',
      'src/features/settings/SettingsHostContext.ts', 'src/features/assistant/events/EventDetails.tsx',
      'src/features/windowMenu/applicationMenus.ts',
    ] : []),
    'src/features/shortcuts/usePreviousConversationShortcut.ts',
    'src/features/search/ConversationSearchDialog.tsx',
    'src/features/search/useConversationSearch.ts',
    'src/features/chatMessages/transcript/messageProjection.ts',
    'src/features/chatMessages/transcript/liveMessageUpdates.ts']
    .map(file => `export * from ${JSON.stringify(path.join(root, file))};`).join('\n');
  const result = await build({
    configFile: false,
    logLevel: 'warn',
    plugins: [react(), {
      name: 'app-view-test-entry',
      enforce: 'pre',
      transform(source, id) {
        if (process.env.CARDBUSH_APP_VIEWS_CASE !== 'long-transcript' || !id.replaceAll('\\', '/').endsWith('/chatMessages/MessageBubble.tsx')) return;
        // Count real content renders without adding instrumentation to the product.
        const ast = ts.createSourceFile(id, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
        const counters = { AssistantMessageContent: '__transcriptRenders', MessageBubbleView: '__bubbleRenders' };
        const renders = ast.statements.filter(node => ts.isFunctionDeclaration(node) && Object.hasOwn(counters, node.name?.text));
        assert.equal(renders.length, Object.keys(counters).length, 'measure the real bubble and content renderers');
        for (const render of renders.reverse()) {
          const offset = render.body.getStart(ast) + 1;
          source = source.slice(0, offset) + '\n(window as any).' + counters[render.name.text] + '?.push(message.id);\n' + source.slice(offset);
        }
        return source;
      },
      resolveId: (value, importer) => {
        if (process.env.CARDBUSH_APP_VIEWS_CASE === 'assistant-feedback' && value.endsWith('runtime-client/ElectronRuntimeSession')) return '\0assistant-feedback-runtime';
        if (process.env.CARDBUSH_APP_VIEWS_CASE === 'team-composer' && value.endsWith('runtime-client/ElectronRuntimeSession')) return '\0team-composer-runtime';
        if (process.env.CARDBUSH_APP_VIEWS_CASE === 'loop-previews' && value.endsWith('runtime-client/ElectronRuntimeSession')) return '\0loop-preview-runtime';
        if (process.env.CARDBUSH_APP_VIEWS_CASE === 'shadow-state' && value === './backend/api' && importer?.endsWith('ShadowWindow.tsx')) return '\0shadow-view-api';
        return value.endsWith('__app_view_test__.ts') ? entryId : undefined;
      },
      load: value => value === '\0assistant-feedback-runtime' ? `export function createDesktopRuntimeSession(){return {dispose(){},client:window.feedbackFixtureClient};}` : value === '\0team-composer-runtime' ? `export function createDesktopRuntimeSession(){return {dispose(){},client:window.teamFixtureClient};}` : value === '\0loop-preview-runtime' ? `export function createDesktopRuntimeSession(){return {dispose(){},client:window.loopFixtureClient};}` : value === '\0shadow-view-api'
        ? ['closeShadowConversation', 'createShadowConversation', 'fetchSessionMessages', 'streamShadowConversationMessage', 'updateShadowConversationMode']
          .map(name => `export const ${name} = (...args) => window.shadowFixture.${name}(...args);`).join('\n')
        : value === entryId ? exports : undefined,
    }],
    build: {
      write: false, minify: false,
      lib: { entry: path.join(root, 'src/__app_view_test__.ts'), formats: ['cjs'] },
      rolldownOptions: {
        external: /^react(?:-dom)?(?:\/|$)/,
        output: { codeSplitting: false },
      },
    },
  });
  const output = (Array.isArray(result) ? result : [result]).flatMap(result => result.output);
  const chunks = output.filter(chunk => chunk.type === 'chunk');
  assert.equal(chunks.length, 1, 'test must evaluate all real view dependencies and lazy syntax renderer');
  // Library builds emit imported component styles separately from the JS.
  // Dropping them changes layout (and the viewport used by virtual lists).
  return { code: chunks[0].code, css: output.filter(asset => asset.type === 'asset' && asset.fileName.endsWith('.css'))
    .map(asset => String(asset.source)).join('\n') };
}

runElectronFixture(app, async () => {
  const { code: bundle, css: viewCss } = await buildViews();
  // Vite builds production feature gates; React itself must remain development
  // here so StrictMode actually replays mounts and effect cleanup.
  process.env.NODE_ENV = 'development';
  const window = new BrowserWindow({
    show: false, width: 1200, height: 800,
    ...(process.env.CARDBUSH_APP_VIEWS_CASE === 'compact-window' ? {
      ...require('../dist-electron/windowAppearance.js').mainWindowFrameOptions(process.platform), minWidth: 480, minHeight: 480,
    } : {}),
    webPreferences: {
      nodeIntegration: true, contextIsolation: false, backgroundThrottling: false,
      webviewTag: ['shadow-state', 'agent-file-preview', 'html-references', 'html-lifecycle', 'rich-block-reveal', 'html-diagnostics', 'html-wheel', 'media-reveal', 'review-preview', 'inspector-cover', 'inspector-sessions'].includes(process.env.CARDBUSH_APP_VIEWS_CASE),
      offscreen: true, partition: 'cardbush-app-view-test',
    },
  });
  if (process.env.CARDBUSH_APP_VIEWS_CASE === 'review-preview') {
    const { net } = require('electron');
    const { pathToFileURL } = require('node:url');
    window.webContents.session.protocol.handle('cardbush-file', request => {
      const url = new URL(request.url);
      const file = /^[a-z]$/i.test(url.hostname) ? url.hostname + ':' + decodeURIComponent(url.pathname) : decodeURIComponent(url.pathname).replace(/^\/([a-z]:)/i, '$1');
      return net.fetch(pathToFileURL(file).href);
    });
  }
  const errors = [];
  if (process.env.CARDBUSH_APP_VIEWS_CASE === 'html-components') require('../dist-electron/sandboxFrameGuard.js').installSandboxFrameNavigationGuard(window.webContents);
  window.webContents.on('console-message', event => {
    if (/Maximum update depth|Cannot update a component|Invalid hook call|ResizeObserver loop|passive event listener|Encountered two children with the same key/.test(event.message)) errors.push(event.message);
  });
  require('./helpers/fixture-site-icon.cjs').installFixtureSiteIcons(window.webContents.session);
  window.webContents.session.webRequest.onBeforeRequest((details, done) => {
    const icon = require('./helpers/fixture-site-icon.cjs').fixtureSiteIcon(details);
    if (icon) return done(icon);
    const external = /^https?:/.test(details.url);
    if (external) errors.push('Unexpected network request: ' + details.url);
    done({ cancel: external });
  });
  const run = async code => {
    try { return await window.webContents.executeJavaScript(code); }
    catch (error) { throw new Error(`${error.message}\nExecuting: ${code.slice(0,240)}`); }
  };
  const until = async (condition, label) => {
    for (let attempt = 0; attempt < 80; attempt += 1) {
      if (await (typeof condition === 'function' ? condition() : run(condition))) return;
      await pause(25);
    }
    const diagnostics = await run(`JSON.stringify({
      text: document.body.innerText,
      failures: window.failures ?? [],
      chat: window.chatProps && { activeConversationId: chatProps.activeConversationId, sending: chatProps.sending,
        messages: chatProps.messages, pendingInteraction: chatProps.pendingInteraction },
      panel: document.querySelector('.chat-panel')?.outerHTML,
    }, null, 2)`);
    fs.mkdirSync(path.join(root, 'tmp'), { recursive: true });
    const diagnosticPath = path.join(root, 'tmp', `app-views-${process.env.CARDBUSH_APP_VIEWS_CASE || 'all'}-failure.json`);
    fs.writeFileSync(diagnosticPath, diagnostics);
    throw new Error('Timed out: ' + label + '\n' + await run('document.body.innerText') + '\nRenderer errors: ' + await run('JSON.stringify(window.failures ?? [])') + '\nDiagnostics: ' + diagnosticPath);
  };
  try {
    if (['media-reveal','html-components','team-composer'].includes(process.env.CARDBUSH_APP_VIEWS_CASE)) {
      // Match the shipped desktop's secure file document for WebGPU, workers and bundled logos.
      const host = path.join(root, 'tmp', process.env.CARDBUSH_APP_VIEWS_CASE + '-host.html');
      fs.mkdirSync(path.dirname(host), { recursive: true });
      fs.writeFileSync(host, '<html><body><div id="root"></div></body></html>');
      await window.loadFile(host);
      fs.unlinkSync(host);
    } else await window.loadURL('data:text/html,<html><body><div id="root"></div></body></html>');
    await window.webContents.insertCSS(readSourceFile(path.join(root, 'src/styles/theme.css'), 'utf8') + '\n' + readSourceFile(path.join(root, 'src/styles/app.css'), 'utf8')
      + '\n' + readSourceFile(path.join(root, 'src/features/chatMessages/turn-artifacts.css'), 'utf8')
      + '\n' + readSourceFile(path.join(root, 'src/features/components/components.css'), 'utf8')
      + '\n' + readSourceFile(path.join(root, 'src/features/composer/composerPresentation.css'), 'utf8')
      + '\n' + readSourceFile(path.join(root, 'src/features/composer/queueActions.css'), 'utf8')
      + '\n' + readSourceFile(path.join(root, 'src/features/chat/conversationComposerLayout.css'), 'utf8')
      + '\n' + readSourceFile(path.join(root, 'src/features/settings/summarySettings.css'), 'utf8')
      + '\n' + readSourceFile(path.join(root, 'src/styles/settings-controls.css'), 'utf8')
      + '\n' + viewCss);
    await run(`
      window.failures = [];
      addEventListener('error', event => failures.push(event.message));
      addEventListener('unhandledrejection', event => failures.push(String(event.reason)));
      for (const name of ['localStorage', 'sessionStorage']) {
        const values = new Map();
        Object.defineProperty(window, name, { value: {
          get length() { return values.size; },
          key: index => [...values.keys()][index] ?? null,
          getItem: key => values.get(key) ?? null,
          setItem: (key, value) => values.set(key, String(value)),
          removeItem: key => values.delete(key),
          clear: () => values.clear(),
        }});
      }
      const nativeFetch = window.fetch.bind(window);
      window.fetch = (input, options) => {
        const url = typeof input === 'string' ? input : input.url ?? String(input);
        if (${JSON.stringify(process.env.CARDBUSH_APP_VIEWS_CASE)} === 'review-preview' && url.startsWith('cardbush-file:')) return nativeFetch(input, options);
        throw new Error('Network calls are forbidden in the view test');
      };
      const React = require(${JSON.stringify(require.resolve('react'))});
      const { createRoot } = require(${JSON.stringify(require.resolve('react-dom/client'))});
      const sourceRequire = require('node:module').createRequire(${JSON.stringify(path.join(root, 'package.json'))});
      const views = (() => {
        const module = { exports: {} };
        new Function('require', 'module', 'exports', ${JSON.stringify(bundle)})(sourceRequire, module, module.exports);
        return module.exports;
      })();
      const h = React.createElement;
      const reactRoot = createRoot(document.getElementById('root'));
      window.renderView = child => reactRoot.render(h(React.StrictMode, null, h('div', { className: 'app ' + (window.viewTheme || 'theme-dark'), style: { height: '100vh', width: '900px' } }, child)));
      // Exercise the project page and expanded sidebar as the desktop shell.
      window.WorkspaceListFixture = function WorkspaceListFixture({pinned, ...props}) {
        const [host, setHost] = React.useState(null);
        if (pinned) return h(views.ChatSidebar, {...props, showSessionGroups:true});
        return h('section', {className: 'sidebar'}, h('div', {ref:setHost}),
          h(views.ChatSidebar, {...props, showRail:false, projectsHost:host}));
      };
      window.views = views;
      window.h = h;
      window.inspectorRef = React.createRef();
      window.reads = [];
      window.errorDialogs = [];
      window.navigation = [];
      window.cardbushDesktop = {
        readTextPreview: path => new Promise((resolve, reject) => reads.push({ path, resolve, reject })),
        showErrorDialog: async error => { errorDialogs.push(error); },
        inspectLocalReference: async path => ({ path, name: path.replaceAll('\\\\', '/').split('/').pop(), kind: 'file' }),
      };
      const onNavigationStateChange = (identity, state) => navigation.push({ identity, ...state });
      const onOpenTarget = () => {};
      window.preview = (target, language = 'en') => renderView(h(views.InspectorWebview, {
        ref: inspectorRef, identity: target, target, source: views.inspectorSource(target),
        language, onNavigationStateChange, onOpenTarget,
      }));
      window.resolveReads = (path, content, truncated = false, encoding = 'utf-8') => {
        for (const read of reads.filter(read => read.path === path && !read.done)) {
          read.done = true; read.resolve({ content, truncated, encoding });
        }
      };
      if (!['sidebar-menu', 'sidebar-quick-sections', 'conversation-titles', 'conversation-search', 'review-preview', 'ssh-review', 'more-apps', 'page-navigation', 'composer-memory'].includes(${JSON.stringify(process.env.CARDBUSH_APP_VIEWS_CASE)})) preview('D:/fixture/first.md');
    `);
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'assistant-feedback') {
      await require('./helpers/assistant-feedback.cjs')({ run, until, pause });
      assert.deepEqual(await run('failures'), [], 'no feedback renderer errors'); assert.deepEqual(errors, []); return;
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'html-components') {
      await require('./helpers/html-components-ui.cjs')({ run, until, pause, window, root });
      assert.deepEqual(await run('failures'), [], 'no component/workspace renderer errors'); assert.deepEqual(errors, []); return;
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'page-navigation') {
      await require('./helpers/page-navigation.cjs')({ run, until, pause, window, root });
      assert.deepEqual(await run('failures'), [], 'no page navigation renderer errors'); assert.deepEqual(errors, []); return;
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'startup-presentation') {
      await require('./helpers/startup-presentation.cjs')({ run, until, pause, window, root });
      assert.deepEqual(await run('failures'), [], 'no startup presentation renderer errors');
      assert.deepEqual(errors, []);
      return;
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'runtime-readiness') {
      await require('./helpers/runtime-readiness.cjs')({ run, until, pause });
      assert.deepEqual(await run('failures'), [], 'no runtime readiness renderer errors');
      assert.deepEqual(errors, []); return;
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'inspector-layouts') {
      await require('./helpers/inspector-saved-layouts.cjs')({ run, until, pause, window, root });
      assert.deepEqual(await run('failures'), [], 'no saved layout renderer errors');
      assert.deepEqual(errors, []); return;
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'inspector-sessions') {
      await require('./helpers/inspector-sessions.cjs')({ run, until, pause, window, root });
      assert.deepEqual(await run('failures'), [], 'no conversation workspace renderer errors');
      assert.deepEqual(errors, []); return;
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'conversation-search') {
      await require('./helpers/conversation-search.cjs')({ run, until, pause, window, root });
      assert.deepEqual(await run('failures'), [], 'no conversation search renderer errors');
      assert.deepEqual(errors, []);
      return;
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'rich-block-reveal') {
      const directory = fs.mkdtempSync(path.join(app.getPath('temp'), 'rich-reveal-'));
      const file = path.join(directory, 'chart.html');
      try {
        fs.writeFileSync(file, '<!doctype html><meta charset="utf-8"><main style="height:140px">Ready</main>');
        await require('./helpers/rich-block-reveal.cjs')({ run, until, file: file.replaceAll('\\','/') });
        assert.deepEqual(await run('failures'), [], 'no rich block renderer errors');
        assert.deepEqual(errors, []);
      } finally {
        fs.unlinkSync(file);
        fs.rmdirSync(directory);
      }
      return;
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'html-lifecycle') {
      await require('./helpers/html-preview-lifecycle.cjs')({ run, until, pause, window, root });
      assert.deepEqual(await run('failures'), [], 'no HTML lifecycle renderer errors');
      assert.deepEqual(errors, []);
      return;
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'html-wheel') {
      await require('./helpers/html-preview-wheel.cjs')({ run, until, pause, window, root });
      assert.deepEqual(await run('failures'), [], 'no HTML wheel renderer errors');
      assert.deepEqual(errors, []); return;
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'html-diagnostics') {
      await require('./helpers/html-preview-diagnostics.cjs')({ run, until, pause, window, root });
      await require('./helpers/html-preview-regions.cjs')({ run, until, pause, window, root });
      assert.deepEqual(await run('failures'), [], 'no HTML diagnostic renderer errors');
      assert.deepEqual(errors, []); return;
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'ssh-review') {
      await require('./helpers/ssh-review.cjs')({ run, until, pause, window, root });
      assert.deepEqual(await run('failures'), [], 'no SSH review renderer errors');
      assert.deepEqual(errors, []); console.log('SSH references and review UI passed.'); return;
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'review-preview') {
      await require('./helpers/review-preview.cjs')({ run, until, pause, window, root });
      assert.deepEqual(await run('failures'), [], 'no review preview renderer errors');
      assert.deepEqual(errors, []);
      return;
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'agent-file-preview') {
      await require('./helpers/agent-file-preview.cjs')({ run, until, pause, window, root });
      assert.deepEqual(errors, []); console.log('Remote Agent previews passed.'); return;
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'markdown-file-navigation') {
      await require('./helpers/markdown-file-navigation.cjs')({ run, until, pause, window });
      assert.deepEqual(errors, []); return;
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'html-references') {
      await require('./helpers/html-references.cjs')({ run, until, pause, window, root });
      assert.deepEqual(await run('failures'), [], 'no HTML reference renderer errors');
      assert.deepEqual(errors, []);
      return;
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'loop-previews') {
      await require('./helpers/loop-execution-previews.cjs')({ run, until, pause, window, root });
      assert.deepEqual(await run('failures'), [], 'no loop preview renderer errors');
      assert.deepEqual(errors, []);
      return;
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'code-rendering') {
      await require('./helpers/code-rendering.cjs')({ run, until, window, root });
      assert.deepEqual(await run('failures'), [], 'no code renderer errors');
      assert.deepEqual(errors, []);
      return;
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'project-hover') {
      await require('./helpers/project-hover-preview.cjs')({ run, until, pause, window, root });
      assert.deepEqual(await run('failures'), [], 'no project hover renderer errors');
      assert.deepEqual(errors, []);
      return;
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'status-indicators') {
      await require('./helpers/sidebar-title-layout.cjs')({ run, until, pause, window, root });
      await require('./helpers/loading-rhythm.cjs')({ run, until, pause, window });
      await require('./helpers/startup-presentation.cjs')({ run, until, pause, window, root });
      assert.deepEqual(await run('failures'), [], 'no status indicator renderer errors');
      assert.deepEqual(errors, []);
      return;
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'review-comments') {
      await require('./helpers/review-comments.cjs')({ run, until, pause, window, root });
      assert.deepEqual(await run('failures'), [], 'no review comment renderer errors');
      assert.deepEqual(errors, []);
      return;
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'review-file-nav') {
      await require('./helpers/review-file-nav.cjs')({ run, until, pause, window, root });
      assert.deepEqual(await run('failures'), [], 'no review file navigation renderer errors');
      assert.deepEqual(errors, []);
      return;
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'shadow-state') {
      await require('./helpers/shadow-state.cjs')({ run, until, pause, window, root });
      assert.deepEqual(await run('failures'), [], 'no Shadow renderer errors');
      assert.deepEqual(errors, []);
      return;
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'undo-revert') {
      await require('./helpers/workspace-undo-revert.cjs')({ run, until, pause, window, root });
      assert.deepEqual(await run('failures'), [], 'no undo-revert renderer errors');
      assert.deepEqual(errors, []);
      return;
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'sidebar-menu') {
      await require('./helpers/sidebar-context-menu.cjs')({ run, until, pause, window, root });
      assert.deepEqual(await run('failures'), [], 'no sidebar menu renderer errors');
      assert.deepEqual(errors, []);
      return;
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'sidebar-quick-sections') {
      await require('./helpers/sidebar-quick-sections.cjs')({ run, until, window });
      assert.deepEqual(await run('failures'), [], 'no Quick access renderer errors');
      assert.deepEqual(errors, []);
      return;
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'conversation-titles') {
      await require('./helpers/conversation-title-rendering.cjs')({ run, until, pause, window });
      assert.deepEqual(await run('failures'), [], 'no conversation title renderer errors');
      assert.deepEqual(errors, []);
      return;
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'quick-context-visual') {
      await require('./helpers/quick-context-visual.cjs')({ run, until, pause, window, root });
      assert.deepEqual(await run('failures'), []); assert.deepEqual(errors, []); return;
    }
    if (!['media-reveal', 'user-message-disclosure', 'markdown-table-links', 'inspector-cover', 'model-protocols', 'model-reasoning', 'composer-reference-sizing', 'pasted-text', 'ssh', 'compact-window', 'quick-context', 'delete-focus', 'tool-disclosure', 'tool-update-stability', 'terminal-task', 'composer-input', 'composer-prediction', 'composer-resize', 'composer-permissions', 'composer-paste-stability', 'previous-conversation', 'guidance-rendering', 'session-scroll', 'submission-motion', 'scroll-motion', 'stream-follow', 'reflow-scroll', 'first-submission', 'composer-layout', 'composer-presentation', 'turn-layout', 'more-apps', 'composer-memory', 'team-composer'].includes(process.env.CARDBUSH_APP_VIEWS_CASE)) {
    await until('reads.length >= 2', 'StrictMode preview effects');
    assert.equal(await run("views.normalizeInspectorBrowserAddress('127.0.0.1:51733')"), 'http://127.0.0.1:51733');
    for (const [input, expected] of [
      ['openai', 'https://www.google.com/search?q=openai'],
      ['今天的天气', 'https://www.google.com/search?q=%E4%BB%8A%E5%A4%A9%E7%9A%84%E5%A4%A9%E6%B0%94'],
      ['what is node.js', 'https://www.google.com/search?q=what%20is%20node.js'],
      ['example.com/docs?q=test', 'https://example.com/docs?q=test'],
      ['https://example.com/?q=1#test', 'https://example.com/?q=1#test'],
      ['[::1]:3000', 'http://[::1]:3000'], ['about:blank', 'about:blank'],
      ['javascript:alert(1)', ''], ['C:\\private\\notes.txt', ''], ['/tmp/private.txt', ''], ['file:///tmp/private.txt', ''], ['  ', ''],
    ]) assert.equal(await run(`views.normalizeInspectorBrowserAddress(${JSON.stringify(input)})`), expected, input);
    assert.equal(await run("views.inspectorSource('D:/fixture/report.xlsx')"), 'cardbush-file://office-preview/?path=D%3A%2Ffixture%2Freport.xlsx');
    assert.equal(await run("views.inspectorTargetIdentity('D:/Fixture/Code.ts')"), 'd:\\fixture\\code.ts');
    await run("preview('D:/fixture/second.md')");
    await until("reads.some(read => read.path.endsWith('second.md'))", 'switch file');
    await run("resolveReads('D:/fixture/second.md', '# Current preview')");
    await until("document.querySelector('.markdown-inspector-preview h1')?.textContent === 'Current preview'", 'new preview');
    const navigationCount = await run('navigation.length');
    await run("resolveReads('D:/fixture/first.md', '# Obsolete preview')");
    await pause();
    assert.equal(await run("document.querySelector('.markdown-inspector-preview h1').textContent"), 'Current preview', 'late history must not replace current file');
    assert.equal(await run('navigation.length'), navigationCount, 'disposed reads must not publish stale navigation');
    await run('inspectorRef.current.reload()');
    await until("reads.some(read => read.path.endsWith('second.md') && !read.done)", 'reload reads again');
    await run("resolveReads('D:/fixture/second.md', '# Reloaded preview')");
    await until("document.querySelector('h1')?.textContent === 'Reloaded preview'", 'reload result');
    const urlParagraph = '一条命令即可：`npm start`（前台 http://localhost:51231/，后台 http://localhost:51231/admin.html）。如果之前是用自定义 `PORT/ADMIN_TOKEN` 启动的';
    await run("preview('D:/fixture/links.md')");
    await until("reads.some(read => read.path.endsWith('links.md'))", 'URL paragraph read');
    await run(`resolveReads('D:/fixture/links.md', ${JSON.stringify(urlParagraph)})`);
    await until("document.querySelectorAll('.markdown-content a').length === 2", 'two independent localhost links');
    assert.deepEqual(await run("Array.from(document.querySelectorAll('.markdown-content a'), link => [link.textContent, link.getAttribute('href')])"), [
      ['localhost', 'http://localhost:51231/'],
      ['localhost', 'http://localhost:51231/admin.html'],
    ], 'bare URL pills show the domain and preserve exact destinations without Chinese prose');
    assert.ok(await run("Array.from(document.querySelectorAll('.markdown-content a'), link => link.classList.contains('web-link') && link.title.includes(link.href)).every(Boolean)"), 'full URLs remain available on hover');
    assert.equal(await run("document.querySelector('.markdown-content p').textContent"), urlParagraph.replaceAll('`', '').replace('http://localhost:51231/admin.html','localhost').replace('http://localhost:51231/','localhost'), 'all surrounding prose and punctuation remain visible');
    await run(`
      window.linkTargets = [];
      window.recordLinkTarget = event => linkTargets.push(event.detail.target);
      addEventListener('cardbush:open-inspector', recordLinkTarget);
      for (const link of document.querySelectorAll('.markdown-content a')) link.click();
      removeEventListener('cardbush:open-inspector', recordLinkTarget);
    `);
    assert.deepEqual(await run('linkTargets'), ['http://localhost:51231/', 'http://localhost:51231/admin.html'], 'clicks open the exact URL in the inspector');
    await require('./helpers/markdown-file-navigation.cjs')({ run, until, pause, window });
    await require('./helpers/chat-final-file-references.cjs')({ run, until, pause });
    await run("preview('D:/fixture/code.ts')");
    await until("reads.some(read => read.path.endsWith('code.ts'))", 'source read');
    await run("resolveReads('D:/fixture/code.ts', 'const extractedView = true;', true)");
    await until("document.querySelector('.source-inspector-preview')?.textContent.includes('extractedView')", 'lazy source syntax renderer');
    assert.equal(await run("document.querySelectorAll('.inspector-preview-notice').length"), 1);
    await run("preview('D:/fixture/unicode.txt')");
    await until("reads.some(read => read.path.endsWith('unicode.txt'))", 'Unicode text read');
    await run("resolveReads('D:/fixture/unicode.txt', '中文😀\\r\\n第二行\\r第三行', false, 'utf-16le')");
    await until("document.querySelector('.source-inspector-preview')?.textContent.includes('中文😀')", 'decoded UTF-16 reaches the text renderer');
    assert.equal(await run("document.querySelectorAll('.source-code-line').length"), 3, 'mixed CRLF/CR text has correct line boundaries');
    await run("preview('D:/fixture/legacy.log')");
    await until("reads.some(read => read.path.endsWith('legacy.log'))", 'legacy text read');
    assert.equal(await run("document.querySelector('.source-inspector-preview')?.textContent.includes('中文😀')"), false, 'new path does not show the old file while waiting');
    await run("resolveReads('D:/fixture/legacy.log', '旧编码中文', false, 'gb18030')");
    await until("document.querySelector('.inspector-preview-notice')?.textContent.includes('GB18030')", 'legacy decoding is explicit');
    if (!process.env.CARDBUSH_APP_VIEWS_CASE) {
      await require('./helpers/preview-language-stability.cjs')({ run, until, pause });
    }
    for (const extension of ['txt', 'md']) {
      await run(`preview('D:/fixture/huge.${extension}')`);
      await until(`reads.some(read => read.path.endsWith('huge.${extension}'))`, 'large text read');
      await run(`window.largePreviewText = '# many lines\\n'.repeat(20000); resolveReads('D:/fixture/huge.${extension}', largePreviewText, true)`);
      await until("!!document.querySelector('[data-render-mode=virtual] .source-code-line')", 'large text renders only nearby blocks');
      const largePreviewMetrics = await run(`(() => {
        const scroller = document.querySelector('.source-inspector-document, .markdown-inspector-document');
        return { rows: scroller.querySelectorAll('.source-code-line').length,
          viewport: scroller.clientHeight, scrollHeight: scroller.scrollHeight,
          parentHeight: scroller.parentElement.clientHeight };
      })()`);
      assert.ok(largePreviewMetrics.rows < 200,
        `large ${extension} must not allocate one DOM row per line: ${JSON.stringify(largePreviewMetrics)}`);
      assert.ok(largePreviewMetrics.viewport > 200 && largePreviewMetrics.viewport <= await run('innerHeight'),
        `large ${extension} has a bounded, usable viewport: ${JSON.stringify(largePreviewMetrics)}`);
      assert.ok(largePreviewMetrics.scrollHeight > largePreviewMetrics.viewport * 10,
        'virtualization preserves the full document scroll range');
      await run("window.largeScroller = document.querySelector('.source-inspector-document, .markdown-inspector-document'); largeScroller.scrollTop = largeScroller.scrollHeight;");
      await until("!!document.querySelector('[data-source-line=\"20001\"]')", 'all byte-bounded text remains reachable at the tail');
      assert.ok(await run("document.querySelectorAll('.source-code-line').length") < 200);
    }
    console.log('Large text previews passed: bounded TXT/Markdown viewports, fewer than 200 mounted rows and accessible line 20001.');
    await run("preview('D:/fixture/binary.txt')");
    await until("reads.some(read => read.path.endsWith('binary.txt'))", 'binary file read');
    const binaryDialogsBefore = await run('errorDialogs.length');
    await run("for (const read of reads.filter(read => read.path.endsWith('binary.txt'))) read.reject(new Error('Error invoking remote method: [text_preview_binary] Preview target is not a text file.'))");
    await until("document.querySelector('[role=alert] p')?.textContent === 'This is a binary file and cannot be previewed as text.'", 'binary errors do not expose IPC boilerplate');
    assert.equal(await run('errorDialogs.length'), binaryDialogsBefore, 'unsupported file previews stay in their panel');
    await run("window.externalFiles = []; cardbushDesktop.openPath = async path => { externalFiles.push(path); return ''; }; document.querySelector('.inspector-open-external').click()");
    await until('externalFiles.length === 1', 'unsupported file opens only on explicit click');
    assert.deepEqual(await run('externalFiles'), ['D:/fixture/binary.txt']);
    await until("!document.querySelector('.inspector-open-external').disabled", 'external opener has finished');
    await run("cardbushDesktop.openPath = async () => 'No application associated with this file'; document.querySelector('.inspector-open-external').click()");
    await until(`errorDialogs.length === ${binaryDialogsBefore + 1}`, 'external opener failure is a dialog, not navigation');
    await run("preview('D:/fixture/invalid.txt')");
    await until("reads.some(read => read.path.endsWith('invalid.txt'))", 'malformed text read');
    const encodingDialogsBefore = await run('errorDialogs.length');
    await run("for (const read of reads.filter(read => read.path.endsWith('invalid.txt'))) read.reject(new Error('[text_preview_encoding] Unsupported encoding'))");
    await until("document.querySelector('.inspector-file-fallback [role=alert]')?.textContent.includes('encoding')", 'unreadable text uses the same fallback');
    assert.equal(await run('errorDialogs.length'), encodingDialogsBefore, 'expected decoding limits stay in the preview');

    await run("preview('D:/fixture/pending.md')");
    await until("reads.some(read => read.path.endsWith('pending.md'))", 'pending read before fallback');
    const readsBeforeFallback = await run('reads.length');
    await run("window.externalFiles = []; cardbushDesktop.openPath = async path => { externalFiles.push(path); return ''; }; void 0");
    for (const target of ['D:/fixture/unregistered.project', 'file:///D:/fixture/未识别%20%23%201.futureformat', 'cardbush-file://text-preview/?path=D%3A%2Ffixture%2Funregistered.custom']) {
      await run(`preview(${JSON.stringify(target)})`);
      await until(`!!document.querySelector('.inspector-file-fallback') && navigation.at(-1)?.url === ${JSON.stringify(target)} && navigation.at(-1)?.loading === false`, 'unknown format fallback is ready');
      assert.equal(await run('reads.length'), readsBeforeFallback, 'unregistered format does not read or decode its content');
      assert.equal(await run("!!document.querySelector('webview, .right-inspector-preview-loading, [role=alert]')"), false, 'unsupported formats are a normal UI state, without guests or error dialogs');
      assert.equal(await run('externalFiles.length'), 0, 'opening a preview never starts an external application');
      await run('inspectorRef.current.reload()');
      await until('navigation.at(-1)?.loading === false', 'fallback refresh settles');
      assert.equal(await run('reads.length'), readsBeforeFallback, 'refresh does not change unknown-format policy');
    }
    const fallbackNavigationCount = await run('navigation.length');
    await run("resolveReads('D:/fixture/pending.md', '# Stale result')");
    await pause();
    assert.equal(await run('navigation.length'), fallbackNavigationCount, 'old text read cannot alter fallback navigation');
    assert.equal(await run("document.querySelector('.inspector-file-fallback-name').textContent"), 'unregistered.custom');
    await run("document.querySelector('.inspector-open-external').click()");
    await until('externalFiles.length === 1', 'fallback opens file on explicit click');
    assert.deepEqual(await run('externalFiles'), ['D:/fixture/unregistered.custom'], 'opener receives decoded local path');
    assert.equal(await run('errorDialogs.length'), encodingDialogsBefore, 'unknown formats do not create popup errors');
    await run("preview('D:/fixture/missing.md')");
    await until("reads.some(read => read.path.endsWith('missing.md'))", 'error preview read');
    await run("for (const read of reads.filter(read => read.path.endsWith('missing.md'))) read.reject(new Error('Fixture file unavailable'))");
    await until("document.querySelector('[role=alert]')?.textContent === 'Fixture file unavailable'", 'localized preview error boundary');
    await run("preview('D:/fixture/abandoned.md')");
    await until("reads.some(read => read.path.endsWith('abandoned.md'))", 'pending unmount read');
    await run('renderView(null)');
    await pause();
    const unmountedNavigationCount = await run('navigation.length');
    await run("resolveReads('D:/fixture/abandoned.md', '# Must stay unmounted')");
    await pause();
    assert.equal(await run('navigation.length'), unmountedNavigationCount);
    await require('./helpers/resizer-lifecycle.cjs')({ run, until, pause });
    await require('./helpers/inspector-snap.cjs')({ run, until, pause, window, root });
    await require('./helpers/sidebar-snap.cjs')({ run, until, pause, window });
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'inspector-resize') {
      assert.deepEqual(await run('failures'), [], 'no inspector resize renderer errors');
      assert.deepEqual(errors, []);
      return;
    }

    await run(`
      window.inspectorArgs = null;
      const topbarProps = { title: 'Fixture', language: 'en', inspectorOpen: false,
        onToggleInspector: (...args) => { inspectorArgs = args; } };
      renderView(h(views.TopBar, topbarProps));
      window.showToolbar = (inspectorOpen = true) => renderView(h(views.TopBar, { ...topbarProps, inspectorOpen, summary: { sessionId: "fixture", messages: [], changeReports: [] } }));
      void 0;
    `);
    await pause();
    assert.equal(await run("document.querySelectorAll('[data-inspector-toggle]').length"), 1, 'welcome has a permanent sidebar button');
    assert.equal(await run("document.querySelectorAll('[data-work-summary-toggle]').length"), 0, 'welcome still hides the work summary');
    assert.equal(await run("document.querySelector('[data-inspector-toggle]').getAttribute('aria-expanded')"), 'false');
    await run("document.querySelector('[data-inspector-toggle]').click()");
    assert.deepEqual(await run('inspectorArgs'), [], 'the toggle must not receive a React click event');
    await run('showToolbar(false)');
    await until("document.querySelectorAll('.topbar button').length === 2", 'both conversation actions visible');
    assert.equal(await run("document.querySelector('.window-conversation-identity:has([data-work-summary-toggle])').nextElementSibling?.matches('[data-inspector-toggle]')"), true, 'work summary precedes the right sidebar toggle');
    await run('showToolbar()');
    await until("!!document.querySelector('.topbar [data-inspector-toggle][aria-expanded=true]')", 'the title bar keeps the inspector toggle reachable');
    assert.equal(await run("document.querySelector('.topbar .lucide-menu')"), null, 'the old left sidebar hamburger is removed from conversation titles');
    await require('./helpers/window-sidebar-toggle.cjs')({ run, until, pause, window, root });
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'titlebar') {
      assert.deepEqual(await run('failures'), [], 'no title bar renderer errors');
      assert.deepEqual(errors, []);
      return;
    }
    await require('./helpers/inspector-start-layout.cjs')({ run, until, pause, window, root });
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'inspector') {
      assert.deepEqual(await run('failures'), [], 'no inspector renderer errors');
      assert.deepEqual(errors, []);
      return;
    }
    }

    await run(`
      const noop = async () => {};
      window.chatProps = {
        language: 'en', theme: 'dark', title: 'Fixture session',
        sidebarCollapsed: false, windowMaximized: false, activeConversationId: 'draft',
        selectedProjectDir: 'D:/fixture', activeProjectDir: 'D:/fixture', projectPathAliases: [],
        availableProjects: [{ id: 'project', title: 'Fixture project', rootPath: 'D:/fixture' }],
        projectContext: '', messages: [],
        changeReports: [], skills: [], disabledSkillNames: new Set(),
        visualInputAvailable: false, visualInputEnabled: false,
        subagentObservabilityAvailable: false, shadowAvailable: false, shadowAccentColor: '#999999',
        shadowThemeVariables: {}, thinkingVisible: false, guidanceDeliveryMode: 'queue',
        loading: true, historyLoading: false, sending: false, stopping: false, activeTurnId: '',
        queuedMessageCount: 0, queuedMessagePreview: '', queuedMessages: [], pendingInteraction: null,
        error: null, notice: null, selectedModel: 'fixture', availableModels: [],
        referencePlanAvailable: false, referencePlanMode: 'off', permissionMode: 'ask_for_approval',
        subagentPermissionRouting: 'user', reasoningLevelAvailable: false, reasoningLevel: 'high',
        reasoningLevels: [], gitAvailable: false, draft: '',
      };
      for (const name of ${JSON.stringify(loadChatCallbackNames())}) chatProps[name] = noop;
      window.updateChat = patch => { Object.assign(chatProps, patch);
        const panel = h(views.ChatPanel, chatProps);
        renderView(${JSON.stringify(['ssh', 'composer-layout'].includes(process.env.CARDBUSH_APP_VIEWS_CASE))} ? h('section', {className:'main-stage',style:{height:'100%'}}, panel) : panel);
      };
      updateChat({});
    `);
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'media-reveal') {
      await require('./helpers/media-reveal.cjs')({ run, until, pause, window, root });
      assert.deepEqual(await run('failures'), [], 'no media reveal renderer errors');
      assert.deepEqual(errors, []);
      return;
    }
    if (!process.env.CARDBUSH_APP_VIEWS_CASE || process.env.CARDBUSH_APP_VIEWS_CASE === 'attachment-layout') {
      await require('./helpers/chat-attachment-layout.cjs')({ run, until, pause, window, root });
      if (process.env.CARDBUSH_APP_VIEWS_CASE) {
        assert.deepEqual(await run('failures'), [], 'no attachment layout renderer errors');
        assert.deepEqual(errors, []); return;
      }
    }
    if (!process.env.CARDBUSH_APP_VIEWS_CASE || process.env.CARDBUSH_APP_VIEWS_CASE === 'user-message-disclosure') {
      await require('./helpers/user-message-disclosure.cjs')({ run, until, pause, window, root });
      if (process.env.CARDBUSH_APP_VIEWS_CASE) {
        assert.deepEqual(await run('failures'), [], 'no user message disclosure renderer errors');
        assert.deepEqual(errors, []);
        return;
      }
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'inspector-cover') {
      await require('./helpers/inspector-cover.cjs')({ run, until, pause, window, root });
      assert.deepEqual(await run('failures'), [], 'no cover/composer renderer errors'); assert.deepEqual(errors, []); return;
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'composer-presentation') {
      await require('./helpers/composer-presentation.cjs')({ run, until, pause, window, root });
      assert.deepEqual(await run('failures'), [], 'no presentation renderer errors'); assert.deepEqual(errors, []); return;
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'first-submission') {
      await require('./helpers/chat-first-submission.cjs')({ run, until, pause, window, root });
      assert.deepEqual(await run('failures'), [], 'no first-submission renderer errors'); assert.deepEqual(errors, []); return;
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'composer-reference-sizing') {
      await require('./helpers/composer-reference-sizing.cjs')({ run, until, pause, window, root });
      assert.deepEqual(await run('failures'), [], 'no composer reference renderer errors'); assert.deepEqual(errors, []); return;
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'team-composer') {
      await require('./helpers/team-composer.cjs')({ run, until, pause, window, root });
      await require('./helpers/team-chat-selection.cjs')({ run, until, pause });
      assert.deepEqual(await run('failures'), [], 'no Team composer renderer errors'); assert.deepEqual(errors, []); return;
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'composer-layout') {
      await require('./helpers/home-composer-layout.cjs')({ run, until, pause, window, root });
      assert.deepEqual(await run('failures'), [], 'no composer layout renderer errors'); assert.deepEqual(errors, []); return;
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'composer-memory') {
      await require('./helpers/composer-memory.cjs')({ run, until, pause, window, root });
      assert.deepEqual(await run('failures'), [], 'no memory shortcut renderer errors'); assert.deepEqual(errors, []); return;
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'model-reasoning') {
      await require('./helpers/model-reasoning.cjs')({ run, until, pause });
    }
    if (!process.env.CARDBUSH_APP_VIEWS_CASE || process.env.CARDBUSH_APP_VIEWS_CASE === 'local-model-catalog') {
      await require('./helpers/local-model-catalog.cjs')({ run, until, pause });
      if (process.env.CARDBUSH_APP_VIEWS_CASE) {
        assert.deepEqual(await run('failures'), [], 'no local catalogue renderer errors');
        assert.deepEqual(errors, []); return;
      }
    }
    if (!process.env.CARDBUSH_APP_VIEWS_CASE || ['model-reasoning', 'conversation-models'].includes(process.env.CARDBUSH_APP_VIEWS_CASE)) {
      await require('./helpers/conversation-models.cjs')({ run, until, pause });
      if (process.env.CARDBUSH_APP_VIEWS_CASE) {
        assert.deepEqual(await run('failures'), [], 'no conversation model renderer errors'); assert.deepEqual(errors, []); return;
      }
    }
    if (!process.env.CARDBUSH_APP_VIEWS_CASE || process.env.CARDBUSH_APP_VIEWS_CASE === 'model-protocols') {
      await require('./helpers/composer-model-protocols.cjs')({ run, until, window, root });
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'model-protocols') {
      assert.deepEqual(await run('failures'), [], 'no protocol picker renderer errors'); assert.deepEqual(errors, []); return;
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'pasted-text') {
      await require('./helpers/composer-pasted-text.cjs')({ run, until, pause, window, root });
      assert.deepEqual(await run('failures'), [], 'no pasted text renderer errors'); assert.deepEqual(errors, []); return;
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'more-apps') {
      await require('./helpers/more-apps.cjs')({ run, until, pause, window, root });
      assert.deepEqual(await run('failures'), [], 'no More apps renderer errors'); assert.deepEqual(errors, []); return;
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'quick-context') {
      await require('./helpers/quick-context-layout.cjs')({ run, until, pause, window, root });
      assert.deepEqual(await run('failures'), [], 'no context rail renderer errors');
      assert.deepEqual(errors, []);
      return;
    }
    if (!process.env.CARDBUSH_APP_VIEWS_CASE || process.env.CARDBUSH_APP_VIEWS_CASE === 'paced-answer') {
      await require('./helpers/paced-answer.cjs')({ run, until });
      assert.deepEqual(await run('failures'), [], 'no paced answer renderer errors');
      if (process.env.CARDBUSH_APP_VIEWS_CASE) {
        assert.deepEqual(errors, []);
        return;
      }
    }
    if (!process.env.CARDBUSH_APP_VIEWS_CASE || process.env.CARDBUSH_APP_VIEWS_CASE === 'markdown-table-links') {
      await require('./helpers/markdown-table-links.cjs')({ run, until, pause, window, root });
      if (process.env.CARDBUSH_APP_VIEWS_CASE) {
        assert.deepEqual(await run('failures'), [], 'no table link renderer errors');
        assert.deepEqual(errors, []);
        return;
      }
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'markdown-tables') {
      await require('./helpers/markdown-table-layout.cjs')({ run, until, pause, window, root });
      assert.deepEqual(await run('failures'), [], 'no table renderer errors');
      assert.deepEqual(errors, []);
      return;
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'delete-focus') {
      await require('./helpers/delete-conversation-focus.cjs')({ run, until, pause, window, root });
      assert.deepEqual(await run('failures'), [], 'no deletion focus renderer errors');
      assert.deepEqual(errors, []);
      return;
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'ssh') {
      await require('./helpers/ssh-ui.cjs')({ run, until, pause, window, root });
      assert.deepEqual(await run('failures'), []); assert.deepEqual(errors, []); return;
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'compact-window') {
      await require('./helpers/compact-window.cjs')({ run, until, pause, window, root });
      assert.deepEqual(await run('failures'), [], 'no compact window renderer errors');
      assert.deepEqual(errors, []);
      return;
    }
    await until("!!document.querySelector('.welcome-composer textarea')", 'welcome composer during background startup');
    assert.equal(await run("!!document.querySelector('.loading-view')"), false, 'initial catalog loading never replaces the page');
    await run(`window.startupComposer = document.querySelector('.welcome-composer textarea'); updateChat({ loading: false });`);
    await until("document.querySelector('.welcome-composer textarea') === startupComposer", 'composer remains mounted after startup');
    await run('updateChat({ loading: true, historyLoading: true })');
    await until("document.querySelector('.loading-view')?.textContent.includes('Loading conversation')", 'history loading');
    await run('updateChat({ loading: false, historyLoading: false })');
    await until("!!document.querySelector('.welcome-composer .composer-tools button')", 'centered new chat composer');
    await until("!!document.querySelector('.new-chat-input .workspace-location-control > button')", 'project selector above welcome composer');
    await run("document.querySelector('.workspace-location-control > button').click()");
    await until("!!document.querySelector('.ssh-dialog')", 'welcome project menu');
    await run("(document.querySelector('.ssh-dialog') || document).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))");
    await until("!document.querySelector('.ssh-dialog')", 'Escape closes only the project menu');
    if (!process.env.CARDBUSH_APP_VIEWS_CASE || process.env.CARDBUSH_APP_VIEWS_CASE === 'composer-permissions') {
      await require('./helpers/composer-permissions.cjs')({ run, until, pause, window, root });
      if (process.env.CARDBUSH_APP_VIEWS_CASE) {
        assert.deepEqual(await run('failures'), [], 'no permission popup renderer errors');
        assert.deepEqual(errors, []);
        return;
      }
    }
    if (!process.env.CARDBUSH_APP_VIEWS_CASE || process.env.CARDBUSH_APP_VIEWS_CASE === 'composer-resize') {
      await require('./helpers/composer-resize.cjs')({ run, until, pause, window, root });
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'composer-resize') {
      assert.deepEqual(await run('failures'), [], 'no composer resize renderer errors');
      assert.deepEqual(errors, []);
      return;
    }
    if (!process.env.CARDBUSH_APP_VIEWS_CASE || process.env.CARDBUSH_APP_VIEWS_CASE === 'work-summary-layout') {
      await require('./helpers/work-summary-layout.cjs')({ run, until, pause, window, root });
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'work-summary-layout') {
      assert.deepEqual(await run('failures'), [], 'no work summary layout renderer errors');
      assert.deepEqual(errors, []);
      return;
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'composer-backdrop') {
      await require('./helpers/composer-backdrop.cjs')({ run, until, pause, window, root });
      assert.deepEqual(await run('failures'), [], 'no backdrop renderer errors');
      assert.deepEqual(errors, []); return;
    }
    if (!process.env.CARDBUSH_APP_VIEWS_CASE || process.env.CARDBUSH_APP_VIEWS_CASE === 'history-scroll') {
      await require('./helpers/chat-history-scroll.cjs')({ run, until, pause, window });
      assert.deepEqual(await run('failures'), [], 'no long-history renderer errors');
      assert.deepEqual(errors, []);
      if (process.env.CARDBUSH_APP_VIEWS_CASE) return;
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'reflow-scroll') {
      await require('./helpers/chat-reflow-scroll.cjs')({ run, until, pause });
      assert.deepEqual(await run('failures'), [], 'no reflow renderer errors');
      assert.deepEqual(errors, []); return;
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'session-scroll') {
      await require('./helpers/history-pages.cjs')({ run, until, pause });
      for (const theme of ['theme-dark']) await require('./helpers/chat-session-scroll.cjs')({ run, until, pause, theme });
      assert.deepEqual(await run('failures'), [], 'no session scroll renderer errors');
      assert.deepEqual(errors, []);
      return;
    }
    if (!process.env.CARDBUSH_APP_VIEWS_CASE || process.env.CARDBUSH_APP_VIEWS_CASE === 'file-drop') {
      await require('./helpers/chat-file-drop.cjs')({ run, until, pause });
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'file-drop') {
      assert.deepEqual(await run('failures'), [], 'no file drop renderer errors');
      assert.deepEqual(errors, []);
      return;
    }
    await run(`
      const messages = [
        { id: 'user-a', role: 'user', content: 'Fixture user question', turnId: 'turn-a', createdAt: '2026-09-05T00:00:00Z' },
        { id: 'assistant-a', role: 'assistant', content: 'Fixture assistant answer', turnId: 'turn-a', createdAt: '2026-09-05T00:00:01Z' },
      ];
      updateChat({ activeConversationId: 'session-a', messages });
    `);
    await until("document.querySelector('.message-list')?.textContent.includes('Fixture assistant answer')", 'draft to loaded session');
    if (!process.env.CARDBUSH_APP_VIEWS_CASE || process.env.CARDBUSH_APP_VIEWS_CASE === 'previous-conversation') {
      await require('./helpers/previous-conversation.cjs')({ run, until, pause });
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'previous-conversation') {
      assert.deepEqual(await run('failures'), [], 'no previous conversation renderer errors');
      assert.deepEqual(errors, []);
      return;
    }
    if (!process.env.CARDBUSH_APP_VIEWS_CASE || process.env.CARDBUSH_APP_VIEWS_CASE === 'composer-input') {
      await require('./helpers/composer-input.cjs')({ run, until, pause, window, root });
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'composer-prediction') {
      await require('./helpers/composer-prediction.cjs')({ run, until, pause, window, root });
      assert.deepEqual(await run('failures'), [], 'no prediction renderer errors'); assert.deepEqual(errors, []); return;
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'composer-paste-stability') {
      await require('./helpers/composer-paste-stability.cjs')({ run, until, pause, window, root });
      assert.deepEqual(await run('failures'), [], 'no paste renderer errors'); assert.deepEqual(errors, []); return;
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'composer-input') {
      assert.deepEqual(await run('failures'), [], 'no composer input renderer errors');
      assert.deepEqual(errors, []);
      return;
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'startup') {
      await run(`window.startupMessage = document.querySelector('.message-list'); updateChat({ loading: true, historyLoading: true });`);
      assert.equal(await run("document.querySelector('.message-list') === startupMessage && !document.querySelector('.loading-view')"), true, 'refresh preserves loaded conversation content');
      assert.deepEqual(await run('failures'), []);
      assert.deepEqual(errors, []);
      return;
    }
    if (!process.env.CARDBUSH_APP_VIEWS_CASE || process.env.CARDBUSH_APP_VIEWS_CASE === 'solution-selection') {
      await require('./helpers/solution-selection.cjs')({ run, until, pause, window, root });
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'solution-selection') {
      assert.deepEqual(await run('failures'), [], 'no solution selection renderer errors');
      assert.deepEqual(errors, []);
      return;
    }
    if (!process.env.CARDBUSH_APP_VIEWS_CASE || process.env.CARDBUSH_APP_VIEWS_CASE === 'guidance-rendering') {
      await require('./helpers/chat-guidance-rendering.cjs')({ run, until, pause, window, root });
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'guidance-rendering') {
      assert.deepEqual(await run('failures'), [], 'no guidance renderer errors');
      assert.deepEqual(errors, []);
      return;
    }
    if (!process.env.CARDBUSH_APP_VIEWS_CASE || process.env.CARDBUSH_APP_VIEWS_CASE === 'tool-disclosure') {
      await require('./helpers/chat-tool-disclosure.cjs')({ run, until, pause, window, root });
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'tool-disclosure') {
      assert.deepEqual(await run('failures'), [], 'no tool disclosure renderer errors');
      assert.deepEqual(errors, []);
      return;
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'terminal-task') {
      await require('./helpers/terminal-task-status.cjs')({ run, until, pause });
      assert.deepEqual(await run('failures'), [], 'no terminal status renderer errors');
      assert.deepEqual(errors, []);
      return;
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'long-transcript') {
      await require('./helpers/chat-long-transcript.cjs')({ run, until, pause });
      assert.deepEqual(await run('failures'), [], 'no long transcript renderer errors');
      assert.deepEqual(errors, []);
      return;
    }
    if (!process.env.CARDBUSH_APP_VIEWS_CASE || process.env.CARDBUSH_APP_VIEWS_CASE === 'tool-update-stability') {
      await require('./helpers/chat-transcript-batching.cjs')({ run, until, pause });
      await require('./helpers/chat-tool-update-stability.cjs')({ run, until, pause, window, root });
      await require('./helpers/chat-tool-update-stability.cjs')({ run, until, pause, window, root, theme: 'theme-dark' });
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'tool-update-stability') {
      await require('./helpers/chat-tool-packages.cjs')({ run, until, pause });
      assert.deepEqual(await run('failures'), [], 'no tool update renderer errors');
      assert.deepEqual(errors, []);
      return;
    }
    if (!process.env.CARDBUSH_APP_VIEWS_CASE || ['window-scroll', 'window-scroll-references'].includes(process.env.CARDBUSH_APP_VIEWS_CASE)) {
      await require('./helpers/chat-window-reference-scroll.cjs')({ run, until, pause, window });
      await require('./helpers/chat-window-reference-scroll.cjs')({ run, until, pause, window, theme: 'theme-bright' });
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'window-scroll-references') {
      assert.deepEqual(await run('failures'), [], 'no reference refresh renderer errors');
      assert.deepEqual(errors, []);
      return;
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'window-scroll-logs') {
      await require('./helpers/chat-window-scroll-diagnostics.cjs')({ run, until, pause, window });
      assert.deepEqual(await run('failures'), [], 'no window diagnostic renderer errors');
      assert.deepEqual(errors, []);
      return;
    }
    if (!process.env.CARDBUSH_APP_VIEWS_CASE || process.env.CARDBUSH_APP_VIEWS_CASE === 'submission-motion') {
      await require('./helpers/chat-change-summary-transition.cjs')({ run, until, pause, window, root });
      await require('./helpers/chat-submission-motion.cjs')({ run, until, pause, window, root });
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'submission-motion') {
      assert.deepEqual(await run('failures'), [], 'no submission renderer errors');
      assert.deepEqual(errors, []);
      return;
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'scroll-motion') {
      await require('./helpers/chat-scroll-motion.cjs')({ run, until, pause, window });
      assert.deepEqual(await run('failures'), [], 'no scroll motion renderer errors');
      assert.deepEqual(errors, []);
      return;
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'keyboard-shortcuts') {
      await require('./helpers/keyboard-shortcuts.cjs')({ run, until, pause, window, root });
      assert.deepEqual(await run('failures'), [], 'no keyboard shortcuts renderer errors');
      assert.deepEqual(errors, []);
      return;
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'stream-follow') {
      await require('./helpers/chat-stream-follow.cjs')({ run, until, pause, window, root });
      assert.deepEqual(await run('failures'), [], 'no stream follow renderer errors');
      assert.deepEqual(errors, []);
      return;
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'window-scroll') {
      await require('./helpers/chat-reflow-scroll.cjs')({ run, until, pause });
      await require('./helpers/chat-window-scroll.cjs')({ run, until, pause, window });
      await require('./helpers/chat-window-scroll.cjs')({ run, until, pause, window, theme: 'theme-dark' });
      await require('./helpers/chat-stream-append.cjs')({ run, until, pause, window, root });
      await require('./helpers/chat-session-scroll.cjs')({ run, until, pause });
      assert.deepEqual(await run('failures'), [], 'no window scroll renderer errors');
      assert.deepEqual(errors, []);
      return;
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'turn-layout') {
      await require('./helpers/chat-turn-layout.cjs')({ run, until, pause, window, root });
      assert.deepEqual(await run('failures'), [], 'no turn layout renderer errors');
      assert.deepEqual(errors, []);
      return;
    }
    if (!process.env.CARDBUSH_APP_VIEWS_CASE || process.env.CARDBUSH_APP_VIEWS_CASE === 'background-input') {
      await require('./helpers/background-turn-input.cjs')({ run, until, pause });
    }
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'background-input') {
      assert.deepEqual(await run('failures'), [], 'no background input renderer errors');
      assert.deepEqual(errors, []);
      return;
    }
    await require('./helpers/queue-interaction.cjs')({ run, until, pause, window, root });
    await require('./helpers/queue-images.cjs')({ run, until, pause, window, root });
    if (process.env.CARDBUSH_APP_VIEWS_CASE === 'queue') {
      assert.deepEqual(await run('failures'), [], 'no queue renderer errors');
      assert.deepEqual(errors, []);
      return;
    }
    await run("window.retainedList = document.querySelector('.message-list'); updateChat({ title: 'Updated title' })");
    await pause();
    assert.equal(await run("retainedList === document.querySelector('.message-list')"), true, 'unrelated root props must not remount the list');
    await run("updateChat({ sending: true, activeTurnId: 'turn-a' })");
    await pause();
    await run("updateChat({ sending: false, activeTurnId: '' })");
    await until("document.querySelector('.message-list')?.textContent.includes('Fixture assistant answer')", 'stop keeps transcript');
    assert.equal(await run("document.querySelectorAll('.message-list').length"), 1);
    await run(`
      const localId = 'loop-optimistic';
      window.loopState = { 'session-a': [
        { id: 'loop-user', role: 'user', content: 'Desktop demo', turnId: 'loop-turn' },
        { id: localId, role: 'assistant', content: '', turnId: 'loop-turn' },
      ] };
      window.loopRoutes = Array.from({ length: 11 }, (_, index) => ({
        messageId: 'loop-round-' + index, turnId: 'loop-turn', segmentOrdinal: 1,
      }));
      for (let index = 0; index < loopRoutes.length; index++) {
        loopState = views.appendAssistantDelta(loopState, 'session-a', localId,
          index === 10 ? 'Only the final answer.' : 'Loop narration ' + index + '.', loopRoutes[index],
          { reason: 'segment_completed', segmentId: 'block-' + index, segmentOrdinal: 1 });
      }
      updateChat({ messages: loopState['session-a'], sending: true, activeTurnId: 'loop-turn' });
    `);
    await until("document.querySelector('.assistant-active-transcript')?.textContent.includes('Loop narration 0.')", 'live loop transcript');
    await run(`
      loopState = views.markLocalAssistantTurnCompleted(loopState, 'session-a', 'loop-optimistic',
        new Date().toISOString(), loopRoutes[10], 'Only the final answer.');
      loopState = views.applyTurnTerminalSnapshot(loopState, 'session-a', 'loop-optimistic', {
        turnId: 'loop-turn', status: 'completed', stopped: false, completedAt: new Date().toISOString(),
      });
      updateChat({ messages: loopState['session-a'], sending: false, activeTurnId: '' });
    `);
    await until("document.querySelector('.assistant-final-answer')?.textContent === 'Only the final answer.'", 'final answer excludes loop narration');
    assert.equal(await run("document.querySelectorAll('.message-row.assistant').length"), 1, 'one completed answer row');
    assert.equal(await run("document.querySelector('.message-list').textContent.includes('Loop narration')"), false, 'process text does not leak into completed chat');
    await require('./helpers/chat-stream-append.cjs')({ run, until, pause, window, root });
    await require('./helpers/chat-tool-packages.cjs')({ run, until, pause });
    await require('./helpers/chat-session-scroll.cjs')({ run, until, pause });
    await window.webContents.insertCSS(readSourceFile(path.join(root, 'src/styles/appearance.css'), 'utf8'));
    await require('./helpers/chat-stream-append.cjs')({ run, until, pause, window, root, theme: 'theme-dark' });
    await require('./helpers/chat-stream-follow.cjs')({ run, until, pause, window, root });
    await require('./helpers/chat-tool-packages.cjs')({ run, until, pause, theme: 'theme-dark' });
    await require('./helpers/chat-session-scroll.cjs')({ run, until, pause, theme: 'theme-dark' });
    await run("window.viewTheme = 'theme-dark'; void 0;");
    await run("updateChat({ activeConversationId: 'session-b', messages: [{ id: 'user-b', role: 'user', content: 'Other session only', createdAt: '2026-09-05T00:00:02Z' }] })");
    await until("document.querySelector('.message-list')?.textContent.includes('Other session only')", 'session switch');
    assert.equal(await run("document.querySelector('.message-list').textContent.includes('Fixture assistant answer')"), false, 'no cross-session transcript');
    await run(`window.beforeFailure = {onClearError: chatProps.onClearError, onRefreshActiveSession: chatProps.onRefreshActiveSession};
      window.refreshes = 0;
      window.showFailure = () => updateChat({ sending: false, error: 'Connection timed out (UND_ERR_CONNECT_TIMEOUT)',
        connectionRecovery: {state:'failed', source:'network', reason:'UND_ERR_CONNECT_TIMEOUT', sessionId:'session-b', createdAt:new Date().toISOString()},
        onClearError: () => updateChat({error:null, connectionRecovery:undefined}),
        onRefreshActiveSession: async () => { window.refreshes++; } });
      showFailure();`);
    await until("document.querySelector('.message-list-content .conversation-status.failed .conversation-status-summary')?.innerText.includes('Connection timed out')", 'inline timeout');
    assert.equal(await run("document.querySelectorAll('.chat-panel .conversation-status.failed').length"), 1, 'the transport and its terminal error share one alert');
    assert.equal(await run("!!document.querySelector('.chat-panel > .runtime-status-banner')"), false);
    assert.ok(await run(`(() => {
      const row = document.querySelector('.message-list-content .conversation-status.failed');
      const box = row.getBoundingClientRect(), track = document.querySelector('.message-list-item').getBoundingClientRect();
      return box.height <= 30 && Math.abs(box.left + box.right - track.left - track.right) < 2 &&
        !row.innerText.includes('UND_ERR_CONNECT_TIMEOUT') && row.textContent.includes('UND_ERR_CONNECT_TIMEOUT');
    })()`), 'collapsed diagnostics are centered and fit on one line');
    await run("document.querySelector('.message-list-content .runtime-status-dismiss').click()");
    await until("!document.querySelector('.conversation-status.failed')", 'dismiss failed connection');
    assert.equal(await run('refreshes'), 0);
    await run('showFailure()');
    await until("!!document.querySelector('.message-list-content .runtime-status-action')", 'retry available');
    await run("document.querySelector('.message-list-content .runtime-status-action').click()");
    await until("refreshes===1 && !document.querySelector('.conversation-status.failed')", 'retry refreshes the session once');
    await run(`updateChat({ ...beforeFailure, sending: false, messages: [{ id: 'context-failure', role: 'assistant', content: '', status: 'failed',
      metadata: { stop_reason: 'current_turn_context_limit_exceeded', stop_details: { estimatedPromptTokens: 225000, usableInputTokens: 224000 } } }] });`);
    await until("document.querySelector('[data-failure-reason=current_turn_context_limit_exceeded]')?.textContent.includes('225,000')", 'context failure explains the measured budget');
    assert.equal(await run("document.querySelector('[data-failure-reason=current_turn_context_limit_exceeded]').textContent.includes('224,000')"), true);
    assert.equal(await run("document.querySelector('[data-failure-reason=current_turn_context_limit_exceeded]').innerText.includes('225,000')"), false, 'budget details start collapsed');
    await run("document.querySelector('[data-failure-reason=current_turn_context_limit_exceeded] .conversation-status-summary').click()");
    await until("document.querySelector('[data-failure-reason=current_turn_context_limit_exceeded]').innerText.includes('225,000')", 'budget details remain available');
    await run(`updateChat({ messages: [{ id: 'output-failure', role: 'assistant', content: '', status: 'failed',
      metadata: { stop_reason: 'model_output_limit_exceeded', stop_details: { continuationAttempts: 2 } } }] });`);
    await until("document.querySelector('[data-failure-reason=model_output_limit_exceeded]')?.textContent.includes('2 times')", 'output failure explains bounded continuation');
    await require('./helpers/quick-context-layout.cjs')({ run, until, pause, window, root });
    await require('./helpers/sidebar-title-layout.cjs')({ run, until, pause, window, root });
    await require('./helpers/project-hover-preview.cjs')({ run, until, pause, window, root });
    await run(`
      window.retryNotice = {
        state: 'retrying', source: 'provider', sessionId: 'fixture', attempt: 8,
        maxAttempts: null, nextRetryMs: 1500, createdAt: new Date().toISOString(),
        reason: 'ECONNRESET', message: 'Connection error. (ECONNRESET)',
      };
      window.showRetryNotice = () => renderView(h(views.ConversationConnectionNotice, { language: 'zh', update: retryNotice }));
      showRetryNotice();
    `);
    await until("document.querySelector('.conversation-connection-notice')?.textContent.includes('秒后重试')", 'retry countdown');
    assert.equal(await run("document.querySelector('.conversation-connection-notice').innerText.includes('ECONNRESET')"), false, 'hide diagnostic codes during countdown');
    await run("document.querySelector('.conversation-connection-notice summary').click()");
    await until("document.querySelector('.conversation-connection-notice').innerText.includes('ECONNRESET')", 'the retry reason is available on demand');
    assert.equal(await run("document.querySelector('.conversation-connection-notice').textContent.includes('将持续重试，可点击停止')"), true);
    await until("document.querySelector('.conversation-connection-notice')?.textContent.includes('正在重新请求模型')", 'elapsed retry delay becomes an in-flight request');
    await run(`retryNotice = { ...retryNotice, state: 'failed', message: 'Authentication failed' }; showRetryNotice();`);
    await until("document.querySelector('.conversation-connection-notice')?.getAttribute('role') === 'alert'", 'terminal failure alert');
    assert.equal(await run("document.querySelector('.conversation-connection-notice').textContent.includes('将持续重试')"), false);
    await run('renderView(null)');
    await pause(400);
    assert.deepEqual(await run('failures'), [], 'no renderer exceptions or rejected effects');
    await require('./helpers/capability-refresh.cjs')({ run, until, pause });
    await require('./helpers/task-workspace-view.cjs')({ run, until, pause, window, root });
    assert.deepEqual(await run('failures'), [], 'workspace controls must not produce renderer exceptions');
    assert.deepEqual(errors, []);
    console.log('App views passed: module ownership, StrictMode, preview races/reload/error/unmount, lazy syntax, toolbar, welcome, session switch and stop.');
  } finally { window.destroy(); }
});

function loadChatCallbackNames() {
  const file = path.join(root, 'src/features/chat/ChatPanel.tsx');
  const source = ts.createSourceFile(file, readSourceFile(file, 'utf8'), ts.ScriptTarget.Latest, true);
  const chat = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name.text === 'ChatPanel');
  return chat.parameters[0].name.elements.map(element => element.name.text).filter(name => /^on[A-Z]/.test(name));
}
