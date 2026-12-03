import { createHash } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import type { RuntimeConversation } from './runtimeConversations.js';
import { isWithin, normalizeIdentity } from './workspaceAccessPolicy.js';
import { openWorkspaceFile, withWorkspaceFileAccess, writeWorkspaceFile } from './workspaceFileAccess.js';

// Room attachments are materialized through the same scoped file worker as native file tools.
export const roomFileSizeLimit = 32 * 1024 * 1024;
const checksum = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

async function workspace(fact: RuntimeConversation) {
  if (!fact.workspaceDir) throw new Error('This conversation has no workspace for room files.');
  return realpath(fact.workspaceDir);
}

async function readBytes(path: string, signal?: AbortSignal) {
  return withWorkspaceFileAccess([path], false, async () => {
    const file = await openWorkspaceFile(path);
    try {
      const before = await file.stat({ bigint: true }) as BigIntStats;
      if (!before.isFile() || before.size > BigInt(roomFileSizeLimit)) throw new Error('Room files must be regular files up to 32 MiB.');
      const data = Buffer.alloc(Number(before.size));
      let offset = 0;
      while (offset < data.length) {
        signal?.throwIfAborted();
        const { bytesRead } = await file.read(data, offset, data.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      const after = await file.stat({ bigint: true }) as BigIntStats;
      if (offset !== data.length || after.size !== before.size || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs)
        throw new Error('The file changed during transfer. Retry from a stable version.');
      return data;
    } finally { await file.close(); }
  }, { signal });
}

export const roomWorkspaceFiles = {
  async read(fact: RuntimeConversation, candidate: string, signal?: AbortSignal) {
    const root = await workspace(fact), path = resolve(root, candidate);
    if (!isWithin(root, path)) throw new Error('Share a file in the current conversation workspace.');
    const data = await readBytes(path, signal);
    return { name: basename(path), data };
  },
  async receive(fact: RuntimeConversation, file: { file_id: string; name: string; sha256: string; size: number }, data: Buffer, signal?: AbortSignal) {
    if (!/^[a-f0-9-]{36}$/.test(file.file_id) || !/^[^<>:"/\\|?*\x00-\x1f]{1,180}$/.test(file.name) ||
      /^(?:\.{1,2}$|(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$))/i.test(file.name) || /[ .]$/.test(file.name))
      throw new Error('Invalid room attachment name.');
    if (data.length !== file.size || data.length > roomFileSizeLimit || checksum(data) !== file.sha256)
      throw new Error('Room attachment checksum failed.');
    const root = await workspace(fact), path = join(root, '.cardbush-attachments', file.file_id, file.name);
    const alreadyReceived = async () => {
      const previous = await realpath(path).catch(error => { if (error.code === 'ENOENT') return; throw error; });
      if (!previous) return false;
      if (normalizeIdentity(previous) !== normalizeIdentity(path) || checksum(await readBytes(path, signal)) !== file.sha256)
        throw new Error('The room attachment destination already contains a different file.');
      return true;
    };
    if (await alreadyReceived()) return path;
    try {
      await withWorkspaceFileAccess([path], true, () => writeWorkspaceFile(path, data, { flag: 'wx', mode: 0o600 }), { signal });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'workspace_revision_conflict' || !await alreadyReceived()) throw error;
    }
    return path;
  },
};
