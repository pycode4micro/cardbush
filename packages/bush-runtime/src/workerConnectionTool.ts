import { z } from 'zod';
import type { ToolRegistry } from './toolRegistry.js';
import type { RemoteSubagentBridge } from './subagentTool.js';

export function registerWorkerConnectionTool(registry: ToolRegistry, bridge?: RemoteSubagentBridge) {
  if (!bridge?.connection) return;
  const schema = z.strictObject({ action: z.enum(['list', 'verify', 'reconnect']), connection_id: z.string().trim().min(1).max(200).optional() })
    .refine(input => input.action === 'list' ? !input.connection_id : !!input.connection_id, 'Supply connection_id only for verify or reconnect.');
  registry.register({
    definition: { name: 'worker_connection', description: 'List, verify or reconnect saved remote workers. list returns worker names and connection IDs. verify performs a fresh authenticated identity check. reconnect renews the host connection without restarting the remote service or its tasks. verify and reconnect require connection_id. Credentials and managed tunnels stay with the host. Unverified describes a connection awaiting a check.', inputSchema: z.toJSONSchema(schema) },
    projectModelDefinition: (definition, scope) => scope.canRecall ? null : definition,
    manifest: { effect_kind: 'delegation', operation: 'workers.connection', risk: 'low', owner: 'runtime', dispatch_scope: 'session', mutating: true },
    executionChannel: 'runtime:worker-connection',
    decodeInput: input => schema.parse(input),
    execute: async context => {
      context.signal?.throwIfAborted();
      if (context.input.action === 'list') return { workers: (await bridge.list(context.signal)).map(({ id, name }) => ({ connection_id: id, name })) };
      return bridge.connection!({ action: context.input.action, connectionId: context.input.connection_id! }, context.signal);
    },
  });
}
