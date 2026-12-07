// A single build precedes this gate. Keep UI tests serial; their Electron fixtures share ports.
import { spawnSync } from 'node:child_process';
import { readdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
if (process.platform === 'win32') {
  // Inherit a canonical fixture root even when the runner uses an 8.3 TEMP alias.
  const temporary = realpathSync.native(tmpdir());
  process.env.TEMP = temporary;
  process.env.TMP = temporary;
}
const packages = ['cardbush-platform', 'bush-protocol', 'bush-runtime', 'bush-product-agent',
  'cardbush-product-host', 'bush-provider-openai', 'bush-mcp-client', 'cardbush-apps-mcp',
  'cardbush-chrome-mcp', 'cardbush-document-tools', 'bush-runtime-electron'];
function run(args) {
  const result = spawnSync(process.execPath, args, { cwd: root, stdio: 'inherit', windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
const tests = packages.flatMap(name => readdirSync(path.join(root, 'packages', name, 'test'))
  .filter(file => file.endsWith('.test.mjs')).map(file => `packages/${name}/test/${file}`));
run(['scripts/build-chrome-native-host.mjs', '--test']);
if (process.platform === 'win32') {
  run(['scripts/build-chrome-native-host.mjs', '--validation']);
  run(['--test', 'scripts/test-chrome-connector-lifecycle.mjs', 'scripts/test-chrome-pairing.mjs', 'scripts/test-browser-connections.mjs', 'scripts/test-msix-packaging.mjs']);
  run(['scripts/test-chrome-legacy-cleanup.mjs']);
  run(['scripts/test-chrome-native-host.mjs']);
  run(['scripts/test-chrome-native-host-production.mjs']);
}
// Scope reuse assertions inspect an account-wide epoch; concurrent native
// sandbox suites correctly invalidate it. Run those assertions in isolation.
const scopeTests = tests.filter(file => file.endsWith('/windowsSandboxScope.test.mjs'));
run(['--test', '--test-concurrency=3', '--test-timeout=300000', ...tests.filter(file => !scopeTests.includes(file))]);
run(['--test', '--test-concurrency=1', '--test-timeout=300000', ...scopeTests]);
run(['--test', 'scripts/test-windows-app-identity.mjs', 'scripts/test-windows-release-signatures.mjs', 'scripts/test-windows-compatibility.mjs']);
run(['--test', 'scripts/test-release-privacy.mjs', 'scripts/test-repository-privacy.mjs']);
run(['--test', 'scripts/test-process-host-build.mjs']);
run(['--test', 'scripts/test-resource-coordination.mjs']);
run(['--test', 'scripts/test-notification-sound.mjs', 'scripts/test-session-attention-delivery.mjs']);
run(['--test', 'scripts/test-user-message-prediction.mjs']);
run(['--test', 'scripts/test-tool-result-presentation.mjs']);
run(['--test', 'scripts/test-window-visibility.mjs']);
run(['--test', 'scripts/test-dialog-events.mjs']);
run(['--test', 'scripts/test-browser-site-icons.mjs']);
run(['--test', 'scripts/test-browser-tab-references.mjs']);
run(['--test', 'scripts/test-renderer-boundaries.mjs', 'scripts/test-preload-state.mjs']);
run(['--test', 'scripts/test-appearance-preferences.mjs', 'scripts/test-conversation-styles.mjs', 'scripts/test-app-preferences.mjs']);
run(['--test', 'scripts/test-app-center.mjs', 'scripts/test-local-applications.mjs', 'scripts/test-calendar-import.mjs']);
run(['scripts/test-local-applications-native.mjs']);
run(['scripts/test-automation-calendar.mjs']);
run(['--test', 'scripts/test-file-preview-registry.mjs']);
run(['--test', 'scripts/test-source-memo-shorthand.mjs']);
run(['--test', 'scripts/test-pasted-text-attachments.mjs']);
run(['--test', 'scripts/test-code-rendering.mjs', 'scripts/test-diff-syntax-contract.mjs', 'scripts/test-markdown-format.mjs']);
run(['--test', 'scripts/test-permission-modes.mjs']);
run(['--test', 'scripts/test-sandbox-setup.mjs']);
run(['--test', 'scripts/test-runtime-startup-races.mjs']);
run(['--test', '--test-timeout=45000', 'scripts/test-agent-service.mjs']);
run(['--test', 'scripts/test-guidance-queue-lock.mjs', 'scripts/test-agent-transcript.mjs']);
run(['--test', 'scripts/test-ui-localization.mjs']);
run(['--test', '--test-timeout=45000', 'scripts/test-agent-shared-configuration.mjs']);
run(['--test', '--test-timeout=45000', 'scripts/test-model-protocols-host.mjs']);
run(['--test', 'scripts/test-plugin-local-install.mjs', 'scripts/test-plugin-uninstall.mjs', 'scripts/test-plugin-environment.mjs']);
run(['--test', 'scripts/test-document-plugins.mjs']);
for (const script of ['test-plugin-install-transaction.mjs', 'test-plugin-marketplaces.mjs']) run(['scripts/' + script]);
for (const script of ['test-background-startup.mjs', 'test-first-message.mjs', 'test-conversation-switching.mjs', 'test-session-read-fences.mjs', 'test-startup-runtime-contract.mjs', 'test-runtime-host-lifecycle.mjs',
  'test-local-path-metadata.mjs', 'test-settings-layout-contract.mjs', 'test-panel-motion-contract.mjs',
  'test-chat-scroll-contract.mjs', 'test-scroll-anchoring.mjs', 'test-keyboard-shortcuts.mjs', 'test-chrome-connector-contract.mjs',
  'test-release-cleanup-contract.mjs', 'test-visual-theme-context.mjs',
  'test-history-tool-contract.mjs', 'test-turn-guidance-contract.mjs', 'test-assistant-timing-contract.mjs',
  'test-message-media-contract.mjs', 'test-product-skills-contract.mjs']) run(['scripts/' + script]);
if (!process.argv.includes('--no-ui')) {
  run(['scripts/test-renderer-windows.cjs']);
  run(['scripts/test-runtime-host-env.cjs']);
  run(['scripts/run-settings-context-ui-test.mjs', 'sandbox']);
  run(['scripts/run-settings-context-ui-test.mjs', 'agents']);
  run(['scripts/run-settings-context-ui-test.mjs', 'notification-sound']);
  run(['scripts/run-settings-context-ui-test.mjs', 'appearance']);
  run(['scripts/run-settings-context-ui-test.mjs', 'models']);
  run(['scripts/run-settings-context-ui-test.mjs', 'layout']);
  run(['scripts/run-settings-context-ui-test.mjs', 'styles']);
  run(['scripts/run-agents-ui-test.mjs']);
  run(['scripts/run-welcome-ui.mjs']);
  run(['scripts/test-voice-composer-ui.cjs']);
  for (const script of ['run-app-views-test.mjs', 'test-source-memo-ui.mjs', 'test-subagent-conversation-ui.mjs', 'test-plugin-connections-ui.mjs', 'test-plugin-appearance.mjs',
    'run-image-preview-test.mjs', 'test-inspector-navigation-ui.mjs']) run(['scripts/' + script]);
  for (const view of ['html-references', 'html-wheel', 'code-rendering', 'markdown-tables', 'rich-block-reveal', 'status-indicators', 'loop-previews', 'startup-presentation', 'composer-resize', 'pasted-text', 'sidebar-menu', 'more-apps']) run(['scripts/run-app-views-test.mjs', view]);
  for (const view of ['html-components', 'inspector-cover', 'composer-presentation', 'composer-layout', 'first-submission', 'ssh', 'composer-prediction', 'page-navigation']) run(['scripts/run-app-views-test.mjs', view]);
  run(['scripts/test-standalone-html-preview.cjs']);
  run(['scripts/test-inspector-browser-navigation.mjs']);
  run(['scripts/test-inspector-browser-navigation.mjs', '--browser-use']);
  run(['scripts/run-chrome-capture-test.mjs']);
  run(['scripts/test-inspector-browser-navigation.mjs', '--browser-ui']);
  run(['scripts/test-inspector-browser-navigation.mjs', '--browser-chrome']);
  run(['scripts/test-inspector-browser-navigation.mjs', '--browser-audio']);
  run(['scripts/test-inspector-browser-navigation.mjs', '--web-apps']);
  run(['scripts/test-automations-ui.mjs']);
  run(['scripts/test-plugin-uninstall-worker.cjs']);
  run(['scripts/test-window-menu.mjs']);
  run(['scripts/test-window-visibility-ui.cjs']);
}
