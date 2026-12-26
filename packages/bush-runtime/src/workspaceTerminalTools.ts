import { sshShellOptions } from '@cardbush/bush-protocol';
import { commandAction } from './workspaceToolAction.js';
import { commandShells, defaultCommandShell } from '@cardbush/platform';
import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { authorizedCommandSandbox, commandSandboxPlan, decodeAdditionalCommandPermissions, type AdditionalCommandPermissions } from './commandSandboxAdmission.js';
import { terminalInputPermission } from './commandPermission.js';
import { snapshotCommandSandbox, type CommandSandboxConfiguration } from './commandSandboxPolicy.js';
import { localCommandExecutionChannel } from './desktopControl.js';
import { decodeExclusiveResources } from './exclusiveResources.js';
import { protectedTerminalDeletion } from './terminalCommandSafety.js';
import type { TerminalSessionManager, TerminalShell } from './terminalSessionManager.js';
import { withToolFailureFacts } from './toolFailureFacts.js';
import type { ToolAdmissionContext, ToolHandlerContext, ToolRegistration, ToolRegistry } from './toolRegistry.js';
import { renderTerminalResult, renderTerminalPoll, projectTerminalResult } from './toolResultText.js';
import { toolTurnResources } from './toolTurnResources.js';
import { isWithin, normalizeIdentity, protectedProjectRoots, resolveToolPath, usesAssistantWorkspaceApproval, workspaceRoot } from './workspaceAccessPolicy.js';
import { assertObservedIfExisting, digest, optionalBytes, type WorkspaceObservationStore } from './workspaceFileRevisions.js';
import { routeWorkspaceTool, type RemoteWorkspaceBridge } from './workspaceToolRouting.js';
import { booleanValue, codedError, objectInput, objectSchema, requiredString, stringValue, workspaceToolManifest as manifest } from './workspaceToolSupport.js';
import { workspaceWriteFailure } from './workspaceWriteFailure.js';

interface TerminalInput {
  exclusiveResources: string[];
  notifyOnExit: boolean;
  command: string;
  cwd: string;
  yieldTimeMs: number;
  timeoutMs?: number;
  shell: TerminalShell;
  additionalPermissions?: AdditionalCommandPermissions;
  justification?: string;
  writePaths?: Array<{ path: string; expectedSha256: string }>;
}

interface TerminalSessionInput { sessionId: string }
interface TerminalPollInput extends TerminalSessionInput { yieldTimeMs: number }
interface TerminalWriteInput extends TerminalPollInput { chars: string }

const MAX_TERMINAL_YIELD_MS = 30_000;
const MAX_TERMINAL_TIMEOUT_MS = 86_400_000;
const terminalOutputResources = ({ sessionId, input }: ToolAdmissionContext<TerminalSessionInput>) =>
  [{ key: `terminal-output:${sessionId}:${input.sessionId}`, mode: 'write' as const }];

export interface WorkspaceTerminalToolOptions {
  terminals: TerminalSessionManager;
  terminalObservation?: (session: string, turn: string, terminalId: string) => string | undefined;
  terminalDelivery?: (session: string, turn: string) => 'automatic' | 'active_turn' | 'next_turn';
  onTerminalStarted?: (context: ToolHandlerContext<TerminalInput>, result: Record<string, unknown>) => string | undefined;
  remote?: RemoteWorkspaceBridge;
  commandSandbox: CommandSandboxConfiguration;
  loadCommandSandbox?: () => Promise<CommandSandboxConfiguration>;
  activeWorkspaces?: (excludingSessionId: string) => string[];
}

