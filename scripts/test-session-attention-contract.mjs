import { readSourceFile } from './helpers/read-source-file.cjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

import ts from 'typescript';

const read = (...parts) => readSourceFile(path.join(process.cwd(), ...parts), 'utf8');
const main = read('electron', 'main.ts');
const preload = read('electron', 'preload.ts');
const hook = read('src', 'hooks', 'useCardbushChat.ts');
const app = read('src', 'App.tsx');
const sidebar = read('src', 'features', 'sidebar', 'ChatSidebar.tsx');
const storage = read('src', 'features', 'sessionAttention.ts');
const routing = read('electron', 'sessionAttentionRouting.ts');
const css = read('src', 'styles', 'app.css');
const packageJson = JSON.parse(read('package.json'));
const guiRunner = read('scripts', 'run-electron-gui.mjs');
const devRunner = read('scripts', 'run-electron-dev.mjs');
const electronRuntime = read('scripts', 'cardbush-electron-runtime.mjs');
const iconGenerator = read('scripts', 'generate-cardbush-icon.cjs');
const windowsIcon = readSourceFile(path.join(process.cwd(), 'assets', 'cardbush.ico'));
const windowAppearance = read('electron', 'windowAppearance.ts');

assert.match(main, /Notification\.isSupported\(\)/);
assert.match(main, /dark:\s*'#1a1a1a'/);
assert.doesNotMatch(main, /dark:\s*'#ff1a1a1a'/);
assert.match(windowAppearance, /target\.setBackgroundColor\(opaqueBackground\)/);
assert.match(windowAppearance, /target\.contentView\.setBackgroundColor\(opaqueBackground\)/);
assert.match(
  windowAppearance,
  /target\.setBackgroundMaterial\('none'\)[\s\S]*?target\.setBackgroundColor\(opaqueBackground\)/,
  'native material must be applied before the final themed HWND background',
);
assert.match(main, /stage:\s*'background-applied'/);
assert.match(main, /const actualBackground = target\.getBackgroundColor\(\)/);
assert.match(main, /!isWindowVisible\(mainWindow\) \|\| !mainWindow\.isFocused\(\)/);
assert.match(main, /notification\.on\('click',[\s\S]*?attention:open-session/);
assert.match(main, /Notification\.handleActivation\(/);
assert.match(main, /toastXml:\s*sessionAttentionToastXml/);
assert.match(main, /sessionAttentionOpenQueue\.enqueue\(sessionId, Date\.now\(\), messageId\)/);
assert.match(main, /attention:consume-open-session/);
assert.match(main, /mainWindow\.restore\(\);[\s\S]*?mainWindow\.show\(\);[\s\S]*?mainWindow\.focus\(\);[\s\S]*?mainWindow\.moveTop\(\)/);
assert.match(main, /mainWindow\.setOverlayIcon\(/);
assert.match(main, /attention:set-count/);
assert.match(main, /cardbushAppUserModelId = windowsShellAppUserModelId\(\{\s*msix: process\.windowsStore === true, packaged: cardbushRuntimeIsPackaged, executablePath: process\.execPath/);
const processIdentityWrites = main.split(/\r?\n/).filter(line => line.includes('app.setAppUserModelId('));
assert.ok(processIdentityWrites.length > 0, 'standalone Windows startup sets its explicit AppUserModelID');
for (const line of processIdentityWrites) {
  assert.match(line, /if \(cardbushAppUserModelId\) app\.setAppUserModelId\(cardbushAppUserModelId\)/);
}
assert.match(main, /window\.setIcon\(icon\)/);
assert.match(main, /const logoAssetNames = \['cardbush-app-icon\.png', 'cardbush\.ico'\]/);
assert.match(main, /const icon = loadCardbushTrayIcon\(32\)/);
assert.match(main, /function cropTransparentIconPadding\(image: NativeImage\)/);
assert.match(main, /const cropped = cropTransparentIconPadding\(image\)/);
assert.match(main, /const safePadding = Math\.ceil\(Math\.max\(contentWidth, contentHeight\) \* 0\.06\)/);
assert.match(main, /if \(cardbushAppUserModelId\) window\.setAppDetails\(\{\s*appId: cardbushAppUserModelId,[\s\S]*?appIconPath:/);
assert.match(main, /relaunchCommand:\s*windowsRelaunchCommand\(\)/);
assert.match(main, /relaunchDisplayName:\s*cardbushDisplayName/);
assert.match(main, /function ensureWindowsTaskbarShortcut\(\) \{\s*if \(process\.platform !== 'win32' \|\| !cardbushAppUserModelId\) \{\s*return false;/);
assert.match(main, /Start Menu'[\s\S]*?'Programs'/);
assert.match(main, /const operation = fs\.existsSync\(shortcutPath\) \? 'replace' : 'create'/);
assert.match(main, /shell\.writeShortcutLink\(shortcutPath, operation/);
assert.match(main, /appUserModelId:\s*cardbushAppUserModelId/);
const startupBlock = main.slice(
  main.indexOf('app.whenReady().then'),
  main.indexOf('function publishRuntimeStartupStatus'),
);
assert.ok(
  startupBlock.indexOf('createWindow();') <
    startupBlock.indexOf('const shortcutUpdated = ensureWindowsTaskbarShortcut();'),
  'Taskbar shortcut maintenance must run after the first window is created so it cannot block startup.',
);
assert.match(main, /window\.on\('show', refreshWindowBackdrop\)/);
assert.match(main, /function traceMainWindowComposition\(/);
assert.match(main, /capturePage\(\)\s*\.then\(capturedFrameTelemetry\)/);
assert.match(main, /whitePixelRatio/);
assert.match(main, /appendDebugLog\('window-composition'/);
assert.match(main, /traceMainWindowComposition\(sourceWindow, 'theme-change'/);
assert.match(main, /'renderer-ready-before-show'/);
assert.match(main, /'renderer-ready-after-show'/);
assert.match(main, /appendDebugLog\('taskbar'/);
assert.equal(packageJson.scripts.gui, 'node scripts/run-electron-gui.mjs');
assert.equal(packageJson.scripts['gui:rebuild'], 'node scripts/run-electron-gui.mjs --force-build');
assert.match(guiRunner, /guiBuildState\(\)/);
assert.match(guiRunner, /oldestOutput >= newestSource/);
assert.match(guiRunner, /build is current; launching immediately/);
assert.match(guiRunner, /source files changed/);
assert.match(guiRunner, /function resolveNpmCli\(\)/);
assert.match(guiRunner, /process\.env\.npm_execpath/);
assert.match(guiRunner, /spawn\(process\.env\.npm_node_execpath \|\| process\.execPath/);
assert.doesNotMatch(guiRunner, /spawn\(npm, \['run', 'build'\]/);
assert.match(guiRunner, /resolveCardbushElectronExecutable\(projectRoot\)/);
assert.match(devRunner, /resolveCardbushElectronExecutable\(projectRoot\)/);
assert.match(guiRunner, /CARDBUSH_DEVELOPMENT_RUNTIME: '1'/);
assert.match(devRunner, /CARDBUSH_DEVELOPMENT_RUNTIME: '1'/);
assert.match(guiRunner, /cardbushElectronEnvironment/);
assert.match(devRunner, /cardbushElectronEnvironment/);
assert.match(electronRuntime, /key\.toUpperCase\(\) === 'NODE_OPTIONS'/);
assert.match(main, /cardbushRuntimeIsPackaged \? 'CardBush\.lnk' : 'CardBush Development\.lnk'/);
assert.match(electronRuntime, /ResEdit\.Resource\.IconGroupEntry\.replaceIconsForResource/);
assert.match(electronRuntime, /FileDescription: 'CardBush desktop'/);
assert.match(iconGenerator, /const iconSizes = \[16, 20, 24, 32, 40, 48, 64, 128, 256\]/);
assert.match(iconGenerator, /function buildPngIcon\(images\)/);
assert.deepEqual([...windowsIcon.subarray(0, 4)], [0, 0, 1, 0]);
assert.ok(windowsIcon.readUInt16LE(4) >= 6, 'Windows icon should contain multiple resolutions');

assert.match(preload, /notifySessionAttention:[\s\S]*?attention:notify-session/);
assert.match(preload, /setSessionAttentionCount:[\s\S]*?attention:set-count/);
assert.match(preload, /consumeSessionAttentionOpen:[\s\S]*?attention:consume-open-session/);
assert.match(preload, /onOpenSessionAttention:[\s\S]*?attention:open-session/);

assert.match(storage, /cardbush_session_attention_v1/);
assert.match(storage, /maxPersistedAttentionAgeMs/);
assert.match(hook, /attentionByConversation/);
assert.match(hook, /markSessionAttention\([\s\S]*?'completed'/);
assert.match(hook, /markSessionAttention\([\s\S]*?'interaction'/);
assert.match(app, /useTaskbarUnread\(chat\.workspaceNotices\.length/, 'the workspace publishes its inbox count once; embedded chats cannot overwrite it');
assert.match(app, /useTaskbarUnread\(chat\.workspaceNotices\.length, runtimeStartup\.phase === 'ready', chat\.initialListSettled\)/);
assert.match(read('src', 'features', 'desktop', 'useTaskbarUnread.ts'), /const count = \(workspaceReady \? workspaceUnread : 0\) \+ assistantUnread;[\s\S]*?setSessionAttentionCount\?\.\(count\)/);
assert.match(hook, /clearSessionAttention\(activeConversationIdRef.current, 'completed'\)/);

assert.match(app, /attentionByConversation=\{chat\.attentionByConversation\}/);
assert.match(app, /onOpenSessionAttention[\s\S]*?consumeSessionAttentionOpen/);
assert.match(app, /pendingSessionAttentionRef\.current = normalized/);
assert.match(
  app,
  /chat\.conversations\.some\(\(conversation\) => conversation\.id === pending\)[\s\S]*?openSessionAttention\(pending\)/,
  'A notification intent must survive until the asynchronous conversation list contains its session',
);
assert.match(
  app,
  /const target = chat\.conversations\.find[\s\S]*?if \(!target\) return false;[\s\S]*?chat\.openConversation\(normalized\)/,
  'Notification navigation uses the shared conversation opener and waits for a known session',
);
assert.match(sidebar, /conversation-attention-indicator/);
assert.match(storage, /uiText\(language\)\('sessionAttention\.completeNotViewed'\)/);
assert.equal(JSON.parse(read('src','i18n','locales','zh.json')).messages['sessionAttention.completeNotViewed'], '已完成，待查看');
assert.match(css, /\.conversation-attention-indicator\s*\{/);

const transpiledRouting = ts.transpileModule(routing, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
  },
});
const routingModule = { exports: {} };
vm.runInNewContext(transpiledRouting.outputText, {
  module: routingModule,
  exports: routingModule.exports,
  Date,
  Math,
  Set,
  Array,
  String,
  encodeURIComponent,
  decodeURIComponent,
});
const {
  SessionAttentionOpenQueue,
  decodeSessionAttentionActivation,
  encodeSessionAttentionActivation,
  sessionAttentionIntentTtlMs,
} = routingModule.exports;

const earlyClickQueue = new SessionAttentionOpenQueue();
assert.equal(earlyClickQueue.enqueue('session-before-renderer', 1_000), true);
assert.equal(earlyClickQueue.consume(1_001).sessionId, 'session-before-renderer');
assert.equal(earlyClickQueue.consume(1_002), null, 'consumption must be atomic and idempotent');

const duplicateQueue = new SessionAttentionOpenQueue();
duplicateQueue.enqueue('session-duplicate', 2_000);
assert.equal(duplicateQueue.enqueue('session-duplicate', 2_001), false);
assert.equal(duplicateQueue.size, 1, 'instance and global activation must not open twice');
assert.equal(duplicateQueue.consume(2_002).queuedAt, 2_000);
assert.equal(duplicateQueue.enqueue('session-duplicate', 4_001), true);

const orderedQueue = new SessionAttentionOpenQueue();
orderedQueue.enqueue('session-one', 3_000);
orderedQueue.enqueue('session-two', 3_001);
assert.equal(orderedQueue.consume(3_002).sessionId, 'session-one');
assert.equal(orderedQueue.consume(3_003).sessionId, 'session-two');

const expiredQueue = new SessionAttentionOpenQueue();
expiredQueue.enqueue('stale-session', 4_000);
assert.equal(
  expiredQueue.consume(4_000 + sessionAttentionIntentTtlMs + 1),
  null,
  'stale notification intents must not unexpectedly navigate much later',
);

const hostileSessionId = 'local-会话<&> %25';
const activation = encodeSessionAttentionActivation(hostileSessionId);
assert.equal(decodeSessionAttentionActivation(activation).sessionId, hostileSessionId);
const replyTarget = decodeSessionAttentionActivation(encodeSessionAttentionActivation('personal-assistant', 'reply#1'));
assert.equal(replyTarget.messageId, 'reply#1');
const replyQueue = new SessionAttentionOpenQueue();
assert.ok(replyQueue.enqueue(replyTarget.sessionId, 1000, replyTarget.messageId));
assert.equal(replyQueue.consume(1000).messageId, 'reply#1');
assert.equal(replyQueue.enqueue('personal-assistant', 1001, 'reply#1'), false);
assert.ok(replyQueue.enqueue('personal-assistant', 1001, 'reply#2'));
assert.equal(decodeSessionAttentionActivation('https://untrusted.invalid/'), undefined);
assert.equal(decodeSessionAttentionActivation('cardbush-attention-v1:%E0%A4%A'), undefined);

console.log('session attention contract tests passed');
