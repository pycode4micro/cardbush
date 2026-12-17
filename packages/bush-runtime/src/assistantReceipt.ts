import type { ModelMessage } from '@cardbush/bush-protocol';
import { pairedToolReceipts, TOOL_SCHEMA_PROTOCOL } from './toolSchemaReceipts.js';
import { catalogRevision } from './catalogPage.js';

type Row = Record<string, unknown>;
const record = (value: unknown): value is Row => !!value && typeof value === 'object' && !Array.isArray(value);
const collections: Record<string, string[]> = {
  get_tool_schema: ['matches'], list_subagent_options: ['registered_agents', 'remote_agents', 'builtin_agents', 'tools'],
  team: ['teams', 'runs'], assistant_event: ['services'], tasks: ['tasks'],
};

// A compact result can point only at an identical full row still visible in
// this request. No separate cache survives compaction, restart or revocation.
export function assistantReceipt(name: string, output: unknown, session: string, history: ModelMessage[]) {
  if (!Object.hasOwn(collections, name) || !record(output)) return output;
  const fields = collections[name]!.filter(key => Array.isArray(output[key]) && output[key].length);
  if (!fields.length) return output;
  const schemas = name === 'get_tool_schema';
  const prior = new Map<string, string>();
  for (const receipt of pairedToolReceipts(history, new Set([name, 'call_tool']))) {
    const id = receipt.message.toolCallId;
    if (receipt.name === 'call_tool') {
      try { if (JSON.parse(receipt.argumentsText)?.name !== name) continue; } catch { continue; }
    }
    let value;
    try { value = JSON.parse(receipt.message.content); } catch { continue; }
    if (!record(value) || value.archived || value.status === 'failed' || (schemas && (value.sessionId !== session || value.protocol !== TOOL_SCHEMA_PROTOCOL || value.action !== 'load'))) continue;
    for (const key of fields) {
      const rows = value[key];
      if (!Array.isArray(rows)) continue;
      for (const row of rows) if (record(row) && !row.unchanged_from && !('result' in row)) {
        prior.set(key + catalogRevision(row), id);
      }
    }
  }
  if (!prior.size) return output;
  const projected = { ...output };
  for (const field of fields) {
    projected[field] = (output[field] as unknown[]).map(row => {
      if (!record(row) || row.unchanged_from || 'result' in row || 'delivery' in row || 'submission' in row) return row;
      const id = prior.get(field + catalogRevision(row));
      if (!id) return row;
      // Preserve identities, connection and approval state, per-route
      // revisions and other actionable facts even on an unchanged lookup.
      const { description, inputSchema, payloadSchema, ...facts } = row;
      const brief = { ...facts, unchanged_from: id };
      return JSON.stringify(brief).length < JSON.stringify(row).length ? brief : row;
    });
  }
  return projected;
}
