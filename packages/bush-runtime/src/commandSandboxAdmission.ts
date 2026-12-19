import { commandInvocation, type CommandShell } from '@cardbush/platform';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { stat } from 'node:fs/promises';
import type { RuntimePermissionTarget } from '@cardbush/bush-protocol';
import type { ToolAdmissionContext, ToolAdmissionDecision } from './toolRegistry.js';
import { commandSandboxPolicy, commandSandboxPolicyForRequest, type CommandSandboxConfiguration } from './commandSandboxPolicy.js';
import { canonicalSandboxRoots, canonicalSandboxFiles, sandboxError, windowsInterpreterRoots, type ExecutionSandboxPolicy } from './executionSandbox.js';
import { commandPermission } from './commandPermission.js';
import { withToolFailureFacts } from './toolFailureFacts.js';
import { allowedRoots, isParentApprovedChild, isWithin, normalizeIdentity, permissionBoundaryMode, resolveToolPath, usesAssistantWorkspaceApproval, workspaceRoot } from './workspaceAccessPolicy.js';

export interface AdditionalCommandPermissions {
  readRoots: string[];
  writeRoots: string[];
  readFiles?: string[];
  writeFiles?: string[];
  network: boolean;
}
interface CommandInput {
  command: string; shell: CommandShell;
  additionalPermissions?: AdditionalCommandPermissions;
  justification?: string;
}

export function decodeAdditionalCommandPermissions(value: unknown): AdditionalCommandPermissions | undefined {
  if (value == null) return;
  if (typeof value !== 'object' || Array.isArray(value)) throw Error('additional_permissions must be an object.');
  const input = value as Record<string, unknown>;
  if (Object.keys(input).some(key => !['read_roots', 'write_roots', 'read_files', 'write_files', 'network'].includes(key))) throw Error('Unknown additional_permissions field.');
  const paths = (key: string) => {
    const items = input[key];
    if (items == null) return [];
    if (!Array.isArray(items) || items.length > 32 || items.some(item => typeof item !== 'string' || !item.trim())) throw Error(`${key} must contain at most 32 paths.`);
    return [...new Set(items as string[])];
  };
  if (input.network != null && typeof input.network !== 'boolean') throw Error('additional_permissions.network must be a boolean.');
  return { readRoots: paths('read_roots'), writeRoots: paths('write_roots'), network: input.network === true,
    ...(input.read_files ? { readFiles: paths('read_files') } : {}), ...(input.write_files ? { writeFiles: paths('write_files') } : {}) };
}

