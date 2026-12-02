import { snapshotCommandSandbox, type CommandSandboxConfiguration } from './commandSandboxPolicy.js';
import { TerminalSessionManager } from './terminalSessionManager.js';
import type { ToolRegistry } from './toolRegistry.js';
import { WorkspaceObservationStore } from './workspaceFileRevisions.js';
import { registerWorkspaceFileTools, type WorkspaceFileToolOptions } from './workspaceFileTools.js';
import { registerWorkspaceTerminalTools, type WorkspaceTerminalToolOptions } from './workspaceTerminalTools.js';

export { authorizePath } from './workspaceAccessPolicy.js';
export { TerminalSessionManager } from './terminalSessionManager.js';
export { WorkspaceObservationStore } from './workspaceFileRevisions.js';
export type { RemoteWorkspaceBridge } from './workspaceToolRouting.js';

type WorkspaceToolOptions = Omit<WorkspaceFileToolOptions & WorkspaceTerminalToolOptions, 'terminals' | 'commandSandbox'> & {
  terminals?: TerminalSessionManager;
  commandSandbox?: CommandSandboxConfiguration;
};

/** Compose the built-in workspace catalog over one observation store and sandbox configuration. */
export function registerWorkspaceTools(
  registry: ToolRegistry,
  observations: WorkspaceObservationStore = new WorkspaceObservationStore(),
  options: WorkspaceToolOptions = {},
): WorkspaceObservationStore {
  const terminals = options.terminals ?? new TerminalSessionManager();
  const commandSandbox = snapshotCommandSandbox(options.commandSandbox);
  registerWorkspaceFileTools(registry, observations, { ...options, commandSandbox });
  registerWorkspaceTerminalTools(registry, observations, { ...options, terminals, commandSandbox });
  return observations;
}
