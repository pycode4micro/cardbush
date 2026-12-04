import { subagentExecutionQueued, type RuntimeAgentFact, type SubagentTask } from '@cardbush/bush-protocol';
import { activePluginRuntime, discoverCommandShells, pluginRuntimeCommand } from '@cardbush/platform';
import { dirname } from 'node:path';
import type { RuntimeEnvironment } from './runtimeEnvironment.js';
import { commandSandboxPolicyForRequest, snapshotCommandSandbox, type CommandSandboxConfiguration } from './commandSandboxPolicy.js';
import { isSshExecution } from './workspaceExecutionMode.js';

export function registerTerminalEnvironment(environment: RuntimeEnvironment, runtimeRoot?: string) {
  environment.register('terminal', ({ request }) => {
    if (isSshExecution(request.metadata) || request.metadata.toolExecutionPolicy === 'none' ||
        request.tools && !request.tools.some(tool => tool.name === 'terminal_exec')) return null;
    const readRoot = (executable: string) => process.platform === 'win32' ? dirname(executable) : dirname(dirname(executable));
    const python = activePluginRuntime('python', runtimeRoot);
    const node = activePluginRuntime('node', runtimeRoot);
    const npmCli = node && pluginRuntimeCommand('npm', [], node).args[0];
    // On Windows Node's default module resolver stats every ancestor of the
    // absolute npm CLI path. The sandbox admits only the selected version root.
    const npmSandboxArgs = npmCli && process.platform === 'win32'
      ? ['--preserve-symlinks', '--preserve-symlinks-main', npmCli] : undefined;
    return {
      ...discoverCommandShells(),
      managedRuntimes: {
        ...(python ? { python: { ...python, readRoot: readRoot(python.executable) } } : {}),
        ...(node ? { node: { ...node, readRoot: readRoot(node.executable), ...(npmCli ? { npmCli } : {}),
          ...(npmSandboxArgs ? { npmSandboxArgs } : {}) } } : {}),
      },
    };
  });
}

/** Projects the delegation owner's ledger. Reading never polls or connects a remote Worker. */
export function remoteAgentFacts(tasks: SubagentTask[]): RuntimeAgentFact[] {
  const latest = new Map<string, SubagentTask>();
  for (const task of tasks) if (task.remote) latest.set(JSON.stringify([task.remote.connectionId, task.childSessionId]), task);
  return [...latest.values()].map(task => ({
    agentId: task.childSessionId, executionId: task.childTurnId, parentAgentId: task.parentSessionId,
    hostId: task.remote!.connectionId, transport: 'remote', role: 'child',
    status: task.status === 'running' ? task.observation?.state === 'input_required' ? 'waiting'
      : subagentExecutionQueued(task) || !task.executionStartedAt && !task.remoteAcceptedAt ? 'queued' : 'running' : task.status,
    observationStatus: task.observationError || task.status === 'unavailable' ? 'unavailable' : 'last_known',
    readOnly: null, canDelegate: false, canWake: false, startedAt: task.createdAt, updatedAt: task.updatedAt,
  }));
}

export function registerSandboxEnvironment(environment: RuntimeEnvironment, options: {
  commandSandbox?: CommandSandboxConfiguration; loadCommandSandbox?: () => Promise<CommandSandboxConfiguration>;
}) {
  environment.register('sandbox', async ({ request }) => {
    const configuration = options.loadCommandSandbox ? await options.loadCommandSandbox() : snapshotCommandSandbox(options.commandSandbox);
    if (configuration.mode === 'auto' && !request.permissionMode) return { mode: configuration.mode, active: null, reason: 'request_policy_unknown' };
    const policy = commandSandboxPolicyForRequest(configuration, { metadata: request.metadata, permissionMode: request.permissionMode ?? 'ask_for_approval' });
    return { mode: configuration.mode, active: !!policy, network: policy?.network ?? 'host',
      readableRoots: policy?.readableRoots ?? [], writableRoots: policy?.writableRoots ?? [] };
  });
}
