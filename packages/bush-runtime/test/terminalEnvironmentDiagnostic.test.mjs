import test from 'node:test';
import assert from 'node:assert/strict';
import { inspectHostCommand, terminalEnvironmentDiagnostic } from '../dist/terminalEnvironmentDiagnostic.js';
import { TerminalDiagnosticStream } from '../dist/terminalDiagnostics.js';
import { projectTerminalResult, renderTerminalResult } from '../dist/toolResultText.js';

test('terminal projections preserve automatic delivery, exact handles and truncation facts under pressure', () => {
  const handle = 'terminal-' + 'a'.repeat(180);
  const facts = { terminalSessionId: handle, task_id: handle, completion_notification: true,
    completion_task_id: 'tool_task_terminal_123', state: 'running', stopRequested: true, stdoutTruncated: true, stderrTruncated: false };
  const receipt = { ...facts, metadata: 'm'.repeat(10000), stdout: 's'.repeat(4000), stderr: '' };
  for (const budget of [0, 1000]) {
    const projected = projectTerminalResult(receipt, budget);
    assert.deepEqual(JSON.parse(projected.split('\n\n')[0]), facts);
    assert.ok(projected.length <= 1000);
  }
});

const missing = { source: 'powershell', phase: 'command', category: 'ObjectNotFound', permissionDenied: false,
  exceptionType: 'System.Management.Automation.CommandNotFoundException', commandName: 'python' };
const sandbox = { backend: 'windows-appcontainer', network: 'disabled', readableRoots: [], writableRoots: ['D:\\work'] };
test('host command lookup inspects trusted absolute PATH metadata, never command paths or relative search roots', () => {
  const inspected = [];
  const host = { platform: 'win32', arch: 'x64', env: { Path: '.;relative;\\\\server\\share;//server/share;\\device;C:relative;C:\\Tools', SECRET: 'never disclosed' },
    isExecutable: path => { inspected.push(path); return path.toLowerCase() === 'c:\\tools\\python.exe'; } };
  assert.deepEqual(inspectHostCommand('python', host), { command: 'python', status: 'found', path: 'C:\\Tools\\python.EXE' });
  assert.deepEqual(inspected, ['C:\\Tools\\python.EXE']);
  for (const command of ['C:\\private\\secret', '..', '.', '../python', 'python; echo secret', '$env:SECRET', 'x'.repeat(129)]) assert.equal(inspectHostCommand(command, host), undefined);
  assert.equal(inspected.length, 1);
  assert.equal(inspectHostCommand('missing', host).status, 'not_found_in_host_path');
});
test('typed missing-command names survive streaming; arbitrary stderr cannot manufacture a host probe', () => {
  const output = [], found = [];
  const stream = new TerminalDiagnosticStream('nonce', data => output.push(data), value => found.push(value));
  for (const byte of Buffer.from('\x1enonce:' + JSON.stringify(missing) + '\x1f')) stream.write(Buffer.from([byte]));
  stream.flush(); assert.deepEqual(found, [missing]); assert.equal(Buffer.concat(output).length, 0);
  stream.write(Buffer.from('No Python at C:\\private\\python.exe\n')); stream.flush();
  assert.equal(found.length, 1);
});
test('installed but unresolved, denied and unverified native-interpreter failures remain distinct', () => {
  const result = { state: 'exited', exitCode: 1, shellDiagnostic: missing, sandbox, stdout: '', stderr: '' };
  const installed = terminalEnvironmentDiagnostic(result, { command: 'python', status: 'found', path: 'C:\\Tools\\python.exe' });
  assert.equal(installed.installation, 'executable_found_on_host'); assert.equal(installed.availability, 'not_resolved_by_shell');
  assert.equal(installed.access_granted, false);
  const absent = terminalEnvironmentDiagnostic(result, { command: 'python', status: 'not_found_in_host_path' });
  assert.equal(absent.installation, 'unknown', 'a PATH miss is not proof of missing installation');
  const venv = { state: 'exited', exitCode: 103, sandbox, stdout: '', stderr: 'No Python at C:\\Tools\\python.exe' };
  const diagnostic = terminalEnvironmentDiagnostic(venv);
  assert.equal(diagnostic.host_command.status, 'not_checked'); assert.equal(diagnostic.installation, 'unknown');
  assert.equal(diagnostic.availability, 'unverified');
  const denied = terminalEnvironmentDiagnostic({ ...result, exitCode: 0, shellDiagnostic: { ...missing, exceptionType: 'System.UnauthorizedAccessException', permissionDenied: true } });
  assert.equal(denied.availability, 'access_denied');
  const wrappedDenial = { ...result, commandStarted: true, shellDiagnostic: { ...missing, permissionDenied: true } };
  const projectedDenial = terminalEnvironmentDiagnostic(wrappedDenial);
  assert.equal(projectedDenial.availability, 'access_denied', 'the interpreter error category cannot override a typed permission denial');
  assert.equal(projectedDenial.phase, 'command');
  assert.equal(projectedDenial.command_started, true);
  assert.equal(projectedDenial.host_command.status, 'not_checked');
  assert.match(projectTerminalResult({ ...wrappedDenial, stdout: 'large\n'.repeat(10000) }, 0), /"availability":"access_denied"/);
  assert.equal(terminalEnvironmentDiagnostic({ state: 'exited', exitCode: 0, sandbox }), undefined);
  for (const value of [venv, { ...result, environmentDiagnostic: installed }]) {
    assert.match(renderTerminalResult(value), /environmentDiagnostic/);
    for (const budget of [0, 1000, 5000]) {
      const text = projectTerminalResult({ ...value, stdout: 'large\n'.repeat(10000) }, budget);
      assert.match(text, /environmentDiagnostic/); assert.match(text, /access_granted.*false/);
      assert.match(text, /execution_boundary.*sandbox/);
      assert.doesNotMatch(text, /next_step|nextStep|recovery_hint/);
    }
  }
});

