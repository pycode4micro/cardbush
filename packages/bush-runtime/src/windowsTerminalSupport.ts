import { execFile } from 'node:child_process';
import { cp, lstat, mkdtemp, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, win32 } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const cachePrefix = 'cardbush-store-shell-';

export function isTerminalCachePath(temporary: string, path: string) {
  return /^cardbush-store-shell-[a-z0-9]{6}$/i.test(win32.relative(temporary, path).split('\\', 1)[0]!);
}

// A Store top-level full-trust image cannot be activated with a separate
// AppContainer identity. Stage the installed distribution for ordinary Win32
// process creation under CardBush's existing AppContainer and Job Objects.
function storePackageRoot(executable: string): string | undefined {
  if (!win32.isAbsolute(executable) || win32.basename(executable).toLowerCase() !== 'pwsh.exe') return;
  const root = win32.dirname(executable);
  if (win32.basename(win32.dirname(root)).toLowerCase() !== 'windowsapps' ||
    !/^Microsoft\.PowerShell_\d+\.\d+\.\d+\.\d+_(x64|x86|arm64)__8wekyb3d8bbwe$/i.test(win32.basename(root))) return;
  return root;
}

export class WindowsTerminalSupport {
  readonly #packages = new Map<string, Promise<{ cache: string; directory: string; executable: string; identity: string }>>();

  async storePowerShell(executable: string, nativeHost: string) {
    const root = storePackageRoot(executable);
    if (!root) return;
    const key = root.toLowerCase();
    let pending = this.#packages.get(key);
    if (!pending) {
      pending = this.#stage(root, nativeHost);
      this.#packages.set(key, pending);
      void pending.catch(() => this.#packages.delete(key));
    }
    return pending;
  }

  async #stage(source: string, nativeHost: string) {
    const canonical = await realpath(source);
    if (canonical.toLowerCase() !== source.toLowerCase()) throw Error('The installed PowerShell package path changed.');
    const base = await realpath(tmpdir());
    const cache = await realpath(await mkdtemp(join(base, cachePrefix)));
    const directory = join(cache, 'runtime');
    try {
      await execFileAsync(nativeHost, ['--sandbox-terminal-cache', cache, canonical], { windowsHide: true, timeout: 10_000 });
      await cp(source, directory, { recursive: true, force: false, errorOnExist: true, filter: async target => {
        const entry = await lstat(target);
        if (entry.isDirectory() || entry.isFile()) return true;
        throw Error(`Unsupported PowerShell package entry: ${target}`);
      } });
      const executable = join(directory, 'pwsh.exe');
      const info = await stat(directory, { bigint: true });
      return { cache, directory, executable, identity: `${info.dev}:${info.ino}` };
    } catch (error) {
      await removeTerminalCache(cache);
      throw error;
    }
  }

  async close() {
    const pending = [...this.#packages.values()];
    this.#packages.clear();
    await Promise.all(pending.map(async copy => {
      const prepared = await copy.catch(() => undefined);
      if (prepared) await removeTerminalCache(prepared.cache);
    }));
  }
}

async function removeTerminalCache(directory: string) {
  if (dirname(directory).toLowerCase() !== (await realpath(tmpdir())).toLowerCase() || !basename(directory).startsWith(cachePrefix))
    throw Error('Refusing to clean an unexpected terminal cache directory.');
  await rm(directory, { recursive: true, force: true, maxRetries: 4 });
}
