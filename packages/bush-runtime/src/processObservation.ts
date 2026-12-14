import { createHash } from 'node:crypto';
import { z } from 'zod';
import { canonical } from './environmentEncoding.js';

const MAX_PROCESS_DELTAS = 4;
const collections = ['terminals', 'background'] as const;
type Kind = typeof collections[number];
type Entry = Record<string, unknown>;
type State = Record<Kind, Entry[]>;
type Scope = { sessionId: string; turnId: string };
const entries = z.array(z.record(z.string(), z.unknown()));
const stateSchema = z.object({ terminals: entries, background: entries }).strict();
const operations = z.object({ upsert: entries.optional(), remove: z.array(z.string().min(1)).optional() }).strict();
const deltaSchema = z.object({
  base: z.string(), revision: z.number().int().min(1).max(MAX_PROCESS_DELTAS), result: z.string(),
  terminals: operations.optional(), background: operations.optional(),
}).strict();
type Delta = z.infer<typeof deltaSchema>;
export interface ProcessFact {
  sections: Record<string, unknown>;
  processBaseV1?: unknown;
  processDeltaV1?: unknown;
  processObservation?: unknown;
}

function id(kind: Kind, item: Entry) { return item[kind === 'terminals' ? 'terminalSessionId' : 'id']; }

function index(kind: Kind, items: Entry[]) {
  const map = new Map<string, Entry>();
  for (const item of items) {
    const key = id(kind, item);
    if (typeof key !== 'string' || !key || map.has(key)) return;
    map.set(key, item);
  }
  return map;
}

function digest(scope: Scope, value: State) {
  return createHash('sha256').update(canonical([scope.sessionId, scope.turnId, value])).digest('hex').slice(0, 16);
}

function difference(scope: Scope, base: State, next: State, revision: number) {
  const delta: Delta = { base: digest(scope, base), revision, result: digest(scope, next) };
  for (const kind of collections) {
    const before = index(kind, base[kind]), after = index(kind, next[kind]);
    if (!before || !after) return;
    const upsert = [...after].filter(([key, item]) => canonical(before.get(key)) !== canonical(item)).map(([, item]) => item);
    const remove = [...before.keys()].filter(key => !after.has(key));
    if (upsert.length || remove.length) delta[kind] = { ...(upsert.length && { upsert }), ...(remove.length && { remove }) };
  }
  return delta;
}

// The latest overlay alone must reconstruct the observation. Never chain deltas.
export function restoreProcesses(scope: Scope, base: State, data: unknown) {
  const parsed = deltaSchema.safeParse(data);
  if (!parsed.success || parsed.data.base !== digest(scope, base)) return;
  const next: State = { terminals: [], background: [] };
  for (const kind of collections) {
    const map = index(kind, base[kind]), changes = parsed.data[kind];
    const updates = index(kind, changes?.upsert ?? []);
    if (!map || !updates) return;
    for (const key of changes?.remove ?? []) if (updates.has(key) || !map.delete(key)) return;
    for (const [key, item] of updates) map.set(key, item);
    next[kind] = [...map.values()];
  }
  return digest(scope, next) === parsed.data.result ? next : undefined;
}

type Projection =
  | { kind: 'normal'; fields?: { processObservation?: string } }
  | { kind: 'unchanged' }
  | { kind: 'full'; fields: { processObservation?: string; processBaseV1: string } }
  | { kind: 'delta'; fields: { processDeltaV1: Delta } };

/** Project from retained history only. Facts are newest first within a session. */
export function projectProcesses(scope: Scope, history: readonly ProcessFact[], hasSnapshot: boolean,
  value: unknown, observation: string): Projection {
  const prior = history.find(fact => fact.processObservation !== undefined);
  // Existing snapshots without the format declaration retain their original semantics.
  if (hasSnapshot && prior?.processObservation !== observation) return { kind: 'normal' };
  const declaration = hasSnapshot ? {} : { processObservation: observation };
  const current = stateSchema.safeParse(value);
  if (!current.success) return { kind: 'normal', fields: declaration };
  const next = current.data;
  const full = (): Projection => ({ kind: 'full', fields: { ...declaration, processBaseV1: digest(scope, next) } });
  if (!hasSnapshot) return full();
  const position = history.findIndex(item => Object.hasOwn(item.sections, 'processes'));
  const baseline = history[position];
  const base = stateSchema.safeParse(baseline?.sections.processes);
  if (!base.success || baseline.processBaseV1 !== digest(scope, base.data) || baseline.processDeltaV1 !== undefined) {
    return full();
  }
  let previous = base.data;
  const updates = history.slice(0, position).filter(item => item.processDeltaV1 !== undefined);
  const latest = updates[0]?.processDeltaV1;
  if (updates.length) {
    const restored = restoreProcesses(scope, base.data, latest);
    if (!restored || updates.some((item, i) => {
      const check = deltaSchema.safeParse(item.processDeltaV1);
      return !check.success || check.data.revision !== updates.length - i || check.data.base !== baseline.processBaseV1;
    })) {
      return full();
    }
    previous = restored;
  }
  if (canonical(previous) === canonical(next)) return { kind: 'unchanged' };
  if (updates.length >= MAX_PROCESS_DELTAS) return full();
  const delta = difference(scope, base.data, next, updates.length + 1);
  if (!delta || canonical(restoreProcesses(scope, base.data, delta)) !== canonical(next)) return full();
  const overlay = { processDeltaV1: delta };
  return canonical(overlay).length < canonical(next).length ? { kind: 'delta', fields: overlay } : full();
}