export function registerWorkspaceTerminalTools(registry: ToolRegistry, observations: WorkspaceObservationStore, options: WorkspaceTerminalToolOptions): void {
  const { terminals, commandSandbox, onTerminalStarted } = options;
  const { desktopControl } = toolTurnResources(registry);
  const admittedCommands = new WeakMap<TerminalInput, { plan: Awaited<ReturnType<typeof commandSandboxPlan>>; scoped: boolean }>();
  // One immutable policy per decoded invocation, including time spent awaiting approval.
  const sandboxInvocations = new WeakMap<TerminalInput, Promise<CommandSandboxConfiguration>>();
  const sandboxFor = (input: TerminalInput) => {
    let policy = sandboxInvocations.get(input);
    if (!policy) {
      policy = options.loadCommandSandbox ? options.loadCommandSandbox().then(snapshotCommandSandbox) : Promise.resolve(commandSandbox);
      sandboxInvocations.set(input, policy);
    }
    return policy;
  };
  const workspaceState = async (context: ToolAdmissionContext<unknown>) => {
    const root = workspaceRoot(context);
    if (!root || root.startsWith('ssh:')) return;
    const canonical = await realpath(root).catch(() => undefined);
    if (!canonical) return;
    const activePeers = () => options.activeWorkspaces?.(context.sessionId) ?? [];
    const peers = new Map(await Promise.all(activePeers().map(async path => [path, await realpath(path).catch(() => undefined)] as const)));
    // A newly admitted peer may have arrived while physical paths were being resolved.
    const shared = activePeers().some(path => {
      if (!peers.has(path)) return true;
      const peer = peers.get(path);
      return !!peer && (isWithin(peer, canonical) || isWithin(canonical, peer));
    });
    return { root: canonical, shared };
  };
  const terminalPlan = async (context: ToolAdmissionContext<TerminalInput>, cwd: string, retainScope = false) => {
    const configuration = await sandboxFor(context.input), workspace = await workspaceState(context);
    if (!retainScope && !workspace?.shared && context.input.writePaths === undefined) {
      return { plan: await commandSandboxPlan(configuration, context, cwd), workspace, files: undefined };
    }
    if (!workspace || !isWithin(workspace.root, cwd)) {
      throw withToolFailureFacts(codedError('terminal_workspace_write_scope_required',
        'Scoped terminal execution requires a local workspace and cwd inside it. No command was started.'), { dispatch: 'not_started', effects: 'none', result: 'known' });
    }
    if (process.platform !== 'win32' && process.platform !== 'linux') {
      throw withToolFailureFacts(codedError('terminal_workspace_isolation_unavailable',
        'This host cannot isolate terminal writes in a shared workspace. Use the built-in file tools or a separate working copy. No command was started.'), { dispatch: 'not_started', effects: 'none', result: 'known' });
    }
    const files = await Promise.all((context.input.writePaths ?? []).map(async file => {
      const path = await resolveToolPath(context, resolve(cwd, file.path), true);
      if (!isWithin(workspace.root, path) || normalizeIdentity(workspace.root) === normalizeIdentity(path)) {
        throw withToolFailureFacts(codedError('terminal_workspace_write_scope_required',
          'Every write_paths entry must be a file inside the selected local workspace. No command was started.'), { dispatch: 'not_started', effects: 'none', result: 'known' });
      }
      return { ...file, path };
    }));
    if (new Set(files.map(file => normalizeIdentity(file.path))).size !== files.length) throw Error('Each terminal write path must be unique.');
    const plan = await commandSandboxPlan(configuration, context, cwd, { root: workspace.root, files: files.map(file => file.path) });
    return { plan, workspace, files };
  };

  function delivery(context: ToolHandlerContext<unknown>, result: Record<string, unknown>, taskId?: string) {
    return { ...result, task_id: result.terminalSessionId, completion_notification: Boolean(taskId),
      result_delivery: taskId ? options.terminalDelivery?.(context.sessionId, context.turnId) ?? 'active_turn' : 'manual',
      ...(taskId ? { completion_task_id: taskId } : {}) };
  }

  function registerTerminal<T>(registration: ToolRegistration<T>,
    decorateReceipt?: (context: ToolHandlerContext<T>, result: Record<string, unknown>) => Record<string, unknown>) {
    if (registry.resolve(registration.definition.name)) return;
    const routed = routeWorkspaceTool(registration, options.remote, { sessions: terminals, requireSandbox: commandSandbox.mode === 'required' });
    if (decorateReceipt) {
      const execute = routed.execute;
      routed.execute = async context => decorateReceipt(context, await execute(context) as Record<string, unknown>);
    }
    registry.register({ ...routed, displayTitleAliases: ['_display_title'] });
  }

  const localShells = commandShells(process.platform);
  const terminalShells = options.remote ? [...new Set([...localShells, ...sshShellOptions])] : localShells;
  registerTerminal({
    modelName: 'exec_command',
    definition: {
      name: "terminal_exec",
      description: terminalToolDescription() + (options.remote ? ' SSH detects the remote OS: omit shell for its default, or use powershell/cmd on Windows and posix on Linux. Windows remote paths accept C:\\Users\\name or /C:/Users/name. All commands use the conversation\'s selected host.' : ''),
      inputSchema: objectSchema({
        command: { type: "string", minLength: 1 },
        cwd: {
          type: "string",
          minLength: 1,
          description: "Working directory. Use an absolute path when the Turn has no workspace.",
        },
        exclusive_resources: {
          type: 'array', maxItems: 16, items: { type: 'string', minLength: 1, maxLength: 4096 },
          description: 'Cooperative exclusive resources on this Runtime host. For parallel builds/tests, declare the same absolute project/output path (directories include descendants); for GPU or browser profiles use the same host:gpu or host:browser-profile label. Relative paths resolve against cwd. Leases last until the process tree exits, including after this call returns. A conflict returns terminal_resource_busy without starting the command; coordinate with the owning task before retrying. Does not grant permissions or lock external processes. Direct SSH is unsupported; use a CardBush Agent there.',
        },
        write_paths: {
          type: 'array', maxItems: 16, description: 'Exact existing files this command may modify in a local workspace. Read each file first and supply its SHA-256. In a shared workspace, omitting this field makes the project read-only to this terminal. Use an independent working copy for build, format or other commands with unknown output paths.',
          items: objectSchema({ path: { type: 'string', minLength: 1 }, expected_sha256: { type: 'string', pattern: '^[a-fA-F0-9]{64}$' } }, ['path', 'expected_sha256']),
        },
        yield_time_ms: {
          type: "integer",
          minimum: 1,
          maximum: MAX_TERMINAL_YIELD_MS,
          description: `Required maximum wait for this call, not a command timeout. A still-running command returns a terminal session handle and continues running. Maximum ${MAX_TERMINAL_YIELD_MS} ms.`,
        },
        timeout_ms: {
          type: 'integer', minimum: 1, maximum: MAX_TERMINAL_TIMEOUT_MS,
          description: 'Optional execution deadline on a local or Agent host. Ends the owned process tree even after this call yields. Set a deadline for bounded commands, especially startup probes. Omit for persistent processes. Direct SSH does not support this deadline.',
        },
        shell: {
          type: "string",
          enum: localShells,
          description: "Choose the interpreter matching the command and environment. powershell is PowerShell 7 (pwsh), powershell5 is Windows PowerShell 5.1 on the local host, cmd is Command Prompt, and posix uses /bin/sh. When omitted, uses the selected environment's default.",
        },
        notify_on_exit: { type: 'boolean', default: true, description: 'Keep true for finite work that may outlast this call. Set false for persistent servers, watchers and interactive sessions. With notifications off, wait still accepts terminalSessionId.' },
        additional_permissions: {
          type: 'object', additionalProperties: false,
          description: 'Request extra sandbox access for this command and its descendants only. Requires approval; does not disable isolation. Check partial results before retrying a denied operation; never repeat completed side effects. Direct SSH does not support sandbox extensions.',
          properties: {
            read_roots: { type: 'array', maxItems: 32, items: { type: 'string' }, description: 'Existing absolute directories to read.' },
            write_roots: { type: 'array', maxItems: 32, items: { type: 'string' }, description: 'Existing absolute directories to read and write.' },
            read_files: { type: 'array', maxItems: 32, items: { type: 'string' }, description: 'Existing absolute files to read, without access to siblings.' },
            write_files: { type: 'array', maxItems: 32, items: { type: 'string' }, description: 'Existing absolute files to read and update, without parent-directory create/delete rights.' },
            network: { type: 'boolean', description: 'Request network access; currently all destinations, not a domain allowlist.' },
          },
        },
        justification: { type: 'string', description: 'Why the additional access is needed.' },
      }, ["command", "cwd", "yield_time_ms", "shell"]),
    },
    manifest: manifest("terminal.execute", "process_execution", true),
    executionChannel: localCommandExecutionChannel,
    decodeInput: input => decodeTerminal(input, terminalShells),
    describeAction: commandAction,
    renderModelResult: renderTerminalResult,
    projectModelResult: projectTerminalResult,
    authorize: async (context: ToolAdmissionContext<TerminalInput>) => {
      desktopControl.assertLocalCommandAllowed(context);
      const cwd = await resolveToolPath(context, terminalWorkingDirectory(context), true);
      const lexicalProjectRoots = protectedProjectRoots(context);
      const canonicalProjectRoots = await Promise.all(lexicalProjectRoots.map((root) =>
        resolveToolPath(context, root, true)
      ));
      const protectedDeletion = protectedTerminalDeletion({
        command: context.input.command,
        cwd,
        shell: context.input.shell,
        projectRoots: [...new Set([...lexicalProjectRoots, ...canonicalProjectRoots])],
      });
      if (protectedDeletion) {
        return {
          kind: "deny" as const,
          code: "protected_path_delete_denied",
          message: protectedDeletion.message,
          details: {
            protection: protectedDeletion.protection,
            target: protectedDeletion.target,
          },
        };
      }
      const { plan, files } = await terminalPlan(context, cwd);
      admittedCommands.set(context.input, { plan, scoped: files !== undefined });
      return plan.admission;
    },
    execute: async (context: ToolHandlerContext<TerminalInput>) => {
      const cwd = await resolveToolPath(context, terminalWorkingDirectory(context), true);
      const admitted = admittedCommands.get(context.input);
      const { plan, workspace, files } = await terminalPlan(context, cwd, admitted?.scoped);
      if (admitted?.scoped === false && files || !files && (await workspaceState(context))?.shared) throw withToolFailureFacts(
        codedError('terminal_workspace_scope_changed', 'The workspace became shared during admission. Retry as a read-only command or declare write_paths.'),
        { dispatch: 'not_started', effects: 'none', result: 'known' });
      if (JSON.stringify(admitted?.plan.policy) !== JSON.stringify(plan.policy)) {
        throw Object.assign(Error('An authorized command directory or file changed before execution. No command was started.'), { code: 'sandbox_approval_changed' });
      }
      desktopControl.assertLocalCommandAllowed(context);
      return terminals.start({
        ownerSessionId: context.sessionId,
        ...(context.turn?.request.metadata.agentRole === 'child' ? {
          ownership: { turnId: context.turnId, persistent: !context.input.notifyOnExit },
        } : {}),
        command: context.input.command,
        cwd,
        yieldTimeMs: context.input.yieldTimeMs,
        timeoutMs: context.input.timeoutMs,
        foregroundOnly: context.turn?.request.metadata.eventCollector === true,
        signal: context.signal,
        shell: context.input.shell,
        sandbox: authorizedCommandSandbox(plan, context.capabilityIds),
        exclusiveResources: context.input.exclusiveResources,
        ...(!files && workspace ? { unscopedWorkspace: workspace.root } : {}),
        ...(files ? { workspaceWrites: { paths: files.map(file => file.path), validate: async () => {
          for (const file of files) {
            const current = await optionalBytes(file.path);
            assertObservedIfExisting(context, observations, file.path, current);
            if (!current || digest(current) !== file.expectedSha256) throw workspaceWriteFailure(
              Object.assign(Error('A terminal write path changed before launch. Read its current revision.'), {
                code: 'workspace_revision_conflict', details: { path: file.path, expectedSha256: file.expectedSha256, currentSha256: current ? digest(current) : null },
              }), 'validation_rejected', file.path);
          }
        } } } : {}),
      });
    },
  }, onTerminalStarted && ((context, result) => {
    if (result.state !== 'running' || !context.input.notifyOnExit || !context.turn) return result;
    return delivery(context, result, onTerminalStarted(context, result));
  }));

  registerTerminal({
    definition: {
      name: "terminal_poll",
      description: [
        "Read only new output from terminalSessionId (pass as session_id); yield_time_ms bounds the wait. Empty output is not completion. Continue independent work while state=running; never restart it.",
      ].join(" "),
      inputSchema: objectSchema({
        session_id: { type: "string", minLength: 1 },
        yield_time_ms: {
          type: "integer",
          minimum: 1,
          maximum: MAX_TERMINAL_YIELD_MS,
        },
      }, ["session_id", "yield_time_ms"]),
    },
    manifest: manifest("terminal.poll", "observation", false),
    parallelSafe: true,
    resources: terminalOutputResources,
    decodeInput: decodeTerminalPoll,
    renderModelResult: renderTerminalPoll,
    projectModelResult: projectTerminalResult,
    execute: (context: ToolHandlerContext<TerminalPollInput>) =>
      terminals.poll(context.sessionId, context.input, context.signal),
  }, (context, result) => {
    if (result.state !== 'running' || !context.turn || !options.terminalObservation) return result;
    return delivery(context, result, options.terminalObservation(context.sessionId, context.turnId, context.input.sessionId));
  });

  registerTerminal({
    modelName: 'write_stdin',
    definition: {
      name: "terminal_write",
      description: "Write exact characters to the stdin of one running terminal session, then return newly produced output and its current state.",
      inputSchema: objectSchema({
        session_id: { type: "string", minLength: 1 },
        chars: { type: "string" },
        yield_time_ms: {
          type: "integer",
          minimum: 1,
          maximum: MAX_TERMINAL_YIELD_MS,
        },
      }, ["session_id", "chars", "yield_time_ms"]),
    },
    manifest: manifest("terminal.write", "process_execution", true),
    parallelSafe: true,
    resources: terminalOutputResources,
    executionChannel: localCommandExecutionChannel,
    decodeInput: decodeTerminalWrite,
    renderModelResult: renderTerminalResult,
    projectModelResult: projectTerminalResult,
    authorize: (context: ToolAdmissionContext<TerminalWriteInput>) => {
      desktopControl.assertLocalCommandAllowed(context);
      const terminal = terminals.describe(context.sessionId, context.input.sessionId);
      if (context.input.chars && context.turn?.request.metadata.requireWorkspaceIsolation === true && !terminal.sandbox) {
        return { kind:'deny' as const, code:'sandbox_host_limit', message:'This operation requires an isolated terminal.' };
      }
      return terminal.sandbox ? { kind: 'allow' as const }
        : terminalInputPermission({ ...context.input, environment: 'local',
          outsideParentScope: usesAssistantWorkspaceApproval(context) && context.parentWorkspaceAuthority?.permissionMode !== 'all_free' });
    },
    execute: (context: ToolHandlerContext<TerminalWriteInput>) => {
      desktopControl.assertLocalCommandAllowed(context);
      return terminals.write(context.sessionId, context.input, context.signal);
    },
  });

  registerTerminal({
    definition: {
      name: "terminal_stop",
      description: "Stop one running terminal session and its process tree. This is an explicit destructive process-control action.",
      inputSchema: objectSchema({
        session_id: { type: "string", minLength: 1 },
      }, ["session_id"]),
    },
    manifest: manifest("terminal.stop", "process_control", true),
    decodeInput: decodeTerminalSession,
    renderModelResult: renderTerminalResult,
    projectModelResult: projectTerminalResult,
    authorize: (context: ToolAdmissionContext<TerminalSessionInput>) => {
      const terminal = terminals.describe(context.sessionId, context.input.sessionId);
      if (terminal.state !== 'running') return { kind: 'allow' as const };
      return {
        kind: "ask" as const,
        request: {
          reason: "Stopping a running terminal session requires explicit permission.",
          actions: ["stop"],
          targets: [{
            kind: "process" as const,
            value: terminal.sessionId,
            label: terminal.command,
          }],
          capabilityIds: [`process.stop:${terminal.sessionId}`],
        },
      };
    },
    execute: (context: ToolHandlerContext<TerminalSessionInput>) =>
      terminals.stop(context.sessionId, context.input.sessionId),
  });

  registerTerminal({
    definition: {
      name: "terminal_list",
      description: "List terminal sessions owned by the current Runtime session without consuming their pending output.",
      inputSchema: objectSchema({}, []),
    },
    manifest: manifest("terminal.list", "observation", false),
    projectModelDefinition: (definition, scope) => scope.canRecall ? null : definition,
    parallelSafe: true,
    decodeInput: () => ({}),
    execute: (context: ToolHandlerContext<Record<string, never>>) => ({
      sessions: terminals.list(context.sessionId),
    }),
  });
}

