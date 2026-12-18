import { catalogCollections, catalogRevision } from './catalogPage.js';

// Internal accounting only. Tool payloads cannot declare their own progress.
export type ToolActivity = { kind: 'catalog' | 'wait' | 'commit' | 'observation'; keys: string[] };
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object';
const collections = new Set(Object.values(catalogCollections).flat());

export function observationActivity(): ToolActivity {
  return { kind: 'observation', keys: [] };
}

export function catalogActivity(_input: unknown, value: unknown): ToolActivity {
  if (!record(value)) return observationActivity();
  // Changing the search string, page cursor or order alone is not progress.
  const keys: string[] = [];
  let page = false;
  for (const field of collections) {
    const rows = value[field];
    if (!Array.isArray(rows)) continue;
    page = true;
    for (const row of rows) {
      if (record(row) && !row.unchanged_from) keys.push(catalogRevision([field, row]));
    }
  }
  if (page) return { kind: 'catalog', keys };
  return { kind: 'catalog', keys: [catalogRevision(value)] };
}
export function schemaActivity(_input: unknown, value: unknown): ToolActivity {
  const matches = record(value) && !value.errors && Array.isArray(value.matches) ? value.matches : [];
  return { kind: 'catalog', keys: matches.flatMap(item => record(item) && typeof item.name === 'string' && !item.unchanged_from
    ? [catalogRevision([item.name, item.toolAction, item.revision ?? item.inputSchema])] : []) };
}
export function waitActivity(_input: unknown, value: unknown): ToolActivity {
  const rows = record(value) && value.wake_reason === 'task_completed' && Array.isArray(value.tasks) ? value.tasks : [];
  return { kind: 'wait', keys: rows.flatMap(t => record(t) && typeof t.task_id === 'string' && t.task_id && t.status === 'completed' ? [t.task_id] : []) };
}
export function definitionActivity(value: unknown, field: string): ToolActivity {
  const items = record(value) && Array.isArray(value.items) ? value.items : [value];
  const keys = items.flatMap(row => record(row) && typeof row[field] === 'string' && typeof row.revision === 'number' && row.revision > 0
    ? [row[field]] : []);
  return { kind: 'commit', keys: keys.length === items.length ? keys : [] };
}
