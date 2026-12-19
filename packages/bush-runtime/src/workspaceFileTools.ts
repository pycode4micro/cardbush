import { randomUUID } from 'node:crypto';
import { fileAction, patchAction } from './workspaceToolAction.js';
import { dirname } from 'node:path';
import type { CommandSandboxConfiguration } from './commandSandboxPolicy.js';
import { runtimeExclusiveResources } from './exclusiveResources.js';
import { projectFileSourceResult } from './fileSourceReceipt.js';
import { isSkillReadResource } from './skillTools.js';
import { withToolFailureFacts } from './toolFailureFacts.js';
import type { ToolAdmissionContext, ToolHandlerContext, ToolRegistration, ToolRegistry } from './toolRegistry.js';
import { renderTextFields } from './toolResultText.js';
import { authorizePath, normalizeIdentity, resolveToolPath, workspaceRoot } from './workspaceAccessPolicy.js';
import { createDisplayDiff } from './workspaceDiff.js';
import { workspaceEditRecoveryError } from './workspaceEditRecovery.js';
import { bindWorkspaceFileAuthorization, createWorkspaceParent, writeWorkspaceFile as writeFile, unlinkWorkspaceFile as unlink } from './workspaceFileAccess.js';
import { assertInProcessFileSize, readFileBounded, readFileLineRange, type FileLineRange } from './workspaceFileRead.js';
import { assertObservedIfExisting, digest, optionalBytes, type WorkspaceObservationStore } from './workspaceFileRevisions.js';
import { applyFilePatch, parseWorkspacePatch, type FilePatch } from './workspacePatch.js';
import { searchWorkspaceContent, type WorkspaceSearchInput as SearchInput } from './workspaceSearch.js';
import { routeWorkspaceTool, workspaceFileResources, type RemoteWorkspaceBridge } from './workspaceToolRouting.js';
import { booleanValue, objectInput, objectSchema, requiredString, stringValue, workspaceToolManifest as manifest } from './workspaceToolSupport.js';
import { workspaceWriteFailure } from './workspaceWriteFailure.js';
import { userDirectories } from './userDirectories.js';

interface PathInput { path: string }
interface ReadFileInput extends PathInput { encoding: BufferEncoding; range?: FileLineRange }
interface WriteFileInput extends PathInput { content: string; encoding: BufferEncoding }
interface EditFileInput extends PathInput {
  oldText: string;
  range?: { start: number; end: number; sha256: string };
  newText: string;
  replaceAll: boolean;
  encoding: BufferEncoding;
}

export interface WorkspaceFileToolOptions {
  createChangeId?: () => string;
  ownsFileVersion?: (sessionId: string, path: string) => Promise<boolean>;
  remote?: RemoteWorkspaceBridge;
  commandSandbox: CommandSandboxConfiguration;
}

