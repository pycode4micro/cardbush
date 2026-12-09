import {
  runtimeCheckpointSchema,
  type RuntimeCheckpoint,
} from "@cardbush/bush-protocol";
import type { CacheEntry } from './cacheMaintenance.js';
import { ForkContextPool } from './forkContext.js';

export interface RuntimeCheckpointStore {
  cacheEntries?(): Promise<CacheEntry[]>;
  load(sessionId: string, turnId: string): RuntimeCheckpoint | undefined;
  list(): RuntimeCheckpoint[];
  save(checkpoint: RuntimeCheckpoint): void;
  remove(sessionId: string, turnId: string): void;
}

export class InMemoryRuntimeCheckpointStore implements RuntimeCheckpointStore {
  readonly #checkpoints = new Map<string, RuntimeCheckpoint>();
  constructor(private readonly forks = new ForkContextPool()) {}

  load(sessionId: string, turnId: string): RuntimeCheckpoint | undefined {
    const checkpoint = this.#checkpoints.get(key(sessionId, turnId));
    return checkpoint ? this.copy(checkpoint) : undefined;
  }

  list(): RuntimeCheckpoint[] {
    return [...this.#checkpoints.values()].map(checkpoint => this.copy(checkpoint));
  }

  save(candidate: RuntimeCheckpoint): void {
    const checkpoint = runtimeCheckpointSchema.parse(candidate);
    this.#checkpoints.set(
      key(checkpoint.request.sessionId, checkpoint.request.turnId),
      this.copy(checkpoint),
    );
  }

  remove(sessionId: string, turnId: string): void {
    this.#checkpoints.delete(key(sessionId, turnId));
  }

  private copy(checkpoint: RuntimeCheckpoint): RuntimeCheckpoint {
    const { request, sessionCommit } = checkpoint;
    if (request.metadata.agentRole !== 'child' || request.metadata.subagentMode !== 'fork') return structuredClone(checkpoint);
    const copy = structuredClone({ ...checkpoint, request: { ...request, messages: [] },
      ...(sessionCommit ? { sessionCommit: { ...sessionCommit, prefixMessages: [] } } : {}) }) as RuntimeCheckpoint;
    copy.request.messages = this.forks.share(request.messages);
    if (copy.sessionCommit && sessionCommit) copy.sessionCommit.prefixMessages = this.forks.share(sessionCommit.prefixMessages);
    return copy;
  }
}

function key(sessionId: string, turnId: string): string {
  return JSON.stringify([sessionId, turnId]);
}
