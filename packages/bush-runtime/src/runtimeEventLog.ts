import { memoryCacheEntry, type CacheEntry, type CacheMaintenanceResult } from './cacheMaintenance.js';
import { randomUUID } from "node:crypto";
import { RuntimeTaskActivity } from './runtimeTaskProgress.js';

import {
  BUSH_RUNTIME_EVENT_PROTOCOL,
  runtimeEventCursorSchema,
  runtimeEventSchema,
  type RuntimeEvent,
} from "@cardbush/bush-protocol";

export interface RuntimeEventIdentity {
  requestId: string;
  sessionId: string;
  turnId: string;
}

type RuntimeEnvelopeKey =
  | "protocol"
  | "eventId"
  | "sequence"
  | "requestId"
  | "sessionId"
  | "turnId"
  | "createdAt";

export type RuntimeEventDraft = RuntimeEvent extends infer TEvent
  ? TEvent extends RuntimeEvent
    ? Omit<TEvent, RuntimeEnvelopeKey>
    : never
  : never;

export interface RuntimeEventCursor {
  afterSequence?: number;
  lastEventId?: string;
}

export interface RuntimeEventIdContext extends RuntimeEventIdentity {
  sequence: number;
  kind: RuntimeEvent["kind"];
}

export interface RuntimeEventLogOptions {
  createEventId?: (context: RuntimeEventIdContext) => string;
  now?: () => string;
  persistence?: RuntimeEventPersistence;
}

export interface RuntimeEventPersistence {
  cacheEntries?(): Promise<CacheEntry[]>;
  maintain?(signal?: AbortSignal): Promise<CacheMaintenanceResult>;
  load(sessionId: string, turnId: string): RuntimeEvent[];
  append(event: RuntimeEvent): void;
}

interface TurnEventStream {
  activity: RuntimeTaskActivity;
  identity?: RuntimeEventIdentity;
  events: RuntimeEvent[];
  listeners: Set<(event: RuntimeEvent) => void>;
  lastAccess: number;
}

export class RuntimeCursorError extends Error {
  readonly code: "cursor_event_not_found" | "cursor_identity_mismatch";

  constructor(
    code: RuntimeCursorError["code"],
    message: string,
  ) {
    super(message);
    this.name = "RuntimeCursorError";
    this.code = code;
  }
}

