import assert from "node:assert/strict";
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, parse, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { withSearchEnvironment } from './workspaceSearchFixture.mjs';

import {
  ToolExecutionCoordinator,
  RuntimeToolLoop,
  InMemoryRuntimeEventLog,
  ToolRegistry,
  WorkspaceObservationStore,
  protectedTerminalDeletion,
  registerWorkspaceTools,
} from "../dist/index.js";

test('search retains accessible matches when another file is locked', { timeout: 20_000 }, async t => {
  if (process.platform !== 'win32') return t.skip('Windows file sharing violation regression');
  const root = temporaryRoot(t);
  const locked = join(root, 'locked.txt');
  writeFileSync(locked, 'needle in locked file'); writeFileSync(join(root, 'visible.txt'), 'needle visible');
  const script = `$stream = [IO.File]::Open('${locked.replaceAll("'", "''")}', 'Open', 'ReadWrite', 'None'); try { [Console]::WriteLine('ready'); [Console]::Out.Flush(); [Console]::ReadLine() | Out-Null } finally { $stream.Dispose() }`;
  const locker = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const closed = once(locker, 'close');
  try {
    const [chunk] = await once(locker.stdout, 'data', { signal: AbortSignal.timeout(10_000) });
    assert.match(String(chunk), /ready/);
    for (const fallback of [false, true]) {
      const oldPath = process.env.PATH, oldRg = process.env.CARDBUSH_RG_PATH;
      try {
        if (fallback) { process.env.PATH = ''; delete process.env.CARDBUSH_RG_PATH; }
        const result = await tools(root).execute('session', 'search_file_content', { path: root, query: 'needle' });
        assert.equal(result.kind, 'returned', JSON.stringify({ fallback, result }));
        assert.equal(result.result.complete, false);
        assert.equal(result.result.exitCode, 2);
        assert.equal(result.result.matched, true);
        assert.match(result.result.output, /visible.txt.*needle visible/);
        assert.match(result.result.warnings, /locked.txt/);
      } finally {
        if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath;
        if (oldRg === undefined) delete process.env.CARDBUSH_RG_PATH; else process.env.CARDBUSH_RG_PATH = oldRg;
      }
    }
  } finally { locker.stdin.end('\n'); await closed; }
});

test('one provider batch applies four edits to the same file in order with no retries', async t => {
  const root = temporaryRoot(t), path = join(root, 'pixel.html'), setup = tools(root);
  writeFileSync(path, 'cape back front belt');
  await setup.execute('session', 'read_file', { path });
  const log = new InMemoryRuntimeEventLog();
  const loop = new RuntimeToolLoop({ registry: setup.registry, eventLog: log, identity: identity('session') });
  const edits = [['cape', 'cloak'], ['back', 'rear'], ['front', 'fore'], ['cloak rear fore belt', 'finished']];
  const calls = edits.map(([old_text, new_text], i) => call('edit_file', { path: i % 2 ? 'pixel.html' : path, old_text, new_text }));
  const result = await loop.execute(calls, { round: 1, assistantMessageId: 'four-edits', ...turn(setup.registry, root, {}) });
  assert.equal(readFileSync(path, 'utf8'), 'finished');
  assert.deepEqual(result.messages.filter(m => m.role === 'tool').map(m => m.toolCallId), calls.map(c => c.id));
  const events = log.eventStream('session', 'turn');
  assert.deepEqual(events.filter(e => e.kind === 'tool_returned').map(e => e.payload.toolCallId), calls.map(c => c.id));
  assert.equal(events.filter(e => e.kind === 'tool_failed').length, 0);
});

test('queued edits leave independent files available during approval and preserve external changes', async t => {
  const root = temporaryRoot(t), otherRoot = temporaryRoot(t);
  const protectedFile = join(otherRoot, 'protected.txt'), independent = join(root, 'other.txt');
  writeFileSync(protectedFile, 'original');
  const setup = tools(root);
  await setup.execute('session', 'read_file', { path: protectedFile });
  const requested = Promise.withResolvers(), reply = Promise.withResolvers();
  t.after(() => reply.resolve());
  const coordinator = new ToolExecutionCoordinator({ registry: setup.registry, permissions: {
    async request(input) {
      requested.resolve();
      await reply.promise;
      return { protocol: 'bush.runtime_permission_answer.v1', answerId: 'answer', permissionId: input.toolCallId,
        decision: 'allow_once', grantedCapabilityIds: input.capabilityIds };
    },
  } });
  let ordinal = 0;
  const run = (name, args) => coordinator.execute(call(name, args), { ...identity('session'), ordinal: ordinal++ },
    t.signal, turn(setup.registry, root, {}));
  const first = run('edit_file', { path: protectedFile, old_text: 'original', new_text: 'updated' });
  await requested.promise;
  const queued = run('edit_file', { path: protectedFile, old_text: 'original', new_text: 'second' });
  try {
    assert.equal((await run('write_file', { path: independent, content: 'independent' })).kind, 'returned');
    assert.equal(readFileSync(independent, 'utf8'), 'independent');
    writeFileSync(protectedFile, 'external revision of original');
  } finally { reply.resolve(); }
  for (const outcome of await Promise.all([first, queued])) {
    assert.equal(outcome.kind, 'failed');
    assert.equal(outcome.error.code, 'workspace_revision_conflict');
    assert.equal(outcome.execution.effects, 'none');
  }
  assert.equal(readFileSync(protectedFile, 'utf8'), 'external revision of original');
});

