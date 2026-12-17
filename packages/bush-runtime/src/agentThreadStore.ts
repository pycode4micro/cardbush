import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { modelRequestSchema } from '@cardbush/bush-protocol';
import { z } from 'zod';

const bindingSchema = z.union([
  z.object({ threadId: z.string(), arguments: z.record(z.string(), z.unknown()).optional(), taskId: z.string(), contextId: z.string() }).strict(),
  z.object({ threadId: z.string(), arguments: z.record(z.string(), z.unknown()).optional(), target: z.literal('assistant'), origins: z.array(z.string()).min(1) }).strict(),
]);
const serviceSchema = z.object({
  id: z.string().uuid(), name: z.string(), authHash: z.string().regex(/^[a-f0-9]{64}$/),
  mcp: z.literal(true).optional(), pluginId: z.string().optional(), activationHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  generation: z.string().uuid().optional(),
  positions: z.record(z.string(), z.string().nullable()).optional(),
  expiresAt: z.number(), revoked: z.boolean().optional(), parent: modelRequestSchema.optional(), threads: z.array(bindingSchema),
});
const previousSchema = z.array(serviceSchema.extend({
  receipts: z.array(z.object({ threadId: z.string(), messageId: z.string(), taskId: z.string(),
    digest: z.string(), failed: z.boolean().optional(), delivered: z.boolean().optional() })),
}));
export type Service = z.infer<typeof serviceSchema>;
export type Binding = z.infer<typeof bindingSchema>;
export type ChildBinding = Extract<Binding, { taskId: string }>;
export type Receipt = { taskId: string; digest: string; state: 'pending' | 'submitted' | 'failed' | 'delivered' };
export const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
export const fault = (code: string) => Object.assign(Error(code), { code });
// Preserve existing task IDs. A fresh grant after revocation has a separate receipt namespace.
const key = (service: string, thread: string, message: string, generation?: string) =>
  'service-thread-' + sha256(JSON.stringify(generation ? [service, generation, thread, message] : [service, thread, message]));

/** Successful execution is journaled by SubagentTaskStore. This ledger owns only grants and message admission. */
export class AgentThreadStore {
  private connection?: DatabaseSync;
  private closed = false;
  constructor(private readonly legacyFile?: string) {}

  private get db() {
    if (this.closed) throw fault('thread_service_unavailable');
    if (this.connection) return this.connection;
    const directory = this.legacyFile && dirname(this.legacyFile);
    if (directory) mkdirSync(directory, { recursive: true, mode: 0o700 });
    const file = directory ? join(directory, 'services.sqlite') : undefined;
    const db = new DatabaseSync(file ?? ':memory:');
    try {
      if (file && process.platform !== 'win32') chmodSync(file, 0o600);
      db.exec('PRAGMA busy_timeout=3000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON');
      const version = db.prepare('PRAGMA user_version').get()!.user_version;
      if (version === 0) this.initialize(db);
      else if (version !== 1) throw fault('thread_store_version');
      return this.connection = db;
    } catch (error) { db.close(); throw error; }
  }

