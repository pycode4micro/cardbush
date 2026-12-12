import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import yaml from 'js-yaml';
import { discoverDesktopTests, selectDesktopTests } from './lib/desktop-regressions.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'cardbush-desktop-discovery-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'scripts');
  mkdirSync(join(dir, 'lib'), { recursive: true });
  return { root, dir, write: (name, source) => writeFileSync(join(dir, name), source) };
}

test('new desktop entries are discovered without importing tests or their private workers', t => {
  const { dir, write } = fixture(t);
  write('first.desktop.test.cjs', "throw Error('must not import');");
  write('test-private-worker.cjs', "require('electron').app.whenReady();");
  write('test-feature.mjs', '// @desktop-test {"platforms":["linux"],"feature":[{"args":["filter","two words"],"layer":"application"}]}');
  write('picker.desktop.test.mjs', '\uFEFF#!/usr/bin/env node\n// @desktop-test {"manual":[""]}\nthrow Error();');
  const plan = discoverDesktopTests(dir);
  assert.deepEqual(selectDesktopTests(plan, { platform: 'win32' }).map(test => test.file), ['first.desktop.test.cjs']);
  assert.deepEqual(selectDesktopTests(plan, { platform: 'linux', level: 'feature', layer: 'application' })[0].args, ['filter', 'two words']);
  assert.throws(() => selectDesktopTests(plan, { platform: 'win32', level: 'feature' }), /No desktop tests match/);
});

test('an unclassified self-launching legacy entry cannot silently disappear', t => {
  const { dir, write } = fixture(t);
  write('baseline.desktop.test.mjs', '');
  write('test-old-worker.cjs', "require('node:child_process').spawnSync(require('electron'), [__filename]);");
  assert.throws(() => discoverDesktopTests(dir), /Unclassified desktop entrypoint: test-old-worker.cjs/);
});

test('invalid declarations, conflicting tiers and unsupported selectors fail visibly', t => {
  const { dir, write } = fixture(t);
  for (const declaration of ['oops', '{"release":[]}', '{"relese":[""]}', '{"platforms":["windows"],"release":[""]}',
    '{"release":["--one"],"feature":[["--one"]]}', '{"runner":"shell","release":[""]}']) {
    write('invalid.desktop.test.mjs', '// @desktop-test ' + declaration);
    assert.throws(() => discoverDesktopTests(dir), /invalid.desktop.test.mjs/);
  }
  write('invalid.desktop.test.mjs', '');
  write('misplaced.desktop.test.mjs', '// template\n// @desktop-test {"manual":[""]}');
  assert.throws(() => discoverDesktopTests(dir), /Misplaced @desktop-test/);
  write('misplaced.desktop.test.mjs', '');
  const plan = discoverDesktopTests(dir);
  assert.throws(() => selectDesktopTests(plan, { level: 'typo' }), /Unknown desktop test level/);
  assert.throws(() => selectDesktopTests(plan, { layer: 'typo' }), /Unknown desktop execution layer/);
  assert.throws(() => selectDesktopTests(plan, { suite: 'typo' }), /Unknown desktop test suite/);
  assert.throws(() => selectDesktopTests(plan, { platform: 'typo' }), /Unsupported desktop platform/);
  assert.throws(() => selectDesktopTests(plan, { platform: 'darwin' }), /Unsupported desktop platform/);
});

test('the release plan includes the asset library on both CI hosts and respects native and fixture boundaries', () => {
  const plan = discoverDesktopTests(import.meta.dirname);
  for (const platform of ['linux', 'win32']) {
    const release = selectDesktopTests(plan, { platform });
    const count = file => release.filter(test => test.file === file).length;
    assert.equal(count('test-asset-library-desktop.cjs'), 1);
    const app = selectDesktopTests(plan, { platform, layer: 'application' });
    assert.ok(app.some(test => test.file === 'test-asset-library-desktop.cjs'));
    assert.ok(app.every(test => test.layer === 'application'));
    const ranks = release.map(test => ['fixture', 'application', 'native'].indexOf(test.layer));
    assert.deepEqual(ranks, ranks.toSorted((a, b) => a - b));
    assert.equal(count('test-main-window-placement.cjs'), Number(platform === 'win32'));
    assert.equal(count('test-local-applications-native.mjs'), Number(platform === 'win32'));
    assert.equal(count('test-plugin-uninstall-worker.cjs'), 1);
    assert.equal(count('test-mcp-plugin-subscriptions.mjs'), 1);
    assert.equal(count('test-app-views.cjs'), 0);
    assert.equal(count('run-plugin-market-live.mjs'), 0);
    assert.equal(new Set(release.map(test => JSON.stringify([test.file, test.args]))).size, release.length);
  }
  const lab = selectDesktopTests(plan, { level: 'feature', suite: 'run-streaming-lab.mjs' });
  assert.deepEqual(lab.map(test => test.args), [['--test']]);
  const utility = selectDesktopTests(plan, { level: 'feature', suite: 'test-runtime-utility-host.cjs' });
  assert.equal(utility[0].runner, 'electron');
  const picker = plan.filter(test => test.args.includes('--system-picker'));
  assert.deepEqual(picker.map(test => [test.level, test.layer, test.platforms]), [['manual', 'native', ['win32']]]);
});