test("ranged reads preserve exact endings, Unicode, empty files and whole-file revisions", async (t) => {
  const root = temporaryRoot(t);
  const setup = tools(root);
  const cases = [
    ["a\r\n中文😀\r\nc", "utf8", 2, 1, "中文😀\r\n", 3, 2, 3],
    ["a\rb\nc\r\n", "utf8", 2, 8, "b\nc\r\n", 3, 3, null],
    ["a\n", "utf8", 2, 1, "", 1, null, null],
    ["", "utf8", 1, 1, "", 0, null, null],
    ["\n\n", "utf8", 1, 1, "\n", 2, 1, 2],
    ["a\r\n中文😀\r\nc", "utf16le", 2, 1, "中文😀\r\n", 3, 2, 3],
    // The CR and LF fall in separate 64 KiB stream chunks.
    ["x".repeat(65_535) + "\r\n中文😀\nlast", "utf8", 1, 1, "x".repeat(65_535) + "\r\n", 3, 1, 2],
    ["x".repeat(65_535) + "\r\n中文😀\nlast", "utf8", 2, 1, "中文😀\n", 3, 2, 3],
    ["x".repeat(65_533) + "😀\nlast", "utf8", 2, 1, "last", 2, 2, null],
  ];
  for (const [index, [source, encoding, start, count, content, total, end, next]] of cases.entries()) {
    const path = join(root, `range-${index}.txt`);
    const bytes = Buffer.from(source, encoding);
    writeFileSync(path, bytes);
    const result = await setup.execute("reader", "read_file", {
      path, encoding, start_line: start, line_count: count,
    });
    assert.equal(result.kind, "returned", JSON.stringify(result));
    assert.equal(result.result.content, content, `case ${index}`);
    assert.equal(result.result.sha256, createHash("sha256").update(bytes).digest("hex"));
    assert.equal(result.result.total_lines, total);
    assert.equal(result.result.end_line, end);
    assert.equal(result.result.next_start_line, next);
    const full = await setup.execute("reader", "read_file", { path, encoding });
    assert.equal(full.result.content, source);
    assert.equal(full.result.sha256, result.result.sha256);
  }
});

test("ranged reads bound the default page and retain stale-write protection", async (t) => {
  const root = temporaryRoot(t);
  const path = join(root, "large.txt");
  const lines = Array.from({ length: 400 }, (_, i) => `line-${i + 1}\n`);
  writeFileSync(path, lines.join(""));
  const setup = tools(root);
  const read = await setup.execute("reader", "read_file", { path, start_line: 100 });
  assert.equal(read.result.content, lines.slice(99, 299).join(""));
  assert.equal(read.result.next_start_line, 300);
  const first = await setup.execute("reader", "read_file", { path, line_count: 2 });
  assert.equal(first.result.content, lines.slice(0, 2).join(""));
  const edited = await setup.execute("reader", "edit_file", { path, old_text: "line-1\n", new_text: "updated\n" });
  assert.equal(edited.kind, "returned");
  await setup.execute("reader", "read_file", { path, start_line: 1, line_count: 1 });
  writeFileSync(path, readFileSync(path, "utf8") + "external change outside the read range\n");
  const rejected = await setup.execute("reader", "edit_file", { path, old_text: "updated", new_text: "overwrite" });
  assert.equal(rejected.kind, "failed");
  assert.match(readFileSync(path, "utf8"), /external change/);
});

test("large files and oversized ranges stay outside the Runtime heap while bounded text reads still work", async (t) => {
  const root = temporaryRoot(t);
  const path = join(root, "large.csv");
  writeFileSync(path, "header\n");
  const chunk = "row\n".repeat(16384);
  for (let i = 0; i < 129; i++) appendFileSync(path, chunk);
  const setup = tools(root);
  const rejected = await setup.execute("reader", "read_file", { path });
  assert.equal(rejected.kind, "failed");
  assert.equal(rejected.error.code, "file_resource_limit");
  const bounded = await setup.execute("reader", "read_file", { path, start_line: 1, line_count: 1 });
  assert.equal(bounded.kind, "returned");
  assert.equal(bounded.result.content, "header\n");
  assert.equal(bounded.result.total_lines, 1 + 129 * 16384);

  const longLine = join(root, "long-line.txt");
  writeFileSync(longLine, "a".repeat(2 * 1024 * 1024 + 1));
  const oversizedRange = await setup.execute("reader", "read_file", { path: longLine, start_line: 1, line_count: 1 });
  assert.equal(oversizedRange.kind, "failed");
  assert.equal(oversizedRange.error.code, "file_resource_limit");
});

test("oversized writes and replacement expansion fail before changing files", async (t) => {
  const root = temporaryRoot(t);
  const path = join(root, "source.txt");
  const source = "a".repeat(1024 * 1024);
  writeFileSync(path, source);
  const setup = tools(root);
  await setup.execute("editor", "read_file", { path });
  const edit = await setup.execute("editor", "edit_file", { path, old_text: "a", new_text: "b".repeat(1024), replace_all: true });
  assert.equal(edit.kind, "failed");
  assert.equal(edit.error.code, "file_resource_limit");
  assert.equal(readFileSync(path, "utf8"), source);
  const write = await setup.execute("editor", "write_file", { path, content: "c".repeat(8 * 1024 * 1024 + 1) });
  assert.equal(write.kind, "failed");
  assert.equal(write.error.code, "file_resource_limit");
  assert.equal(readFileSync(path, "utf8"), source);
});

test("invalid line ranges and binary line encodings fail without granting read evidence", async (t) => {
  const root = temporaryRoot(t);
  const path = join(root, "range.txt");
  writeFileSync(path, "before\nafter\n");
  const setup = tools(root);
  for (const range of [
    { start_line: 0 }, { start_line: -1 }, { start_line: 1.5 },
    { line_count: 0 }, { line_count: "2" }, { start_line: null },
    { start_line: Number.MAX_SAFE_INTEGER, line_count: 2 },
    { start_line: 1, encoding: "base64" },
  ]) {
    const rejected = await setup.execute("unread", "read_file", { path, ...range });
    assert.equal(rejected.kind, "failed", JSON.stringify(range));
  }
  const edited = await setup.execute("unread", "edit_file", { path, old_text: "before", new_text: "wrong" });
  assert.equal(edited.kind, "failed");
});

test("edit_file treats replacement content literally in single and replace-all edits", async (t) => {
  const root = temporaryRoot(t);
  const setup = tools(root);
  const replacement = "$&|$'|$`|$$|${value}|中文\\d+\r\n";
  for (const replaceAll of [false, true]) {
    const path = join(root, `literal-${replaceAll}.txt`);
    const source = replaceAll ? "prefix OLD between OLD suffix" : "prefix OLD suffix";
    writeFileSync(path, source);
    await setup.execute("reader", "read_file", { path });
    const edited = await setup.execute("reader", "edit_file", {
      path, old_text: "OLD", new_text: replacement, replace_all: replaceAll,
    });
    assert.equal(edited.kind, "returned");
    const expected = replaceAll ? `prefix ${replacement} between ${replacement} suffix` : `prefix ${replacement} suffix`;
    assert.equal(readFileSync(path, "utf8"), expected);
  }
});

