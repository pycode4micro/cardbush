import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readlinkSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import test from 'node:test';
import JSZip from 'jszip';
import { activePluginRuntime } from '@cardbush/platform';
import { PERSONAL_ASSISTANT_SESSION as sessionId, assistantProfileSchema } from '@cardbush/bush-protocol';
import { InMemoryRuntimeHost, SessionStore, SubagentTaskStore, ToolRegistry } from '../dist/index.js';
import { TerminalSessionManager } from '../dist/terminalSessionManager.js';

const windows = process.platform === 'win32';
const call = (name, args) => ({ name, args });
const dispatch = name => call('subagent', { name, prompt: `Run the ${name} assignment for the fixture project.` });
const quote = text => windows ? "'" + text.replaceAll("'", "''") + "'" : "'" + text.replaceAll("'", "'\\''") + "'";

function* response(request, calls, text) {
  const base = { protocol: 'bush.model_event.v1', requestId: request.requestId, createdAt: new Date().toISOString() };
  let sequence = 0;
  yield { ...base, sequence: sequence++, kind: 'response_started' };
  for (const [index, { name, args }] of calls.entries()) yield { ...base, sequence: sequence++, kind: 'tool_call_delta', index,
    toolCallId: randomUUID(), nameDelta: name, argumentsDelta: JSON.stringify(args) };
  if (!calls.length) yield { ...base, sequence: sequence++, kind: 'text_delta', delta: text };
  yield { ...base, sequence, kind: 'response_completed', finishReason: calls.length ? 'tool_calls' : 'stop' };
}

const managedPython = windows ? activePluginRuntime('python') : undefined;
const storeAlias = windows && process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Microsoft', 'WindowsApps', 'pwsh.exe') : undefined;
let storeShell;
try { if (storeAlias) storeShell = readlinkSync(storeAlias); } catch { /* Store PowerShell is an optional test fixture. */ }