export function registerWorkspaceFileTools(registry: ToolRegistry, observations: WorkspaceObservationStore, options: WorkspaceFileToolOptions): void {
  const createChangeId = options.createChangeId ?? (() => 'change_' + randomUUID());
  const searches = new Map<string, Promise<Awaited<ReturnType<typeof searchWorkspaceContent>>>>();
  const { commandSandbox } = options;

  const acquireWrites = (context: ToolAdmissionContext<unknown>, paths: string[]) => {
    return runtimeExclusiveResources.acquire(context.sessionId, dirname(paths[0]!), [], 'workspace_resource_busy',
      { paths, guardUnscoped: true, sessionId: context.sessionId });
  };

  function registerFile<T extends PathInput>(registration: ToolRegistration<T>, { skillRead = false, lock = true } = {}) {
    if (registry.resolve(registration.definition.name)) return;
    const authorize = registration.authorize;
    if (skillRead && authorize) {
      registration = { ...registration, authorize: async context => {
        const decision = await authorize(context);
        return decision.kind === 'ask' && await isSkillReadResource(registry, context, context.input.path)
          ? { kind: 'allow' as const } : decision;
      } };
    }
    const guarded = bindWorkspaceFileAuthorization(registration, commandSandbox.linuxExecutable);
    const routed = routeWorkspaceTool(guarded, options.remote);
    if (lock) {
      routed.parallelSafe = true;
      routed.resources = context => workspaceFileResources(context, registration.manifest.mutating);
    }
    registry.register({ ...routed, describeAction: registration.describeAction ?? (input => fileAction({ path: input.path })),
      displayTitleAliases: ['_display_title'] });
  }

  if (!registry.resolve('apply_patch')) registry.register<{ files: FilePatch[] }>(bindWorkspaceFileAuthorization({
    displayTitleAliases: ['_display_title', 'title'],
    describeAction: patchAction,
    definition: { name: 'apply_patch', description: 'Apply related UTF-8 file changes as one preflighted local-workspace batch. Use *** Begin Patch, *** Add/Update/Delete File: path, optional *** Move to: path, @@ hunks with space/context, -/removed and +/added lines, then *** End Patch. Existing files must first be read at their current revision; contexts must match uniquely. Every path is authorized and every change keeps review/undo evidence. Validation failure writes nothing; I/O failure attempts rollback and reports any surviving changes. SSH workspaces use their existing read_file/write_file/edit_file tools.', inputSchema: objectSchema({ patch: { type: 'string', minLength: 1, maxLength: 2097152 } }, ['patch']) },
    manifest: manifest('filesystem.patch', 'filesystem_change', true), parallelSafe: true,
    decodeInput: value => {
      if (!value || typeof value !== 'object' || Array.isArray(value) || typeof (value as { patch?: unknown }).patch !== 'string')
        throw new Error('apply_patch requires the patch string in the "patch" field.');
      if (Object.keys(value).some(key => key !== 'patch'))
        throw new Error('Unexpected apply_patch argument. Only "patch" and the outer "display_title" are supported.');
      return { files: parseWorkspacePatch((value as { patch: string }).patch) };
    },
    authorize: async context => {
      if ([context.turn?.request.metadata.workspaceDir, context.turn?.request.metadata.projectDir, context.turn?.request.metadata.sessionWorkspaceDir].some(root => typeof root === 'string' && root.startsWith('ssh:'))) throw new Error('Multi-file patch currently requires a local workspace; use the SSH file tools.');
      const requests = [];
      for (const file of context.input.files) for (const path of [file.path, ...(file.moveTo ? [file.moveTo] : [])]) {
        const admission = await authorizePath('write')({ ...context, input: { path } });
        if (admission.kind === 'ask') requests.push(admission.request);
      }
      return requests.length ? { kind: 'ask' as const, request: { reason: 'Apply the related file changes.', actions: ['write'],
        targets: requests.flatMap(request => request.targets), capabilityIds: requests.flatMap(request => request.capabilityIds),
        requiresHuman: requests.some(request => request.requiresHuman),
        outsideParentScope: requests.some(request => request.outsideParentScope) } } : { kind: 'allow' as const };
    },
    resources: async context => Promise.all(context.input.files.flatMap(file => [file.path, ...(file.moveTo ? [file.moveTo] : [])]).map(async path =>
      ({ key: `file:${normalizeIdentity(await resolveToolPath(context, path, true))}`, mode: 'write' as const }))),
    execute: async context => {
      const changes: Array<{ path: string; before?: Buffer; after?: Buffer; versioned: boolean }> = [], applied: typeof changes = [];
      let release: (() => void) | undefined;
      const identities = new Set<string>();
      const stage = async (path: string, before: Buffer | undefined, after: Buffer | undefined) => {
        const identity = normalizeIdentity(path);
        if (identities.has(identity)) throw new Error('Each path may appear only once in a patch, including move targets.');
        identities.add(identity);
        assertObservedIfExisting(context, observations, path, before);
        changes.push({ path, before, after, versioned: await options.ownsFileVersion?.(context.sessionId, path) ?? false });
        if (changes.reduce((size, change) => size + (change.before?.length ?? 0) + (change.after?.length ?? 0), 0) > 32 * 1024 * 1024) throw new Error('Patch staging exceeds 32 MiB. Split this into smaller related batches.');
      };
      const same = (a?: Buffer, b?: Buffer) => a === undefined ? b === undefined : b !== undefined && a.equals(b);
      const write = async (path: string, bytes?: Buffer, create = false) => {
        if (bytes === undefined) await unlink(path);
        else { await createWorkspaceParent(path); await writeFile(path, bytes, create ? { flag: 'wx' } : undefined); }
      };
      const receipt = async (change: typeof changes[number], recordRevision: boolean) => {
        if (recordRevision) {
          if (change.after) await observations.record(context.sessionId, change.path, digest(change.after), workspaceRoot(context));
          else observations.forgetWriterRevision(context.sessionId, change.path);
        }
        return changeResult(context, change.path, change.before, change.after, !change.after ? 'deleted' : change.before ? 'modified' : 'added', 'utf8', createChangeId(), change.versioned);
      };
      try {
        const entries = await Promise.all(context.input.files.map(async file => ({ file,
          path: await resolveToolPath(context, file.path, true),
          target: file.moveTo ? await resolveToolPath(context, file.moveTo, true) : undefined })));
        release = acquireWrites(context, entries.flatMap(({ path, target }) => target ? [path, target] : [path]));
        // Validate all content, paths and revisions before the first filesystem mutation.
        for (const { file, path, target } of entries) {
          context.signal?.throwIfAborted();
          const before = await optionalBytes(path);
          if (file.kind === 'add' ? before !== undefined : before === undefined) throw new Error(`Patch ${file.kind} target ${file.path} has an unexpected existence state.`);
          if (before?.includes(0)) throw new Error('apply_patch requires UTF-8 text without NUL bytes. Use an encoding-aware file tool for this file.');
          const content = before ? new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(before) : '';
          const after = file.kind === 'delete' ? undefined : Buffer.from(applyFilePatch(file, content), 'utf8');
          if (after) assertInProcessFileSize(after.length);
          if (target) {
            if (await optionalBytes(target)) throw new Error('Move target already exists.');
            await stage(path, before, undefined); await stage(target, undefined, after);
          } else await stage(path, before, after);
        }
        for (const change of changes) {
          context.signal?.throwIfAborted();
          if (!same(await optionalBytes(change.path), change.before))
            throw Object.assign(Error(`File changed during patch preflight: ${change.path}`), { code: 'workspace_revision_conflict', details: { path: change.path } });
          // Include the in-progress write in recovery if its commit receipt is lost.
          applied.push(change); await write(change.path, change.after, change.before === undefined);
        }
        return { applied: true, files: await Promise.all(changes.map(change => receipt(change, true))) };
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'workspace_resource_busy')
          throw withToolFailureFacts(error, { dispatch: 'not_started', effects: 'none', result: 'known' });
        const remaining: string[] = [];
        for (const change of applied.reverse()) {
          try {
            const current = await optionalBytes(change.path);
            if (same(current, change.before)) continue;
            if (!same(current, change.after)) { remaining.push(change.path); continue; }
            await write(change.path, change.before, current === undefined);
          } catch { remaining.push(change.path); }
        }
        // Keep evidence for any partial write or externally changed path; never overwrite it blindly.
        for (const path of remaining) { const change = changes.find(item => item.path === path)!; await receipt({ ...change, after: await optionalBytes(path) }, false); }
        const conflict = error instanceof Error && 'code' in error &&
          ['workspace_revision_conflict', 'workspace_revision_not_observed'].includes(String(error.code)) ? String(error.code) : undefined;
        const failure = Object.assign(new Error(`${error instanceof Error ? error.message : String(error)}${remaining.length ? ' Some paths could not be rolled back; inspect recorded changes before retrying.' : applied.length ? ' All applied changes were rolled back.' : ' No files were changed.'}`), { code: remaining.length ? 'patch_partial_failure' : conflict ?? 'patch_not_applied', details: { remaining_paths: remaining, rolled_back: applied.length > 0 && !remaining.length } });
        // Only preflight proves no mutation was attempted. A rollback may leave
        // directories or other effects, so retain conservative facts after writes.
        throw applied.length ? failure : withToolFailureFacts(failure, { effects: 'none', result: 'known' });
      } finally { release?.(); }
    },
  }, commandSandbox.linuxExecutable));

  if (!registry.resolve('get_user_directories')) registry.register({
    definition: { name: 'get_user_directories', description: 'Resolve the current Runtime host account home, desktop and documents paths using OS metadata, including redirected Windows folders. Use before moving a file to the user desktop; sandbox HOME/USERPROFILE identifies a private task profile. This local metadata lookup grants no file access. Unavailable paths are reported explicitly.', inputSchema: objectSchema({}, []) },
    manifest: manifest('filesystem.read', 'observation', false),
    parallelSafe: true,
    decodeInput: () => ({}),
    authorize: () => ({ kind: 'allow' }),
    execute: context => userDirectories(context.signal),
  });

  registerFile({
    definition: {
      name: "read_file",
      description: "Read one file exactly. Prefer start_line and line_count for large files; lines are 1-based, original line endings are preserved, and the SHA-256 revision always covers the entire file. A ranged read returns total_lines and next_start_line; start_line alone reads up to 200 lines. Omit both range arguments for complete content. Use an absolute path when the Turn has no workspace.",
      inputSchema: objectSchema({
        path: { type: "string", minLength: 1 },
        encoding: { type: "string", default: "utf8" },
        start_line: { type: "integer", minimum: 1, description: "First line to read, inclusive. Defaults to 1 when line_count is supplied." },
        line_count: { type: "integer", minimum: 1, description: "Maximum lines to return. Defaults to 200 when start_line is supplied." },
      }, ["path"]),
    },
    manifest: manifest("filesystem.read", "observation", false),
    eventRead: true,
    parallelSafe: true,
    decodeInput: decodeRead,
    describeAction: fileAction,
    renderModelResult: (result) => renderTextFields(result, ["content"]),
    projectModelResult: projectFileSourceResult,
    authorize: authorizePath("read"),
    execute: async (context: ToolHandlerContext<ReadFileInput>) => {
      const path = await resolveToolPath(context, context.input.path);
      try {
        if (context.input.range) {
          const result = await readFileLineRange(path, context.input.encoding, context.input.range, context.signal);
          await observations.record(context.sessionId, path, result.sha256, workspaceRoot(context));
          return { path, ...result };
        }
        const bytes = await readFileBounded(path, context.signal);
        const sha256 = digest(bytes);
        await observations.record(context.sessionId, path, sha256, workspaceRoot(context));
        return { path, sha256, content: bytes.toString(context.input.encoding) };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') observations.forgetWriterRevision(context.sessionId, path);
        throw error;
      }
    },
  }, { skillRead: true });

  registerFile({
    definition: {
      name: "search_file_content",
      description: "Prefer this bounded search over recursive shell grep for local file content. Start with a narrow path and globs; use output_mode=files to locate files before reading relevant lines. Dependency/cache directories are pruned before traversal unless include_dependencies=true. Defaults: 100 lines/files, 64 KiB, 10 seconds. Partial results set complete=false with a limitReason; do not interpret them as no other matches. Identical in-flight searches in this turn share one execution. Matching lines use path:line:column:text; context lines use path-line-text, without duplicate overlapping context.",
      inputSchema: objectSchema({
        query: { type: "string", minLength: 1 },
        path: { type: "string", minLength: 1 },
        regex: { type: "boolean", default: false },
        globs: { type: "array", items: { type: "string" }, default: [] },
        context_before: { type: "integer", minimum: 0, maximum: 100, default: 0 },
        context_after: { type: "integer", minimum: 0, maximum: 100, default: 0 },
        output_mode: { type: 'string', enum: ['lines', 'files'], default: 'lines' },
        max_results: { type: 'integer', minimum: 1, maximum: 10000, default: 100, description: 'Maximum returned lines (including context) or file paths.' },
        max_output_bytes: { type: 'integer', minimum: 1024, maximum: 2097152, default: 65536 },
        timeout_ms: { type: 'integer', minimum: 100, maximum: 60000, default: 10000 },
        include_dependencies: { type: 'boolean', default: false },
      }, ["query", "path"]),
    },
    manifest: manifest("filesystem.search", "observation", false),
    eventRead: true,
    parallelSafe: true,
    decodeInput: decodeSearch,
    renderModelResult: (result) => renderTextFields(result, ["output"]),
    authorize: authorizePath("read"),
    execute: async (context: ToolHandlerContext<SearchInput>) => {
      const path = await resolveToolPath(context, context.input.path);
      const key = JSON.stringify([context.sessionId, context.turnId, { ...context.input, path: normalizeIdentity(path) }]);
      const running = searches.get(key);
      if (running) return { ...await running, reused: true };
      const execution = searchWorkspaceContent(path, context.input, workspaceRoot(context) ?? dirname(path), context.signal);
      searches.set(key, execution);
      try { return await execution; }
      finally { searches.delete(key); }
    },
  }, { skillRead: true, lock: false });

  registerFile({
    definition: {
      name: "write_file",
      description: "Create or replace one file. Existing files must have been read at their current SHA-256 revision first. Use an absolute path when the Turn has no workspace. Reuse the successful receipt for SHA-256, bytes and, for text encodings, total lines. For later content inspection use read_file in the same workspace. Full review and revert evidence is stored separately by Runtime.",
      inputSchema: objectSchema({
        path: { type: "string", minLength: 1 },
        content: { type: "string" },
        encoding: { type: "string", default: "utf8" },
      }, ["path", "content"]),
    },
    manifest: manifest("filesystem.write", "filesystem_change", true),
    decodeInput: decodeWrite,
    authorize: authorizePath("write"),
    execute: async (context: ToolHandlerContext<WriteFileInput>) => {
      const path = await resolveToolPath(context, context.input.path, true);
      const release = acquireWrites(context, [path]);
      try {
        assertInProcessFileSize(Buffer.byteLength(context.input.content, context.input.encoding));
        const before = await optionalBytes(path);
        assertObservedIfExisting(context, observations, path, before);
        const versioned = await options.ownsFileVersion?.(context.sessionId, path) ?? false;
        await createWorkspaceParent(path);
        const after = Buffer.from(context.input.content, context.input.encoding);
        await writeFile(path, after);
        const afterHash = digest(after);
        await observations.record(context.sessionId, path, afterHash, workspaceRoot(context));
        return changeResult(
          context,
          path,
          before,
          after,
          before ? "modified" : "added",
          context.input.encoding,
          createChangeId(),
          versioned,
        );
      } finally {
        release();
      }
    },
  });

  registerFile({
    definition: {
      name: "edit_file",
      description: "Edit one previously read file. Use old_text for exact unique replacement, or start_line/end_line (1-based inclusive) with expected_sha256 from read_file to replace complete lines, including their line endings, with new_text. Do not combine modes. Stale revisions and ambiguous matches fail without writing. After a match failure, inspect with read_file and use a unique match or version-checked line range instead of repeating the same edit. Full review/revert evidence is stored by Runtime.",
      inputSchema: objectSchema({
        path: { type: "string", minLength: 1 },
        old_text: { type: "string", minLength: 1 },
        start_line: { type: "integer", minimum: 1 },
        end_line: { type: "integer", minimum: 1 },
        expected_sha256: { type: "string", pattern: "^[a-fA-F0-9]{64}$" },
        new_text: { type: "string" },
        replace_all: { type: "boolean", default: false },
        encoding: { type: "string", default: "utf8" },
      }, ["path", "new_text"]),
    },
    manifest: manifest("filesystem.edit", "filesystem_change", true),
    decodeInput: decodeEdit,
    authorize: authorizePath("write"),
    execute: async (context: ToolHandlerContext<EditFileInput>) => {
      const path = await resolveToolPath(context, context.input.path);
      const release = acquireWrites(context, [path]);
      try {
        const before = await readFileBounded(path, context.signal);
        assertObservedIfExisting(context, observations, path, before);
        const versioned = await options.ownsFileVersion?.(context.sessionId, path) ?? false;
        const source = before.toString(context.input.encoding);
        let oldText = context.input.oldText, rangeOffsets: { start: number; end: number } | undefined;
        if (context.input.range) {
          const range = context.input.range;
          if (digest(before) !== range.sha256) throw workspaceWriteFailure(
            workspaceEditRecoveryError('workspace_revision_mismatch', 'expected_sha256 differs from the current file.'), 'validation_rejected', path);
          const lines = source.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) ?? [];
          if (range.end > lines.length) throw workspaceWriteFailure(
            workspaceEditRecoveryError('edit_line_range_invalid', `File has ${lines.length} lines; the range is outside it.`), 'validation_rejected', path);
          const start = lines.slice(0, range.start - 1).join('').length;
          const end = start + lines.slice(range.start - 1, range.end).join('').length;
          rangeOffsets = { start, end };
          oldText = source.slice(start, end);
        }
        const count = rangeOffsets ? 1 : occurrences(source, oldText);
        if (count === 0) {
          throw workspaceWriteFailure(workspaceEditRecoveryError(
            "edit_old_text_not_found",
            "old_text was not found in the current file revision.",
          ), 'validation_rejected', path);
        }
        if (!context.input.replaceAll && count !== 1) {
          throw workspaceWriteFailure(workspaceEditRecoveryError(
            "edit_old_text_ambiguous",
            `old_text matched ${count} times; the target is ambiguous.`,
          ), 'validation_rejected', path);
        }
        const replacements = context.input.replaceAll ? count : 1;
        assertInProcessFileSize(before.length + replacements * (
          Buffer.byteLength(context.input.newText, context.input.encoding) - Buffer.byteLength(oldText, context.input.encoding)
        ));
        const next = rangeOffsets ? source.slice(0, rangeOffsets.start) + context.input.newText + source.slice(rangeOffsets.end)
          : context.input.replaceAll ? source.replaceAll(oldText, () => context.input.newText)
          : source.replace(oldText, () => context.input.newText);
        assertInProcessFileSize(Buffer.byteLength(next, context.input.encoding));
        const after = Buffer.from(next, context.input.encoding);
        await writeFile(path, after);
        const afterHash = digest(after);
        await observations.record(context.sessionId, path, afterHash, workspaceRoot(context));
        return changeResult(
          context,
          path,
          before,
          after,
          "modified",
          context.input.encoding,
          createChangeId(),
          versioned,
        );
      } finally {
        release();
      }
    },
  });
}

