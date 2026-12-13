import { packageBuildOutputs, runtimeWorkspaces } from './lib/runtime-workspaces.mjs';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { processHostBuildInputs, unavailableProcessHostBuild } from './lib/process-host-build.mjs';

import {
  cardbushElectronEnvironment,
  resolveCardbushElectronExecutable,
} from './cardbush-electron-runtime.mjs';

const projectRoot = path.resolve(import.meta.dirname, '..');
const forceBuild = process.argv.includes('--force-build');
const checkBuildOnly = process.argv.includes('--check-build');

function filesUnder(directory, predicate = () => true) {
  if (!fs.existsSync(directory)) return [];
  const result = [];
  const pending = [directory];
  while (pending.length > 0) {
    const current = pending.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const target = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'dist' && entry.name !== 'node_modules') pending.push(target);
      } else if (predicate(target)) {
        result.push(target);
      }
    }
  }
  return result;
}

function newestMtime(files) {
  return files.reduce((latest, file) => Math.max(latest, fs.statSync(file).mtimeMs), 0);
}

function oldestMtime(files) {
  if (files.some((file) => !fs.existsSync(file))) return 0;
  return files.reduce(
    (oldest, file) => Math.min(oldest, fs.statSync(file).mtimeMs),
    Number.POSITIVE_INFINITY,
  );
}

export function guiBuildState(projectRoot = path.resolve(import.meta.dirname, '..'), platform = process.platform) {
  const sourceExtension = /\.(?:ts|tsx|mts|mjs|js|jsx|css|scss|svg|png|ico|html)$/i;
  const sources = [
    ...filesUnder(path.join(projectRoot, 'src'), (file) => sourceExtension.test(file)),
    ...filesUnder(path.join(projectRoot, 'src/i18n/locales'), file => file.endsWith('.json')),
    ...filesUnder(path.join(projectRoot, 'assets/templates')),
    ...filesUnder(path.join(projectRoot, 'assets/prompts'), file => file.endsWith('.md')),
    ...filesUnder(path.join(projectRoot, 'assets/plugins/agentchatroom/src')),
    ...filesUnder(path.join(projectRoot, 'electron'), (file) => sourceExtension.test(file)),
  ];
  const workspaces = runtimeWorkspaces(projectRoot);
  for (const { directory: packageRoot } of workspaces) {
    sources.push(...filesUnder(path.join(packageRoot, 'scripts'), file => /\.[cm]?js$/.test(file)));
    sources.push(...filesUnder(path.join(packageRoot, 'src'), (file) => sourceExtension.test(file)));
    for (const configName of ['package.json', 'tsconfig.json', 'tsconfig.cjs.json', 'build.mjs']) {
      const configPath = path.join(packageRoot, configName);
      if (fs.existsSync(configPath)) sources.push(configPath);
    }
  }
  for (const configName of [
    'package.json',
    'package-lock.json',
    'scripts/lib/runtime-workspaces.mjs',
    'scripts/build-runtime-workspaces.mjs',
    'scripts/build-ui-language-packs.mjs',
    'scripts/build-html-templates.mjs',
    'scripts/build-prompt-templates.mjs',
    'scripts/build-agentchatroom-plugin.mjs',
    'tsconfig.json',
    'tsconfig.node.json',
    'vite.config.mts',
    'index.html',
    'public/cardbush-logo.png',
  ]) {
    const configPath = path.join(projectRoot, configName);
    if (fs.existsSync(configPath)) sources.push(configPath);
  }
  const outputs = [
    path.join(projectRoot, 'dist', 'index.html'),
    path.join(projectRoot, 'dist-electron', 'main.js'),
    path.join(projectRoot, 'dist-electron', 'preload.js'),
    ...workspaces.flatMap(packageBuildOutputs),
  ];
  // The plugin builder preserves the mtime of identical bundles, so only check presence here.
  const pluginOutput = path.join(projectRoot, 'assets/plugins/agentchatroom/runtime/index.mjs');
  const missingPlugin = fs.existsSync(path.join(projectRoot, 'assets/plugins/agentchatroom/src/index.ts'))
    && !fs.existsSync(pluginOutput);
  const voiceSources = ['native/voice/CardBushVoiceHost.cs', 'native/voice/WindowsVoices.cs', 'scripts/build-voice-native-host.mjs'].map(file => path.join(projectRoot, file));
  const voiceRequired = platform === 'win32' && voiceSources.every(file => fs.existsSync(file));
  const voiceOutput = path.join(projectRoot, 'dist-native/voice/CardBushVoiceHost.exe');
  const voiceCurrent = !voiceRequired || oldestMtime([voiceOutput]) >= newestMtime(voiceSources);
  const newestSource = newestMtime(sources);
  const oldestOutput = oldestMtime(outputs);
  const nativeDirectory = path.join(projectRoot, 'dist-native', 'process-guard');
  const nativeOutput = path.join(nativeDirectory, 'current.json');
  let nativeExecutablePresent = platform !== 'win32';
  try {
    const { fileName } = JSON.parse(fs.readFileSync(nativeOutput, 'utf8'));
    nativeExecutablePresent = /^CardBushProcessHost-[a-f0-9]{16}\.exe$/.test(fileName) && fs.existsSync(path.join(nativeDirectory, fileName));
  } catch { /* A missing/invalid asset requires a build. */ }
  const unavailableHost = platform === 'win32' ? unavailableProcessHostBuild(projectRoot) : undefined;
  const nativeCurrent = platform !== 'win32' || Boolean(unavailableHost)
    || (nativeExecutablePresent && oldestMtime([nativeOutput]) >= newestMtime(processHostBuildInputs(projectRoot)));
  return {
    current: oldestOutput >= newestSource && oldestOutput > 0 && nativeCurrent && voiceCurrent && !missingPlugin,
    missingOutput: outputs.find((file) => !fs.existsSync(file))
      ?? (platform === 'win32' && !unavailableHost && !fs.existsSync(nativeOutput) ? nativeOutput : undefined)
      ?? (missingPlugin ? pluginOutput : undefined)
      ?? (voiceRequired && !fs.existsSync(voiceOutput) ? voiceOutput : undefined),
    newestSource,
    oldestOutput,
  };
}

