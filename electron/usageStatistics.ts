import type { DatabaseSync } from 'node:sqlite';
import type { UsageStatistics } from './usageTypes';

export function readUsageStatistics(db: DatabaseSync): UsageStatistics {
  const totals = db.prepare(`SELECT
    COALESCE(SUM(input_tokens), 0) AS promptTokens,
    COALESCE(SUM(output_tokens), 0) AS completionTokens,
    COALESCE(SUM(cached_input_tokens), 0) AS promptCacheHitTokens,
    COUNT(*) AS requestCount, COUNT(DISTINCT session_id) AS conversationCount FROM requests`).get()!;
  const activity = db.prepare(`SELECT day AS date,
    SUM(COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0)) AS tokens,
    COUNT(*) AS requests FROM requests GROUP BY day ORDER BY day`).all()
    .map(row => ({ date: String(row.date), tokens: Number(row.tokens), requests: Number(row.requests) }));
  const activeDates = activity.filter(day => day.tokens > 0);
  let previous = Number.NaN, streak = 0, longestStreak = 0;
  for (const day of activeDates) {
    const current = Date.parse(`${day.date}T00:00:00Z`);
    streak = current - previous === 86_400_000 ? streak + 1 : 1;
    longestStreak = Math.max(streak, longestStreak);
    previous = current;
  }
  const promptTokens = Number(totals.promptTokens), completionTokens = Number(totals.completionTokens);
  const promptCacheHitTokens = Number(totals.promptCacheHitTokens);
  return {
    costs: usageCosts(db, Number(totals.requestCount)),
    startedAt: String(db.prepare("SELECT value FROM metadata WHERE key = 'started_at'").get()!.value),
    promptTokens, completionTokens, totalTokens: promptTokens + completionTokens,
    promptCacheHitTokens, promptCacheMissTokens: Math.max(0, promptTokens - promptCacheHitTokens),
    requestCount: Number(totals.requestCount), conversationCount: Number(totals.conversationCount),
    activeDays: activeDates.length, longestStreak, activity,
  };
}


function usageCosts(db: DatabaseSync, reported: number) {
  const summary = db.prepare(`SELECT COUNT(d.low) AS priced, COUNT(*) FILTER (WHERE r.id IS NULL) AS missing,
    COUNT(*) FILTER (WHERE r.id IS NOT NULL AND d.outcome IN ('interrupted','failed','cancelled')) AS partial,
    TOTAL(d.low) AS low, TOTAL(d.high) AS high, TOTAL(d.tools) AS tools,
    TOTAL(d.cache_write_tokens) AS writes, COUNT(d.cache_write_tokens) AS knownWrites
    FROM usage_details d LEFT JOIN requests r ON d.id=r.id`).get()!;
  const recent = db.prepare(`SELECT d.session_id, d.turn_id, d.task_id, d.model, d.source, d.stage,
    MAX(d.recorded_at) AS latest, COUNT(r.id) AS receipts, COUNT(*) - COUNT(r.id) AS missing,
    COUNT(d.low) AS priced, TOTAL(d.low + d.tools) AS low, TOTAL(d.high + d.tools) AS high,
    TOTAL(r.input_tokens) + TOTAL(r.output_tokens) AS tokens
    FROM usage_details d LEFT JOIN requests r ON d.id=r.id
    GROUP BY d.session_id, d.turn_id, d.task_id, d.model, d.account_ref, d.stage
    ORDER BY latest DESC, d.session_id LIMIT 20`).all().map(row => ({
    id: String(row.task_id ?? row.turn_id ?? row.session_id), model: String(row.model),
    source: String(row.source ?? ''), maintenance: row.stage === 'maintenance', latest: String(row.latest),
    receipts: Number(row.receipts), missing: Number(row.missing), tokens: Number(row.tokens),
    priced: Number(row.priced), low: Number(row.low) / 1e9, high: Number(row.high) / 1e9,
  }));
  return {
    priced: Number(summary.priced), unpriced: reported - Number(summary.priced), missing: Number(summary.missing),
    partial: Number(summary.partial), writes: summary.knownWrites ? Number(summary.writes) : undefined,
    low: Number(summary.low) / 1e9, high: Number(summary.high) / 1e9, tools: Number(summary.tools) / 1e9, recent,
  };
}