/** Requested extensions never become execution policy without an exact grant. */
export async function commandSandboxPlan(configuration: CommandSandboxConfiguration,
  context: ToolAdmissionContext<CommandInput>, cwd: string, writeScope?: { root: string; files: readonly string[] },
): Promise<{ admission: ToolAdmissionDecision; policy?: ExecutionSandboxPolicy; requiredGrant?: string }> {
  // A selected asset identifies a version, not a filesystem grant. Even full
  // access cannot run an unrestricted interpreter for this scoped operation.
  const isolated = context.turn?.request.metadata.requireWorkspaceIsolation === true;
  const base = commandSandboxPolicy(writeScope || isolated ? { ...configuration, mode: 'required' } : configuration, context);
  const assistantApproval = usesAssistantWorkspaceApproval(context);
  // The selected host interpreter must be readable, including user-installed
  // PowerShell. No model-supplied executable or PATH entry is trusted here.
  let executable: string;
  try { executable = commandInvocation(context.input.shell, context.input.command).executable; }
  catch (error) {
    // This also runs when revalidating an approved invocation, before start().
    throw withToolFailureFacts(error instanceof Error ? error : new Error(String(error)), {
      dispatch: 'not_started', effects: 'none', result: 'known', recovery: 'correct_input',
    });
  }
  const approval = () => {
    const mode = permissionBoundaryMode(context);
    return commandPermission({ ...context.input, cwd, scope: { mode, roots: allowedRoots(context, mode) },
      isolated, outsideParentScope: assistantApproval && context.parentWorkspaceAuthority?.permissionMode !== 'all_free' });
  };
  if (!base) return { admission: approval() };
  const interpreterRoots = configuration.mode === 'auto' || writeScope || isolated && configuration.mode === 'off' ? windowsInterpreterRoots(executable) : [];
  const [baseWritableRoots, readableRoots, configuredWriteRoots, cwdRoots] = await Promise.all([
    canonicalSandboxRoots(base.writableRoots), canonicalSandboxRoots([...(base.readableRoots ?? []), ...interpreterRoots]),
    canonicalSandboxRoots(configuration.writableRoots), canonicalSandboxRoots([cwd]),
  ]);
  const privateArea = await resolveToolPath(context, tmpdir());
  const workspace = workspaceRoot(context);
  const [workspacePath] = workspace ? await canonicalSandboxRoots([workspace]) : [];
  const commandDirectory = cwdRoots[0]!;
  cwd = commandDirectory;
  // A broad implicit workspace (notably a Windows home directory) can contain
  // the supervisor's TEMP directory. A narrower cwd must actually narrow this
  // grant. Explicit host roots and requested extensions are never dropped.
  const writableRoots = writeScope ? [] : baseWritableRoots.map(root => {
    if (workspacePath && normalizeIdentity(root) === normalizeIdentity(workspacePath) &&
        !configuredWriteRoots.some(configured => normalizeIdentity(configured) === normalizeIdentity(root)) && isWithin(root, privateArea) &&
        isWithin(root, commandDirectory) && !isWithin(commandDirectory, privateArea)) {
      return commandDirectory;
    }
    return root;
  });
  const requested = context.input.additionalPermissions;
  if (writeScope && (requested?.writeRoots.length || requested?.writeFiles?.length)) return { admission: { kind: 'deny',
    code: 'terminal_workspace_write_scope_required',
    message: 'Use write_paths for exact writes in this workspace. Use an independent worktree for commands that create files or need writable directories.' } };
  const [read, write] = await Promise.all([
    canonicalSandboxRoots(requested?.readRoots ?? []), canonicalSandboxRoots(requested?.writeRoots ?? []),
  ]);
  if (writeScope) readableRoots.push(writeScope.root);
  const covered = (path: string, roots: readonly string[]) => roots.some(root => isWithin(root, path));
  const extraWrite = write.filter(path => !covered(path, writableRoots));
  if (!writeScope && !covered(cwd, [...writableRoots, ...readableRoots, ...read, ...write])) extraWrite.push(cwd);
  const extraRead = read.filter(path => !covered(path, [...writableRoots, ...readableRoots, ...extraWrite]));
  const [readFiles, writeFiles] = await Promise.all([canonicalSandboxFiles(requested?.readFiles ?? []), canonicalSandboxFiles(requested?.writeFiles ?? [])]);
  for (const root of [...writableRoots,...readableRoots,...read,...write,cwd]) context.checkWorkspacePath?.(root,true);
  for (const file of [...readFiles,...writeFiles,...(writeScope?.files ?? [])]) context.checkWorkspacePath?.(file,false);
  // AppContainer directory grants rely on Windows ACL inheritance. A file can
  // block that inheritance even when its path is inside an admitted directory.
  // Preserve explicit file grants and bind them to this invocation and inode.
  const inheritsDirectoryGrant = process.platform !== 'win32';
  const extraWriteFiles = writeFiles.filter(path => !inheritsDirectoryGrant || !covered(path, [...writableRoots, ...extraWrite]));
  const extraReadFiles = readFiles.filter(path => !extraWriteFiles.includes(path) &&
    (!inheritsDirectoryGrant || !covered(path, [...writableRoots, ...readableRoots, ...extraRead, ...extraWrite])));
  const network = requested?.network === true && base.network !== 'enabled';
  const expanded = extraRead.length > 0 || extraWrite.length > 0 || extraReadFiles.length > 0 || extraWriteFiles.length > 0 || network;
  if (expanded && (configuration.mode === 'required' || isolated)) return { admission: { kind: 'deny', code: 'sandbox_host_limit',
    message: 'The requested file, directory or network access exceeds the host-enforced sandbox. A user approval cannot override this deployment policy.' } };
  const writableFiles = [...new Set([...extraWriteFiles, ...(writeScope?.files ?? [])])].sort();
  const expectedIdentities = Object.fromEntries(await Promise.all([...new Set([...writableRoots, ...readableRoots, ...extraRead, ...extraWrite, ...extraReadFiles, ...writableFiles])].sort().map(async path => {
    const info = await stat(path, { bigint: true }); return [path, `${info.dev}:${info.ino}`];
  })));
  const policy: ExecutionSandboxPolicy = { ...base, network: network ? 'enabled' : base.network,
    readableRoots: [...new Set([...readableRoots, ...extraRead])].sort(), writableRoots: [...new Set([...writableRoots, ...extraWrite])].sort(),
    ...(extraReadFiles.length ? { readableFiles: extraReadFiles.sort() } : {}), ...(writableFiles.length ? { writableFiles } : {}),
    ...(Object.keys(expectedIdentities).length ? { expectedIdentities } : {}),
    requireCanonicalRoots: true };
  if (policy.writableRoots.length + policy.readableRoots!.length > 64) throw sandboxError('sandbox_policy_invalid', 'Too many sandbox roots.');
  if ([...policy.writableRoots, ...policy.readableRoots!].some(root => isWithin(root, privateArea))) {
    throw sandboxError('sandbox_policy_invalid', 'The selected workspace or access roots contain the sandbox supervisor directory. Use a dedicated workspace subdirectory as cwd (not the home or TEMP directory); the implicit workspace grant will be narrowed to that directory. Broad host-configured or additional roots must also be narrowed. No command was started.');
  }
  // Tightening execution must not skip an existing command approval.
  if (!expanded) return { admission: isolated && configuration.mode === 'off' ? approval() : { kind: 'allow' }, policy };
  const invocation = JSON.stringify([context.input.shell, cwd, context.input.command, policy]);
  const requiredGrant = `command.sandbox:${createHash('sha256').update(invocation).digest('hex')}`;
  const targets: RuntimePermissionTarget[] = [
    { kind: 'process', value: invocation, label: `${context.input.shell}: ${context.input.command}` },
    { kind: 'filesystem_path', value: cwd, label: `cwd: ${cwd}` },
    ...extraRead.map(value => ({ kind: 'filesystem_path' as const, value, label: `Read: ${value}` })),
    ...extraWrite.map(value => ({ kind: 'filesystem_path' as const, value, label: `Write: ${value}` })),
    ...extraReadFiles.map(value => ({ kind: 'filesystem_path' as const, value, label: `Read file: ${value}` })),
    ...extraWriteFiles.map(value => ({ kind: 'filesystem_path' as const, value, label: `Write file: ${value}` })),
    ...(network ? [{ kind: 'opaque' as const, value: 'sandbox:network:enabled', label: 'Network access (all destinations)' }] : []),
  ];
  const outsideParentScope = assistantApproval && !(await parentCoversCommandExpansion(configuration, context.parentWorkspaceAuthority, {
    read: [...extraRead, ...extraReadFiles], write: [...extraWrite, ...extraWriteFiles], network,
  }));
  return { policy, requiredGrant, admission: { kind: 'ask', request: {
    reason: `Additional sandbox access for this command and its child processes only. Isolation remains enabled.${context.input.justification ? ` Reason: ${context.input.justification}` : ''}`,
    actions: ['execute', ...[...extraRead, ...extraReadFiles].map(() => 'read'), ...[...extraWrite, ...extraWriteFiles].map(() => 'write'), ...(network ? ['network'] : [])],
    targets, capabilityIds: [requiredGrant], scope: { mode: 'ask_for_approval', roots: writableRoots },
    ...(assistantApproval ? { outsideParentScope }
      : (extraWrite.length || extraWriteFiles.length) && isParentApprovedChild(context) ? { requiresHuman: true } : {}),
  } } };
}