function terminalWorkingDirectory(context: ToolAdmissionContext<TerminalInput>): string {
  const candidate = context.input.cwd || workspaceRoot(context);
  if (!candidate) {
    throw codedError(
      "terminal_cwd_required",
      "The command requires an absolute cwd when the Turn has no workspaceDir.",
    );
  }
  return candidate;
}

function decodeTerminal(input: unknown, shells: readonly TerminalShell[]): TerminalInput {
  const object = objectInput(input);
  const yieldTime = object.yield_time_ms;
  if (!Number.isInteger(yieldTime) || Number(yieldTime) < 1) {
    throw new Error("yield_time_ms is required and must be a positive integer.");
  }
  if (Number(yieldTime) > MAX_TERMINAL_YIELD_MS) {
    throw new Error(`yield_time_ms must not exceed ${MAX_TERMINAL_YIELD_MS}.`);
  }
  const timeoutMs = object.timeout_ms;
  if (timeoutMs !== undefined && (typeof timeoutMs !== 'number' || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TERMINAL_TIMEOUT_MS)) {
    throw Error(`timeout_ms must be an integer from 1 to ${MAX_TERMINAL_TIMEOUT_MS}.`);
  }
  const shell = object.shell === undefined ? defaultCommandShell() : String(object.shell);
  if (!shells.includes(shell as TerminalShell)) {
    throw new Error(
      `shell must be one of: ${shells.join(", ")}.`,
    );
  }
  const paths = object.write_paths;
  if (paths !== undefined && (!Array.isArray(paths) || paths.length > 16)) throw Error('write_paths must be an array of at most 16 files.');
  return {
    command: requiredString(object.command, "command", false),
    exclusiveResources: decodeExclusiveResources(object.exclusive_resources),
    notifyOnExit: booleanValue(object.notify_on_exit, true),
    cwd: typeof object.cwd === "string" ? object.cwd.trim() : "",
    yieldTimeMs: Number(yieldTime),
    timeoutMs,
    shell: shell as TerminalShell,
    ...(paths === undefined ? {} : { writePaths: (paths as unknown[]).map(item => {
      const file = objectInput(item), path = requiredString(file.path, 'write_paths.path');
      if (typeof file.expected_sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(file.expected_sha256) ||
          Object.keys(file).some(key => !['path', 'expected_sha256'].includes(key))) throw Error('Each write_paths entry requires path and expected_sha256 from read_file.');
      return { path, expectedSha256: file.expected_sha256.toLowerCase() };
    }) }),
    additionalPermissions: decodeAdditionalCommandPermissions(object.additional_permissions),
    justification: typeof object.justification === 'string' ? object.justification.trim().slice(0, 2000) : undefined,
  };
}