test("permanently denies direct deletion of invariant protected directories", () => {
  const home = resolve(homedir());
  const filesystemRoot = resolve(parse(home).root);
  const homeSibling = join(dirname(home), "cardbush-protected-home-sibling");
  const projectRoot = join(tmpdir(), "cardbush-protected-project-root");
  const shell = process.platform === "win32" ? "powershell" : "posix";
  const deletion = (target) => process.platform === "win32"
    ? `Remove-Item -LiteralPath '${target.replaceAll("'", "''")}' -Recurse -Force`
    : `rm -rf -- '${target.replaceAll("'", "'\\''")}'`;
  const inspect = (target) => protectedTerminalDeletion({
    command: deletion(target),
    cwd: projectRoot,
    shell,
    projectRoots: [projectRoot],
  });

  assert.equal(inspect(filesystemRoot)?.protection, "filesystem_root");
  assert.equal(inspect(home)?.protection, "user_home");
  assert.equal(inspect(homeSibling)?.protection, "user_home_sibling");
  assert.equal(inspect(projectRoot)?.protection, "project_root");
  assert.equal(inspect(join(projectRoot, "build")), null);
  const variableDelete = process.platform === "win32"
    ? "Remove-Item -LiteralPath $env:USERPROFILE -Recurse -Force"
    : "rm -rf -- \"$HOME\"";
  assert.equal(
    protectedTerminalDeletion({
      command: variableDelete,
      cwd: projectRoot,
      shell,
      projectRoots: [projectRoot],
    })?.protection,
    "user_home",
  );

  if (process.platform === "win32") {
    assert.equal(
      protectedTerminalDeletion({
        command: "Remove-Item -Path 'build' -Filter '*' -Recurse -Force",
        cwd: projectRoot,
        shell,
        projectRoots: [projectRoot],
      }),
      null,
      "A filter on a safe child must not be mistaken for a project-root target",
    );
  }

  const changeThenDelete = process.platform === "win32"
    ? "Set-Location ..; Remove-Item -LiteralPath . -Recurse -Force"
    : "cd ..; rm -rf -- .";
  assert.equal(
    protectedTerminalDeletion({
      command: changeThenDelete,
      cwd: join(projectRoot, "child"),
      shell,
      projectRoots: [projectRoot],
    })?.protection,
    "project_root",
  );

  const chained = process.platform === "win32"
    ? `Write-Output safe; ${deletion(home)}`
    : `printf safe; ${deletion(home)}`;
  assert.equal(
    protectedTerminalDeletion({
      command: chained,
      cwd: projectRoot,
      shell,
      projectRoots: [projectRoot],
    })?.protection,
    "user_home",
  );

  const nested = process.platform === "win32"
    ? `powershell -NoProfile -Command "${deletion(filesystemRoot)}"`
    : `sh -c "${deletion(filesystemRoot)}"`;
  assert.equal(
    protectedTerminalDeletion({
      command: nested,
      cwd: projectRoot,
      shell,
      projectRoots: [projectRoot],
    })?.protection,
    "filesystem_root",
  );

  const grouped = process.platform === "win32"
    ? `& { ${deletion(home)} }`
    : `( ${deletion(home)} )`;
  assert.equal(
    protectedTerminalDeletion({
      command: grouped,
      cwd: projectRoot,
      shell,
      projectRoots: [projectRoot],
    })?.protection,
    "user_home",
  );

  const wildcardSelection = process.platform === "win32"
    ? "Remove-Item -Path '*.log' -Force"
    : "rm -f -- *.log";
  assert.equal(
    protectedTerminalDeletion({
      command: wildcardSelection,
      cwd: projectRoot,
      shell,
      projectRoots: [projectRoot],
    }),
    null,
    "A wildcard child selection must not be promoted into deletion of its parent directory",
  );
});

test("full control cannot override protected project deletion", async (t) => {
  const projectRoot = temporaryRoot(t);
  const setup = tools(projectRoot);
  const shell = process.platform === "win32" ? "powershell" : "posix";
  const command = process.platform === "win32"
    ? `Remove-Item -LiteralPath '${projectRoot.replaceAll("'", "''")}' -Recurse -Force`
    : `rm -rf -- '${projectRoot.replaceAll("'", "'\\''")}'`;

  const outcome = await setup.execute("session", "terminal_exec", {
    command,
    cwd: projectRoot,
    yield_time_ms: 100,
    shell,
  }, { permissionMode: "all_free", projectDir: projectRoot });

  assert.equal(outcome.kind, "failed");
  assert.equal(outcome.error.code, "protected_path_delete_denied");
  assert.equal(outcome.error.kind, "permission");
  assert.equal(setup.permissionRequestCount, 0);
  assert.equal(existsSync(projectRoot), true);
});

test("requires the actual writer to observe the current revision even with inherited fork evidence", async (t) => {
  const root = temporaryRoot(t);
  const path = join(root, "file.txt");
  writeFileSync(path, "before\n");
  const setup = tools(root);

  const rejected = await setup.execute("child", "edit_file", {
    path,
    old_text: "before",
    new_text: "after",
  });
  assert.equal(rejected.kind, "failed");
  assert.equal(rejected.error.code, "workspace_revision_not_observed");
  assert.match(rejected.error.message, /read_file.*expected_sha256/);
  assert.equal(readFileSync(path, "utf8"), "before\n");

  const read = await setup.execute("parent", "read_file", { path });
  assert.equal(read.kind, "returned");
  const inherited = await setup.execute("child", "edit_file", {
    path,
    old_text: "before",
    new_text: "after",
  }, { inheritedObservationSessionId: "parent" });
  assert.equal(inherited.error.code, "workspace_revision_not_observed");
  assert.equal((await setup.execute("child", "read_file", { path })).kind, "returned");
  const edited = await setup.execute("child", "edit_file", { path, old_text: "before", new_text: "after" });
  assert.equal(edited.kind, "returned");
  assert.equal(readFileSync(path, "utf8"), "after\n");
  assert.equal(edited.workspaceChanges[0].status, "modified");
  assert.equal(edited.workspaceChanges[0].additions, 1);
  assert.equal(edited.workspaceChanges[0].deletions, 1);
  assert.match(edited.workspaceChanges[0].metadata.diff, /-before/);
  assert.match(edited.workspaceChanges[0].metadata.diff, /\+after/);
});

