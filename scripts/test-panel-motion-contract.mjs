import { readSourceFile } from './helpers/read-source-file.cjs';
import { readAppViewSources } from './helpers/app-view-sources.mjs';
import assert from 'node:assert/strict';
import { assertUiMessage } from './helpers/ui-message-contract.mjs';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const read = (...parts) => readSourceFile(path.join(process.cwd(), ...parts), 'utf8');
const app = readAppViewSources();
const shadowWindow = read('src', 'ShadowWindow.tsx');
const css = read('src', 'styles', 'app.css');
const presence = read('src', 'hooks', 'useSoftPanelPresence.ts');
const sidebar = read('src', 'features', 'sidebar', 'ChatSidebar.tsx');
const summary = read('src', 'features', 'chat', 'ConversationWorkSummary.tsx');
const workSummaryInspector = read('src', 'features', 'chat', 'TurnHistoryInspector.tsx');
const sidebarResizer = read('src', 'components', 'SidebarResizer.tsx');
const rightInspectorResizer = read('src', 'components', 'RightInspectorResizer.tsx');
const rightInspectorSizing = read('src', 'components', 'rightInspectorSizing.ts');
const runtimeRail = read('src', 'features', 'composer', 'ComposerRuntimeRail.tsx');
const composer = read('src', 'features', 'composer', 'Composer.tsx');
const chatHook = read('src', 'hooks', 'useCardbushChat.ts');
const queueOrdering = read('src', 'features', 'composer', 'queueOrdering.ts');
const queueDrag = read('src', 'features', 'composer', 'useQueueReorder.ts');
const messageBubble = read('src', 'features', 'chatMessages', 'MessageBubble.tsx');
const featureContent = read('src', 'features', 'panels', 'FeaturePanel.tsx');
const theme = read('src', 'styles', 'theme.css');