async function parentCoversCommandExpansion(configuration: CommandSandboxConfiguration,
  parent: ToolAdmissionContext['parentWorkspaceAuthority'], expansion: { read: string[]; write: string[]; network: boolean }) {
  if (!parent) return false;
  const policy = commandSandboxPolicyForRequest(configuration, parent);
  if (!policy) return parent.permissionMode === 'all_free';
  if (expansion.network && policy.network !== 'enabled') return false;
  const [readable, writable] = await Promise.all([
    canonicalSandboxRoots(policy.readableRoots ?? []), canonicalSandboxRoots(policy.writableRoots),
  ]).catch(() => [[], []] as [string[], string[]]);
  return expansion.write.every(path => writable.some(root => isWithin(root, path))) &&
    expansion.read.every(path => [...readable, ...writable].some(root => isWithin(root, path)));
}

export function authorizedCommandSandbox(plan: Awaited<ReturnType<typeof commandSandboxPlan>>, capabilityIds: readonly string[] = []): ExecutionSandboxPolicy | undefined {
  if (plan.admission.kind === 'deny') throw sandboxError(plan.admission.code, plan.admission.message);
  if (plan.requiredGrant && !capabilityIds.includes(plan.requiredGrant)) {
    throw sandboxError('sandbox_approval_changed', 'The command or its resolved access scope changed after approval. No command was started; request approval for the current scope.');
  }
  return plan.policy;
}