test("invalidates read evidence when the file changes outside Runtime", async (t) => {
  const root = temporaryRoot(t);
  const path = join(root, "file.txt");
  writeFileSync(path, "observed");
  const setup = tools(root);

  assert.equal((await setup.execute("session", "read_file", { path })).kind, "returned");
  writeFileSync(path, "changed externally");
  const outcome = await setup.execute("session", "edit_file", {
    path,
    old_text: "changed externally",
    new_text: "edited",
  });

  assert.equal(outcome.kind, "failed");
  assert.equal(outcome.error.code, "workspace_revision_conflict");
  assert.notEqual(outcome.error.details.expectedSha256, outcome.error.details.currentSha256);
  assert.equal(readFileSync(path, "utf8"), "changed externally");
});

test("two writers cannot use each other's project observation to overwrite a stale revision", async t => {
  const root = temporaryRoot(t), path = join(root, "shared.txt"), setup = tools(root);
  writeFileSync(path, "base");
  const [a, b] = await Promise.all([setup.execute("A", "read_file", { path }), setup.execute("B", "read_file", { path })]);
  assert.equal(a.result.sha256, b.result.sha256);
  assert.equal((await setup.execute("A", "write_file", { path, content: "A's change" })).kind, "returned");
  const conflict = await setup.execute("B", "write_file", { path, content: "B's stale change" });
  assert.equal(conflict.error.code, "workspace_revision_conflict");
  assert.equal(conflict.error.details.expectedSha256, b.result.sha256);
  assert.equal(readFileSync(path, "utf8"), "A's change");
  const unseen = await setup.execute("C", "write_file", { path, content: "unread" });
  assert.equal(unseen.error.code, "workspace_revision_not_observed");
  await setup.execute("B", "read_file", { path });
  assert.equal((await setup.execute("B", "write_file", { path, content: "A's change plus B" })).kind, "returned");
  assert.equal(readFileSync(path, "utf8"), "A's change plus B");
});

test("write and edit return compact receipts while Runtime retains full change evidence", async (t) => {
  const root = temporaryRoot(t);
  const path = join(root, "large.txt");
  const setup = tools(root);
  const original = `unique-write-payload\n${"filler line\n".repeat(4_000)}`;

  const written = await setup.execute("session", "write_file", {
    path,
    content: original,
  });
  assert.equal(written.kind, "returned");
  assert.equal(written.result.path, realpathSync.native(path));
  assert.equal(written.result.status, "added");
  assert.equal(typeof written.result.sha256, "string");
  assert.equal(written.result.bytes, Buffer.byteLength(original));
  assert.equal(written.result.total_lines, 4_001);
  assert.equal(typeof written.result.change_id, "string");
  assert.equal("change" in written.result, false);
  assert.ok(JSON.stringify(written.result).length < 512);
  assert.match(written.workspaceChanges[0].metadata.diff, /unique-write-payload/);

  const encoded = await setup.execute("session", "write_file", {
    path: join(root, "binary.bin"), content: "AAEC", encoding: "base64",
  });
  assert.equal(encoded.kind, "returned");
  assert.equal(encoded.result.bytes, 3);
  assert.equal("total_lines" in encoded.result, false);

  const edited = await setup.execute("session", "edit_file", {
    path,
    old_text: "unique-write-payload",
    new_text: "unique-edited-payload",
  });
  assert.equal(edited.kind, "returned");
  assert.equal(edited.result.path, realpathSync.native(path));
  assert.equal(edited.result.status, "modified");
  assert.equal(edited.result.bytes, Buffer.byteLength(original.replace("unique-write-payload", "unique-edited-payload")));
  assert.equal(edited.result.total_lines, 4_001);
  assert.equal("change" in edited.result, false);
  assert.ok(JSON.stringify(edited.result).length < 512);
  assert.doesNotMatch(JSON.stringify(edited.result), /unique-(?:write|edited)-payload/);
  assert.ok(edited.workspaceChanges[0].metadata.beforeContentBase64.length > 40_000);
  assert.match(edited.workspaceChanges[0].metadata.diff, /-unique-write-payload/);
  assert.match(edited.workspaceChanges[0].metadata.diff, /\+unique-edited-payload/);
});

test("preserves filesystem error codes as Tool failures", async (t) => {
  const root = temporaryRoot(t);
  const setup = tools(root);
  const outcome = await setup.execute("session", "read_file", {
    path: join(root, "missing.txt"),
  });

  assert.equal(outcome.kind, "failed");
  assert.equal(outcome.error.kind, "tool");
  assert.equal(outcome.error.code, "ENOENT");
});

test("writes new files, treats search no-match as a successful fact, and reports exit codes", async (t) => {
  const root = temporaryRoot(t);
  const setup = tools(root);
  const path = join(root, "new.txt");
  const written = await setup.execute("session", "write_file", {
    path,
    content: "hello",
  });
  assert.equal(written.kind, "returned");
  assert.equal(written.workspaceChanges[0].status, "added");

  const searched = await setup.execute("session", "search_file_content", {
    path: root,
    query: "absent-value",
  });
  assert.equal(searched.kind, "returned");
  assert.equal(searched.result.matched, false);
  assert.equal("path" in searched.result, false);
  assert.equal("query" in searched.result, false);

  const terminal = await setup.execute("session", "terminal_exec", {
    command: "node -e \"process.stdout.write('ok')\"",
    cwd: root,
    yield_time_ms: 5_000,
  });
  assert.equal(terminal.kind, "returned");
  assert.equal(terminal.result.exitCode, 0);
  assert.equal(terminal.result.stdout, "ok");
  assert.equal(typeof terminal.result.shellExecutable, "string");
  assert.equal(terminal.result.cwd, root, 'diagnostics retain the actual working directory');
  for (const echoedInput of ["command", "shell", "yieldTimeMs"]) {
    assert.equal(echoedInput in terminal.result, false);
  }

  const nonzero = await setup.execute("session", "terminal_exec", {
    command: "node -e \"process.stdout.write('out'); process.stderr.write('err'); process.exit(7)\"",
    cwd: root,
    yield_time_ms: 5_000,
  });
  assert.equal(nonzero.kind, "returned");
  assert.equal(nonzero.result.exitCode, 7);
  assert.equal(nonzero.result.stdout, "out");
  assert.equal(nonzero.result.stderr, "err");
});