test('Assistant children use Store PowerShell and direct pip to render frames inside the sandbox', {
  skip: !managedPython || !/\\Microsoft\.PowerShell_[^\\]+\\pwsh\.exe$/i.test(storeShell ?? ''), timeout: 120_000,
}, async t => {
  const prior = process.env.CARDBUSH_TERMINAL_SHELL;
  process.env.CARDBUSH_TERMINAL_SHELL = storeAlias;
  t.after(() => {
    if (prior === undefined) delete process.env.CARDBUSH_TERMINAL_SHELL;
    else process.env.CARDBUSH_TERMINAL_SHELL = prior;
  });
  const temporary = await realpath(tmpdir());
  const root = await realpath(await mkdtemp(join(temporary, 'assistant-render-sandbox-')));
  let host;
  t.after(async () => {
    if (host) await host.sendCommand({ kind: 'runtime.shutdown', payload: {} });
    assert.equal(dirname(root).toLowerCase(), temporary.toLowerCase());
    assert.match(basename(root), /^assistant-render-sandbox-/);
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const workspace = join(root, 'render [1]'), external = join(root, 'outside.txt'), bin = join(workspace, 'bin');
  const registry = new ToolRegistry(), sessions = new SessionStore(), tasks = new SubagentTaskStore();
  sessions.ensureSession(sessionId);
  const python = await realpath(managedPython.executable);
  const interpreterRoot = dirname(python);
  await mkdir(bin, { recursive: true });
  await writeFile(external, 'outside project');
  const wheel = join(workspace, 'renderfixture-0.0.1-py3-none-any.whl');
  const zip = new JSZip();
  zip.file('renderfixture/__init__.py', 'FRAME = b"P3\\n1 1\\n255\\n0 0 0\\n"\n');
  zip.file('renderfixture-0.0.1.dist-info/METADATA', 'Metadata-Version: 2.1\nName: renderfixture\nVersion: 0.0.1\n');
  zip.file('renderfixture-0.0.1.dist-info/WHEEL', 'Wheel-Version: 1.0\nRoot-Is-Purelib: true\nTag: py3-none-any\n');
  zip.file('renderfixture-0.0.1.dist-info/RECORD', '');
  await writeFile(wheel, await zip.generateAsync({ type: 'nodebuffer' }));
  // Use pip's Windows launcher generator to exercise the executable entry point too.
  await promisify(execFile)(python, ['-I', '-c', 'import sys; from pip._vendor.distlib.scripts import ScriptMaker; s=ScriptMaker(None,sys.argv[1]); s.variants={""}; s.make("pip = pip._internal.cli.main:main")', bin]);
  const file = name => join(workspace, `${name}.ppm`);
  const setup = name => {
    const moduleMode = name === 'module';
    const pip = moduleMode ? `& ${quote(python)} -m pip` : 'pip.exe';
    const target = join(workspace, `deps-${name}`);
    const importRoot = moduleMode ? join(target, 'Lib', 'site-packages') : target;
    const render = "import sys; from pathlib import Path; sys.path.insert(0,sys.argv[1]); import renderfixture; Path(sys.argv[2]).write_bytes(renderfixture.FRAME)";
    return [
      "$ErrorActionPreference = 'Stop'",
      `$env:PATH = ${quote(bin)} + ';' + $env:PATH`,
      `try { [IO.File]::ReadAllText(${quote(external)}) | Out-Null; throw 'Unexpected outside read' } catch [UnauthorizedAccessException] {}`,
      "try { [IO.File]::WriteAllText([IO.Path]::Combine($PSHOME,'unexpected.txt'),'bad'); throw 'Unexpected shell cache write' } catch [UnauthorizedAccessException] {}",
      "try { [IO.File]::WriteAllText([IO.Path]::Combine($env:PYTHONPATH,'sitecustomize.py'),'bad'); throw 'Unexpected Python hook write' } catch [UnauthorizedAccessException] {}",
      "if ((& pwsh -NoLogo -NoProfile -NonInteractive -Command '$PSHOME') -ne $PSHOME) { throw 'Nested PowerShell did not use the installed shell' }",
      `$install = ${pip} install --no-index --no-deps --disable-pip-version-check ${moduleMode ? '--prefix' : '--target'} ${quote(target)} ${quote(wheel)} 2>&1`,
      "if ($LASTEXITCODE -ne 0 -or ($install -match 'Failed to remove|PermissionError')) { throw ($install -join [Environment]::NewLine) }",
      `& ${quote(python)} -c ${quote(render)} ${quote(importRoot)} ${quote(file(name))}`,
      "if ($LASTEXITCODE -ne 0) { throw 'Rendering failed' }",
      `Set-Content -LiteralPath ${quote(join(workspace, `shell-${name}.txt`))} -Value $PSHOME`,
    ].join('\n');
  };
  const rounds = new Set(), approved = new Map(), terminalReplies = new Map();
  let next = 0;
  host = new InMemoryRuntimeHost({ dataRoot: join(root, 'runtime'), toolRegistry: registry, sessionStore: sessions, subagentTaskStore: tasks,
    commandSandbox: { mode: 'auto', network: 'disabled', readableRoots: [], writableRoots: [] },
    provider: { async *stream(request) {
      if (request.metadata.agentRole === 'child') {
        const name = request.metadata.subagentName;
        if (!rounds.has(name)) {
          rounds.add(name);
          yield* response(request, [call('terminal_exec', { shell: 'powershell', cwd: workspace, yield_time_ms: 30_000, command: setup(name),
            additional_permissions: { read_roots: [interpreterRoot] } })]);
        } else {
          terminalReplies.set(name, request.messages.filter(message => message.role === 'tool').map(message => message.content));
          yield* response(request, [], 'Frame rendered.');
        }
        return;
      }
      const notices = request.messages.filter(message => message.name === 'child_interaction').map(message => JSON.parse(message.content.split('\n').at(-1)))
        .filter(notice => !approved.has(notice.interactionId));
      if (notices.length) {
        yield* response(request, notices.map(notice => {
          assert.equal(notice.authority, 'parent_delegate');
          approved.set(notice.interactionId, notice);
          return call('subagent', { task_id: notice.taskId, response: { kind: 'permission', interactionId: notice.interactionId,
            actionDigest: notice.actionDigest, decision: 'allow_once' } });
        }));
      } else if (next === 0 || next === 1 && tasks.list(sessionId).some(task => task.agentName === 'module' && task.status === 'completed')) {
        yield* response(request, [dispatch(['module', 'launcher'][next++])]);
      } else yield* response(request, [], 'Frame jobs tracked.');
    } },
  });
  const command = payload => host.sendCommand({ kind: 'runtime.assistant_conversation', payload: { sessionId, ...payload } });
  const content = 'Have two children install a local rendering wheel and each render one frame.';
  await command({ action: 'turn', profile: assistantProfileSchema.parse({}), entry: { id: 'user-movie-fixture', role: 'user',
    source: 'text', visibility: 'conversation', content, createdAt: new Date().toISOString() },
  parent: { protocol: 'bush.session_turn_request.v1', requestId: 'parent-movie-r', sessionId, turnId: 'parent-movie-t', model: 'fixture', prefixMessages: [],
    inputMessages: [{ messageId: 'user-movie-fixture', message: { role: 'user', content } }], tools: registry.definitions(), permissionMode: 'all_free',
    metadata: { workspaceDir: workspace, subagentPermissionRouting: 'parent', individuation: { habits: false, predictions: false } } } });
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline && !(tasks.list(sessionId).length === 2 && tasks.list(sessionId).every(task => task.status === 'completed'))) {
    const snapshot = await command({ action: 'read' });
    assert.equal(snapshot.error, '');
    assert.deepEqual(snapshot.management.permissions, []);
    await delay(50);
  }
  assert.deepEqual(tasks.list(sessionId).map(task => task.status), ['completed', 'completed']);
  assert.equal(approved.size, 2);
  const receipts = tasks.list(sessionId).flatMap(task => host.events(task.childSessionId, task.childTurnId))
    .filter(event => event.kind === 'tool_returned' && event.payload.toolName === 'terminal_exec');
  assert.equal(receipts.length, 2, JSON.stringify(receipts));
  const homes = [];
  for (const name of ['module', 'launcher']) {
    assert.equal(await readFile(file(name), 'utf8').catch(() => JSON.stringify(terminalReplies.get(name))), 'P3\n1 1\n255\n0 0 0\n');
    homes.push((await readFile(join(workspace, `shell-${name}.txt`), 'utf8')).trim());
  }
  assert.equal(homes[0], homes[1], 'the two children shared one read-only Store runtime copy');
  assert.match(basename(dirname(homes[0])), /^cardbush-store-shell-/);
  const probe = new TerminalSessionManager();
  try {
    await assert.rejects(probe.start({ ownerSessionId: 'scope-probe', cwd: workspace, shell: 'powershell5', command: 'exit 0', yieldTimeMs: 1000,
      sandbox: { writableRoots: [workspace, homes[0]], network: 'disabled' } }), { code: 'sandbox_policy_invalid' });
  } finally { await probe.close(); }
  await host.sendCommand({ kind: 'runtime.shutdown', payload: {} });
  host = undefined;
  await assert.rejects(stat(homes[0]), { code: 'ENOENT' });
});

for (const [permissionMode, modeLabel] of [['all_free', 'Full access'], ['ask_for_approval', 'Ask for approval'], ['task_free', 'a saved legacy approval setting']]) {
  test(`desktop project setup and two Assistant children route workspace approvals under ${modeLabel}`, { timeout: 45_000 }, async t => {
    const temporary = await realpath(tmpdir());
    const root = await realpath(await mkdtemp(join(temporary, 'assistant-workspace-approval-')));
    const workspace = join(root, 'task'), desktop = join(root, 'Desktop'), project = join(desktop, 'agent-collab-test');
    const readme = join(project, 'README.md'), source = join(desktop, 'log.md');
    const shell = windows ? 'powershell' : 'posix';
    const setupCommand = windows ? `New-Item -ItemType Directory -Path ${quote(project)} -ErrorAction Stop | Out-Null` : `mkdir ${quote(project)}`;
    const expectedRequests = {
      'setup:terminal_exec': { actions: windows ? ['execute', 'write'] : ['execute'], paths: windows ? [workspace, desktop] : [workspace] },
      'setup:write_file': { actions: ['write'], paths: [readme] },
      'setup:read_file': { actions: ['read'], paths: [source] },
      'setup:host_confirmation': { actions: ['confirm'], paths: [] },
      'editor-a:read_file': { actions: ['read'], paths: [readme] },
      'editor-a:write_file': { actions: ['write'], paths: [join(project, 'editor-a.md')] },
      'editor-b:read_file': { actions: ['read'], paths: [readme] },
      'editor-b:write_file': { actions: ['write'], paths: [join(project, 'editor-b.md')] },
    };
    await Promise.all([mkdir(workspace), mkdir(desktop)]);
    await writeFile(source, 'Existing desktop file');
    const registry = new ToolRegistry(), sessions = new SessionStore(), tasks = new SubagentTaskStore();
    sessions.ensureSession(sessionId);
    registry.register({ definition: { name: 'host_confirmation', inputSchema: { type: 'object' } }, visibleToChild: true,
      manifest: { effect_kind: 'observation', operation: 'fixture.confirm', risk: 'medium', owner: 'fixture', dispatch_scope: 'turn', mutating: false },
      decodeInput: input => input, authorize: () => ({ kind: 'ask', request: { reason: 'Host requires this exact confirmation',
        actions: ['confirm'], targets: [{ kind: 'opaque', value: 'fixture:host-confirmation' }], capabilityIds: ['fixture:host-confirmation'], requiresHuman: true } }),
      execute: () => assert.fail('The host confirmation was denied') });
    const legacyRequests = [], humanRequests = new Map(), parentRequests = new Map(), attention = [], childRounds = new Map();
    let dispatched = false, editorsStarted = false;
    const delegateWorkspace = permissionMode === 'all_free';
    const host = new InMemoryRuntimeHost({ dataRoot: join(root, 'runtime'), toolRegistry: registry, sessionStore: sessions, subagentTaskStore: tasks,
      commandSandbox: { mode: windows ? 'auto' : 'off', network: 'disabled', readableRoots: [], writableRoots: [] },
      onAssistantAttention: notice => { if (notice.interaction) attention.push(notice.id); },
      requestBackgroundPermission: async request => {
        legacyRequests.push(request);
        return 'deny';
      },
      provider: { async *stream(request) {
        if (request.metadata.agentRole === 'child') {
          assert.equal(request.permissionMode, 'ask_for_approval');
          const name = request.metadata.subagentName;
          const round = (childRounds.get(name) ?? 0) + 1;
          childRounds.set(name, round);
          const isSetup = name === 'setup';
          if (isSetup && round === 2) assert.ok((await stat(project)).isDirectory(), 'the approved terminal created the project');
          const steps = isSetup ? [
            [call('terminal_exec', { shell, cwd: workspace, yield_time_ms: 10_000, command: setupCommand,
              ...(windows ? { additional_permissions: { write_roots: [desktop] } } : {}) })],
            [call('write_file', { path: readme, content: 'Project ready' }), call('read_file', { path: source })],
            [call('host_confirmation', {})],
          ] : [[call('read_file', { path: readme }), call('write_file', { path: join(project, `${name}.md`), content: name })]];
          yield* response(request, steps[round - 1] ?? [], `${name} finished.`);
          return;
        }
        const notices = request.messages.filter(message => message.name === 'child_interaction')
          .map(message => JSON.parse(message.content.split('\n').at(-1)))
          .filter(item => !parentRequests.has(item.interactionId));
        if (notices.length) {
          const noticesToAnswer = notices.map(notice => {
            assert.equal(notice.authority, 'parent_delegate');
            parentRequests.set(notice.interactionId, notice);
            return call('subagent', { task_id: notice.taskId, response: { kind: 'permission', interactionId: notice.interactionId,
              actionDigest: notice.actionDigest, decision: 'allow_once' } });
          });
          yield* response(request, noticesToAnswer);
        } else if (!dispatched) {
          dispatched = true;
          yield* response(request, [dispatch('setup')]);
        } else if (!editorsStarted && tasks.list(sessionId).some(task => task.agentName === 'setup' && task.status === 'completed')) {
          editorsStarted = true;
          yield* response(request, [dispatch('editor-a'), dispatch('editor-b')]);
        } else yield* response(request, [], 'Project tasks are tracked.');
      } },
    });
    t.after(async () => {
      await host.sendCommand({ kind: 'runtime.shutdown', payload: {} });
      assert.equal(dirname(root).toLowerCase(), temporary.toLowerCase());
      assert.match(basename(root), /^assistant-workspace-approval-/);
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    });
    const command = payload => host.sendCommand({ kind: 'runtime.assistant_conversation', payload: { sessionId, ...payload } });
    const content = 'Create a project on Desktop and have two children work on it.';
    await command({ action: 'turn', profile: assistantProfileSchema.parse({}), entry: { id: 'user-fixture', role: 'user',
      source: 'text', visibility: 'conversation', content, createdAt: new Date().toISOString() },
    parent: { protocol: 'bush.session_turn_request.v1', requestId: 'parent-r', sessionId, turnId: 'parent-t', model: 'fixture', prefixMessages: [],
      inputMessages: [{ messageId: 'user-fixture', message: { role: 'user', content } }], tools: registry.definitions(), permissionMode,
      metadata: { workspaceDir: workspace, subagentPermissionRouting: 'parent', individuation: { habits: false, predictions: false } } } });
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline && !(tasks.list(sessionId).length === 3 && tasks.list(sessionId).every(task => task.status === 'completed'))) {
      const snapshot = await command({ action: 'read' });
      assert.equal(snapshot.error, '');
      for (const pending of snapshot.management.permissions) {
        const child = tasks.get(sessionId, pending.subagentTaskId);
        assert.ok(child, 'the card belongs to an Assistant-owned child');
        assert.deepEqual([pending.sessionId, pending.turnId, pending.sourceSessionId, pending.sourceTurnId],
          [child.childSessionId, child.childTurnId, child.childSessionId, child.childTurnId]);
        const request = host.events(child.childSessionId, child.childTurnId).find(event =>
          event.kind === 'permission_requested' && event.payload.permissionId === pending.permissionId);
        assert.equal(request?.payload.permissionRouting, 'user', 'parent-delegated requests never appear as user cards');
        assert.equal(pending.toolCallId, request.payload.toolCallId);
        const { actions, targets, requestedCapabilityIds, reason, scope } = request.payload;
        assert.deepEqual(pending.request, { actions, targets, requestedCapabilityIds, reason, scope });
        const confirmation = actions.includes('confirm');
        assert.ok(confirmation || !delegateWorkspace, 'all_free workspace approvals must stay with the parent model');
        assert.ok(!humanRequests.has(pending.permissionId), 'an answered card does not reappear');
        humanRequests.set(pending.permissionId, request.eventId);
        await host.sendCommand({ kind: 'runtime.answer_permission', payload: { protocol: 'bush.runtime_permission_answer.v1',
          permissionId: pending.permissionId, answerId: randomUUID(), decision: confirmation ? 'deny' : 'allow_once',
          grantedCapabilityIds: confirmation ? [] : pending.request.requestedCapabilityIds } });
      }
      await delay(45);
    }
    assert.deepEqual(tasks.list(sessionId).map(task => task.status), ['completed', 'completed', 'completed']);
    assert.deepEqual((await command({ action: 'read' })).management.permissions, []);
    const events = tasks.list(sessionId).flatMap(task => host.events(task.childSessionId, task.childTurnId));
    assert.equal(events.filter(event => event.kind === 'tool_returned' && event.payload.toolName === 'read_file' && !event.payload.resultError).length, 3);
    for (const [file, value] of [['README.md', 'Project ready'], ['editor-a.md', 'editor-a'], ['editor-b.md', 'editor-b']])
      assert.equal(await readFile(join(project, file), 'utf8'), value);
    const seen = [];
    for (const child of tasks.list(sessionId)) {
      const journal = host.events(child.childSessionId, child.childTurnId);
      const toolNames = new Map(journal.filter(event => event.kind === 'tool_queued').map(({ payload }) => [payload.toolCallId, payload.toolName]));
      for (const request of journal.filter(event => event.kind === 'permission_requested')) {
        const { permissionId, toolCallId, actions, targets, permissionRouting } = request.payload;
        const toolName = toolNames.get(toolCallId);
        const operation = `${child.agentName}:${toolName}`;
        const expected = expectedRequests[operation];
        assert.ok(expected, `unexpected request ${operation}`);
        seen.push(operation);
        assert.deepEqual(actions, expected.actions, operation);
        assert.deepEqual(targets.filter(target => target.kind === 'filesystem_path').map(target => target.value), expected.paths, operation);
        const additionalTargets = targets.filter(target => target.kind !== 'filesystem_path').map(({ kind, value }) => ({ kind, value }));
        const confirmation = toolName === 'host_confirmation';
        if (toolName === 'terminal_exec') {
          assert.deepEqual(additionalTargets.map(target => target.kind), ['process']);
          assert.deepEqual(JSON.parse(additionalTargets[0].value).slice(0, 3), [shell, workspace, setupCommand]);
        } else assert.deepEqual(additionalTargets, confirmation ? [{ kind: 'opaque', value: 'fixture:host-confirmation' }] : []);

        const parentOwnsRequest = delegateWorkspace && !confirmation;
        assert.equal(permissionRouting, parentOwnsRequest ? 'parent' : 'user', operation);
        assert.equal(humanRequests.get(permissionId), parentOwnsRequest ? undefined : request.eventId, operation);
        const modelNotice = parentRequests.get(permissionId);
        if (parentOwnsRequest) {
          assert.equal(modelNotice?.taskId, child.taskId);
          assert.deepEqual(modelNotice.operations, actions);
          assert.deepEqual(modelNotice.resources, targets.map(({ kind, value }) => ({ kind, value })));
        } else assert.equal(modelNotice, undefined, operation);
        const answers = journal.filter(event => ['permission_answered', 'permission_rejected'].includes(event.kind) && event.payload.permissionId === permissionId);
        assert.deepEqual(answers.map(event => event.kind), [confirmation ? 'permission_rejected' : 'permission_answered'], operation);
        assert.equal(answers[0].payload.permissionRouting, permissionRouting, operation);
        if (confirmation) {
          assert.ok(journal.some(event => event.kind === 'tool_failed' && event.payload.toolCallId === toolCallId && event.payload.error.code === 'permission_rejected'));
          assert.ok(!journal.some(event => event.kind === 'tool_running' && event.payload.toolCallId === toolCallId));
        } else assert.deepEqual(answers[0].payload.grantedCapabilityIds, request.payload.requestedCapabilityIds, operation);
      }
    }
    assert.deepEqual(seen.sort(), Object.keys(expectedRequests).sort());
    assert.equal(parentRequests.size, delegateWorkspace ? 7 : 0);
    assert.equal(humanRequests.size, delegateWorkspace ? 1 : 8);
    assert.deepEqual([...attention].sort(), [...humanRequests.values()].sort());
    assert.deepEqual(legacyRequests, []);
  });
}