function runBuild() {
  return new Promise((resolve, reject) => {
    const npmCli = resolveNpmCli();
    const build = spawn(process.env.npm_node_execpath || process.execPath, [
      npmCli,
      'run',
      'build',
    ], {
      cwd: projectRoot,
      env: { ...process.env, CARDBUSH_DEVELOPMENT_BUILD: '1' },
      stdio: 'inherit',
      shell: false,
      windowsHide: false,
    });
    build.once('error', reject);
    build.once('exit', (code, signal) => {
      if (signal) {
        reject(new Error(`GUI build stopped by ${signal}.`));
      } else if (code !== 0) {
        reject(new Error(`GUI build failed with exit code ${code ?? 'unknown'}.`));
      } else {
        resolve();
      }
    });
  });
}

function resolveNpmCli() {
  const candidates = [
    process.env.npm_execpath,
    path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ].filter((candidate) => typeof candidate === 'string' && candidate.trim());
  const npmCli = candidates.find((candidate) => fs.existsSync(candidate));
  if (!npmCli) {
    throw new Error(
      'Unable to locate npm-cli.js. Start CardBush with `npm run gui` or reinstall npm next to Node.js.',
    );
  }
  return npmCli;
}

async function main() {
  const buildState = guiBuildState();
  if (forceBuild || !buildState.current) {
    const reason = forceBuild
      ? 'forced rebuild'
      : buildState.missingOutput
        ? `missing ${path.relative(projectRoot, buildState.missingOutput)}`
        : 'source files changed';
    console.log(`[gui] ${reason}; building before launch.`);
    await runBuild();
  } else {
    console.log('[gui] build is current; launching immediately.');
  }

  const unavailableHost = process.platform === 'win32' ? unavailableProcessHostBuild(projectRoot) : undefined;
  if (unavailableHost) {
    console.warn(`[gui] Native process host startup is unavailable; this GUI build is not a validated release.\n${unavailableHost.detail}`);
  }
  if (checkBuildOnly) return;

  const electronBin = resolveCardbushElectronExecutable(projectRoot);
  const child = spawn(electronBin, ['.'], {
    cwd: projectRoot,
    env: cardbushElectronEnvironment({ CARDBUSH_DEVELOPMENT_RUNTIME: '1' }),
    stdio: 'inherit', shell: false, windowsHide: false,
  });
  child.on('exit', (code, signal) => {
    if (signal) { process.kill(process.pid, signal); return; }
    process.exit(code ?? 0);
  });
  child.on('error', error => { console.error(`[gui] ${error.message}`); process.exitCode = 1; });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await main();
}