function decodeTerminalSession(input: unknown): TerminalSessionInput {
  const object = objectInput(input);
  return { sessionId: requiredString(object.session_id, "session_id") };
}

function decodeTerminalPoll(input: unknown): TerminalPollInput {
  const object = objectInput(input);
  const yieldTime = object.yield_time_ms;
  if (!Number.isInteger(yieldTime) || Number(yieldTime) < 1) {
    throw new Error("yield_time_ms is required and must be a positive integer.");
  }
  if (Number(yieldTime) > MAX_TERMINAL_YIELD_MS) {
    throw new Error(`yield_time_ms must not exceed ${MAX_TERMINAL_YIELD_MS}.`);
  }
  return {
    sessionId: requiredString(object.session_id, "session_id"),
    yieldTimeMs: Number(yieldTime),
  };
}

function decodeTerminalWrite(input: unknown): TerminalWriteInput {
  const object = objectInput(input);
  return {
    ...decodeTerminalPoll(object),
    chars: stringValue(object.chars, "chars"),
  };
}

function terminalToolDescription(): string {
  return [
    "Run one command in cwd.",
    "Sandbox PATH, HOME and file visibility can differ from the host. Command-not-found, false Test-Path or a venv 'No Python' error does not prove an uninstalled or broken host toolchain. Inspect environmentDiagnostic and sandbox scope; request narrow additional_permissions for required interpreter/tool directories. A host lookup is metadata only and grants no execution access. Do not switch launchers or install replacements to evade isolation.",
    `Required yield_time_ms <= ${MAX_TERMINAL_YIELD_MS} limits only this call's wait. Use timeout_ms to limit local execution. Set notify_on_exit=false for persistent services. completion_notification=true confirms an exit subscription. With result_delivery=automatic you can reply now and receive the result later. Use wait with completion_task_id only if your reply depends on completion. Use terminal_poll for new output by terminalSessionId. Never restart a running command. Prefer search_file_content for content search.`,
    "Sessions survive turns until terminal_stop, exit or a resource limit. Windows task trees share memory/CPU budgets; detached children end with the session. Reduce workload after resource-limit failures; do not bypass limits or repeat unchanged commands.",
    "Never launch user browsers through the terminal: process cleanup can close them. Use open_external_url to keep a page open, Browser Use for control, or return a link if unavailable.",
    "Use the latest runtime_environment terminal.availableShells to choose the matching interpreter. recommendedShell is a preference; choose explicitly when syntax or a dependency requires it. Discovery describes host executables; the command still needs its own authorization and sandbox access. Runtime never rewrites commands.",
  ].join(" ");
}