test("PowerShell reports the last command status inside its scope, including trailing comments", async (t) => {
  if (process.platform !== "win32") return t.skip("Windows PowerShell contract");
  const root = temporaryRoot(t);
  const setup = tools(root);
  const cases = [
    ["Get-Item -LiteralPath './does-not-exist'", 1],
    ["Get-Item -LiteralPath './does-not-exist'; Write-Output 'recovered'", 0],
    ["Write-Output 'ok' # a trailing comment must not swallow the status capture", 0],
    ["throw 'intentional failure'", 1],
  ];
  for (const [command, expectedExitCode] of cases) {
    const result = await setup.execute("session", "terminal_exec", {
      command, cwd: root, shell: "powershell", yield_time_ms: 5_000,
    });
    assert.equal(result.kind, "returned");
    assert.equal(result.result.exitCode, expectedExitCode, command);
    const native = structuredClone(result.result);
    const modelText = setup.registry.renderModelResult('terminal_exec', result.result);
    if (expectedExitCode !== 0) assert.match(modelText, /command failed/);
    if (command.includes('recovered')) {
      assert.match(result.result.stderr, /does-not-exist/);
      assert.equal(result.result.shellDiagnostic.source, 'powershell');
      assert.equal(result.result.shellDiagnostic.category, 'ObjectNotFound');
      assert.match(modelText, /even with exitCode 0/);
      assert.match(modelText, /verify the requested effects/);
    }
    assert.deepEqual(result.result, native, 'presentation must preserve native exit status and output');
  }
});

test("large search results are bounded and explicitly incomplete", async (t) => {
  const root = temporaryRoot(t);
  writeFileSync(join(root, "many.csv"), ("needle," + "v".repeat(90) + "\n").repeat(40000));
  const setup = tools(root);
  const outcome = await setup.execute("session", "search_file_content", { path: root, query: "needle" });
  assert.equal(outcome.kind, "returned");
  assert.equal(outcome.result.complete, false);
  assert.equal(outcome.result.matched, true);
  assert.ok(Buffer.byteLength(outcome.result.output) <= 2 * 1024 * 1024);
  assert.match(outcome.result.warnings, /incomplete|truncated/i);
});

test("sandboxed bundled ripgrep searches BOM encodings with an empty host PATH", async (t) => {
  const root = temporaryRoot(t);
  writeFileSync(join(root, "first.txt"), "alpha\nneedle here\n");
  writeFileSync(join(root, "ignored.log"), "needle ignored\n");
  writeFileSync(join(root, "utf16le.txt"), "\ufeff首行\r\nneedle 中文😀\r\n", "utf16le");
  writeFileSync(join(root, "utf16be.txt"), Buffer.from("\ufeff首行\rneedle 中文😀\r", "utf16le").swap16());
  writeFileSync(join(root, "utf8bom.txt"), "\ufeffneedle UTF-8\n");
  writeFileSync(join(root, "binary.txt"), Buffer.from("needle\0binary"));
  await withSearchEnvironment(async () => {
    const setup = tools(root);
    process.env.PATH = "";
    delete process.env.CARDBUSH_RG_PATH;
    const outcome = await setup.execute("session", "search_file_content", {
      path: root,
      query: "needle",
      globs: ["**/*.txt"],
    });
    assert.equal(outcome.kind, "returned", JSON.stringify(outcome));
    assert.equal(outcome.result.matched, true);
    assert.match(outcome.result.output, /first\.txt:2:1:needle here/);
    assert.match(outcome.result.output, /utf16le\.txt:2:1:needle 中文😀/);
    // ripgrep uses LF/CRLF line boundaries; a bare CR remains within the line.
    assert.match(outcome.result.output, /utf16be\.txt:1:8:首行\rneedle 中文😀/);
    assert.match(outcome.result.output, /utf8bom\.txt:1:1:needle UTF-8/);
    assert.doesNotMatch(outcome.result.output, /binary\.txt/);
    assert.doesNotMatch(outcome.result.output, /ignored\.log/);
  });
});

test("guarded search remains available with bundled tooling configured and an empty PATH", async (t) => {
  if (process.platform !== "win32" || process.arch !== "x64") return;
  const root = temporaryRoot(t);
  writeFileSync(join(root, "visible.txt"), "bundled needle\n");
  writeFileSync(join(root, ".hidden.txt"), "hidden needle\n");
  const bundled = fileURLToPath(new URL(
    "../../../assets/runtime-tools/ripgrep/win32-x64/rg.exe",
    import.meta.url,
  ));
  const setup = tools(root);
  const previousPath = process.env.PATH;
  const previousBundled = process.env.CARDBUSH_RG_PATH;
  process.env.PATH = "";
  process.env.CARDBUSH_RG_PATH = bundled;
  try {
    const outcome = await setup.execute("session", "search_file_content", {
      path: root,
      query: "needle",
    });
    assert.equal(outcome.kind, "returned");
    assert.match(outcome.result.output, /visible\.txt:1:9:bundled needle/);
    assert.doesNotMatch(outcome.result.output, /hidden\.txt/);
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    if (previousBundled === undefined) delete process.env.CARDBUSH_RG_PATH;
    else process.env.CARDBUSH_RG_PATH = previousBundled;
  }
});