function changeResult(
  context: ToolHandlerContext<unknown>,
  path: string,
  before: Buffer | undefined,
  after: Buffer | undefined,
  status: "added" | "modified" | "deleted",
  encoding: BufferEncoding,
  changeId: string,
  versioned: boolean,
): Record<string, unknown> {
  const beforeText = before?.toString(encoding) ?? "";
  const afterText = after?.toString(encoding) ?? '';
  const diff = createDisplayDiff(beforeText, afterText);
  const change = {
      change_id: changeId,
      path,
      status,
      additions: diff.additions,
      deletions: diff.deletions,
      ...(before ? { before_hash: digest(before) } : {}),
      ...(after ? { after_hash: digest(after) } : {}),
      metadata: {
        ...(before && !versioned ? { beforeContentBase64: before.toString("base64") } : {}),
        workspaceVersioned: versioned,
        diff: diff.text,
      },
  };
  context.recordWorkspaceChange(change);
  return {
    path,
    status,
    ...(after ? { sha256: change.after_hash, bytes: after.byteLength,
      ...(isTextEncoding(encoding) ? { total_lines: diff.totalLines } : {}) } : {}),
    change_id: change.change_id,
    additions: change.additions,
    deletions: change.deletions,
  };
}

function decodeRead(input: unknown): ReadFileInput {
  const object = objectInput(input);
  const fileEncoding = encoding(object.encoding);
  let range: FileLineRange | undefined;
  if (object.start_line !== undefined || object.line_count !== undefined) {
    const startLine = object.start_line === undefined ? 1 : object.start_line;
    const lineCount = object.line_count === undefined ? 200 : object.line_count;
    if (!Number.isSafeInteger(startLine) || Number(startLine) < 1 ||
        !Number.isSafeInteger(lineCount) || Number(lineCount) < 1 ||
        Number(startLine) > Number.MAX_SAFE_INTEGER - (Number(lineCount) - 1)) {
      throw new Error("start_line and line_count must be positive safe integers with a safe range end.");
    }
    if (!isTextEncoding(fileEncoding)) {
      throw new Error("Line ranges require a text encoding, not hex or base64.");
    }
    range = { startLine: Number(startLine), lineCount: Number(lineCount) };
  }
  return { path: requiredString(object.path, "path"), encoding: fileEncoding, ...(range ? { range } : {}) };
}

