import { lstatSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

// A hard-killed Windows worker cannot run its exit handlers. Only reclaim
// receipts carrying our owner marker, never old unowned or active directories.
const owned = new Map<string, string>();
let initialized: Promise<string> | undefined;

function identity(directory: string) {
  const info = lstatSync(directory, { bigint: true });
  if (!info.isDirectory() || info.isSymbolicLink()) throw Error('Invalid process receipt directory.');
  return `owner-${info.dev}-${info.ino}-${info.birthtimeNs}`;
}

function report(directory: string, error: unknown) {
  process.emitWarning(`Process receipt cleanup failed for ${directory}: ${String(error)}`, { code: 'process_receipt_cleanup_failed' });
}

function remove(directory: string, owner: string, claimed = false) {
  if (identity(directory) !== owner) throw Error('Process receipt directory changed.');
  const files = readdirSync(directory, { withFileTypes: true });
  if (claimed && !files.length) return rmdirSync(directory);
  if (!files.some(file => file.name === owner) ||
      files.some(file => !file.isFile() || ![owner, 'result.json', 'result.json.phase'].includes(file.name))) {
    throw Error('Unexpected process receipt contents.');
  }
  for (const { name } of files) if (name !== owner) unlinkSync(join(directory, name));
  unlinkSync(join(directory, owner));
  rmdirSync(directory);
}

function checkRoot(root: string) {
  const info = lstatSync(root);
  if (!info.isDirectory() || info.isSymbolicLink()) throw Error('Invalid process receipt root.');
}

async function initialize() {
  const root = join(await realpath(tmpdir()), 'cardbush-process-receipts-v1');
  process.once('exit', () => {
    // On IPC disconnect the worker can exit before the supervisor's exit event.
    for (const [directory, owner] of owned) {
      try { remove(directory, owner, true); } catch (error) { report(directory, error); }
    }
    // The shared parent may still contain another worker's receipts.
    try { checkRoot(root); rmdirSync(root); }
    catch (error) {
      if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) report(root, error);
    }
  });
  try {
    checkRoot(root);
    for (const name of await readdir(root)) {
      const match = /^([1-9]\d{0,9})-[a-zA-Z0-9]{6}$/.exec(name);
      if (!match) continue;
      try { process.kill(Number(match[1]), 0); continue; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') continue; }
      const directory = join(root, name);
      try { remove(directory, identity(directory)); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') report(directory, error); }
    }
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') report(root, error); }
  return root;
}

export async function createProcessReceipt() {
  const root = await (initialized ??= initialize().catch(error => { initialized = undefined; throw error; }));
  const directory = await allocate(root);
  try {
    const owner = identity(directory);
    await writeFile(join(directory, owner), '', { flag: 'wx' });
    owned.set(directory, owner);
    return directory;
  } catch (error) {
    try { rmdirSync(directory); } catch (cleanupError) { report(directory, cleanupError); }
    throw error;
  }
}

async function allocate(root: string) {
  for (let attempt = 0; ; attempt++) {
    try {
      await mkdir(root, { recursive: true, mode: 0o700 });
      checkRoot(root);
      return await mkdtemp(join(root, process.pid + '-'));
    } catch (error) {
      // Another worker can exit between checking and using an empty shared parent.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || attempt >= 2) throw error;
    }
  }
}

export async function releaseProcessReceipt(directory: string) {
  const owner = owned.get(directory);
  if (!owner) return;
  try {
    for (let attempt = 0; ; attempt++) {
      try { remove(directory, owner, true); return; }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') return;
        if (attempt >= 3 || !['EBUSY', 'EPERM', 'EACCES'].includes(code ?? '')) { report(directory, error); return; }
        await delay(50 * (attempt + 1));
      }
    }
  } finally { owned.delete(directory); }
}
