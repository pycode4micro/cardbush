import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, rename, rm, writeFile as writeState } from 'node:fs/promises';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { runtimeExclusiveResources } from './exclusiveResources.js';
import type { ToolHandlerContext } from './toolRegistry.js';
import { normalizeIdentity } from './workspaceAccessPolicy.js';
import { workspaceEditRecoveryError } from './workspaceEditRecovery.js';
import { persistAfterWorkspaceFileAccess } from './workspaceFileAccess.js';
import { publishWorkspaceObservation } from './workspacePinScheduling.js';
import { readFileBounded } from './workspaceFileRead.js';
import { workspaceWriteFailure } from './workspaceWriteFailure.js';
import { codedError } from './workspaceToolSupport.js';

interface Observation {
  sha256: string;
  observedAt: string;
}

export class WorkspaceObservationStore {
  readonly #observations = new Map<string, Map<string, Observation>>();
  readonly #projectObservations = new Map<string, Map<string, Observation>>();
  readonly #persistencePath?: string;
  #persisting: Promise<void> = Promise.resolve();

  constructor(options: { persistencePath?: string } = {}) {
    this.#persistencePath = options.persistencePath;
    if (this.#persistencePath) this.#load();
  }

  async record(sessionId: string, path: string, sha256: string, projectRoot?: string): Promise<void> {
    const session = this.#observations.get(sessionId) ?? new Map<string, Observation>();
    session.set(normalizeIdentity(path), { sha256, observedAt: new Date().toISOString() });
    this.#observations.set(sessionId, session);
    if (projectRoot) {
      const project = this.#projectObservations.get(normalizeIdentity(projectRoot)) ?? new Map<string, Observation>();
      project.set(normalizeIdentity(path), { sha256, observedAt: new Date().toISOString() });
      this.#projectObservations.set(normalizeIdentity(projectRoot), project);
      if (this.#persistencePath) await persistAfterWorkspaceFileAccess(this, () => this.#persist());
    }
  }

  matches(sessionId: string, path: string, sha256: string, inheritedSessionId?: string, projectRoot?: string): boolean {
    const identity = normalizeIdentity(path);
    return (
      this.#observations.get(sessionId)?.get(identity)?.sha256 === sha256 ||
      (inheritedSessionId
        ? this.#observations.get(inheritedSessionId)?.get(identity)?.sha256 === sha256
        : false) ||
      (projectRoot
        ? this.#projectObservations.get(normalizeIdentity(projectRoot))?.get(identity)?.sha256 === sha256
        : false)
    );
  }

  writerRevision(sessionId: string, path: string): string | undefined {
    return this.#observations.get(sessionId)?.get(normalizeIdentity(path))?.sha256;
  }

  forgetWriterRevision(sessionId: string, path: string) {
    this.#observations.get(sessionId)?.delete(normalizeIdentity(path));
  }

  acquireMutation(path: string, sessionId?: string): () => void {
    return runtimeExclusiveResources.acquire(sessionId ?? 'workspace edit', dirname(path), [path], 'workspace_resource_busy',
      { guardUnscoped: true, sessionId });
  }

  #load(): void {
    let input: unknown;
    try {
      input = JSON.parse(readFileSync(this.#persistencePath!, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw new Error(`Project cognition store is invalid: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new Error("Project cognition store must be an object.");
    }
    for (const [root, records] of Object.entries(input as Record<string, unknown>)) {
      if (!records || typeof records !== "object" || Array.isArray(records)) {
        throw new Error(`Project cognition records for ${root} are invalid.`);
      }
      const project = new Map<string, Observation>();
      for (const [path, value] of Object.entries(records as Record<string, unknown>)) {
        const item = value as Partial<Observation> | null;
        if (!item || typeof item.sha256 !== "string" || typeof item.observedAt !== "string") {
          throw new Error(`Project cognition observation for ${path} is invalid.`);
        }
        project.set(path, { sha256: item.sha256, observedAt: item.observedAt });
      }
      this.#projectObservations.set(root, project);
    }
  }

  #persist(): Promise<void> {
    const next = this.#persisting.then(() => this.#write());
    // One failed publication must not poison subsequent writes.
    this.#persisting = next.catch(() => {});
    return next;
  }

  async #write(): Promise<void> {
    const value = Object.fromEntries([...this.#projectObservations].map(([root, entries]) => [
      root,
      Object.fromEntries(entries),
    ]));
    const path = this.#persistencePath!;
    await mkdir(dirname(path), { recursive: true });
    const temporary = `${path}.tmp-${randomUUID()}`;
    try {
      await writeState(temporary, JSON.stringify(value), { encoding: 'utf8', flag: 'wx', mode: 0o600, flush: true });
      for (let attempt = 0; ; attempt++) {
        try { await publishWorkspaceObservation(dirname(path), () => rename(temporary, path)); break; }
        catch (error) {
          // An external holder can still block the rename after local pins close.
          if (attempt >= 50 || !['EBUSY', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
          await delay(100);
        }
      }
    } finally { await rm(temporary, { force: true }); }
  }
}

export function assertObservedIfExisting(
  context: ToolHandlerContext<unknown>,
  observations: WorkspaceObservationStore,
  path: string,
  bytes: Buffer | undefined,
): void {
  const expected = observations.writerRevision(context.sessionId, path);
  const current = bytes && digest(bytes);
  if (expected !== undefined && expected !== current) {
    const message = 'The file changed since this Agent last observed it. Read the current file and review the change before writing.';
    throw workspaceWriteFailure(Object.assign(Error(message), {
      code: 'workspace_revision_conflict', details: { path, expectedSha256: expected, currentSha256: current ?? null },
    }), 'validation_rejected', path);
  }
  if (current !== undefined && expected === undefined) {
    if (context.toolCall?.name === 'edit_file') {
      throw workspaceWriteFailure(workspaceEditRecoveryError(
        'workspace_revision_not_observed', 'The current file revision has not been read or has changed since it was read.'),
      'validation_rejected', path);
    }
    throw workspaceWriteFailure(codedError(
      "workspace_revision_not_observed",
      `Current file revision ${current} has not been read by this Agent; use read_file first.`,
    ), 'validation_rejected', path);
  }
}

export async function optionalBytes(path: string): Promise<Buffer | undefined> {
  try { return await readFileBounded(path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export function digest(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}
