import type { MessageKey } from '../i18n';
import { turnInterruptionReason } from '@cardbush/bush-protocol';

// Only a stopped Turn uses this presentation. Explicit cancellation remains quiet.
export function unexpectedTurnStop(value: unknown): { reason: string; title: MessageKey; detail: MessageKey } | undefined {
  const reason = turnInterruptionReason(value);
  if (!reason) return;
  switch (reason) {
    case 'peer_coordination_turn_limit':
      return { reason, title: 'turnStop.coordinationLimit', detail: 'turnStop.coordinationDetail' };
    case 'runtime_restart_interrupted':
      return { reason, title: 'turnStop.restart', detail: 'turnStop.interruptedDetail' };
    case 'plugin_hook_stopped':
      return { reason, title: 'turnStop.plugin', detail: 'turnStop.pluginDetail' };
    default:
      return { reason, title: 'turnStop.interrupted', detail: 'turnStop.interruptedDetail' };
  }
}
