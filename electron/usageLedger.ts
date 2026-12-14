import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { priceUsage } from './usageCosts';
import { readUsageStatistics } from './usageStatistics';
import type { UsageContext, UsageRecord, UsageStatistics } from './usageTypes';

// Fixed column names only. This single mapping covers both persistence and partial updates.
const details = {
  turnId: 'turn_id', requestId: 'request_id', parentSessionId: 'parent_session_id', parentTurnId: 'parent_turn_id',
  taskId: 'task_id', teamRunId: 'team_run_id', accountRef: 'account_ref', source: 'source', stage: 'stage',
  outcome: 'outcome', dispatches: 'dispatches', webSearches: 'web_searches', serviceTier: 'service_tier',
  cacheWriteTokens: 'cache_write_tokens',
} satisfies Record<keyof UsageContext, string>;
const fields = Object.keys(details) as (keyof UsageContext)[];
const columns = Object.values(details);
const counterKeys = ['inputTokens', 'outputTokens', 'cachedInputTokens', 'cacheWriteTokens', 'webSearches', 'dispatches'] as const;

/** Durable accounting facts, outside the disposable runtime state. */
export class UsageLedger {
  readonly #db: DatabaseSync;
  readonly #read: StatementSync;
  readonly #receipt: StatementSync;
  readonly #detail: StatementSync;

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.#db = new DatabaseSync(path);
    this.#db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS requests (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL, model TEXT NOT NULL,
        recorded_at TEXT NOT NULL, day TEXT NOT NULL,
        input_tokens INTEGER, output_tokens INTEGER, cached_input_tokens INTEGER
      );
      CREATE INDEX IF NOT EXISTS requests_day ON requests(day);
      CREATE TABLE IF NOT EXISTS usage_details (
        id TEXT PRIMARY KEY, recorded_at TEXT NOT NULL, model TEXT NOT NULL, session_id TEXT NOT NULL,
        turn_id TEXT, request_id TEXT, parent_session_id TEXT, parent_turn_id TEXT, task_id TEXT, team_run_id TEXT,
        account_ref TEXT, source TEXT, stage TEXT, outcome TEXT, dispatches INTEGER, web_searches INTEGER,
        service_tier TEXT, cache_write_tokens INTEGER, tariff TEXT, low INTEGER, high INTEGER, tools INTEGER
      );
      CREATE INDEX IF NOT EXISTS usage_details_time ON usage_details(recorded_at);
      CREATE INDEX IF NOT EXISTS usage_details_task ON usage_details(session_id, turn_id);
    `);
    this.#db.prepare("INSERT OR IGNORE INTO metadata VALUES ('started_at', ?)").run(new Date().toISOString());
    // A legacy receipt can lack details. An interrupted attempt can lack a receipt.
    this.#read = this.#db.prepare(`SELECT COALESCE(r.recorded_at,d.recorded_at) AS recordedAt,
      COALESCE(r.session_id,d.session_id) AS sessionId, COALESCE(r.model,d.model) AS model,
      r.input_tokens AS inputTokens, r.output_tokens AS outputTokens, r.cached_input_tokens AS cachedInputTokens,
      ${fields.map(key => 'd.' + details[key] + ' AS ' + key).join(', ')}, d.tariff
      FROM (SELECT ? AS id) k LEFT JOIN requests r ON r.id=k.id LEFT JOIN usage_details d ON d.id=k.id`);
    this.#receipt = this.#db.prepare(`INSERT INTO requests
      (id, session_id, model, recorded_at, day, input_tokens, output_tokens, cached_input_tokens)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET input_tokens=excluded.input_tokens, output_tokens=excluded.output_tokens,
        cached_input_tokens=excluded.cached_input_tokens`);
    const mutable = [...columns, 'tariff', 'low', 'high', 'tools'];
    this.#detail = this.#db.prepare(`INSERT INTO usage_details
      (id, recorded_at, model, session_id, ${mutable.join(', ')})
      VALUES (?, ?, ?, ?, ${mutable.map(() => '?').join(', ')})
      ON CONFLICT(id) DO UPDATE SET ${mutable.map(name => name + '=excluded.' + name).join(', ')}`);
  }

  record(record: UsageRecord) {
    for (const key of counterKeys) {
      const value = record[key];
      if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) throw new Error('Invalid provider token usage.');
    }
    if (!record.outcome && counterKeys.every(key => record[key] === undefined)) return;
    if (!Number.isFinite(Date.parse(record.recordedAt)) || !record.id || !record.sessionId || !record.model) {
      throw new Error('Invalid usage identity or timestamp.');
    }
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const prior = this.#read.get(record.id)!;
      for (const key of ['sessionId', 'model', 'source', 'accountRef', 'requestId', 'turnId', 'taskId'] as const) {
        if (prior[key] != null && record[key] !== undefined && prior[key] !== record[key]) throw new Error('Usage stream identity changed.');
      }
      // One immutable identity and one merged snapshot for both tables. Undefined
      // leaves a counter untouched, including when the new receipt only closes the stream.
      const row = { ...record };
      for (const key of ['recordedAt', 'inputTokens', 'outputTokens', 'cachedInputTokens', ...fields] as const) {
        if (prior[key] != null && (key === 'recordedAt' || row[key] === undefined)) Object.assign(row, { [key]: prior[key] });
      }
      if (row.inputTokens !== undefined || row.outputTokens !== undefined || row.cachedInputTokens !== undefined) {
        const date = new Date(row.recordedAt);
        const day = [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');
        this.#receipt.run(row.id, row.sessionId, row.model, row.recordedAt, day,
          row.inputTokens ?? null, row.outputTokens ?? null, row.cachedInputTokens ?? null);
      }
      const pinned = typeof prior.tariff === 'string' ? prior.tariff : undefined;
      const price = priceUsage(row, undefined, pinned);
      this.#detail.run(row.id, row.recordedAt, row.model, row.sessionId, ...fields.map(key => row[key] ?? null),
        price?.tariff ?? pinned ?? null, price?.low ?? null, price?.high ?? null, price?.tools ?? null);
      this.#db.exec('COMMIT');
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  snapshot(): UsageStatistics {
    this.#db.exec('BEGIN');
    try {
      const result = readUsageStatistics(this.#db);
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  close() { this.#db.close(); }
}
