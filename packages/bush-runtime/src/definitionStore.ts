import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { DefinitionReceipt } from '@cardbush/bush-protocol';
import { commandNotStarted, withToolFailureFacts } from './toolFailureFacts.js';
import { cacheFiles, temporaryCacheEntries } from './cacheMaintenance.js';

// A retired ID retains only its high-water mark. Both deletion and re-creation
// replace the same file atomically, without exposing a second public version.
type StoredDefinition<T> = (DefinitionReceipt<T> & { firstRevision?: number }) | { deleted: true; revision: number };

function liveReceipt<T>(record?: StoredDefinition<T>, pinnedRevision?: number): DefinitionReceipt<T> | undefined {
  if (!record || 'deleted' in record) return;
  if (pinnedRevision !== undefined && (!Number.isSafeInteger(pinnedRevision) ||
      pinnedRevision < (record.firstRevision ?? 1) || pinnedRevision > record.revision)) return;
  const { definition, revision, updatedAt } = record;
  return { revision, updatedAt, definition };
}

/** Small versioned definitions owned by one Runtime, shared by tools and native UI. */
export class DefinitionStore<T extends { id: string }> {
  private readonly records = new Map<string, StoredDefinition<T>>();
  private queue: Promise<unknown> = Promise.resolve();
  constructor(private readonly parse: (value: unknown) => T, private readonly directory?: string,
    private readonly options: {
      retainDeletedRevision?: boolean;
      /** Older stores physically removed IDs. Recover the last known revision only on creation. */
      recoverDeletedRevision?: (id: string) => Promise<number | undefined>;
    } = {}) {}
  temporaryEntries() { return this.directory ? temporaryCacheEntries(this.directory) : Promise.resolve([]); }
  definitionFiles() {
    return this.directory ? cacheFiles(this.directory, name => /^[a-f0-9]{64}\.json$/.test(name)) : Promise.resolve([]);
  }
  private serialize<R>(operation: () => Promise<R>): Promise<R> {
    const pending = this.queue.then(operation);
    this.queue = pending.then(() => {}, () => {});
    return pending;
  }
  private file(id: string) { return join(this.directory!, `${createHash('sha256').update(id).digest('hex')}.json`); }
  private decode(value: unknown): StoredDefinition<T> {
    const record = value as StoredDefinition<unknown>;
    if (!record || !Number.isSafeInteger(record.revision) || record.revision < 1) throw new Error('Invalid persisted definition.');
    if ('deleted' in record) {
      if (!this.options.retainDeletedRevision || record.deleted !== true) throw new Error('Invalid retired definition.');
      return { deleted: true, revision: record.revision };
    }
    const { firstRevision, revision, updatedAt } = record;
    if (typeof updatedAt !== 'string' || firstRevision !== undefined &&
        (!Number.isSafeInteger(firstRevision) || firstRevision < 1 || firstRevision > revision)) throw new Error('Invalid persisted definition.');
    return { firstRevision, revision, updatedAt, definition: this.parse(record.definition) };
  }
  get(id: string, pinnedRevision?: number): Promise<DefinitionReceipt<T> | undefined> {
    // Windows cannot replace a file while a status reader has it open.
    return this.serialize(async () => liveReceipt(await this.read(id), pinnedRevision));
  }
  private async read(id: string): Promise<StoredDefinition<T> | undefined> {
    if (!this.directory) return structuredClone(this.records.get(id));
    try {
      const record = this.decode(JSON.parse(await readFile(this.file(id), 'utf8')));
      if ('definition' in record && record.definition.id !== id) throw new Error('Definition identity mismatch.');
      return record;
    } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
  }
  list(): Promise<Array<DefinitionReceipt<T>>> {
    return this.serialize(async () => {
      const visible = (record: StoredDefinition<T>) => liveReceipt(record) ?? [];
      if (!this.directory) return structuredClone([...this.records.values()].flatMap(visible));
      let files: string[];
      try { files = await readdir(this.directory); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
      const records = await Promise.all(files.filter(file => /^[a-f0-9]{64}\.json$/.test(file)).sort().map(async file => this.decode(JSON.parse(await readFile(join(this.directory!, file), 'utf8')))));
      return records.flatMap(visible);
    });
  }
  private async write(id: string, record: StoredDefinition<T>, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (!this.directory) { this.records.set(id, structuredClone(record)); return; }
    await mkdir(this.directory, { recursive: true });
    const path = this.file(id), temporary = `${path}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, JSON.stringify(record), { flag: 'wx', mode: 0o600, signal });
      signal?.throwIfAborted();
      await rename(temporary, path);
    } finally { await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
  }
  put(value: unknown, expectedRevision: number, signal?: AbortSignal): Promise<DefinitionReceipt<T>> {
    const definition = this.parse(value);
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) throw new Error('expected_revision must be a nonnegative integer; use 0 to create.');
    return this.serialize(async () => {
      let before = await this.read(definition.id);
      if ((liveReceipt(before)?.revision ?? 0) !== expectedRevision) throw withToolFailureFacts(
        Object.assign(new Error('Definition changed. Read its current revision before saving.'), {
          code: 'definition_revision_conflict', currentRevision: liveReceipt(before)?.revision ?? 0,
        }), commandNotStarted);
      if (!before && this.options.retainDeletedRevision && this.options.recoverDeletedRevision) {
        const retired = await this.options.recoverDeletedRevision(definition.id);
        if (retired !== undefined) before = { deleted: true, revision: retired };
      }
      const revision = (before?.revision ?? 0) + 1;
      if (!Number.isSafeInteger(revision)) throw new Error('Definition revision limit reached.');
      const firstRevision = before && 'deleted' in before ? revision : before?.firstRevision;
      const record = { revision, updatedAt: new Date().toISOString(), definition };
      await this.write(definition.id, { ...record, firstRevision }, signal);
      return structuredClone(record);
    });
  }
  remove(id: string, expectedRevision: number, signal?: AbortSignal): Promise<void> {
    return this.serialize(async () => {
      const before = liveReceipt(await this.read(id));
      if (!before || before.revision !== expectedRevision) throw new Error('Definition changed or unavailable. Read its current revision before deleting.');
      signal?.throwIfAborted();
      if (this.options.retainDeletedRevision) return this.write(id, { deleted: true, revision: before.revision }, signal);
      if (this.directory) await unlink(this.file(id)); else this.records.delete(id);
    });
  }
  /** Owner lifecycle cleanup; unlike user edits, deletion must tolerate corrupt state. */
  discard(id: string): Promise<void> {
    return this.serialize(async () => {
      if (this.directory) await unlink(this.file(id)).catch(error => { if (error.code !== 'ENOENT') throw error; });
      this.records.delete(id);
    });
  }
}