function decodeWrite(input: unknown): WriteFileInput {
  const object = objectInput(input);
  return {
    path: requiredString(object.path, "path"),
    content: stringValue(object.content, "content"),
    encoding: encoding(object.encoding),
  };
}

function decodeEdit(input: unknown): EditFileInput {
  const object = objectInput(input);
  let range: EditFileInput['range'];
  if (object.start_line !== undefined || object.end_line !== undefined || object.expected_sha256 !== undefined) {
    if (object.old_text !== undefined || object.replace_all !== undefined) throw new Error('Do not combine line ranges with old_text or replace_all.');
    if (!Number.isSafeInteger(object.start_line) || Number(object.start_line) < 1 || !Number.isSafeInteger(object.end_line) || Number(object.end_line) < Number(object.start_line) || typeof object.expected_sha256 !== 'string' || !/^[a-f\d]{64}$/i.test(object.expected_sha256)) throw new Error('Line edits require start_line <= end_line and expected_sha256 from read_file.');
    if (['hex', 'base64', 'base64url'].includes(encoding(object.encoding))) throw new Error('Line ranges require a text encoding.');
    range = { start: Number(object.start_line), end: Number(object.end_line), sha256: object.expected_sha256.toLowerCase() };
  }
  return {
    path: requiredString(object.path, "path"),
    oldText: range ? '' : requiredString(object.old_text, "old_text", false),
    ...(range ? { range } : {}),
    newText: stringValue(object.new_text, "new_text"),
    replaceAll: booleanValue(object.replace_all, false),
    encoding: encoding(object.encoding),
  };
}

