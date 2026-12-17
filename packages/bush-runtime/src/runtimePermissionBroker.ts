import {
  runtimePermissionAnswerSchema,
  type RuntimePermissionAnswer,
} from "@cardbush/bush-protocol";

import type {
  PermissionResolver,
  ToolPermissionRequest,
} from "./toolRegistry.js";

type PermissionInvocation = Parameters<PermissionResolver['request']>[0];

export interface RuntimePermissionBrokerOptions {
  createPermissionId?: () => string;
  onRequested?: (
    request: ToolPermissionRequest & {
      permissionId: string;
      toolCallId: string;
    },
  ) => void;
  onAnswered?: (answer: RuntimePermissionAnswer & { toolCallId: string }) => void;
  onCancelled?: (input: {
    permissionId: string;
    toolCallId: string;
    reason: string;
  }) => void;
}

interface PendingPermission {
  answering?: boolean;
  request: PermissionInvocation;
  requestKey: string;
  primaryToolCallId: string;
  capabilityIds: string[];
  waiters: Map<string, PermissionWaiter>;
}

interface PermissionWaiter {
  resolve: (answer: RuntimePermissionAnswer) => void;
  reject: (error: Error) => void;
  removeAbortListener: () => void;
}

export class RuntimePermissionBroker implements PermissionResolver {
  readonly #pending = new Map<string, PendingPermission>();
  readonly #pendingByRequest = new Map<string, string>();
  readonly #createPermissionId: () => string;
  readonly #onRequested?: RuntimePermissionBrokerOptions["onRequested"];
  readonly #onAnswered?: RuntimePermissionBrokerOptions["onAnswered"];
  readonly #onCancelled?: RuntimePermissionBrokerOptions["onCancelled"];

  constructor(options: RuntimePermissionBrokerOptions = {}) {
    this.#createPermissionId =
      options.createPermissionId ?? (() => crypto.randomUUID());
    this.#onRequested = options.onRequested;
    this.#onAnswered = options.onAnswered;
    this.#onCancelled = options.onCancelled;
  }

  request(
    input: PermissionInvocation,
    signal?: AbortSignal,
  ): Promise<RuntimePermissionAnswer> {
    const request = normalizeRequest(input);
    // Delegated executions can share a visible row without sharing an abort waiter.
    const waiterId = request.executionToolCallId ?? request.toolCallId;
    const requestKey = permissionRequestKey(request);
    const existingPermissionId = this.#pendingByRequest.get(requestKey);
    if (existingPermissionId) {
      const existing = this.#pending.get(existingPermissionId);
      if (existing) {
        return this.#addWaiter(existingPermissionId, existing, waiterId, request.toolCallId, signal);
      }
      this.#pendingByRequest.delete(requestKey);
    }
    const permissionId = this.#createPermissionId();
    if (this.#pending.has(permissionId)) {
      throw new Error(`Permission ${permissionId} is already pending.`);
    }
    if (signal?.aborted) {
      return Promise.reject(abortError());
    }
    const pending: PendingPermission = {
      request,
      requestKey,
      primaryToolCallId: request.toolCallId,
      capabilityIds: request.capabilityIds,
      waiters: new Map(),
    };
    this.#pending.set(permissionId, pending);
    this.#pendingByRequest.set(requestKey, permissionId);
    const answer = this.#addWaiter(permissionId, pending, waiterId, request.toolCallId, signal);
    try {
      this.#onRequested?.({ ...request, permissionId });
    } catch (error) {
      this.#deletePending(permissionId, pending);
      for (const waiter of pending.waiters.values()) {
        waiter.removeAbortListener();
        waiter.reject(error instanceof Error ? error : new Error(String(error)));
      }
      pending.waiters.clear();
    }
    return answer;
  }

