import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { promisify } from 'node:util';
import { isPowerShellExecutable } from '@cardbush/platform';

const execFileAsync = promisify(execFile);
export interface WindowsSandboxScopeReference { policyPath: string; processId: number }
interface Entry {
  key: string; roots: string[]; users: number; dead: boolean; closing: boolean; reusable: boolean;
  timer?: NodeJS.Timeout; lastUsed: number;
  ready: Promise<{ reference: WindowsSandboxScopeReference; child: ChildProcessWithoutNullStreams; done: Promise<void> }>;
}

/** Host-only ACL leases. Reuse a capability, never a command's AppContainer identity.
 * Exact canonical read/write scopes are keyed separately; a command receives only
 * its admitted capability. Private directories and network stay command-local.
 */
export class WindowsSandboxScopePool {
  readonly #entries = new Map<string, Entry>();
  readonly #live = new Set<Entry>();
  readonly #retiring = new Set<Promise<void>>();
  readonly #cleanups = new Set<Promise<void>>();
  readonly #errors: unknown[] = [];
  #closed = false;
  constructor(readonly idleMs = 60_000, readonly maxIdleScopes = 8) {}

  async acquire(host: string, readableRoots: string[], writableRoots: string[], expected: Readonly<Record<string, string>> = {}) {
    if (this.#closed) throw Error('Sandbox scope pool is closed.');
    const read = [...readableRoots].sort(), write = [...writableRoots].sort();
    const identities = Object.fromEntries([...new Set([...read, ...write])].sort().filter(path => expected[path]).map(path => [path, expected[path]]));
    const key = JSON.stringify([host, read, write, identities]);
    let entry = this.#entries.get(key);
    if (!entry || entry.dead || entry.closing || !entry.reusable) {
      entry = { key, roots: [...read, ...write], users: 0, dead: false, closing: false, reusable: true, lastUsed: Date.now(), ready: undefined! };
      this.#entries.set(key, entry);
      this.#live.add(entry);
      entry.ready = this.#start(host, read, write, entry, identities);
    }
    const current = entry;
    current.users++;
    clearTimeout(current.timer);
    let released = false;
    const release = () => {
      if (released) return;
      released = true; current.users--; current.lastUsed = Date.now();
      if (!current.users && !current.closing && !current.dead) {
        if (!current.reusable) { this.#retire(current); return; }
        current.timer = setTimeout(() => this.#retire(current), this.idleMs);
        current.timer.unref();
        const idle = [...this.#entries.values()].filter(e => !e.users).sort((a, b) => a.lastUsed - b.lastUsed);
        for (const old of idle.slice(0, Math.max(0, idle.length - this.maxIdleScopes))) this.#retire(old);
      }
    };
    try {
      const { reference } = await current.ready;
      if (current.dead || current.closing) throw Error('Sandbox directory authorization stopped before command admission.');
      return { reference, release, invalidate: () => { current.reusable = false; } };
    } catch (error) { release(); this.#retire(current); throw error; }
  }

  async releaseWithin(root: string): Promise<void> {
    for (const entry of this.#live) {
      if (entry.roots.some(path => within(root, path) || within(path, root))) {
        if (entry.users) throw Error('Cannot release sandbox authorization while a command is active.');
        this.#retire(entry);
      }
    }
    await this.#drain();
  }

  async close(): Promise<void> {
    this.#closed = true;
    for (const entry of this.#live) {
      if (entry.users) throw Error('Stop sandbox commands before closing their authorization pool.');
      this.#retire(entry);
    }
    await this.#drain();
  }

  async #drain() {
    await Promise.all([...this.#retiring]);
    await Promise.allSettled([...this.#cleanups]);
    if (this.#errors.length) throw new AggregateError(this.#errors.splice(0), 'Sandbox authorization cleanup failed.');
  }

  #retire(entry: Entry) {
    if (entry.closing) return;
    entry.closing = true; clearTimeout(entry.timer);
    if (this.#entries.get(entry.key) === entry) this.#entries.delete(entry.key);
    const pending = entry.ready.then(async ({ child, done }) => {
      child.ref();
      for (const stream of [child.stdin, child.stdout, child.stderr]) (stream as unknown as { ref?: () => void }).ref?.();
      if (!entry.dead) child.stdin.end('close\n');
      await done;
    }).catch(error => { this.#errors.push(error); }).finally(() => this.#retiring.delete(pending));
    this.#retiring.add(pending);
  }

  async #start(host: string, readableRoots: string[], writableRoots: string[], entry: Entry, expectedIdentities: Record<string, string>) {
    const temporary = await realpath(tmpdir());
    const directory = await realpath(await mkdtemp(join(temporary, 'cardbush-scope-')));
    const policyPath = join(directory, 'policy.json');
    let launched = false;
    try {
      if ([...readableRoots, ...writableRoots].some(root => within(root, directory))) throw Error('Sandbox authorization state is inside a granted directory.');
      await writeFile(policyPath, JSON.stringify({ version: 1, ownerPid: process.pid,
        capability: `CardBush.Scope.${randomUUID().replaceAll('-', '')}`, readableRoots, writableRoots, expectedIdentities }), { flag: 'wx', mode: 0o600 });
      // Native setup happens asynchronously. The command supervisor waits for its
      // ready receipt while terminal_exec can already return a tracked handle.
      // libuv puts ordinary Windows children in its kill-on-parent-exit job.
      // The trusted revoker must outlive that job long enough to undo ACLs;
      // its pinned owner handle/EOF, rather than user commands, owns this lifetime.
      const child = spawn(host, ['--sandbox-scope', policyPath], { detached: true, windowsHide: true, stdio: 'pipe' });
      launched = true;
      let diagnostics = '';
      child.stderr.on('data', chunk => { diagnostics = (diagnostics + chunk.toString()).slice(-4096); });
      child.stdout.resume();
      child.stdin.on('error', () => { /* Exit/receipt determines cleanup, not a racing pipe close. */ });
      const exited = new Promise<void>(resolve => { child.once('exit', () => resolve()); child.once('error', () => resolve()); });
      const done = exited.then(async () => {
        this.#cleanups.add(done);
        this.#live.delete(entry);
        entry.dead = true;
        if (this.#entries.get(entry.key) === entry) this.#entries.delete(entry.key);
        clearTimeout(entry.timer);
        let cleaned = false;
        try { cleaned = JSON.parse(await readFile(policyPath + '.finished', 'utf8')).cleaned === true; } catch { /* Repair interrupted native cleanup. */ }
        if (!cleaned) {
          try { await execFileAsync(host, ['--sandbox-scope-cleanup', policyPath], { windowsHide: true, timeout: 120_000, maxBuffer: 4096 }); }
          catch { throw Error(`Sandbox authorization cleanup failed. Recovery journal: ${policyPath}. ${diagnostics}`); }
        }
        if (dirname(directory).toLowerCase() !== temporary.toLowerCase() || !basename(directory).startsWith('cardbush-scope-')) throw Error('Unexpected sandbox authorization directory.');
        await rm(directory, { recursive: true, force: true });
      }).finally(() => this.#cleanups.delete(done));
      // An idle cache must not keep Runtime alive; the native owner handle and
      // stdin EOF still revoke ACLs if Runtime exits without a graceful close.
      child.unref();
      for (const stream of [child.stdin, child.stdout, child.stderr]) (stream as unknown as { unref?: () => void }).unref?.();
      void done.catch(error => { if (!entry.closing) this.#errors.push(error); });
      if (!child.pid) { await done; throw Error('Sandbox authorization supervisor could not start.'); }
      return { reference: { policyPath, processId: child.pid }, child, done };
    } catch (error) {
      entry.dead = true;
      this.#live.delete(entry);
      if (this.#entries.get(entry.key) === entry) this.#entries.delete(entry.key);
      if (!launched && dirname(directory).toLowerCase() === temporary.toLowerCase() && basename(directory).startsWith('cardbush-scope-')) {
        await rm(directory, { recursive: true, force: true });
      }
      // A native cleanup failure deliberately retains its journal.
      throw error;
    }
  }
}

function within(root: string, path: string): boolean {
  const value = relative(root, path);
  return !value || (value !== '..' && !value.startsWith('..\\') && !isAbsolute(value));
}

// Windows PowerShell 5.1's Remove-Item normalizes relative names by inspecting
// parents of the current drive. Those parents stay outside the sandbox grant.
// Pass absolute provider paths to the same cmdlet and keep its normal binding.
const windowsPowerShellRemoveItem = String.raw`
      $cardbushRemove = Get-Command 'Microsoft.PowerShell.Management\Remove-Item' -CommandType Cmdlet
      $cardbushRemoveMetadata = [System.Management.Automation.CommandMetadata]::new($cardbushRemove)
      $cardbushProxy = [System.Management.Automation.ProxyCommand]
      $cardbushRemoveBody = @'
dynamicparam {
    $cmd = $ExecutionContext.InvokeCommand.GetCommand('Microsoft.PowerShell.Management\Remove-Item', [System.Management.Automation.CommandTypes]::Cmdlet, $PSBoundParameters)
    $parameters = [Management.Automation.RuntimeDefinedParameterDictionary]::new()
    foreach ($param in $cmd.Parameters.Values) {
        if ($param.IsDynamic -and !$MyInvocation.MyCommand.Parameters.ContainsKey($param.Name)) {
            $parameters.Add($param.Name, [Management.Automation.RuntimeDefinedParameter]::new($param.Name, $param.ParameterType, $param.Attributes))
        }
    }
    return $parameters
}
process {
    $location = $ExecutionContext.SessionState.Path.CurrentLocation
    if ($location.Provider.Name -eq 'FileSystem') {
        foreach ($key in @('Path', 'LiteralPath')) {
            if (!$PSBoundParameters.ContainsKey($key)) { continue }
            $PSBoundParameters[$key] = @(
                foreach ($value in $PSBoundParameters[$key]) {
                    if (!$value -or $value.Contains(':') -or [IO.Path]::IsPathRooted($value)) { $value; continue }
                    if ($key -eq 'Path') {
                        [IO.Path]::Combine([Management.Automation.WildcardPattern]::Escape($location.ProviderPath), $value)
                    } else {
                        $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($value)
                    }
                }
            )
        }
    }
    Microsoft.PowerShell.Management\Remove-Item @PSBoundParameters
}
'@
      $cardbushRemoveScript = @(
        $cardbushProxy::GetCmdletBindingAttribute($cardbushRemoveMetadata)
        ('param(' + $cardbushProxy::GetParamBlock($cardbushRemoveMetadata) + ')')
        $cardbushRemoveBody
      ) -join [Environment]::NewLine
      Set-Item -LiteralPath 'Function:\global:Remove-Item' -Value ([ScriptBlock]::Create($cardbushRemoveScript)) -ErrorAction Stop`;

/** PowerShell may omit a volume drive when its root is not authorized. Use
 * the public session-state API before cmdlet/module discovery: Get-Location
 * itself can require an uninitialized module on PowerShell Core. No parent
 * permissions or host execution are needed. Bootstrap errors stop user code.
 */
export function sandboxPowerShellArgs(executable: string, args: string[]): string[] {
  if (!isPowerShellExecutable(basename(executable))) return args;
  const command = args.findIndex(arg => /^-command$/i.test(arg));
  if (command < 0 || command !== args.length - 2) return args;
  const bootstrap = [
    '$cardbushProgressPreference = $ProgressPreference',
    'try {',
    "  $ProgressPreference = 'SilentlyContinue'",
    '  $cardbushWorkingDirectory = [Environment]::CurrentDirectory',
    '  $cardbushPaths = $ExecutionContext.SessionState.Path',
    '  if ($cardbushPaths.CurrentLocation.ProviderPath.TrimEnd([char]92) -ine $cardbushWorkingDirectory.TrimEnd([char]92)) {',
    "    $cardbushProvider = $ExecutionContext.SessionState.Provider.GetOne('FileSystem')",
    '    $cardbushDriveRoot = [System.Management.Automation.WildcardPattern]::Escape($cardbushWorkingDirectory)',
    "    $cardbushDrive = [System.Management.Automation.PSDriveInfo]::new('CardBushWorkspace', $cardbushProvider, ('Microsoft.PowerShell.Core\\FileSystem::' + $cardbushDriveRoot), 'Sandbox working directory', $null)",
    "    $null = $ExecutionContext.SessionState.Drive.New($cardbushDrive, 'Global')",
    "    $null = $cardbushPaths.SetLocation('CardBushWorkspace:\\')",
    '  }',
    '  if ($cardbushPaths.CurrentLocation.ProviderPath.TrimEnd([char]92) -ine $cardbushWorkingDirectory.TrimEnd([char]92)) { throw "Sandbox working directory mismatch" }',
    // Look only at imported modules. Exact command discovery can auto-load
    // modules while the sandbox has no host drive or user module directory.
    // Import-Module loads only the installed shell's foundational modules.
    // Assembly loading still runs inside the same AppContainer and file ACLs.
    "    foreach ($cardbushModule in @('Management', 'Utility')) {",
    "      $cardbushModuleName = 'Microsoft.PowerShell.' + $cardbushModule",
    '      if ($null -eq (Get-Module -Name $cardbushModuleName)) {',
    "        if ($PSVersionTable.PSEdition -eq 'Core') {",
    "          Import-Module -Assembly ([Reflection.Assembly]::LoadFrom([IO.Path]::Combine($PSHOME, ('Microsoft.PowerShell.Commands.' + $cardbushModule + '.dll')))) -ErrorAction Stop",
    '        } else {',
    "          Import-Module -Name ([IO.Path]::Combine($PSHOME, 'Modules', $cardbushModuleName, ($cardbushModuleName + '.psd1'))) -ErrorAction Stop",
    '        }',
    '      }',
    '    }',
    "    if ($PSVersionTable.PSEdition -eq 'Desktop') {",
    windowsPowerShellRemoveItem,
    '    }',
    '} catch { [Console]::Error.WriteLine("Sandbox working directory initialization failed: " + $_.Exception.Message); exit 1 }',
    'finally { $ProgressPreference = $cardbushProgressPreference }',
  ].join('\n');
  return [...args.slice(0, -1), bootstrap + '\n' + args.at(-1)];
}
