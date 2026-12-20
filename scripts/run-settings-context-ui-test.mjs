/* @desktop-test
{
  "release": [
    "sandbox",
    "agents",
    "notification-sound",
    "appearance",
    "models",
    "updates",
    "layout",
    "styles"
  ],
  "feature": [
    "",
    "archives",
    "individuation",
    "maintenance",
    "mcp-dialog",
    "navigation",
    "network",
    "plugin-runtimes",
    "version"
  ]
}
*/
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
const env = { ...process.env };
if (process.argv[2]) env.CARDBUSH_SETTINGS_CASE = process.argv[2];
if (env.CARDBUSH_SETTINGS_CASE === 'updates') env.NODE_ENV = 'production';
delete env.ELECTRON_RUN_AS_NODE;
delete env.NODE_OPTIONS;
// Keep viewport assertions in CSS pixels independent of the Windows display scale.
const result = spawnSync(createRequire(import.meta.url)('electron'), ['--force-device-scale-factor=1', 'scripts/test-settings-context-ui.cjs'], {
  env, windowsHide: true, stdio: 'inherit', timeout: 45000,
});
if (result.error) console.error(result.error);
process.exitCode = result.status ?? 1;