function decodeSearch(input: unknown): SearchInput {
  const object = objectInput(input);
  const contextLines = (value: unknown) => {
    if (value === undefined) return 0;
    if (!Number.isInteger(value) || Number(value) < 0 || Number(value) > 100) throw new Error('Search context must be an integer between 0 and 100.');
    return Number(value);
  };
  const budget = (name: string, fallback: number, min: number, max: number) => {
    const value = object[name] ?? fallback;
    if (!Number.isInteger(value) || Number(value) < min || Number(value) > max) throw new Error(`${name} must be an integer between ${min} and ${max}.`);
    return Number(value);
  };
  if (object.output_mode !== undefined && !['lines', 'files'].includes(String(object.output_mode))) throw new Error('output_mode must be lines or files.');
  return {
    query: requiredString(object.query, "query", false),
    path: requiredString(object.path, "path"),
    regex: booleanValue(object.regex, false),
    globs: stringArray(object.globs, "globs"),
    contextBefore: contextLines(object.context_before),
    contextAfter: contextLines(object.context_after),
    outputMode: object.output_mode === 'files' ? 'files' : 'lines',
    maxResults: budget('max_results', 100, 1, 10000),
    maxOutputBytes: budget('max_output_bytes', 65536, 1024, 2097152),
    timeoutMs: budget('timeout_ms', 10000, 100, 60000),
    includeDependencies: booleanValue(object.include_dependencies, false),
  };
}

function stringArray(value: unknown, name: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item.trim())) {
    throw new Error(`${name} must contain non-empty strings.`);
  }
  return value.map((item) => String(item));
}

function isTextEncoding(encoding: BufferEncoding) {
  return !["hex", "base64", "base64url"].includes(encoding.toLowerCase());
}

function encoding(value: unknown): BufferEncoding {
  const candidate = typeof value === "string" && value.trim() ? value.trim() : "utf8";
  if (!Buffer.isEncoding(candidate)) throw new Error(`Unsupported encoding ${candidate}.`);
  return candidate as BufferEncoding;
}

function occurrences(value: string, search: string): number {
  let count = 0;
  let offset = 0;
  while ((offset = value.indexOf(search, offset)) >= 0) {
    count += 1;
    offset += search.length;
  }
  return count;
}