test("preserves UTF-8 output and decodes legacy Windows shell output", async (t) => {
  const root = temporaryRoot(t);
  const setup = tools(root);
  const utf8 = await setup.execute("session", "terminal_exec", {
    command: "node -e \"process.stdout.write('中文文件')\"",
    cwd: root,
    yield_time_ms: 5_000,
  });
  assert.equal(utf8.kind, "returned");
  assert.equal(utf8.result.stdout, "中文文件");

  if (process.platform !== "win32") return;
  writeFileSync(join(root, "中文目录.txt"), "content");
  const shellBuiltin = await setup.execute("session", "terminal_exec", {
    // Keep CJK filenames representable on runners with any OEM code page.
    command: "cmd.exe /d /u /c dir /b",
    cwd: root,
    yield_time_ms: 5_000,
    shell: "cmd",
  });
  assert.equal(shellBuiltin.kind, "returned");
  assert.equal(shellBuiltin.result.exitCode, 0, shellBuiltin.result.stderr);
  assert.match(shellBuiltin.result.stdout, /中文目录\.txt/);

  const legacy = await setup.execute("session", "terminal_exec", {
    command: "node -e \"process.stdout.write(Buffer.from([0xd6,0xd0,0xce,0xc4])); process.stderr.write(Buffer.from([0xb4,0xed,0xce,0xf3]))\"",
    cwd: root,
    yield_time_ms: 5_000,
  });
  assert.equal(legacy.kind, "returned");
  assert.equal(legacy.result.stdout, "中文");
  assert.equal(legacy.result.stderr, "错误");
});

test("publishes an explicit platform shell contract and rejects unavailable shells", async (t) => {
  const root = temporaryRoot(t);
  const setup = tools(root);
  const definition = setup.registry.resolve("terminal_exec").definition;
  const shellSchema = definition.inputSchema.properties.shell;
  const expected = process.platform === "win32" ? ["powershell", "cmd", "powershell5"] : ["posix"];
  assert.deepEqual(shellSchema.enum, expected);
  assert.equal(shellSchema.default, undefined, 'host preferences are runtime observations, not frozen in the schema');
  assert.deepEqual(definition.inputSchema.required, ["command", "cwd", "yield_time_ms", "shell"]);
  assert.equal(definition.inputSchema.properties.yield_time_ms.maximum, 30_000);
  assert.match(definition.inputSchema.properties.cwd.description, /absolute path/i);
  assert.match(definition.description, /never rewrites commands/i);
  assert.match(definition.description, /runtime_environment terminal\.availableShells/);
  assert.match(definition.description, /recommendedShell is a preference/);
  assert.match(shellSchema.description, /powershell is PowerShell 7 \(pwsh\), powershell5 is Windows PowerShell 5\.1/);

  const unavailable = await setup.execute("session", "terminal_exec", {
    command: "echo blocked",
    cwd: root,
    yield_time_ms: 5_000,
    shell: process.platform === "win32" ? "posix" : "cmd",
  });
  assert.equal(unavailable.kind, "failed");
  assert.match(unavailable.error.message, /shell must be one of/);
});

test('terminal_exec starts the selected interpreter and reports it in its receipt', async t => {
  const { defaultCommandShell, discoverCommandShells } = await import('@cardbush/platform');
  const root = temporaryRoot(t), setup = tools(root);
  const probes = {
    powershell: ['$PSVersionTable.PSVersion.Major', /^7$/],
    powershell5: ['$PSVersionTable.PSVersion.ToString(); Write-Output "中文"', /^5\.1\..*\r?\n中文$/],
    cmd: ['echo %ComSpec%', /cmd\.exe$/i],
    posix: ["printf '%s' POSIX", /^POSIX$/],
  };
  const run = (shell, command) => setup.execute('session', 'terminal_exec', { shell, command, cwd: root, yield_time_ms: 10000 });
  const { availableShells } = discoverCommandShells();
  for (const shell of [...availableShells, undefined]) {
    const expected = shell ?? defaultCommandShell();
    const [command, stdout] = probes[expected];
    const result = await run(shell, command);
    assert.equal(result.kind, 'returned', JSON.stringify(result));
    assert.equal(result.result.exitCode, 0, JSON.stringify(result));
    assert.equal(result.result.resolvedShell, expected);
    assert.match(result.result.stdout.trim(), stdout);
  }
});

test("returns a session handle at the bounded yield point and later reports exit", async (t) => {
  const root = temporaryRoot(t);
  const setup = tools(root);

  const missing = await setup.execute("session", "terminal_exec", {
    command: "node -e \"process.stdout.write('should not run')\"",
    cwd: root,
  });
  assert.equal(missing.kind, "failed");
  assert.match(missing.error.message, /yield_time_ms is required/);

  const excessive = await setup.execute("session", "terminal_exec", {
    command: "node -e \"process.stdout.write('should not run')\"",
    cwd: root,
    yield_time_ms: 30_001,
  });
  assert.equal(excessive.kind, "failed");
  assert.match(excessive.error.message, /must not exceed 30000/);

  const startedAt = Date.now();
  const running = await setup.execute("session", "terminal_exec", {
    command: "node -e \"setTimeout(() => {}, 500)\"",
    cwd: root,
    yield_time_ms: 100,
  });
  assert.equal(running.kind, "returned");
  assert.equal(running.result.state, "running");
  assert.match(running.result.terminalSessionId, /^terminal_/);
  assert.equal("yieldTimeMs" in running.result, false);
  assert.ok(running.result.durationMs >= 90);
  assert.ok(Date.now() - startedAt < 2_000);

  // A bounded poll may legitimately return "running" when shell startup is
  // delayed by the rest of the suite. Assert the observed exit, not one poll's timing.
  const deadline = Date.now() + 10_000;
  let completed;
  do {
    completed = await setup.execute("session", "terminal_poll", {
      session_id: running.result.terminalSessionId,
      yield_time_ms: 1_000,
    });
  } while (completed.kind === "returned" && completed.result.state === "running" && Date.now() < deadline);
  assert.equal(completed.kind, "returned");
  assert.equal(completed.result.state, "exited");
  assert.equal(completed.result.exitCode, 0);
  assert.equal(completed.result.cwd, root);
  for (const echoedInvocation of ["command", "shell", "yieldTimeMs"]) {
    assert.equal(echoedInvocation in completed.result, false);
  }
});