assert.match(messageBubble, /message-row assistant\$\{isActiveAssistantTurn \? ' streaming' : ''\}/);
assert.doesNotMatch(
  messageBubble,
  /AssistantAtomicReveal/,
  'accelerated stream chunks must render directly without a second hidden atomic phase',
);
assert.match(
  css,
  /\.assistant-response-spacer\s*\{[\s\S]*?height:\s*0;[\s\S]*?overflow-anchor:\s*none/,
  'response spacing must be isolated from message row geometry',
);
assert.doesNotMatch(
  css,
  /\.message-row\.assistant\.streaming\s*\{[\s\S]*?min-height:\s*clamp|assistant-atomic-reveal/,
  'the prepared stage must not revive the old unrelated row clamp or atomic flash',
);

assert.match(css, /--panel-motion-duration:\s*240ms/);
assert.match(css, /--panel-motion-ease:/);
assert.match(css, /\.soft-panel-hidden\s*\{/);
assert.match(css, /\.sidebar\.soft-panel-hidden/);
assert.match(css, /\.right-inspector\.soft-panel-hidden/);
assert.match(css, /\.conversation-work-summary\.soft-panel-hidden/);
assert.match(css, /body\.sidebar-resizing \.sidebar[\s\S]*transition:\s*none/);
assert.match(css, /body\.right-inspector-resizing \.right-inspector[\s\S]*transition:\s*none/);
assert.match(css, /--conversation-pane-min-width:\s*340px/);
assert.doesNotMatch(
  css,
  /\.desktop-shell\.window-maximized\s*\{[\s\S]*?--conversation-pane-min-width:/,
  'Window mode must not change the conversation minimum',
);
assert.match(
  css,
  /--shell-content-width: calc\(100cqw - 2 \* var\(--shell-border-width\)\);[\s\S]*?--inspector-available-width: calc\(var\(--shell-content-width\) - var\(--layout-sidebar-space\)\)/,
  'The inspector can continuously shrink the conversation toward cover without switching positioning modes',
);
assert.match(
  rightInspectorResizer,
  /conversationPaneMinimum\(\s*windowMaximized,\s*window\.innerWidth/,
);
assert.match(
  rightInspectorResizer,
  /mainWidth \/ scaleX \+ currentWidth - minimumConversationPaneWidth/,
  'Pointer resizing must use the same narrower conversation-pane limit as the flex layout',
);
assert.match(rightInspectorSizing, /minimumConversationWidth = 340/);
assert.doesNotMatch(rightInspectorSizing, /maximizedInspectorMaximum/);
assert.match(
  rightInspectorSizing,
  /windowMaximized[\s\S]*?Math\.max\(minimumInspectorWidth, viewportWidth\)/,
  'A maximized inspector should use the available viewport instead of a fixed pixel ceiling',
);
assert.match(app, /<RightInspectorResizer[\s\S]*?windowMaximized=\{windowMaximized\}/);
assert.doesNotMatch(rightInspectorResizer, /minimumMainStageWidth\s*=\s*560/);
assert.match(app, /const inspectorWidthRef = useRef\(inspectorWidth\)/);
// Actual viewport fitting and preferred-width restoration are covered by the
// native inspector-window-layout fixture, including both window edges.
assert.doesNotMatch(app, /resizeInspectorFromWindowRightEdge/);
assert.match(css, /--chat-inline-gutter:\s*clamp\(18px,\s*calc\(3vw \+ 10px\),\s*46px\)/);
assert.match(
  css,
  /--chat-track-width:\s*704px/,
  'Messages, composer, runtime cards, and welcome content must share a slightly narrower reading track',
);
assert.doesNotMatch(css, /--chat-track-width:\s*(787|672)px/);
assert.match(
  css,
  /\.error-banner,[\s\S]*?\.notice-banner\s*\{[\s\S]*?width:\s*min\(calc\(100% - 2 \* var\(--chat-inline-gutter\)\), var\(--chat-track-width\)\)/,
  'Conversation notices must align with the shared chat track instead of using an independent width',
);
const sizingModule = ts.transpileModule(rightInspectorSizing, { compilerOptions: { module: ts.ModuleKind.ES2022 } }).outputText;
const { fitInspectorSplit } = await import(`data:text/javascript;base64,${Buffer.from(sizingModule).toString('base64')}`);
for (const available of [440, 692, 729, 1200]) {
  const width = fitInspectorSplit(620, available);
  assert.equal(width, Math.min(620, available - Math.min(340, Math.ceil(available / 2))),
    'A restored split must leave a usable conversation track even in a narrow window');
}
assert.match(css, /\.right-inspector\[data-restore-layout\]\s*\{\s*transition:\s*none/);
assert.match(css, /\.right-inspector\.soft-panel-hidden\s*\{[^}]*width:\s*0;[^}]*visibility:\s*hidden/);
assert.doesNotMatch(css, /\.right-inspector\.soft-panel-hidden\s*\{[^}]*display:\s*none/);

assert.match(presence, /exitDurationMs\s*=\s*240/);
assert.match(presence, /setTimeout\([\s\S]*setMounted\(false\)/);
assert.match(presence, /prefersReducedMotion\(\)/);
assert.match(read('src', 'shared', 'motionPreference.ts'), /prefers-reduced-motion/);
assert.match(app, /\(showChatRail \|\| projectsHost\) && <ChatSidebar showRail=\{showChatRail\}/);
assert.match(app, /inspectorPresence\.mounted/);
assert.match(app, /workSummaryPresence\.mounted/);
assert.equal(
  (app.match(/className="right-inspector-tabs"/g) ?? []).length,
  1,
  'The inspector must render one shared tab strip instead of duplicating its active title',
);
assert.match(
  app,
  /<header className=\{`right-inspector-toolbar[\s\S]*?<InspectorTabStrip[\s\S]*?<\/header>/,
  'Browser and file tabs must live in the inspector title bar',
);
assert.match(read('src', 'features', 'inspector', 'inspectorTabs.ts'), /type InspectorTab = InspectorResourceTab \| InspectorReviewTab \| InspectorShadowTab/);
assert.match(app, /className="right-inspector-new-tab"/);
assert.match(app, /startPage=\{<InspectorActions \{\.\.\.inspectorActionProps\}/);
assert.match(app, /className="right-inspector-tab-strip"/);
assert.match(app, /useInspectorTabStrip\(activeInspectorTabIdentity, displayedInspectorTabs\.length\)/);
// Mount, wheel cancellation and ancestor-scroll behavior are exercised in Electron
// by test-inspector-tabs.cjs, rather than asserting the old buggy implementation.
assert.doesNotMatch(app, /className="right-inspector-tab-manager"/);
assert.doesNotMatch(app, /className="right-inspector-tab-menu" role="menu"/);
assert.match(app, /openInspectorTabContextMenu\(event, tab\.id\)/);
assertUiMessage(app, 'app.closeOtherTabs', { zh: '关闭其他标签页', en: 'Close other tabs' });
assertUiMessage(app, 'app.closeTabsToTheRight', { zh: '关闭右侧标签页', en: 'Close tabs to the right' });
assertUiMessage(app, 'app.closeAllTabs', { zh: '关闭全部标签页', en: 'Close all tabs' });
assert.match(
  app,
  /const inspectorActionProps = \{[\s\S]*?pickAttachments[\s\S]*?openShadowInspectorTab/,
  'The inspector start page must offer file and Shadow actions',
);
assert.match(app, /tab\.kind === 'review'[\s\S]*?<Clipboard/);
assert.match(app, /tab\.kind === 'shadow'[\s\S]*?<ShadowWindow embedded context=\{tab\.context\}/);
assert.match(app, /openInspectorTarget\(newBrowserTab\(language\)\)/);
assert.match(app, /className="right-inspector-address editable"[\s\S]*?\.navigate\(inspectorAddressDraft\)/);
assert.match(app, /const webviewDomReadyRef = useRef\(false\)/);
assert.match(app, /webview\.addEventListener\('dom-ready', ready\)/);
assert.match(
  app,
  /!webview\?\.isConnected \|\| !webviewDomReadyRef\.current/,
  'Inspector native methods must remain gated until the webview guest is attached and ready',
);
assert.match(
  app,
  /try \{[\s\S]*?webview\.loadURL\(destination\)[\s\S]*?\} catch \{/,
  'Inspector navigation must contain synchronous Electron webview lifecycle errors',
);
// Normal-scale wide pages and resizing are verified in real Electron by
// test-inspector-browser-navigation.cjs; fitting content into the panel is disabled.
for (const shortcut of ['openBrowser', 'openFiles', 'openShadow']) {
  assert.match(app, new RegExp(`item\\('${shortcut}'[^\\n]*actions\\.${shortcut}, '${shortcut}'`),
    'Inspector shortcuts and menu clicks must share the same application action');
}
assert.match(shadowWindow, /export function ShadowWindow\(\{/);
assert.match(shadowWindow, /shadow-inspector-shell/);
assert.doesNotMatch(css, /\.right-inspector-add-menu\s*\{/);
assert.doesNotMatch(css, /\.right-inspector-tab-menu\s*\{/);
assert.match(css, /\.right-inspector-tab-context-menu\s*\{/);
assert.match(css, /\.shadow-window-shell\.shadow-inspector-shell\s*\{/);
assert.match(css, /\.right-inspector-toolbar\.with-tabs\s*\{/);
assert.match(css, /\.right-inspector-toolbar\s*>\s*button\s*\{/);
assert.match(
  css,
  /\.right-inspector-tab\s*\{[\s\S]*?background:\s*var\(--surface\)/,
  'Inactive inspector tabs must blend into the title bar',
);
assert.match(
  css,
  /\.right-inspector-tab\.active\s*\{[\s\S]*?background:\s*var\(--right-inspector-active-tab-background\)/,
  'Only the active inspector tab should use the raised gray surface',
);
assert.doesNotMatch(
  app,
  /window\.innerWidth\s*<\s*1220[\s\S]{0,120}setSidebarCollapsed\(true\)/,
  'Opening or resizing the inspector must squeeze the chat stage without automatically hiding the left sidebar',
);
assert.match(app, /!showWorkSummary \|\| workSummaryDocked/);
assert.match(app, /target\.closest\('\.conversation-work-summary'\)/);
assert.match(app, /target\.closest\('\[data-work-summary-toggle\]'\)/);
assert.match(app, /target\.closest\('\[data-inspector-toggle\]'\)/);
assert.match(app, /target\.closest\('\.right-inspector'\)/);
assert.match(app, /data-work-summary-toggle/);
assert.match(app, /data-inspector-toggle/);
assert.match(
  app,
  /data-work-summary-toggle[\s\S]*?onClick=\{\(event\) => onToggleWorkSummary\(event\.currentTarget\)\}[\s\S]*?data-inspector-toggle[\s\S]*?onClick=\{\(\) => onToggleInspector\(\)\}/,
  'The compact toolbar must place the summary before the far-right sidebar action',
);
assert.doesNotMatch(
  app,
  /<span>\{language === 'zh' \? '(?:摘要|审查)'/,
  'Summary and review toolbar controls must remain icon-only',
);
assert.doesNotMatch(app, /onToggleTerminal|ConsoleDock|consoleMode|终端控制台|Terminal console/);
assert.match(app, /--work-summary-anchor-right/);
assert.match(app, /bodyBounds\.right - toggleBounds\.right/);
assert.match(app, /onToggleWorkSummary\(event\.currentTarget\)/);
assert.match(app, /setPaneCanDock\(bodyBounds\.width >= dockMinWidth\);[\s\S]*?if \(!toggle\) return;/);
assert.match(app, /const workSummaryDocked = paneCanDock && !preview/);
assert.match(app, /new ResizeObserver\(\(\) => updateWorkSummaryLayout\(\)\)/);
assert.match(
  app,
  /const pinned = available && \(manualOpen \?\? paneCanDock\);[\s\S]*?const showWorkSummary = pinned \|\| preview;/,
  'The work summary must stay visible independently of the external inspector',
);
assert.doesNotMatch(
  app,
  /const showWorkSummary = workSummaryVisible && !inspectorOpen|if \(inspectorOpen\) \{\s*onCloseInspector\(\)/,
  'Opening the work summary must not close or be hidden by the external inspector',
);
assert.match(
  app,
  /const openChangeReview = useCallback\(\(filePath\?: string\) => \{\s*onOpenChangeReview\(filePath\);/,
  'Opening review must preserve the independently visible work summary',
);
assert.doesNotMatch(
  app,
  /inspectorSummaryOpen|setInspectorSummaryOpen|className="right-inspector-summary"/,
  'The inspector must not keep a duplicate change-count summary control',
);
assert.doesNotMatch(css, /\.right-inspector-summary\s*\{/);
assert.match(
  css,
  /\.conversation-work-summary\s*\{[\s\S]*?right:\s*var\(--work-summary-anchor-right, 12px\);[\s\S]*?top:\s*8px/,
  'Overlay placement stays anchored below the toolbar button',
);
assert.match(css, /\.chat-panel\.work-summary-docked \.conversation-work-summary\s*\{\s*right:\s*var\(--work-summary-dock-gutter\)/,
  'The docked summary follows the pane edge independently of the toolbar button');
assert.match(
  css,
  /\.work-summary-docked\.work-summary-visible \.chat-content-frame\s*\{[\s\S]*?--work-summary-content-inset:\s*calc\(var\(--work-summary-width\) \+ var\(--work-summary-dock-gutter\) \+ var\(--work-summary-reading-gap\)\)/,
  'A docked summary must reserve its column without narrowing the scroll viewport',
);
assert.match(app, /const inspectorSplitPage = workspacePage \? undefined : splitPage\(section\);[\s\S]*?open: splitOpen, setOpen: setSplitOpen[\s\S]*?useInspectorTabs\(inspectorWorkspaceId, inspectorSplitPage\)/,
  'Inspector visibility belongs to its conversation workspace');
assert.doesNotMatch(app, /sidebarPreviewWidth/);
assert.match(app, /<SidebarResizer\b[^>]*language=\{language\}\s+width=\{sidebarWidth\}/);
assert.match(sidebar, /soft-panel-motion/);
assert.match(summary, /soft-panel-motion/);
assert.doesNotMatch(summary, /work-summary-history-turn|historyTurnPageSize/);
assert.match(summary, /openWorkSummaryInspector/);
assert.match(workSummaryInspector, /<AssistantLoopHistoryBlock/);
assert.match(app, /<WorkSummaryInspector/);
assert.match(css, /\.work-summary-inspector\s*\{/);
assert.match(
  sidebar,
  /\{!embedded && \([\s\S]*?chatSidebar\.chatChanges[\s\S]*?conversation\.title[\s\S]*?onClick=\{onClose\}/,
  'Embedded review must rely on the unified outer inspector title and close control',
);
assert.match(
  summary,
  /className="work-summary-section outputs"[\s\S]*?<WorkSummaryTaskGroup[^>]*tasks=\{subagentTasks\}/,
  'Summary keeps outputs and subagent dispatches; execution history belongs to the turn',
);
assert.doesNotMatch(summary, /work-summary-tool-list|Tool activity|executions\.length/,
  'The redundant tool list and count are removed only from the summary');
assert.doesNotMatch(summary, /ShadowCloneIcon|ShadowTemporaryChat|work-summary-modes/);
assert.doesNotMatch(
  css,
  /work-summary-hidden\) \.composer-shadow-chat-host\s*\{\s*display:\s*none/,
  'Removing Shadow from the summary must not hide the standalone composer Shadow chat',
);
assert.match(css, /\.conversation-work-summary\s*\{[^}]*?width:\s*var\(--work-summary-width\)/);
assert.match(css, /\.conversation-work-summary\s*\{[^}]*?border-radius:\s*14px/);
assert.match(sidebarResizer, /requestAnimationFrame/);
assert.match(sidebarResizer, /writePreviewWidth\(latest\.scope, latest\.pendingWidth\)/);
assert.match(sidebarResizer, /nextWidth < panelCollapseWidth/);
assert.match(rightInspectorResizer, /nextWidth < panelCollapseWidth/);
assert.match(sidebarResizer, /shouldCollapseNow[\s\S]*?endResize\(\);[\s\S]*?onResizeEnd\?\.\(nextWidth, true\);[\s\S]*?onCollapse\?\.\(\)/);
assert.doesNotMatch(
  sidebarResizer,
  /handlePointerMove[\s\S]*?onWidthChange\(nextWidth\)/,
);
// Queue rendering, pointer handles, shortcuts and responsive bounds are exercised
// with the real composer in scripts/helpers/queue-interaction.cjs.
assert.doesNotMatch(runtimeRail, /rollingToKind|screenKind|thinkingNotice|changeSummary|taskPlan|onCancelGoal/,
  'The composer rail is only a guidance queue, with no rotation or execution state');
assert.match(queueDrag, /setPointerCapture\(event\.pointerId\)/);
assert.match(chatHook, /reorderScopedQueue\([\s\S]*?queuedMessagesRef\.current/);
assert.match(app, /onReorderQueuedMessage=\{chat\.reorderQueuedMessage\}/);
assert.match(app, /onReorderQueuedMessage=\{onReorderQueuedMessage\}/);
assert.match(app, /<TurnRuntimeDetails/);

const queueOrderingJavaScript = ts.transpileModule(queueOrdering, {
  compilerOptions: {
    module: ts.ModuleKind.ES2022,
    target: ts.ScriptTarget.ES2022,
  },
}).outputText;
const { reorderScopedQueue } = await import(
  `data:text/javascript;base64,${Buffer.from(queueOrderingJavaScript).toString('base64')}`
);
const interleavedQueue = [
  { id: 'a1', conversationId: 'a' },
  { id: 'b1', conversationId: 'b' },
  { id: 'a2', conversationId: 'a' },
  { id: 'a3', conversationId: 'a' },
];
const idOf = (item) => item.id;
const scopeOf = (item) => item.conversationId;
assert.deepEqual(
  reorderScopedQueue(interleavedQueue, 'a3', 'a1', idOf, scopeOf).map(idOf),
  ['a3', 'b1', 'a1', 'a2'],
  'Reordering must preserve unrelated conversations while moving within the active queue.',
);
assert.deepEqual(
  reorderScopedQueue(interleavedQueue, 'a1', 'a3', idOf, scopeOf).map(idOf),
  ['a2', 'b1', 'a3', 'a1'],
  'Queue items must move both upward and downward.',
);
assert.equal(
  reorderScopedQueue(interleavedQueue, 'a1', 'b1', idOf, scopeOf),
  interleavedQueue,
  'Dragging across conversations must be ignored.',
);
assert.match(messageBubble, /key=\{segment\.id\}/);
assert.doesNotMatch(messageBubble, /key=\{`\$\{segment\.id\}-\$\{index\}`\}/);
assert.match(
  css,
  /\.work-summary-overlay \.conversation-work-summary\.soft-panel-hidden[\s\S]*?translateY\(-8px\)/,
);
assert.match(
  css,
  /\.conversation-work-summary\.soft-panel-hidden[\s\S]*?translateX\(14px\)/,
  'Docked summary must keep the existing right-side exit motion',
);
assert.doesNotMatch(featureContent, /tool-install|tool-manager/);
assert.doesNotMatch(css, /tool-install|tool-manager|tools-manager/);
assert.match(theme, /\.app\.theme-dark select,[\s\S]*?color-scheme:\s*dark/);
assert.match(theme, /\.app select option,[\s\S]*?background-color:\s*var\(--surface-strong\)/);

console.log('soft panel motion contract tests passed');
