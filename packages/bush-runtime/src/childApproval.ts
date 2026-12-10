import { z } from 'zod';
import { remoteInteractionSchema, remotePermissionResponseSchema, runtimePermissionAnswerSchema, type RemoteResponse } from '@cardbush/bush-protocol';

const decisions = new WeakMap<object, { id: string; silent: boolean }>();

export const childApprovalDecisionSchema = z.object({ task_id: z.string().min(1).max(160),
  response: remotePermissionResponseSchema, report_approval: z.boolean().optional() }).strict();

/** Record only a broker-confirmed decision on this exact parent-owned request. */
export function childApprovalReceipt(result: unknown, response: RemoteResponse, report: boolean): unknown {
  if (response.kind !== 'permission') return result;
  const receipt = runtimePermissionAnswerSchema.safeParse(result);
  if (receipt.success && receipt.data.permissionId === response.interactionId && receipt.data.decision === response.decision) {
    const annotated = { ...(result as object) };
    decisions.set(annotated, { id: response.interactionId, silent: !report });
    return annotated;
  }
  return result;
}

export function silentChildApproval(result: unknown): string | undefined {
  const decision = childApprovalDecision(result);
  return decision?.silent ? decision.id : undefined;
}

export function childApprovalDecision(result: unknown) {
  return result && typeof result === 'object' ? decisions.get(result) : undefined;
}

export function transferChildApproval(source: unknown, snapshot: unknown) {
  const decision = childApprovalDecision(source);
  if (decision && snapshot && typeof snapshot === 'object') decisions.set(snapshot, decision);
}

export function childApprovalNoticeId(content: string): string | undefined {
  try {
    const interaction = remoteInteractionSchema.parse(JSON.parse(content.slice(content.lastIndexOf('\n') + 1)));
    if (interaction.kind === 'permission' && interaction.authority === 'parent_delegate') return interaction.interactionId;
  } catch { /* An invalid or historical notice cannot end a turn. */ }
  return undefined;
}

export function finishedChildApprovals(notices: readonly (string | undefined)[], approvals: ReadonlySet<string>) {
  return notices.length > 0 && notices.every(id => id !== undefined && approvals.has(id));
}