  private initialize(db: DatabaseSync) {
    db.exec('BEGIN IMMEDIATE');
    try {
      if (db.prepare('PRAGMA user_version').get()!.user_version === 0) {
        db.exec(`
          CREATE TABLE grants (id TEXT PRIMARY KEY, expires INTEGER, value TEXT NOT NULL);
          CREATE TABLE receipts (
            taskId TEXT PRIMARY KEY, service TEXT NOT NULL REFERENCES grants(id) ON DELETE CASCADE,
            digest TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('pending','submitted','failed','delivered')),
            route TEXT, body TEXT
          );
          CREATE INDEX receipt_service ON receipts(service);
          CREATE INDEX pending_messages ON receipts(service) WHERE state='pending' AND body IS NOT NULL;
        `);
        const services = this.legacyFile && existsSync(this.legacyFile)
          ? previousSchema.parse(JSON.parse(readFileSync(this.legacyFile, 'utf8'))) : [];
        const insertGrant = db.prepare('INSERT INTO grants(id,expires,value) VALUES (?,?,?)');
        const insert = db.prepare('INSERT INTO receipts(taskId,service,digest,state,route) VALUES (?,?,?,?,?)');
        for (const { receipts, ...grant } of services) {
          if (!grant.parent && grant.expiresAt <= Date.now()) continue;
          insertGrant.run(grant.id, grant.parent ? null : grant.expiresAt, JSON.stringify(grant));
          if (grant.revoked) continue;
          for (const { threadId, messageId, taskId, digest, failed, delivered } of receipts) {
            if (taskId !== key(grant.id, threadId, messageId)) throw fault('thread_identity_changed');
            // Legacy admissions without a journal entry have an unknown outcome. Never dispatch them again.
            insert.run(taskId, grant.id, digest, delivered ? 'delivered' : failed ? 'failed' : 'submitted',
              grant.mcp && !delivered ? JSON.stringify({ threadId, messageId }) : null);
          }
        }
        db.exec('PRAGMA user_version=1');
      }
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }

  private writeGrant(db: DatabaseSync, service: Service) {
    db.prepare(`INSERT INTO grants(id,expires,value) VALUES (?,?,?)
      ON CONFLICT(id) DO UPDATE SET expires=excluded.expires,value=excluded.value`)
      .run(service.id, service.parent ? null : service.expiresAt, JSON.stringify(service));
  }

  all(): Service[] {
    if (!this.connection && this.legacyFile && !existsSync(this.legacyFile) &&
        !existsSync(join(dirname(this.legacyFile), 'services.sqlite'))) return [];
    return this.db.prepare('SELECT value FROM grants WHERE expires IS NULL OR expires>?').all(Date.now())
      .map(row => serviceSchema.parse(JSON.parse(String(row.value))));
  }

  current(id: string): Service | undefined {
    const row = this.db.prepare('SELECT value FROM grants WHERE id=? AND (expires IS NULL OR expires>?)').get(id, Date.now());
    return row && serviceSchema.parse(JSON.parse(String(row.value)));
  }

  save(service: Service) {
    const db = this.db;
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('DELETE FROM grants WHERE expires<=?').run(Date.now());
      this.writeGrant(db, service);
      if (service.revoked) db.prepare('DELETE FROM receipts WHERE service=?').run(service.id);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }

  receipt(id: string, thread: string, message: string, generation?: string) {
    return this.db.prepare('SELECT taskId,digest,state FROM receipts WHERE taskId=? AND service=?')
      .get(key(id, thread, message, generation), id) as Receipt | undefined;
  }

  route(id: string, task: unknown): { threadId: string; messageId: string } | undefined {
    if (typeof task !== 'string') return;
    const row = this.db.prepare('SELECT route FROM receipts WHERE taskId=? AND service=?').get(task, id);
    return row?.route ? JSON.parse(String(row.route)) : undefined;
  }

  admit(service: Service, thread: Binding, messageId: string, text: string): Receipt {
    const { threadId } = thread;
    const taskId = key(service.id, threadId, messageId, service.generation), digest = sha256(text);
    // An MCP inbox owns its pending data. HTTP needs a durable queue until dispatch takes ownership.
    const added = this.db.prepare(`INSERT INTO receipts(taskId,service,digest,state,route,body)
      VALUES (?,?,?,'pending',?,?) ON CONFLICT(taskId) DO NOTHING`)
      .run(taskId, service.id, digest, JSON.stringify({ threadId, messageId }), service.mcp ? null : JSON.stringify(text));
    if (added.changes) return { taskId, digest, state: 'pending' };
    const previous = this.receipt(service.id, threadId, messageId, service.generation);
    if (previous?.digest !== digest) throw fault('thread_message_conflict');
    return previous;
  }

  pending(service: string) {
    return this.db.prepare(`SELECT taskId,route,body FROM receipts
      WHERE service=? AND state='pending' AND body IS NOT NULL ORDER BY rowid`).all(service)
      .map(row => ({ taskId: String(row.taskId), threadId: JSON.parse(String(row.route)).threadId as string,
        text: JSON.parse(String(row.body)) as string }));
  }

  transition(taskId: string, state: Exclude<Receipt['state'], 'pending'>, keepRoute = false) {
    // Do not retain message payloads or addresses after delivery. Keep the digest for late retries.
    const result = this.db.prepare(`UPDATE receipts SET state=?,body=NULL,route=CASE WHEN ? THEN route END
      WHERE taskId=? AND (state='pending' OR (?='delivered' AND state IN ('submitted','failed')))`)
      .run(state, Number(keepRoute), taskId, state);
    return result.changes === 1;
  }

  close() {
    this.closed = true;
    this.connection?.close();
    this.connection = undefined;
  }
}
