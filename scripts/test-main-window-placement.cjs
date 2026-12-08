// @desktop-test {"layer":"native","platforms":["win32"],"release":[""]}
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const electron = require('electron');
const { launchElectronFixture } = require('./helpers/electron-test-lifecycle.cjs');

// Each phase boots the real desktop entry and fully quits before the next starts.
async function runRestarts() {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'cardbush-window-placement-'));
  try {
    const env = { ...process.env, APPDATA: root, LOCALAPPDATA: root, USERPROFILE: root, CARDBUSH_DEVELOPMENT_RUNTIME: '1' };
    for (const key of ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'CARDBUSH_PACKAGED_SMOKE_RESULT', 'CARDBUSH_ELECTRON_DEV_SERVER_URL']) delete env[key];
    const profile = path.join(root, 'profile');
    fs.mkdirSync(profile);
    for (const phase of ['place', 'maximize', 'tray', 'unmaximize', 'restored']) {
      const code = await launchElectronFixture(electron, [__filename, root, phase, `--user-data-dir=${profile}`], env);
      assert.equal(code, 0, phase);
      const result = JSON.parse(fs.readFileSync(path.join(root, phase + '.json'), 'utf8'));
      console.log(phase, result);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

function runDesktop(root, phase) {
  const { app, screen } = electron;
  const profile = path.join(root, 'profile');
  app.setPath('appData', root);
  app.setPath('userData', profile);
  app.setPath('sessionData', profile);
  app.setAppPath(path.resolve(__dirname, '..'));
  process.chdir(root);
  const deadline = setTimeout(() => { console.error('Window did not finish phase:', phase); app.quit(); }, 45000);
  app.once('will-quit', () => clearTimeout(deadline));
  app.once('browser-window-created', (_event, win) => {
    win.once('show', () => setImmediate(async () => {
      const { x, y, width, height } = screen.getPrimaryDisplay().workArea;
      const normal = { x: x + 48, y: y + 40, width: Math.min(864, width - 80), height: Math.min(608, height - 80) };
      const changed = { ...normal, x: x + 32, y: y + 24, width: normal.width - 32, height: normal.height - 16 };
      const until = async predicate => {
        for (let attempt = 0; attempt < 100; attempt++) { if (predicate()) return; await delay(20); }
        throw Error('Native window state did not settle: ' + phase);
      };
      try {
        assert.deepEqual(win.getMinimumSize(), [480, 480]);
        const restoredMaximized = phase === 'tray' || phase === 'unmaximize';
        if (restoredMaximized) await until(() => win.isMaximized());
        assert.equal(win.isMaximized(), restoredMaximized);
        const opened = { maximized: win.isMaximized(), bounds: win.getNormalBounds() };
        if (phase === 'place') {
          win.setBounds(normal);
          assert.deepEqual(win.getBounds(), normal);
        } else if (phase === 'maximize') {
          assert.deepEqual(win.getBounds(), normal);
          win.setBounds(changed);
          win.maximize();
          await until(() => win.isMaximized());
          assert.deepEqual(win.getNormalBounds(), changed);
        } else if (phase === 'tray') {
          assert.deepEqual(win.getNormalBounds(), changed);
          win.close(); // Default close-to-tray, followed below by a real quit.
          assert.equal(win.isVisible(), false);
        } else if (phase === 'unmaximize') {
          assert.deepEqual(win.getNormalBounds(), changed);
          win.unmaximize();
          await until(() => !win.isMaximized());
          assert.deepEqual(win.getBounds(), changed);
        } else {
          assert.deepEqual(win.getBounds(), changed);
        }
        fs.writeFileSync(path.join(root, phase + '.json'), JSON.stringify({ pid: process.pid, opened }));
      } catch (error) { console.error(error); }
      finally { app.quit(); }
    }));
  });
  require('../dist-electron/bootstrap.js');
}

if (typeof electron === 'string') {
  runRestarts().catch(error => { console.error(error); process.exitCode = 1; });
} else {
  runDesktop(process.argv[2], process.argv[3]);
}
