import { uiText } from '@cardbush/platform/i18n';
import { execFile } from 'node:child_process';
import { rename } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

type Stage = 'retire' | 'publish' | 'rollback' | 'uninstall';
type FileUser = { pid: number; image: string; owner: 'managed' | 'external' | 'unknown' };
let translate: () => ReturnType<typeof uiText> = () => uiText();

export function configurePluginFileText(text: typeof translate) { translate = text; }

export function pluginShutdownError(plugin: string) {
  return Object.assign(new Error(translate()('pluginFiles.shutdownUnconfirmed', { plugin })), { code: 'plugin_service_drain_failed' });
}

// Only inspect the failing file, after retries. Never stop or take ownership of a PID.
async function fileUsers(path: string): Promise<FileUser[]> {
  if (process.platform !== 'win32') return [];
  try {
    const { resolveProcessResourceHost, getProcessResourceGovernor } = await import('@cardbush/bush-runtime/processes');
    const { stdout } = await promisify(execFile)(resolveProcessResourceHost(),
      ['--file-users', getProcessResourceGovernor().groupName, path],
      { windowsHide: true, timeout: 2_000, maxBuffer: 64 * 1024, encoding: 'utf8' });
    const users = JSON.parse(stdout);
    return Array.isArray(users) ? users.filter(u => Number.isSafeInteger(u?.pid) && u.pid > 0) : [];
  } catch { return []; } // Diagnostics cannot replace the original failure.
}

// Only retry one filesystem operation, never the lifecycle, install or commit.
export async function retryPluginDirectoryOperation(plugin: string, stage: Stage, path: string, operation: () => Promise<void>) {
  const retryable = stage === 'uninstall' ? ['EBUSY', 'EPERM', 'ENOTEMPTY', 'EMFILE', 'ENFILE'] : ['EBUSY', 'EPERM'];
  for (let attempt = 0; ; attempt++) {
    try { await operation(); return; }
    catch (cause) {
      const { code, path: failedPath } = cause as NodeJS.ErrnoException;
      if (!code || !retryable.includes(code)) throw cause;
      if (attempt < 4) { await delay(80 * 2 ** attempt); continue; }
      const users = await fileUsers(failedPath ?? path);
      const details = { plugin, stage, code, attempts: attempt + 1, users };
      console.warn('[plugin-files]', details);
      const t = translate();
      const pids = users.map(u => u.pid).join(', ');
      const message = users.length && users.every(u => u.owner === 'managed') ? t('pluginFiles.managed', { plugin, pids })
        : users.length && users.every(u => u.owner === 'external') ? t('pluginFiles.external', { plugin, pids })
        : t('pluginFiles.busy', { plugin, code });
      throw Object.assign(new Error(message, { cause }), { code, details });
    }
  }
}

export function renamePluginDirectory(plugin: string, stage: Exclude<Stage, 'uninstall'>, from: string, to: string) {
  return retryPluginDirectoryOperation(plugin, stage, from, () => rename(from, to));
}
