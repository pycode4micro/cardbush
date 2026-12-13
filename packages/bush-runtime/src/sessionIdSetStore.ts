import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { blobCacheEntries, memoryCacheEntry, temporaryCacheEntries } from './cacheMaintenance.js';
import { KeyedSerialQueue } from './keyedSerialQueue.js';

/** Per-session identifiers only. Keep the existing hashed paths and JSON array format. */
export class SessionIdSetStore {
  private readonly queue = new KeyedSerialQueue();
  private readonly sets = new Map<string, Set<string>>();

  constructor(private readonly root: string, private readonly category: string,
    private readonly onLoad?: (session: string) => void) {}

  private file(session: string) {
    return join(this.root, createHash('sha256').update(session).digest('hex') + '.json');
  }

  private async load(session: string) {
    const loaded = this.sets.get(session);
    if (loaded) return loaded;
    let ids: unknown = [];
    try { ids = JSON.parse(await readFile(this.file(session), 'utf8')); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string')) throw Error('Invalid identifier store: ' + this.category);
    const values = new Set<string>(ids);
    this.onLoad?.(session);
    this.sets.set(session, values);
    return values;
  }

  read(session: string): Promise<ReadonlySet<string>> {
    return this.queue.run(session, () => this.load(session));
  }

  add(session: string, ids: readonly string[]) {
    return this.queue.run(session, async () => {
      const current = await this.load(session);
      if (ids.every(id => current.has(id))) return;
      const next = new Set([...current, ...ids]);
      await mkdir(this.root, { recursive: true });
      const file = this.file(session), temporary = `${file}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, JSON.stringify([...next]), { flag: 'wx', mode: 0o600, flush: true });
        await rename(temporary, file);
      } finally { await unlink(temporary).catch(() => {}); }
      this.sets.set(session, next);
    });
  }

  remove(session: string) {
    return this.queue.run(session, async () => {
      await unlink(this.file(session)).catch(error => { if (error.code !== 'ENOENT') throw error; });
      this.sets.delete(session);
    });
  }

  async cacheEntries() {
    await this.queue.flush();
    return [...await blobCacheEntries(this.root, this.category, name => /^[a-f0-9]{64}\.json$/.test(name)),
      ...await temporaryCacheEntries(this.root),
      ...[...this.sets].map(([id, values]) => memoryCacheEntry(this.category, id, [...values], () => {
        if (this.sets.get(id) === values) this.sets.delete(id);
      }))];
  }
}
