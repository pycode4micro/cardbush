import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, copyFile, lstat, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { create, list } from 'tar';

const tools = 'assets/runtime-tools/ripgrep';
const search = tools + '/linux-x64/rg';
const commands = ['bin/cardbush.mjs', 'bin/cardbush-agent.mjs'];
const executables = new Set([...commands, search]);

// Checkouts created before the LF rule can still contain a CR in the
// interpreter name. Only normalize the staged scripts, never the source tree.
export async function prepareAgentCommands(directory) {
  for (const name of commands) {
    const file = join(directory, name);
    if (!(await lstat(file)).isFile()) throw Error('Invalid command entry: ' + name);
    const source = await readFile(file, 'utf8');
    const script = source.replace(/^(#![^\r\n]*)\r\n/, '$1\n');
    if (!script.startsWith('#!/usr/bin/env node\n')) throw Error('Invalid Node interpreter line: ' + name);
    if (script !== source) await writeFile(file, script);
    if (process.platform !== 'win32') await chmod(file, 0o755);
  }
}

// Windows staging directories cannot express POSIX execute bits. Write the
// portable modes to the archive and check the actual headers before publishing.
export async function writeAgentArchive(directory, destination, { npmFiles } = {}) {
  for (const path of executables) {
    if ((npmFiles && !npmFiles.has(path)) || !(await lstat(join(directory, path))).isFile()) {
      throw Error('Missing executable resource: ' + path);
    }
  }
  const manifest = JSON.parse(await readFile(join(directory, tools, 'manifest.json'), 'utf8'));
  const digest = createHash('sha256').update(await readFile(join(directory, search))).digest('hex');
  if (digest !== manifest.platforms['linux-x64'].executableSha256) throw Error('Executable checksum mismatch: ' + search);

  const prefix = npmFiles ? 'package/' : '';
  const relativeName = path => npmFiles ? path.replace(/^package\//, '') : path.replace(/^\.\//, '');
  const temporary = destination + '.' + randomUUID() + '.tmp';
  try {
    // Never expand the npm release beyond the file list approved by npm pack.
    await create({ cwd: directory, file: temporary, gzip: true, portable: true, noMtime: true, prefix,
      onWriteEntry(entry) {
        if (executables.has(relativeName(entry.path))) entry.stat.mode = (entry.stat.mode & ~0o7777) | 0o755;
      },
    }, npmFiles ? [...npmFiles].sort() : ['.']);
    const modes = new Map();
    await list({ file: temporary, onReadEntry(entry) {
      const path = relativeName(entry.path);
      if (executables.has(path) && entry.type === 'File') modes.set(path, entry.mode & 0o7777);
    } });
    for (const path of executables) {
      if (modes.get(path) !== 0o755) throw Error('Archive lost executable permissions: ' + path);
    }
    // npm pack owns the original tarball. A standalone release must be new.
    if (npmFiles) await rename(temporary, destination);
    else await copyFile(temporary, destination, constants.COPYFILE_EXCL);
  } finally {
    await rm(temporary, { force: true });
  }
}
