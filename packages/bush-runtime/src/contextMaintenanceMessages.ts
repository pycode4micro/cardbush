import type { ModelMessage } from '@cardbush/bush-protocol';

type ContextMaintenanceNoticeName = 'context_pressure' | 'context_compaction_correction' | 'context_compaction_progress';

/** Only on failed incremental submissions. Never enter the ordinary tool catalog or system prefix. */
export const CHECKPOINT_ARGUMENT_RECOVERY = 'Submit only the checkpoint_context arguments as one valid JSON object with an updates array, via the native tool or as the entire response. ' +
  'No simulated tool tags, wrappers or code fences. Keep each summary on one JSON line. Escape line breaks as \\n, quotes as \\" and backslashes as \\\\.';

/** Recognize saved maintenance messages for recovery/projection only. This
 * does not grant compaction authority; the Runtime owns that authorization.
 * Legacy internal user messages keep their original role and content. */
export function isContextMaintenanceNotice(message: ModelMessage, name?: ContextMaintenanceNoticeName): boolean {
  if (message.role !== 'developer' && (message.role !== 'user' || message.visibility !== 'internal')) return false;
  return name ? message.name === name
    : message.name === 'context_pressure' || message.name === 'context_compaction_correction' || message.name === 'context_compaction_progress';
}

export function contextCompactionCorrectionMessage(content: string): ModelMessage {
  return { role: 'developer', name: 'context_compaction_correction', content };
}
