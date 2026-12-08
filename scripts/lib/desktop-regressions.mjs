import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const platforms = ['win32', 'linux'];
const levels = ['release', 'feature', 'manual'];
const layers = ['fixture', 'application', 'native'];
const declaration = /^(?:\/\/ @desktop-test([^\r\n]*)|\/\* @desktop-test([\s\S]*?)\*\/)/;

function validPlatforms(supported, allowed) {
  return Array.isArray(supported) && supported.length > 0 &&
    supported.every(os => allowed.includes(os)) && new Set(supported).size === supported.length;
}

function isLegacyLauncher(file, source) {
  if (!/^(?:run|test)-/.test(file)) return false;
  if (/from ['"]\.\/helpers\/electron-test-lifecycle\.cjs['"]/.test(source)) return true;
  const usesElectron = /\(['"]electron['"]\)/.test(source);
  const launchesChild = /\b(?:spawnSync|spawn|launchElectronFixture)\s*\(/.test(source);
  return usesElectron && launchesChild && (
    (file.endsWith('.cjs') && source.includes('__filename')) ||
    (file.endsWith('.mjs') && /['"]scripts\/test-[\w-]+\.cjs['"]/.test(source))
  );
}

function casesForFile(file, spec) {
  const fail = message => { throw new Error(file + ': ' + message); };
  const keys = ['platforms', 'runner', 'layer', ...levels];
  if (!spec || typeof spec !== 'object' || Array.isArray(spec) || Object.keys(spec).some(key => !keys.includes(key))) {
    fail('invalid desktop suite declaration');
  }
  const supported = Object.hasOwn(spec, 'platforms') ? spec.platforms : platforms;
  if (!validPlatforms(supported, platforms)) fail('invalid platforms');
  const runner = Object.hasOwn(spec, 'runner') ? spec.runner : 'node';
  if (!['node', 'electron'].includes(runner)) fail('invalid runner');
  const layer = Object.hasOwn(spec, 'layer') ? spec.layer : 'fixture';
  if (!layers.includes(layer)) fail('invalid execution layer');

  const cases = [];
  const seen = new Set();
  for (const level of levels) {
    if (!Object.hasOwn(spec, level)) continue;
    if (!Array.isArray(spec[level]) || !spec[level].length) fail('empty or invalid ' + level + ' cases');
    for (const item of spec[level]) {
      let args = item === '' ? [] : typeof item === 'string' ? [item] : item;
      let hosts = supported;
      let caseLayer = layer;
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        if (Object.keys(item).some(key => !['args', 'platforms', 'layer'].includes(key))) fail('invalid case declaration');
        args = item.args;
        if (Object.hasOwn(item, 'platforms')) hosts = item.platforms;
        if (!validPlatforms(hosts, supported)) fail('invalid case platforms');
        if (Object.hasOwn(item, 'layer')) caseLayer = item.layer;
        if (!layers.includes(caseLayer)) fail('invalid execution layer');
      }
      if (!Array.isArray(args) || !args.every(arg => typeof arg === 'string' && arg.length > 0)) fail('invalid case arguments');
      for (const os of hosts) {
        const key = JSON.stringify([os, ...args]);
        if (seen.has(key)) fail('duplicate case ' + key);
        seen.add(key);
      }
      cases.push({ file, args, level, layer: caseLayer, platforms: hosts, runner });
    }
  }
  if (!cases.length) fail('no test cases');
  return cases;
}

// Only inspect source text here. Importing a fixture can open windows or start services.
export function discoverDesktopTests(scriptsDir) {
  const plan = [];
  const files = readdirSync(scriptsDir, { withFileTypes: true })
    .filter(entry => entry.isFile() && /\.(?:mjs|cjs)$/.test(entry.name))
    .map(entry => entry.name).sort();
  for (const file of files) {
    const source = readFileSync(join(scriptsDir, file), 'utf8').replace(/^\uFEFF/, '').replace(/^#![^\n]*\n/, '');
    const header = declaration.exec(source);
    if (header) {
      let spec;
      try {
        spec = JSON.parse(header[1] ?? header[2]);
      } catch (cause) {
        throw new Error('Invalid @desktop-test declaration in ' + file, { cause });
      }
      plan.push(...casesForFile(file, spec));
    } else if (source.startsWith('/* @desktop-test')) {
      throw new Error('Unterminated @desktop-test declaration in ' + file);
    } else if (/^(?:\/\/|\/\*) @desktop-test\b/m.test(source)) {
      throw new Error('Misplaced @desktop-test declaration in ' + file);
    } else if (/\.desktop\.test\.[cm]js$/.test(file)) {
      plan.push(...casesForFile(file, { release: [''] }));
    } else if (isLegacyLauncher(file, source)) {
      // Legacy standalone launchers must be classified. Plain Electron workers need their parent.
      throw new Error('Unclassified desktop entrypoint: ' + file);
    }
  }
  if (!plan.length) throw new Error('No desktop regressions discovered');
  return plan;
}

export function selectDesktopTests(plan, { platform = process.platform, level = 'release', layer, suite } = {}) {
  if (!platforms.includes(platform)) throw new Error('Unsupported desktop platform: ' + platform);
  if (!levels.includes(level)) throw new Error('Unknown desktop test level: ' + level);
  if (layer && !layers.includes(layer)) throw new Error('Unknown desktop execution layer: ' + layer);
  if (suite && !plan.some(test => test.file === suite)) throw new Error('Unknown desktop test suite: ' + suite);
  const selected = plan.filter(test => test.platforms.includes(platform) && test.level === level &&
    (!suite || suite === test.file) && (!layer || layer === test.layer));
  if (!selected.length) throw new Error('No desktop tests match ' + [platform, level, layer, suite].filter(Boolean).join(' / '));
  return selected.sort((left, right) => layers.indexOf(left.layer) - layers.indexOf(right.layer));
}