test("returns a session handle instead of waiting on inherited descendant stdio", async (t) => {
  const root = temporaryRoot(t);
  const setup = tools(root);
  const startedAt = Date.now();
  const outcome = await setup.execute("session", "terminal_exec", {
    command: "node -e \"const {spawn}=require('node:child_process'); const child=spawn(process.execPath,['-e','setTimeout(()=>{},15000)'],{stdio:'inherit'}); child.unref();\"",
    cwd: root,
    yield_time_ms: 1_000,
  });
  assert.equal(outcome.kind, "returned");
  assert.match(outcome.result.terminalSessionId, /^terminal_/);
  assert.ok(Date.now() - startedAt < 3_000, 'yield must not wait for a 15-second descendant');
  // A cold Windows shell may still be starting at the yield boundary. Poll the
  // terminal fact instead of requiring process startup to fit in one second.
  let completed = outcome;
  const deadline = Date.now() + 5_000;
  while (completed.result.state === 'running' && Date.now() < deadline) {
    completed = await setup.execute('session', 'terminal_poll', { session_id: outcome.result.terminalSessionId, yield_time_ms: 1000 });
  }
  assert.equal(completed.result.state, 'exited');
  assert.equal(completed.result.exitCode, 0);
});

test("writes to and explicitly stops persistent terminal sessions", async (t) => {
  const root = temporaryRoot(t);
  const setup = tools(root);
  const interactive = await setup.execute("session", "terminal_exec", {
    command: "node -e \"process.stdin.once('data',d=>{process.stdout.write(d);process.exit(0)})\"",
    cwd: root,
    yield_time_ms: 100,
  });
  assert.equal(interactive.result.state, "running");
  const written = await setup.execute("session", "terminal_write", {
    session_id: interactive.result.terminalSessionId,
    chars: "hello terminal\\n",
    yield_time_ms: 1_000,
  });
  assert.equal(written.kind, "returned");
  let interactiveCompleted = written;
  let output = written.result.stdout;
  const deadline = Date.now() + 5_000;
  while (interactiveCompleted.result.state === 'running' && Date.now() < deadline) {
    interactiveCompleted = await setup.execute("session", "terminal_poll", {
        session_id: interactive.result.terminalSessionId,
        yield_time_ms: 1_000,
      });
    output += interactiveCompleted.result.stdout;
  }
  assert.match(output, /hello terminal/);
  assert.equal(interactiveCompleted.result.state, "exited");

  const persistent = await setup.execute("session", "terminal_exec", {
    command: "node -e \"setInterval(()=>{},1000)\"",
    cwd: root,
    yield_time_ms: 100,
  });
  assert.equal(persistent.result.state, "running");
  const listed = await setup.execute("session", "terminal_list", {});
  assert.equal(listed.kind, "returned");
  assert.ok(listed.result.sessions.some(
    (item) => item.terminalSessionId === persistent.result.terminalSessionId,
  ));
  const stopped = await setup.execute("session", "terminal_stop", {
    session_id: persistent.result.terminalSessionId,
  });
  assert.equal(stopped.kind, "returned");
  assert.equal(stopped.result.state, "stopped");
  const afterStop = await setup.execute("session", "terminal_list", {});
  assert.equal(afterStop.result.sessions.length, 0);
});

test("full control stops an owned terminal without publishing a permission request", async (t) => {
  const root = temporaryRoot(t);
  const setup = tools(root);
  const metadata = { permissionMode: "all_free", projectDir: root };
  const persistent = await setup.execute("session", "terminal_exec", {
    command: "node -e \"setInterval(()=>{},1000)\"",
    cwd: root,
    yield_time_ms: 100,
  }, metadata);
  assert.equal(persistent.kind, "returned");
  assert.equal(persistent.result.state, "running");

  const permissionRequestsBeforeStop = setup.permissionRequestCount;
  const stopped = await setup.execute("session", "terminal_stop", {
    session_id: persistent.result.terminalSessionId,
  }, metadata);

  assert.equal(stopped.kind, "returned");
  assert.equal(stopped.result.state, "stopped");
  assert.equal(setup.permissionRequestCount, permissionRequestsBeforeStop);
});

test("keeps a spawned terminal session available when the waiting Tool is cancelled", async (t) => {
  const root = temporaryRoot(t);
  const setup = tools(root);
  const controller = new AbortController();
  const execution = setup.execute("session", "terminal_exec", {
    command: "node -e \"setInterval(()=>{},1000)\"",
    cwd: root,
    yield_time_ms: 5_000,
  }, {}, controller.signal);
  setTimeout(() => controller.abort(), 100);
  const cancelled = await execution;
  assert.equal(cancelled.kind, "cancelled");

  const listed = await setup.execute("session", "terminal_list", {});
  assert.equal(listed.kind, "returned");
  assert.equal(listed.result.sessions.length, 1);
  const stopped = await setup.execute("session", "terminal_stop", {
    session_id: listed.result.sessions[0].terminalSessionId,
  });
  assert.equal(stopped.kind, "returned");
  assert.equal(stopped.result.state, "stopped");
});

test("a verified collector cannot leave a terminal running after its sample window", async t => {
  const root = temporaryRoot(t), setup = tools(root);
  const result = await setup.execute('collector', 'terminal_exec', {
    command: 'node -e "setInterval(()=>{},1000)"', cwd: root, yield_time_ms: 100,
  }, { eventCollector: true });
  assert.equal(result.kind, 'failed');
  assert.match(result.error.message, /verified wait window/);
  const listed = await setup.execute('collector', 'terminal_list', {});
  assert.deepEqual(listed.result.sessions, []);
});

