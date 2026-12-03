import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, open, readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { z } from 'zod';
import type { attachment } from './vendor/schema.js';

export type Attachment = z.infer<typeof attachment>;
const digest = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

export function describeAttachment(scope: string[], name: string, data: Buffer): Attachment {
  let safeName = name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 180).replace(/[ .]+$/, '') || 'file';
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(safeName)) safeName = '_' + safeName.slice(0, 179);
  const hash = digest(JSON.stringify(scope));
  const file_id = [hash.slice(0, 8), hash.slice(8, 12), '4' + hash.slice(13, 16), '8' + hash.slice(17, 20), hash.slice(20, 32)].join('-');
  return { file_id, name: safeName, size: data.length, sha256: digest(data) };
}

function blobPath(directory: string, file: Attachment) {
  return join(directory, 'attachments', file.sha256);
}

export async function storeAttachment(directory: string, file: Attachment, data: Buffer) {
  if (data.length !== file.size || digest(data) !== file.sha256) throw new Error('Room attachment checksum failed.');
  const destination = blobPath(directory, file);
  await mkdir(join(directory, 'attachments'), { mode: 0o700, recursive: true });
  const scratch = destination + '.' + randomUUID();
  const handle = await open(scratch, 'wx', 0o600);
  try {
    try { await handle.writeFile(data); await handle.sync(); }
    finally { await handle.close(); }
    try { await link(scratch, destination); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      await readAttachment(directory, file);
    }
  } finally { await unlink(scratch); }
}

export async function readAttachment(directory: string, file: Attachment) {
  const data = await readFile(blobPath(directory, file));
  if (data.length !== file.size || digest(data) !== file.sha256) throw new Error('Room attachment checksum failed.');
  return data;
}

export async function readAttachmentPart(directory: string, file: Attachment, offset: number, limit: number) {
  if (offset > file.size) throw new Error('Invalid room attachment offset.');
  const handle = await open(blobPath(directory, file), 'r');
  try {
    if ((await handle.stat()).size !== file.size) throw new Error('Room attachment size changed.');
    const bytes = Buffer.alloc(Math.min(limit, file.size - offset));
    let read = 0;
    while (read < bytes.length) {
      const { bytesRead } = await handle.read(bytes, read, bytes.length - read, offset + read);
      if (!bytesRead) throw new Error('Room attachment ended unexpectedly.');
      read += bytesRead;
    }
    return bytes;
  } finally { await handle.close(); }
}