test('a verified PowerShell launch rejection is distinct from discovery and command failures', () => {
  const executable = 'C:\\Program Files\\WindowsApps\\Microsoft.PowerShell_7.6.9.0_x64__fixture\\pwsh.exe';
  const result = { state: 'failed', commandStarted: false, nativeErrorCode: 87, exitCode: null,
    shellExecutable: executable, sandbox, stdout: '', stderr: '' };
  const diagnostic = terminalEnvironmentDiagnostic(result);
  assert.equal(diagnostic.availability, 'shell_launch_failed');
  assert.equal(diagnostic.installation, 'executable_found_on_host');
  assert.deepEqual(diagnostic.host_command, { command: 'pwsh', status: 'found', path: executable });
  assert.equal(diagnostic.command_started, false);
  assert.equal(diagnostic.access_granted, false);
  assert.equal(diagnostic.native_error_code, 87);
  assert.equal(diagnostic.execution_boundary, 'sandbox');
  assert.equal(diagnostic.next_step, undefined);
  assert.equal(terminalEnvironmentDiagnostic({ ...result, nativeErrorCode: 5 }).native_error_code, 5);
  assert.equal(terminalEnvironmentDiagnostic({ ...result, sandbox: null }).execution_boundary, 'host');
  assert.notEqual(terminalEnvironmentDiagnostic({ ...result, commandStarted: true }).availability, 'shell_launch_failed');
  const text = projectTerminalResult({ ...result, environmentDiagnostic: diagnostic, stdout: 'large\n'.repeat(10000) }, 0);
  assert.match(text, /shell_launch_failed/); assert.match(text, /executable_found_on_host/);
});

test('a compact terminal failure retains native memory measurements and limits', () => {
  const receipt = { state: 'failed', commandStarted: true, exitCode: 1, errorCode: 'resource_memory_limit',
    taskMemoryBytes: 192 * 1024 ** 2, totalMemoryBytes: 512 * 1024 ** 2, peakMemoryBytes: 180 * 1024 ** 2, sandbox,
    stdout: 'rendering\n'.repeat(10_000), stderr: '' };
  const projected = JSON.parse(projectTerminalResult(receipt, 0));
  assert.equal(projected.errorCode, receipt.errorCode);
  for (const key of ['taskMemoryBytes', 'totalMemoryBytes', 'peakMemoryBytes']) assert.equal(projected[key], receipt[key]);
  assert.equal(projected.runtime_notice, undefined);
});
