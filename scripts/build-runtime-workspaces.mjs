import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { runtimeWorkspaces } from './lib/runtime-workspaces.mjs';

const root = resolve(import.meta.dirname, '..');
const npm = process.env.npm_execpath;
if (!npm) throw new Error('Run this build via npm run build:runtime.');
for (const { manifest } of runtimeWorkspaces(root)) {
  const result = spawnSync(process.execPath, [npm, 'run', 'build', '--workspace', manifest.name],
    { cwd: root, stdio: 'inherit', shell: false, windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
