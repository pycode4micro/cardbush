import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { PluginRuntime } from '@cardbush/platform';

export type PluginMirrors = Partial<Record<PluginRuntime, string>>;
const sources = {
  python: ['PIP_INDEX_URL', 'https://pypi.org/simple'],
  node: ['NPM_CONFIG_REGISTRY', 'https://registry.npmjs.org/'],
} as const;

// Match pack-plugin. A source is scoped to one installation, never persisted in the plugin.
export function packageSource(kind: PluginRuntime, option?: string, env = process.env) {
  const [key, fallback] = sources[kind];
  const configured = env[key] || env[key.toLowerCase()];
  const value = option ?? (configured || fallback);
  const url = URL.parse(value);
  if (!url || !/^https?:\/\//i.test(value) || /[\s\\?#\x00-\x1f]/.test(value) || url.username || url.password ||
      /^https?:\/\/[^/]*@/i.test(value) || url.port === '0' ||
      (url.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) {
    throw Error('Use a trusted HTTPS package source without credentials, query or fragment.');
  }
  return { url, receipt: { host: url.hostname, selectedBy: option !== undefined ? 'option' : configured ? key : 'default' } };
}

export async function installerEnvironment(home: string, executableDir: string) {
  await mkdir(home);
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(?:windir|systemroot|comspec|systemdrive|processor_architecture|number_of_processors|https?_proxy|all_proxy|no_proxy)$/i.test(key)) env[key] = value;
  }
  for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TMP', 'TEMP', 'TMPDIR']) env[key] = home;
  return { ...env, PATH: process.platform === 'win32' ? executableDir + ';' + join(process.env.SystemRoot!, 'System32') : executableDir + ':/usr/bin:/bin',
    PIP_CONFIG_FILE: process.platform === 'win32' ? 'nul' : '/dev/null',
    NPM_CONFIG_CACHE: join(home, 'npm-cache'), NPM_CONFIG_USERCONFIG: join(home, '.npmrc'), NPM_CONFIG_GLOBALCONFIG: join(home, 'npmrc') };
}

async function readManifest(root: string, name: string) {
  return JSON.parse((await readFile(join(root, name), 'utf8')).replace(/^\uFEFF/, ''));
}

export async function checkUnlockedNodeProject(root: string) {
  const project = await readManifest(root, 'package.json');
  if (project.workspaces || ['dependencies', 'optionalDependencies', 'peerDependencies'].some(key => Object.keys(project[key] ?? {}).length)) {
    throw Error('Production dependencies require package-lock.json.');
  }
}

/** Stage only the manifests. Never admit a project's .npmrc or alter the source lock. */
export async function prepareNpmProject(root: string, scratch: string, source: ReturnType<typeof packageSource>) {
  const project = await readManifest(root, 'package.json');
  const groups = ['dependencies', 'optionalDependencies', 'peerDependencies'];
  const lock = await readManifest(root, 'package-lock.json');
  if (![2, 3].includes(lock.lockfileVersion) || !lock.packages?.[''] || project.workspaces) {
    throw Error('Expected package.json and npm lockfile v2/v3 for a single project.');
  }
  for (const group of [...groups, 'devDependencies']) {
    for (const spec of Object.values(project[group] ?? {})) {
      if (typeof spec !== 'string' || /[/\\:]|^\./.test(spec.replace(/^npm:(?:@[\w.-]+\/)?[\w.-]+@/, ''))) {
        throw Error('Expected named npm dependencies, without paths or URLs.');
      }
    }
  }
  for (const key of Object.keys(lock.packages)) {
    if (!key) continue;
    const item = lock.packages[key], url = URL.parse(item?.resolved);
    if (!key.startsWith('node_modules/') || key.split('/').includes('..') || /[\\:]/.test(key) ||
        item?.link || !url || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
        /[\s\\?#]|(?:^|\/)\.\.(?:\/|$)/.test(item.resolved) || !item.integrity) {
      throw Error('Expected integrity-pinned HTTPS registry packages in package-lock.json.');
    }
    if (source.receipt.selectedBy === 'default') continue;
    if (url.host === 'registry.npmjs.org') item.resolved = source.url.href.replace(/\/+$/, '') + url.pathname;
    else if (url.origin !== source.url.origin) throw Error('Custom registry pin conflicts with selected mirror. Review the lockfile first.');
  }
  const required = Object.keys(project.dependencies ?? {}).filter(name => !Object.hasOwn(project.optionalDependencies ?? {}, name));
  for (const name of required) {
    if (!/^(?:@[\w.-]+\/)?[\w.-]+$/.test(name) || !lock.packages['node_modules/' + name]) throw Error('Missing production dependency in lockfile: ' + name);
  }
  const dir = join(scratch, 'npm-project');
  await mkdir(dir);
  await writeFile(join(dir, 'package.json'), JSON.stringify(project));
  await writeFile(join(dir, 'package-lock.json'), JSON.stringify(lock));
  return { dir, required };
}
