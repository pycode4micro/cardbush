import { win32 } from 'node:path';
import { parseWorkspacePatch, toolActionSchema, type FilePatch, type ToolAction, type ToolExecutionRecord } from '@cardbush/bush-protocol';

// Basenames also work for SSH paths and for Windows journals opened on Linux.
export function fileAction(input: { path: string; range?: { startLine: number; lineCount: number } }): ToolAction {
  return { kind: 'file', file: win32.basename(input.path), ...input.range };
}

export function patchAction({ files }: { files: FilePatch[] }): ToolAction {
  return { kind: 'patch', files: files.map(({ kind, path, moveTo }) => ({
    kind, file: win32.basename(path), ...(moveTo && { moveTo: win32.basename(moveTo) }),
  })) };
}

// Only a literal leading word. Do not evaluate shell syntax, scan scripts,
// expose argument values or guess the purpose of a command.
export function commandAction({ command }: { command: string }): ToolAction | undefined {
  const program = /^[ \t]*([A-Za-z][A-Za-z0-9_+.-]{0,47})(?=[ \t\r\n]|$)/.exec(command)?.[1];
  return program ? { kind: 'command', program } : undefined;
}

/** Older local journals have no dispatch projection. Only read the native
 * executor's own record, never a provider call or a plugin payload. */
export function historicalAction(record: ToolExecutionRecord): ToolAction | undefined {
  const { toolCall, actionManifest, execution } = record;
  if (execution?.action || record.display || actionManifest?.owner !== 'runtime_workspace' ||
      !execution || execution.dispatch === 'not_started' || toolCall.argumentsText.length > 3 * 1024 * 1024) return execution?.action;
  try {
    const args = JSON.parse(toolCall.argumentsText);
    const action = toolCall.name === 'apply_patch' && actionManifest.operation === 'filesystem.patch'
      ? patchAction({ files: parseWorkspacePatch(args.patch) })
      : toolCall.name === 'terminal_exec' && actionManifest.operation === 'terminal.execute' && typeof args.command === 'string'
      ? commandAction(args) : undefined;
    if (action) return toolActionSchema.safeParse(action).data;
  } catch { /* Incomplete historical input has no safe label. */ }
}
