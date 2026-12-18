import type { ToolExecutionOutcome } from './toolExecutionCoordinator.js';

const baseRounds = 10;
const maxRounds = 20;
const maxTokens = 1_000_000;
const maxElapsedMs = 15 * 60_000;
type Usage = { inputTokens?: number; outputTokens?: number };
export type AssistantLimitReason = 'token_limit' | 'time_limit' | 'tool_round_limit';

/** Per reply. Check at model boundaries only, never interrupt an admitted write
 * or invalidate a pending permission. No counters enter the model prefix. */
export class AssistantToolBudget {
  private credits = 0;
  private tokens = 0;
  private readonly observed = new Set<string>();
  private executedWork = false;
  private readonly start: number;
  constructor(private readonly interactive: boolean, private readonly clock = () => performance.now()) {
    this.start = clock();
  }

  charge(usage: Usage) {
    this.tokens += (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
  }

  limit(rounds: number): AssistantLimitReason | undefined {
    if (this.interactive && this.tokens >= maxTokens) return 'token_limit';
    if (this.interactive && this.clock() - this.start >= maxElapsedMs) return 'time_limit';
    if (rounds >= Math.min(maxRounds, baseRounds + (this.executedWork ? this.credits : 0))) return 'tool_round_limit';
  }

  settled(names: ReadonlyMap<number, string>, results: ReadonlyMap<number, unknown>,
    outcomes: ReadonlyMap<number, ToolExecutionOutcome>, failed: boolean) {
    if (!this.interactive || !names.size) return;
    let complete = !failed && names.size === results.size;
    const batch: Array<{ kind: string; keys: string[] }> = [];
    for (const [i, name] of names) {
      const outcome = outcomes.get(i);
      if (!outcome || outcome.kind !== 'returned' || outcome.resultError || outcome.hookFeedback !== undefined ||
          outcome.rejectToolResult || outcome.hookStopTurn || !results.has(i)) {
        complete = false;
        continue;
      }
      const { activity } = outcome;
      const keys = activity?.keys.map(key => JSON.stringify([name, activity.kind, key])) ?? [];
      batch.push({ kind: activity?.kind ?? 'work', keys });
    }
    // Record observations in mixed batches too. A later reread never earns
    // credit for something already delivered alongside a different operation.
    const fresh = batch.some(row => row.keys.some(key => !this.observed.has(key)));
    for (const row of batch) for (const key of row.keys) this.observed.add(key);
    if (!complete) return;
    if (batch.some(row => row.kind === 'work' || row.kind === 'commit' && row.keys.length)) this.executedWork = true;
    if (fresh && batch.every(row => row.kind === batch[0]!.kind && row.keys.length)) this.credits++;
  }
}