test('every named scenario in the legacy app and settings workers has a discoverable invocation', () => {
  const plan = discoverDesktopTests(import.meta.dirname);
  for (const [launcher, worker, selector] of [
    ['run-app-views-test.mjs', 'test-app-views.cjs', 'CARDBUSH_APP_VIEWS_CASE'],
    ['run-settings-context-ui-test.mjs', 'test-settings-context-ui.cjs', 'CARDBUSH_SETTINGS_CASE'],
  ]) {
    const source = readFileSync(join(import.meta.dirname, worker), 'utf8');
    const variable = 'process\\.env\\.' + selector;
    const comparisons = new RegExp(variable + "\\s*===\\s*'([^']+)'", 'g');
    const memberships = new RegExp("\\[([\\s,'\\w-]+)\\]\\.includes\\(" + variable + "\\)", 'g');
    const names = new Set(Array.from(source.matchAll(comparisons), match => match[1]));
    for (const match of source.matchAll(memberships)) {
      for (const literal of match[1].matchAll(/'([^']+)'/g)) names.add(literal[1]);
    }
    const declared = plan.filter(item => item.file === launcher && item.args.length).map(item => item.args[0]);
    assert.deepEqual(new Set(declared), names, launcher);
  }
});

test('the release workflow runs the host desktop plan once under the correct display and keeps failures blocking', () => {
  const { jobs } = yaml.load(readFileSync(new URL('../.github/workflows/desktop.yml', import.meta.url), 'utf8'));
  const { steps, strategy } = jobs.build;
  const core = steps.find(step => step.id === 'core_regressions');
  assert.match(core.run, /npm run test:release -- --no-ui$/);
  const desktop = steps.filter(step => step.run?.includes('scripts/run-desktop-regressions.mjs'));
  assert.equal(desktop.length, 1);
  assert.ok(steps.indexOf(core) < steps.indexOf(desktop[0]));
  assert.match(desktop[0].if, /!cancelled\(\)/);
  assert.match(desktop[0].if, /core_regressions\.outcome == 'failure'/);
  assert.notEqual(core['continue-on-error'], true);
  assert.notEqual(desktop[0]['continue-on-error'], true);
  for (const host of strategy.matrix.include) {
    const command = desktop[0].run.replace('${{ matrix.display_runner }}', host.display_runner).trim();
    assert.equal(command, (host.platform === 'linux' ? 'xvfb-run -a ' : '') + 'node scripts/run-desktop-regressions.mjs --keep-going');
  }
});

test('public npm commands for declared desktop suites select an actual case and its correct runner', () => {
  const plan = discoverDesktopTests(import.meta.dirname);
  const suites = new Set(plan.map(test => test.file));
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  for (const [name, command] of Object.entries(manifest.scripts)) {
    if (!name.startsWith('test:')) continue;
    for (const step of command.split('&&')) {
      const match = /^(node|electron) scripts\/([\w.-]+)(?: ([-\w ]+))?$/.exec(step.trim());
      if (!match || !suites.has(match[2])) continue;
      const [, runner, file, args = ''] = match;
      assert.ok(plan.some(test => test.file === file && test.runner === runner && test.args.join(' ') === args), name + ': ' + step);
    }
  }
});

test('CLI lists other platforms without side effects and propagates fixture failure before starting the next case', t => {
  const { dir, root, write } = fixture(t);
  for (const file of ['run-desktop-regressions.mjs', 'lib/desktop-regressions.mjs']) {
    copyFileSync(join(import.meta.dirname, file), join(dir, file));
  }
  write('a.desktop.test.mjs', "import { appendFileSync } from 'node:fs'; appendFileSync('ran', 'A'); process.exitCode = 7;");
  write('b.desktop.test.cjs', "require('node:fs').appendFileSync('ran','B');");
  write('c.mjs', '// @desktop-test {"manual":[""]}\nthrow Error();');
  write('d.desktop.test.cjs', [
    '/* @desktop-test',
    '{"layer":"application","feature":[["--label","two words"]]}',
    '*/',
    "require('node:fs').writeFileSync('args', JSON.stringify(process.argv.slice(2)));",
  ].join('\n'));
  const run = (...args) => spawnSync(process.execPath, [join(dir, 'run-desktop-regressions.mjs'), ...args],
    { cwd: tmpdir(), encoding: 'utf8', windowsHide: true });
  const listed = run('--list', '--platform=linux');
  assert.equal(listed.status, 0, listed.stderr);
  assert.deepEqual(JSON.parse(listed.stdout).map(test => test.file), ['a.desktop.test.mjs', 'b.desktop.test.cjs']);
  assert.notEqual(run('--platform=linux').status, 0);
  assert.notEqual(run('--level=manual').status, 0);
  assert.equal(existsSync(join(root, 'ran')), false);
  assert.equal(run().status, 7);
  assert.equal(readFileSync(join(root, 'ran'), 'utf8'), 'A');
  assert.equal(run('--suite=b.desktop.test.cjs').status, 0);
  assert.equal(readFileSync(join(root, 'ran'), 'utf8'), 'AB');
  writeFileSync(join(root, 'ran'), '');
  const all = run('--keep-going');
  assert.equal(all.status, 7);
  assert.match(all.stderr, /Failed desktop cases:\na\.desktop\.test\.mjs/);
  assert.equal(readFileSync(join(root, 'ran'), 'utf8'), 'AB');
  assert.equal(run('--level=feature', '--layer=application').status, 0);
  assert.deepEqual(JSON.parse(readFileSync(join(root, 'args'), 'utf8')), ['--label', 'two words']);
});