test("uses absolute filesystem paths safely when a Turn has no workspace", async (t) => {
  const external = temporaryRoot(t);
  const path = join(external, "desktop-file.txt");
  const registry = new ToolRegistry();
  registerWorkspaceTools(registry, new WorkspaceObservationStore());
  const permissionRequests = [];
  const coordinator = new ToolExecutionCoordinator({
    registry,
    permissions: {
      async request(input) {
        permissionRequests.push(input);
        return {
          protocol: "bush.runtime_permission_answer.v1",
          permissionId: `permission_${permissionRequests.length}`,
          answerId: `answer_${permissionRequests.length}`,
          decision: "allow_once",
          grantedCapabilityIds: input.capabilityIds,
        };
      },
    },
  });

  const written = await coordinator.execute(
    call("write_file", { path, content: "hello world" }),
    identity("session"),
    undefined,
    turn(registry, undefined, {}),
  );
  assert.equal(written.kind, "returned");
  assert.equal(readFileSync(path, "utf8"), "hello world");
  assert.deepEqual(permissionRequests[0].targets, [{ kind: "filesystem_path", value: realpathSync.native(path) }]);
  assert.deepEqual(permissionRequests[0].scope, { mode: "ask_for_approval", roots: [] });

  const relative = await coordinator.execute(
    call("write_file", { path: "relative.txt", content: "blocked" }),
    { ...identity("session"), ordinal: 1 },
    undefined,
    turn(registry, undefined, {}),
  );
  assert.equal(relative.kind, "failed");
  assert.match(relative.error.message, /Relative paths require a workspaceDir/);
});

test("canonicalizes a linked workspace root and rejects a linked escape", async (t) => {
  const parent = temporaryRoot(t);
  const realWorkspace = temporaryRoot(t);
  const external = temporaryRoot(t);
  const linkedWorkspace = join(parent, "workspace-link");
  const linkedExternal = join(realWorkspace, "external-link");
  symlinkSync(realWorkspace, linkedWorkspace, process.platform === "win32" ? "junction" : "dir");
  symlinkSync(external, linkedExternal, process.platform === "win32" ? "junction" : "dir");
  const inside = join(realWorkspace, "inside.txt");
  const outside = join(external, "outside.txt");
  writeFileSync(inside, "inside");
  writeFileSync(outside, "outside");
  const registry = new ToolRegistry();
  registerWorkspaceTools(registry, new WorkspaceObservationStore());
  const requests = [];
  const coordinator = new ToolExecutionCoordinator({
    registry,
    permissions: {
      async request(input) {
        requests.push(input);
        return {
          protocol: "bush.runtime_permission_answer.v1",
          permissionId: `permission_${requests.length}`,
          answerId: `answer_${requests.length}`,
          decision: "allow_once",
          grantedCapabilityIds: input.capabilityIds,
        };
      },
    },
  });

  const insideOutcome = await coordinator.execute(
    call("read_file", { path: "inside.txt" }),
    identity("session"),
    undefined,
    turn(registry, linkedWorkspace, {}),
  );
  assert.equal(insideOutcome.kind, "returned");
  assert.equal(requests.length, 0);

  const escapeOutcome = await coordinator.execute(
    call("read_file", { path: join("external-link", "outside.txt") }),
    { ...identity("session"), ordinal: 1 },
    undefined,
    turn(registry, linkedWorkspace, {}),
  );
  assert.equal(escapeOutcome.kind, "returned");
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].targets, [{ kind: "filesystem_path", value: realpathSync.native(outside) }]);
  assert.equal(requests[0].scope.mode, "ask_for_approval");
  assert.equal(requests[0].scope.roots.length, 1);
});

test("binds external path approval to the exact requested capability", async (t) => {
  const workspace = temporaryRoot(t);
  const external = temporaryRoot(t);
  const path = join(external, "outside.txt");
  writeFileSync(path, "outside");
  let permissionRequest;
  const registry = new ToolRegistry();
  registerWorkspaceTools(registry, new WorkspaceObservationStore());
  const coordinator = new ToolExecutionCoordinator({
    registry,
    permissions: {
      async request(input) {
        permissionRequest = input;
        return {
          protocol: "bush.runtime_permission_answer.v1",
          permissionId: "permission_1",
          answerId: "answer_1",
          decision: "allow_once",
          grantedCapabilityIds: input.capabilityIds,
        };
      },
    },
  });
  const outcome = await coordinator.execute(
    call("read_file", { path }),
    identity("session"),
    undefined,
    turn(registry, workspace, {}),
  );
  assert.equal(outcome.kind, "returned");
  assert.deepEqual(permissionRequest.targets, [{ kind: "filesystem_path", value: realpathSync.native(path) }]);
  assert.equal(permissionRequest.capabilityIds.length, 1);
});

function tools(workspace) {
  const registry = new ToolRegistry();
  registerWorkspaceTools(registry, new WorkspaceObservationStore());
  let ordinal = 0;
  let permissionRequestCount = 0;
  const coordinator = new ToolExecutionCoordinator({
    registry,
    permissions: {
      async request(input) {
        permissionRequestCount += 1;
        return {
          protocol: "bush.runtime_permission_answer.v1",
          permissionId: `permission_${Math.random()}`,
          answerId: `answer_${Math.random()}`,
          decision: "allow_once",
          grantedCapabilityIds: input.capabilityIds,
        };
      },
    },
  });
  return {
    registry,
    get permissionRequestCount() {
      return permissionRequestCount;
    },
    execute(sessionId, name, input, metadata = {}, signal) {
      return coordinator.execute(
        call(name, input),
        { ...identity(sessionId), ordinal: ordinal++ },
        signal,
        turn(registry, workspace, metadata),
      );
    },
  };
}

function call(name, input) {
  return {
    protocol: "bush.tool_call.v1",
    id: `call_${name}_${Math.random()}`,
    name,
    argumentsText: JSON.stringify(input),
  };
}

function identity(sessionId) {
  return { requestId: "request", sessionId, turnId: "turn", round: 1, ordinal: 0 };
}

function turn(registry, workspaceDir, metadata) {
  const permissionMode = metadata.permissionMode ?? "ask_for_approval";
  const requestMetadata = { ...metadata };
  delete requestMetadata.permissionMode;
  return {
    request: {
      protocol: "bush.model_request.v1",
      requestId: "request",
      sessionId: "session",
      turnId: "turn",
      model: "model",
      messages: [],
      tools: registry.definitions(),
      permissionMode,
      metadata: { workspaceDir, ...requestMetadata },
    },
    contextMessages: [],
  };
}

function temporaryRoot(t) {
  const root = mkdtempSync(join(tmpdir(), "cardbush-workspace-tools-"));
  t.after(() => {
    assert.equal(dirname(resolve(root)), resolve(tmpdir()));
    assert.ok(parse(root).base.startsWith('cardbush-workspace-tools-'));
    // Windows can briefly retain a stopped shell's working-directory handle.
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return root;
}
