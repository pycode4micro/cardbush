import type { ChildExecutionReceipt, RuntimeEvent, ToolExecutionSummary, WorkspaceDescriptor } from '@cardbush/bush-protocol';
import { childExecutionReceipt } from './childExecutionReceipt.js';
import type { TurnTerminalPayload } from './runtimeSessionCoordinator.js';

interface TurnFinalization<Title> {
  child?: {
    includeSuccessfulReceipts?: boolean;
    readToolResult?(record: ToolExecutionSummary): string | undefined;
    stopObserving(): void;
    settleTerminals(): Promise<ChildExecutionReceipt['terminals']>;
    runningTerminals(): ChildExecutionReceipt['terminals'];
    toolReceipts(): ToolExecutionSummary[];
  };
  workspace?: {
    checkpoint(): Promise<WorkspaceDescriptor | undefined>;
    publish(workspace: WorkspaceDescriptor): void;
  };
  prepareSession(payload: TurnTerminalPayload): Promise<Title>;
  completedAt?(): string;
  commitSession(payload: TurnTerminalPayload): void;
  updateTitle(title: Title): void;
  beforeTerminal(): Promise<void>;
  publishTerminal(payload: TurnTerminalPayload): RuntimeEvent;
  background: { stop(): void; acknowledge?(): Promise<void> };
  emitStop?(): Promise<unknown>;
  reportError?(error: Error): void;
}

/** Checkpoint the owning session before publishing the terminal event. Once
 * committed, a failed projection or notification cannot reopen the turn. */
export async function finalizeRuntimeTurn<Title>(payload: TurnTerminalPayload, effects: TurnFinalization<Title>): Promise<RuntimeEvent> {
  const report = (error: unknown) => {
    try { effects.reportError?.(error instanceof Error ? error : new Error(String(error))); }
    catch { /* Diagnostics cannot own turn finalization. */ }
  };
  const child = effects.child;
  if (child) {
    const unsuccessful = payload.status === 'failed' || payload.status === 'stopped';
    if (unsuccessful) child.stopObserving();
    const terminals = unsuccessful ? await child.settleTerminals() : child.runningTerminals();
    if (unsuccessful || terminals.length || child.includeSuccessfulReceipts) {
      const receipt = childExecutionReceipt(payload, terminals, child.toolReceipts(), child.readToolResult);
      if (unsuccessful || terminals.length || receipt.toolReceipts.length) payload = { ...payload, childReceipt: receipt };
    }
  }
  const workspace = effects.workspace;
  let descriptor: WorkspaceDescriptor | undefined;
  if (workspace) {
    try { descriptor = await workspace.checkpoint(); }
    catch (error) {
      payload = { ...payload, details: { ...payload.details, workspaceCheckpointError: error instanceof Error ? error.message : String(error) } };
    }
  }
  const title = await effects.prepareSession(payload);
  if (effects.completedAt) payload = { ...payload, completedAt: effects.completedAt() };
  effects.commitSession(payload);

  try { effects.updateTitle(title); } catch (error) { report(error); }
  try { await effects.beforeTerminal(); } catch (error) { report(error); }
  if (descriptor && workspace) {
    try { workspace.publish(descriptor); } catch (error) { report(error); }
  }
  const terminal = effects.publishTerminal(payload);
  if (payload.status === 'completed') {
    if (effects.background.acknowledge) {
      try { await effects.background.acknowledge(); } catch (error) { report(error); }
    }
    if (effects.emitStop) {
      try { await effects.emitStop(); } catch (error) { report(error); }
    }
  } else {
    try { effects.background.stop(); } catch (error) { report(error); }
  }
  return terminal;
}