  #addWaiter(
    permissionId: string,
    pending: PendingPermission,
    waiterId: string,
    toolCallId: string,
    signal?: AbortSignal,
  ): Promise<RuntimePermissionAnswer> {
    if (pending.waiters.has(waiterId)) {
      throw new Error(`Tool call ${waiterId} already awaits permission ${permissionId}.`);
    }
    if (signal?.aborted) return Promise.reject(abortError());
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        const current = this.#pending.get(permissionId);
        const waiter = current?.waiters.get(waiterId);
        if (!current || !waiter) return;
        current.waiters.delete(waiterId);
        waiter.removeAbortListener();
        if (current.waiters.size === 0) {
          this.#deletePending(permissionId, current);
          try { this.#onCancelled?.({ permissionId, toolCallId, reason: "turn_cancelled" }); }
          catch (error) {
            // Abort listeners must settle the invocation, not throw into the
            // process and leave the tool waiting forever.
            waiter.reject(error instanceof Error ? error : new Error(String(error)));
            return;
          }
        }
        waiter.reject(abortError());
      };
      const removeAbortListener = () =>
        signal?.removeEventListener("abort", onAbort);
      pending.waiters.set(waiterId, {
        resolve,
        reject,
        removeAbortListener,
      });
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  answer(candidate: unknown): RuntimePermissionAnswer {
    const answer = runtimePermissionAnswerSchema.parse(candidate);
    const pending = this.#pending.get(answer.permissionId);
    if (!pending || pending.answering) {
      throw Object.assign(new Error(`Permission ${answer.permissionId} is not pending.`), { code: 'permission_not_pending' });
    }
    if (
      (answer.decision === "allow_once" || answer.decision === "allow_session") &&
      !sameSet(answer.grantedCapabilityIds, pending.capabilityIds) &&
      !(answer.decision === 'allow_once' && pending.request.requiresHuman &&
        pending.request.actions.length === 1 && pending.request.actions[0] === 'assistant.event.subscribe' &&
        pending.capabilityIds.every(id => /^agent-thread:route:[a-f0-9]{64}$/.test(id)) &&
        new Set(answer.grantedCapabilityIds).size === answer.grantedCapabilityIds.length &&
        answer.grantedCapabilityIds.every(id => pending.capabilityIds.includes(id)))
    ) {
      throw new Error(
        `Permission ${answer.permissionId} must grant exactly the requested capabilities.`,
      );
    }
    // The durable approval is the commit point. A failed journal write must
    // leave the request available for retry without releasing any tool.
    pending.answering = true;
    try { this.#onAnswered?.({ ...answer, toolCallId: pending.primaryToolCallId }); }
    finally { pending.answering = false; }
    this.#deletePending(answer.permissionId, pending);
    for (const waiter of pending.waiters.values()) {
      waiter.removeAbortListener();
      waiter.resolve(answer);
    }
    pending.waiters.clear();
    return answer;
  }

  pendingIds(): string[] {
    return [...this.#pending.keys()];
  }

  pendingRequests() {
    return [...this.#pending].map(([permissionId, pending]) => ({ ...pending.request, permissionId }));
  }

  #deletePending(permissionId: string, pending: PendingPermission): void {
    if (this.#pending.get(permissionId) !== pending) return;
    this.#pending.delete(permissionId);
    if (this.#pendingByRequest.get(pending.requestKey) === permissionId) {
      this.#pendingByRequest.delete(pending.requestKey);
    }
  }
}

function abortError(): Error {
  const error = new Error("Permission request was cancelled.");
  error.name = "AbortError";
  return error;
}

function normalizeRequest(
  input: PermissionInvocation,
): PermissionInvocation {
  const reason = input.reason.trim();
  const toolCallId = input.toolCallId.trim();
  const actions = uniqueNonempty(input.actions);
  const targets = uniqueTargets(input.targets);
  const capabilityIds = uniqueNonempty(input.capabilityIds);
  if (
    !reason ||
    !toolCallId ||
    actions.length === 0 ||
    targets.length === 0 ||
    capabilityIds.length === 0
  ) {
    throw new Error(
      "Permission requests require a reason, tool call, action, target, and capability.",
    );
  }
  return {
    reason,
    toolCallId,
    ...(input.executionToolCallId?.trim() ? { executionToolCallId: input.executionToolCallId.trim() } : {}),
    actions,
    targets,
    capabilityIds,
    ...(input.requiresHuman ? { requiresHuman: true } : {}),
    ...(input.scope ? {
      scope: {
        mode: input.scope.mode,
        roots: uniqueNonempty(input.scope.roots),
      },
    } : {}),
  };
}

function uniqueNonempty(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

function sameSet(left: string[], right: string[]): boolean {
  const leftSet = new Set(left);
  const rightSet = new Set(right);
  return leftSet.size === rightSet.size && [...leftSet].every((item) => rightSet.has(item));
}

function uniqueTargets(targets: ToolPermissionRequest["targets"]): ToolPermissionRequest["targets"] {
  const result = new Map<string, ToolPermissionRequest["targets"][number]>();
  for (const target of targets) {
    const value = target.value.trim();
    if (!value) continue;
    const label = target.label?.trim();
    const normalized = { kind: target.kind, value, ...(label ? { label } : {}) };
    result.set(`${normalized.kind}\u0000${normalized.value}`, normalized);
  }
  return [...result.values()];
}

function permissionRequestKey(
  request: ToolPermissionRequest & { toolCallId: string },
): string {
  return JSON.stringify({
    reason: request.reason,
    actions: [...request.actions].sort(),
    targets: request.targets
      .map((target) => ({ ...target }))
      .sort((left, right) => `${left.kind}:${left.value}`.localeCompare(`${right.kind}:${right.value}`)),
    capabilityIds: [...request.capabilityIds].sort(),
    requiresHuman: request.requiresHuman,
    scope: request.scope
      ? { mode: request.scope.mode, roots: [...request.scope.roots].sort() }
      : undefined,
  });
}