export class InMemoryRuntimeEventLog {
  async maintain(signal?: AbortSignal): Promise<CacheMaintenanceResult> {
    const result = await this.#persistence?.maintain?.(signal) ?? { counts: {}, errors: [] };
    if (!this.#persistence) return result;
    const before = Date.now() - 10 * 60_000;
    for (const [key, stream] of this.#streams) {
      signal?.throwIfAborted();
      if (stream.lastAccess > before || stream.listeners.size || stream.events.at(-1)?.kind !== 'turn_terminal') continue;
      for (const event of stream.events) this.#eventIds.delete(event.eventId);
      this.#streams.delete(key);
      result.counts.evicted_event_streams = (result.counts.evicted_event_streams ?? 0) + 1;
    }
    return result;
  }

  async cacheEntries(): Promise<CacheEntry[]> {
    return [...await this.#persistence?.cacheEntries?.() ?? [], ...[...this.#streams].map(([key, stream]) =>
      memoryCacheEntry('events', JSON.parse(key)[0], this.#persistence?.cacheEntries ? [] : stream.events, () => {
        for (const event of stream.events) this.#eventIds.delete(event.eventId);
        this.#streams.delete(key);
      }))];
  }
  readonly #streams = new Map<string, TurnEventStream>();
  readonly #observers = new Set<(event: RuntimeEvent) => void>();
  observe(listener: (event: RuntimeEvent) => void): () => void {
    this.#observers.add(listener);
    return () => { this.#observers.delete(listener); };
  }
  readonly #eventIds = new Set<string>();
  readonly #createEventId: (context: RuntimeEventIdContext) => string;
  readonly #now: () => string;
  readonly #persistence?: RuntimeEventPersistence;

  constructor(options: RuntimeEventLogOptions = {}) {
    this.#createEventId = options.createEventId ?? (() => `evt_${randomUUID()}`);
    this.#now = options.now ?? (() => new Date().toISOString());
    this.#persistence = options.persistence;
  }

  append(identity: RuntimeEventIdentity, draft: RuntimeEventDraft, options?: { notifyObservers: boolean }): RuntimeEvent {
    const stream = this.#stream(identity.sessionId, identity.turnId);
    if (stream.events.at(-1)?.kind === "turn_terminal") {
      throw new Error(`Turn ${identity.turnId} is already terminal.`);
    }
    if (stream.identity && !sameIdentity(stream.identity, identity)) {
      throw new Error(`Turn ${identity.turnId} received a conflicting event identity.`);
    }
    stream.identity ??= { ...identity };
    const sequence = (stream.events.at(-1)?.sequence ?? 0) + 1;
    const eventId = this.#createEventId({ ...identity, sequence, kind: draft.kind });
    if (this.#eventIds.has(eventId)) {
      throw new Error(`Runtime event ID ${eventId} is not unique.`);
    }
    const event = runtimeEventSchema.parse({
      protocol: BUSH_RUNTIME_EVENT_PROTOCOL,
      eventId,
      sequence,
      ...identity,
      createdAt: this.#now(),
      ...draft,
    });
    this.#persistence?.append(event);
    this.#eventIds.add(eventId);
    stream.events.push(event);
    stream.activity.observe(event);
    if (options?.notifyObservers !== false) for (const observer of this.#observers) observer(event);
    for (const listener of stream.listeners) {
      listener(event);
    }
    return event;
  }

  isTerminal(sessionId: string, turnId: string): boolean {
    return this.#stream(sessionId, turnId).events.at(-1)?.kind === "turn_terminal";
  }

  taskProgress(sessionId: string, turnId: string) {
    const stream = this.#stream(sessionId, turnId);
    return stream.events.length ? stream.activity.snapshot() : undefined;
  }
  liveTool(sessionId: string, turnId: string) {
    // A UI poll must never load or replay a turn from disk.
    return this.#streams.get(JSON.stringify([sessionId, turnId]))?.activity.toolPresentation.current();
  }

  /** Local projections can follow appends and share the lifetime of this stream. */
  eventStream(sessionId: string, turnId: string): readonly RuntimeEvent[] {
    return this.#stream(sessionId, turnId).events;
  }

  replay(
    sessionId: string,
    turnId: string,
    cursor: RuntimeEventCursor = {},
  ): RuntimeEvent[] {
    const validatedCursor = runtimeEventCursorSchema.parse(cursor);
    const events = this.#stream(sessionId, turnId).events;
    let afterSequence = validatedCursor.afterSequence ?? 0;
    if (validatedCursor.lastEventId) {
      const indexed = validatedCursor.afterSequence === undefined ? undefined : events[afterSequence - 1];
      const cursorEvent = indexed?.eventId === validatedCursor.lastEventId ? indexed : events.find(
        (event) => event.eventId === validatedCursor.lastEventId,
      );
      if (!cursorEvent) {
        throw new RuntimeCursorError(
          "cursor_event_not_found",
          `Runtime event ${validatedCursor.lastEventId} does not belong to Turn ${turnId}.`,
        );
      }
      if (
        validatedCursor.afterSequence !== undefined &&
        validatedCursor.afterSequence !== cursorEvent.sequence
      ) {
        throw new RuntimeCursorError(
          "cursor_identity_mismatch",
          `Cursor sequence ${validatedCursor.afterSequence} does not match event ${validatedCursor.lastEventId}.`,
        );
      }
      afterSequence = cursorEvent.sequence;
    }
    // Sequences are validated as contiguous and start at one, including old journals.
    return events.slice(afterSequence);
  }

  async *subscribe(
    sessionId: string,
    turnId: string,
    cursor: RuntimeEventCursor = {},
    signal?: AbortSignal,
  ): AsyncIterable<RuntimeEvent> {
    if (signal?.aborted) return;
    const stream = this.#stream(sessionId, turnId);
    const pending: RuntimeEvent[] = [];
    let wake: (() => void) | undefined;
    const listener = (event: RuntimeEvent) => {
      pending.push(event);
      wake?.();
      wake = undefined;
    };
    stream.listeners.add(listener);
    let lastSequence = cursor.afterSequence ?? 0;
    try {
      if (cursor.lastEventId && cursor.afterSequence === undefined) {
        lastSequence = stream.events.find((event) => event.eventId === cursor.lastEventId)?.sequence ?? 0;
      }
      for (const event of this.replay(sessionId, turnId, cursor)) {
        if (signal?.aborted) return;
        if (event.sequence <= lastSequence) continue;
        lastSequence = event.sequence;
        yield event;
        if (event.kind === "turn_terminal") return;
      }
      while (!signal?.aborted) {
        const ready = pending
          .filter((event) => event.sequence > lastSequence)
          .sort((left, right) => left.sequence - right.sequence);
        pending.length = 0;
        if (ready.length === 0) {
          if (
            stream.events.at(-1)?.kind === "turn_terminal" &&
            lastSequence >= (stream.events.at(-1)?.sequence ?? 0)
          ) {
            return;
          }
          await waitForEvent(signal, pending, lastSequence, (resolve) => {
            wake = resolve;
          });
          continue;
        }
        for (const event of ready) {
          if (event.sequence <= lastSequence) continue;
          lastSequence = event.sequence;
          yield event;
          if (event.kind === "turn_terminal") return;
        }
      }
    } finally {
      stream.listeners.delete(listener);
    }
  }

  #stream(sessionId: string, turnId: string): TurnEventStream {
    const key = JSON.stringify([sessionId, turnId]);
    let stream = this.#streams.get(key);
    if (!stream) {
      const events = this.#loadPersistedEvents(sessionId, turnId);
      const activity = new RuntimeTaskActivity();
      for (const event of events) activity.observe(event);
      stream = {
        activity,
        identity: events[0]
          ? {
              requestId: events[0].requestId,
              sessionId: events[0].sessionId,
              turnId: events[0].turnId,
            }
          : undefined,
        events,
        listeners: new Set(),
        lastAccess: Date.now(),
      };
      this.#streams.set(key, stream);
    }
    stream.lastAccess = Date.now();
    return stream;
  }

  #loadPersistedEvents(sessionId: string, turnId: string): RuntimeEvent[] {
    const events = this.#persistence?.load(sessionId, turnId) ?? [];
    let previousSequence = 0;
    let terminal = false;
    for (const candidate of events) {
      const event = runtimeEventSchema.parse(candidate);
      if (event.sessionId !== sessionId || event.turnId !== turnId) {
        throw new Error(
          `Persisted event ${event.eventId} belongs to a different Turn.`,
        );
      }
      if (event.sequence !== previousSequence + 1) {
        throw new Error(
          `Persisted Turn ${turnId} has a non-contiguous event sequence.`,
        );
      }
      if (terminal) {
        throw new Error(`Persisted Turn ${turnId} has events after its terminal fact.`);
      }
      if (this.#eventIds.has(event.eventId)) {
        throw new Error(`Persisted Runtime event ID ${event.eventId} is not unique.`);
      }
      this.#eventIds.add(event.eventId);
      previousSequence = event.sequence;
      terminal = event.kind === "turn_terminal";
    }
    return events.map((event) => structuredClone(event));
  }
}

function sameIdentity(left: RuntimeEventIdentity, right: RuntimeEventIdentity): boolean {
  return (
    left.requestId === right.requestId &&
    left.sessionId === right.sessionId &&
    left.turnId === right.turnId
  );
}

function waitForEvent(
  signal: AbortSignal | undefined,
  pending: RuntimeEvent[],
  afterSequence: number,
  register: (resolve: () => void) => void,
): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const complete = () => {
      signal?.removeEventListener("abort", complete);
      resolve();
    };
    signal?.addEventListener("abort", complete, { once: true });
    register(complete);
    if (pending.some((event) => event.sequence > afterSequence)) {
      complete();
    }
  });
}
