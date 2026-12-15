import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { SESSION_RETENTION_DAYS, type SessionSummary } from '@cardbush/bush-protocol';
import { z } from 'zod';
import { RuntimeUiError } from './runtimeUiError.js';

// Keep retention separate from caller-supplied session metadata. A fork, import
// or title edit cannot copy or arm a deletion. The original session stays a cache root.
const entry = z.object({
  sessionId: z.string().min(1), createdAt: z.string().min(1), ticket: z.string().uuid(),
  deletedAt: z.number().int().positive(),
}).strict();
type Entry = z.infer<typeof entry>;
type Identity = Pick<SessionSummary, 'sessionId' | 'createdAt'>;
const expires = (item: Entry) => item.deletedAt + SESSION_RETENTION_DAYS * 86_400_000;

export class SessionTrash {
  readonly #file?: string;
  #unreadable = false;
  #items = new Map<string, Entry>();

  constructor(root?: string) {
    if (!root) return;
    this.#file = join(root, 'session-trash.json');
    try {
      const entries = entry.array().parse(JSON.parse(readFileSync(this.#file, 'utf8')));
      this.#items = new Map(entries.map(item => [item.sessionId, item]));
    } catch (error) {
      // A broken index must never trigger deletion, prevent startup or be overwritten.
      this.#unreadable = (error as NodeJS.ErrnoException).code !== 'ENOENT';
    }
  }

  #save(next: Map<string, Entry>) {
    if (this.#unreadable) throw new RuntimeUiError('sessionTrash.failed');
    if (this.#file) {
      mkdirSync(dirname(this.#file), { recursive: true });
      const temp = this.#file + '.' + randomUUID() + '.tmp';
      try {
        writeFileSync(temp, JSON.stringify([...next.values()]), { mode: 0o600, flush: true });
        renameSync(temp, this.#file);
      } finally { rmSync(temp, { force: true }); }
    }
    this.#items = next;
  }

  has(id: string) { return this.#items.has(id); }

  assertAvailable(id: string) {
    if (this.has(id)) throw new RuntimeUiError('sessionTrash.unavailable');
  }

  move({ sessionId, createdAt }: Identity) {
    this.assertAvailable(sessionId);
    this.#save(new Map(this.#items).set(sessionId, { sessionId, createdAt, ticket: randomUUID(), deletedAt: Date.now() }));
  }

  verify(session: Identity, ticket: string) {
    const item = this.#items.get(session.sessionId);
    if (!item || item.ticket !== ticket || item.createdAt !== session.createdAt || expires(item) <= Date.now()) {
      throw new RuntimeUiError('sessionTrash.stale');
    }
  }

  forget(id: string) {
    if (!this.has(id)) return;
    const next = new Map(this.#items);
    next.delete(id);
    this.#save(next);
  }

  list(summaries: SessionSummary[]) {
    if (this.#unreadable) throw new RuntimeUiError('sessionTrash.failed');
    const now = Date.now();
    return summaries.flatMap(summary => {
      const item = this.#items.get(summary.sessionId);
      return item && item.createdAt === summary.createdAt && expires(item) > now
        ? [{ summary, ticket: item.ticket, expiresAt: expires(item) }] : [];
    }).sort((a, b) => b.expiresAt - a.expiresAt);
  }

  expired() {
    const now = Date.now();
    return [...this.#items.values()].filter(item => expires(item) <= now);
  }
}
