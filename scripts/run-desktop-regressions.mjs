import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { parseArgs } from 'node:util';
import path from 'node:path';
import { discoverDesktopTests, selectDesktopTests } from './lib/desktop-regressions.mjs';

const { values } = parseArgs({ options: {
  list: { type: 'boolean' },
  'keep-going': { type: 'boolean' },
  platform: { type: 'string' },
  level: { type: 'string', default: 'release' },
  layer: { type: 'string' },
  suite: { type: 'string' },
} });
if (values.platform && !values.list) throw Error('--platform is for listing plans only; execution uses the host platform.');
if (values.level === 'manual' && !values.list && !values.suite) throw Error('Manual checks require an explicit --suite.');
const root = path.dirname(import.meta.dirname);
const cases = selectDesktopTests(discoverDesktopTests(import.meta.dirname), values);
if (values.list) {
  console.log(JSON.stringify(cases, null, 2));
} else {
  const require = createRequire(import.meta.url);
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  delete env.CARDBUSH_APP_VIEWS_CASE;
  delete env.CARDBUSH_SETTINGS_CASE;
  delete env.CARDBUSH_ASSISTANT_UI_CASE;
  // Shared ports and native windows are owned by one fixture at a time.
  const failed = [];
  for (const [index, test] of cases.entries()) {
    const label = [test.file, ...test.args].join(' ');
    console.log(`[desktop ${test.level}/${test.layer} ${index + 1}/${cases.length}] ${label}`);
    const executable = test.runner === 'electron' ? require('electron') : process.execPath;
    const child = spawnSync(executable, [path.join(import.meta.dirname, test.file), ...test.args], {
      cwd: root, env, stdio: 'inherit', windowsHide: true,
    });
    if (child.error) throw child.error;
    if (child.status !== 0) {
      console.error(`Desktop regression failed: ${label} (${child.signal ?? child.status})`);
      failed.push(label);
      process.exitCode ||= child.status ?? 1;
      if (!values['keep-going']) break;
    }
  }
  if (failed.length) console.error('Failed desktop cases:\n' + failed.join('\n'));
}
