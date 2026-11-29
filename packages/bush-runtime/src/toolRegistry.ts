import {
  actionManifestTemplateSchema,
  toolDefinitionSchema,
  type ActionManifest,
  type ActionManifestTemplate,
  type RuntimePermissionAnswer,
  type RuntimePermissionScope,
  type RuntimePermissionTarget,
  type ToolCall,
  type ToolDefinition,
  type ToolCatalogEntry,
  type WorkspaceChange,
  type ModelMessage,
  type ModelRequest,
} from "@cardbush/bush-protocol";
import type { ToolNameScope } from './toolReferenceNames.js';
import type { ToolDefinitionProjector } from './toolPresentation.js';
import type { ToolResourceScheduler } from './toolResourceScheduler.js';
import { withToolFailureFacts } from './toolFailureFacts.js';

export const localCommandExecutionChannel = 'runtime:local-command';

export type ParentWorkspaceAuthority = Pick<ModelRequest, 'sessionId' | 'permissionMode' | 'metadata'>;

/** Host-owned queue admission, never supplied through model arguments. */
export interface ToolSchedulingAdmission {
  scheduler: ToolResourceScheduler;
  resources: ToolResource[];
}

export interface ToolPermissionRequest {
  reason: string;
  actions: string[];
  targets: RuntimePermissionTarget[];
  capabilityIds: string[];
  scope?: RuntimePermissionScope;
  requiresHuman?: boolean;
  /** The operation needs authority beyond the dispatching parent's workspace policy. */
  outsideParentScope?: boolean;
  /** The approval describes a bounded operation that can repeat within this turn. */
  reuseApprovalForTurn?: boolean;
}

export type ToolAdmissionDecision =
  | { kind: "allow"; capabilityIds?: string[] }
  | { kind: "deny"; code: string; message: string; details?: Record<string, unknown> }
  | { kind: "ask"; request: ToolPermissionRequest };

export interface ToolAdmissionContext<TInput = unknown> {
  requestId: string;
  sessionId: string;
  turnId: string;
  toolCall: ToolCall;
  input: TInput;
  actionManifest: ActionManifest;
  signal?: AbortSignal;
  /** Host-verified attachment of the current assignment, never inferred from model text. */
  isTurnAttachment?: (path: string) => boolean;
  /** The host supplies this from the parent dispatch, never from child arguments. */
  parentWorkspaceAuthority?: ParentWorkspaceAuthority;
  turn?: {
    request: ModelRequest;
    contextMessages: ModelMessage[];
    /** Current user input verified by the host, never inferred from model history. */
    memoryUserInput?: string;
    signal?: AbortSignal;
    /** Ephemeral aliases from this completed model request; never persisted as authority. */
    toolNameScope?: ToolNameScope;
  };
}

/** Reports actual permission waits, including calls delegated through another tool. */
export type ToolPermissionWaitObserver = (executionToolCallId: string, waiting: boolean) => void;

export interface ToolHandlerContext<TInput = unknown>
  extends ToolAdmissionContext<TInput> {
  capabilityIds: string[];
  /** Internal calls share the caller's lifecycle unless record is true (independent background receipt). */
  invokeTool: (name: string, input: unknown, options?: { signal?: AbortSignal; record?: boolean; onHooks?: (messages: string[], stop?: string) => void; onPermissionWait?: ToolPermissionWaitObserver; scheduling?: ToolSchedulingAdmission }) => Promise<unknown>;
  recordWorkspaceChange: (change: WorkspaceChange) => void;
}

export interface ToolRegistration<TInput = unknown> {
  /** Old declarations remain callable in already bound conversations. */
  supersededBy?: string;
  /** New-catalog presentation only. Frozen declarations are never passed here. */
  projectModelDefinition?: ToolDefinitionProjector;
  /** Capability availability for discovery, independent of argument validation and permission. */
  modelAvailable?: (request: ModelRequest) => boolean;
  /** History-bound maintenance/discovery calls cannot be wrapped by call_tool. */
  directInvocation?: boolean;
  /** Independent from mutation and parallel safety. Dispatchers cannot recursively nest. */
  nestedCallable?: boolean;
  /** Canonical resources touched by this invocation. Admission still runs before locking. */
  resources?: (context: ToolAdmissionContext<TInput>) => ToolResource[] | Promise<ToolResource[]>;
  /** Private registrations are absent from host catalogs and usable only by this session. */
  sessionScope?: string;
  /** A dispatcher leaves lifecycle Hooks to the selected tool. */
  delegatesToolExecution?: boolean;
  /** A transparent invocation envelope: admission, hooks and results belong to the target. */
  forwardToolCall?: (context: Pick<ToolAdmissionContext<TInput>, 'input' | 'turn' | 'sessionId'>) => { name: string; input: unknown };
  /** Explicit MCP connection capability for trusted lifecycle hooks, never inferred from a tool name. */
  mcpHook?: {
    server: string;
    tool: string;
    readOnly?: boolean;
    modelVisible?: boolean;
    appCallable?: boolean;
    call: (input: Record<string, unknown>, options: { signal?: AbortSignal; timeoutMs: number; request: ModelRequest }) => Promise<unknown>;
  };
  mcpApp?: {
    resourceUri: string;
    /** Host-only live connection identity; a getter can invalidate it on reconnect. */
    readonly connectionIdentity?: object;
    title?: string;
    serverTitle?: string;
    readResource: (uri: string, signal?: AbortSignal) => Promise<unknown>;
  };
  definition: ToolDefinition;
  manifest: ActionManifestTemplate;
  decodeInput: (input: unknown) => TInput;
  authorize?: (
    context: ToolAdmissionContext<TInput>,
  ) => ToolAdmissionDecision | Promise<ToolAdmissionDecision>;
  execute: (context: ToolHandlerContext<TInput>) => unknown | Promise<unknown>;
  /** Pure presentation of a returned result; native execution/review data stays unchanged. */
  renderModelResult?: (result: unknown) => string | undefined;
  /** Budget-aware preview of a returned text result. A zero budget returns only
   * essential status (at most 1024 chars); the full render stays in the archive. */
  projectModelResult?: (result: unknown, maxChars: number) => string | undefined;
  /** Complete list page with continuation, delivered directly instead of an
   * archive preview. At budget 0 return a minimal page that can make progress. */
  projectModelPage?: (result: unknown, maxChars: number, call?: ToolCall) => string | undefined;
  parallelSafe?: boolean;
  executionChannel?: string;
  visibleToChild?: boolean;
  /** Optional plugin tools load through get_tool_schema/call_tool, not the default provider prefix. */
  deferredSchema?: boolean;
  registrationOwner?: string;
}

export interface PermissionResolver {
  /** executionToolCallId keeps delegated waiters distinct while toolCallId identifies their visible receipt. */
  request(
    input: ToolPermissionRequest & { toolCallId: string; executionToolCallId?: string },
    signal?: AbortSignal,
  ): Promise<RuntimePermissionAnswer>;
}

type AnyToolRegistration = ToolRegistration<unknown>;
export type ToolResource = {
  key: string;
  mode: 'read' | 'write';
  /** Optional maximum concurrent readers; writers remain exclusive. */
  capacity?: number;
};
type DesktopControlContext = Pick<ToolAdmissionContext, 'sessionId' | 'turnId' | 'turn'>;

export class ToolRegistry {
  readonly #registrations = new Map<string, AnyToolRegistration>();
  readonly #hiddenOwners = new Set<string>();
  readonly #turnResources = new Map<string, Map<object, () => Promise<void>>>();
  readonly #desktopControlTurns = new Set<string>();
  readonly #desktopControlStops = new Map<string, Set<string>>();

  beginDesktopControl({ sessionId, turnId }: DesktopControlContext): void {
    this.#desktopControlTurns.add(JSON.stringify([sessionId, turnId]));
  }

  finishDesktopControl(context: DesktopControlContext, stopped: boolean): void {
    const { sessionId, turnId } = context;
    if (stopped) {
      const stops = this.#desktopControlStops.get(sessionId) ?? new Set<string>();
      stops.add(desktopControlScope(context));
      this.#desktopControlStops.set(sessionId, stops);
    }
    this.#desktopControlTurns.delete(JSON.stringify([sessionId, turnId]));
  }

  assertLocalCommandAllowed(context: DesktopControlContext): void {
    const stopped = this.#desktopControlStops.get(context.sessionId)?.has(desktopControlScope(context));
    if (!stopped && !this.#desktopControlTurns.has(JSON.stringify([context.sessionId, context.turnId]))) return;
    // Arbitrary code can reach the interactive desktop, including through an
    // existing shell. Command text is not a reliable way to distinguish it.
    throw withToolFailureFacts(Object.assign(new Error(stopped
      ? 'Desktop control stopped for this task. Do not continue through a local terminal. Report the blocker to the user.'
      : 'This turn holds desktop control. Use Computer Use for desktop input and release control before running a local command.'),
    { code: stopped ? 'desktop_control_stopped' : 'desktop_control_active' }),
    { dispatch: 'not_started', effects: 'none', result: 'known', recovery: 'do_not_retry' });
  }

  forgetDesktopControlSession(sessionId: string): void {
    this.#desktopControlStops.delete(sessionId);
  }

  /** Host-owned leases, captured against the exact connection that dispatched work. */
  retainTurnResource(sessionId: string, turnId: string, owner: object, release: () => Promise<void>): void {
    const key = JSON.stringify([sessionId, turnId]);
    const resources = this.#turnResources.get(key) ?? new Map<object, () => Promise<void>>();
    if (!resources.has(owner)) resources.set(owner, release);
    this.#turnResources.set(key, resources);
  }

  async releaseTurnResources(sessionId: string, turnId: string): Promise<void> {
    const key = JSON.stringify([sessionId, turnId]), resources = this.#turnResources.get(key);
    this.#turnResources.delete(key);
    // Each adapter owns its bounded release and diagnostics. One broken adapter
    // must not prevent another lease from being released or mask a turn result.
    await Promise.allSettled([...resources?.values() ?? []].map(release => Promise.resolve().then(release)));
    this.#desktopControlTurns.delete(key);
    const stops = this.#desktopControlStops.get(sessionId);
    stops?.delete(`turn:${turnId}`);
    if (!stops?.size) this.#desktopControlStops.delete(sessionId);
  }

  /** Hide a disabled extension from new requests without deleting handlers frozen into active Turns. */
  setOwnerEnabled(owner: string, enabled: boolean): void {
    if (enabled) this.#hiddenOwners.delete(owner);
    else this.#hiddenOwners.add(owner);
  }

  #catalogVisible(registration: AnyToolRegistration): boolean {
    return !(registration.supersededBy && this.#registrations.has(registration.supersededBy)) && !registration.sessionScope && !this.#hiddenOwners.has(registration.registrationOwner ?? '');
  }

  register<TInput>(candidate: ToolRegistration<TInput>): this {
    const registration = normalizeRegistration(candidate);
    const definition = registration.definition;
    if (this.#registrations.has(definition.name)) {
      throw new Error(`Tool ${definition.name} is already registered.`);
    }
    this.#registrations.set(definition.name, registration);
    return this;
  }

  replaceOwned<TInput>(owner: string, candidates: ToolRegistration<TInput>[]): this {
    const normalizedOwner = owner.trim();
    if (!normalizedOwner) throw new Error("Tool registration owner is required.");
    const replacements = candidates.map((candidate) =>
      candidate.registrationOwner === normalizedOwner && this.#registrations.get(candidate.definition.name) === candidate
        ? candidate as AnyToolRegistration
        : normalizeRegistration({ ...candidate, registrationOwner: normalizedOwner }),
    );
    const names = new Set<string>();
    for (const replacement of replacements) {
      if (names.has(replacement.definition.name)) {
        throw new Error(`Tool ${replacement.definition.name} occurs more than once.`);
      }
      names.add(replacement.definition.name);
      const existing = this.#registrations.get(replacement.definition.name);
      if (existing && existing.registrationOwner !== normalizedOwner) {
        throw new Error(`Tool ${replacement.definition.name} is owned by another registration source.`);
      }
    }
    for (const [name, registration] of this.#registrations) {
      if (registration.registrationOwner === normalizedOwner) {
        this.#registrations.delete(name);
      }
    }
    for (const replacement of replacements) {
      this.#registrations.set(replacement.definition.name, replacement);
    }
    return this;
  }

  removeOwned(owner: string): this {
    for (const [name, registration] of this.#registrations) {
      if (registration.registrationOwner === owner) this.#registrations.delete(name);
    }
    return this;
  }

  resolve(name: string): AnyToolRegistration | undefined {
    return this.#registrations.get(name);
  }

  mcpHook(server: string, tool: string, sessionId?: string): AnyToolRegistration['mcpHook'] {
    const candidates = [...this.#registrations.values()].filter(registration => (!registration.sessionScope || registration.sessionScope === sessionId) && registration.mcpHook?.server === server && registration.mcpHook.tool === tool);
    return (candidates.find(registration => registration.sessionScope === sessionId) ?? candidates[0])?.mcpHook;
  }

  renderModelResult(name: string, result: unknown): string | undefined {
    const render = this.#registrations.get(name)?.renderModelResult;
    if (!render) return undefined;
    try {
      const text = render(structuredClone(result));
      return typeof text === "string" ? text : undefined;
    } catch {
      // A presentation failure must not hide or reclassify a native Tool result.
      return undefined;
    }
  }

  projectModelResult(name: string, result: unknown, maxChars: number): string | undefined {
    try {
      const text = this.#registrations.get(name)?.projectModelResult?.(structuredClone(result), maxChars);
      return typeof text === 'string' && text.length <= (maxChars === 0 ? 1024 : maxChars) ? text : undefined;
    } catch { return undefined; }
  }

  projectModelPage(name: string, result: unknown, maxChars: number, call?: ToolCall): string | undefined {
    try {
      const text = this.#registrations.get(name)?.projectModelPage?.(structuredClone(result), maxChars, call && structuredClone(call));
      return typeof text === 'string' ? text : undefined;
    } catch { return undefined; }
  }

  definitions(): ToolDefinition[] {
    return [...this.#registrations.values()].filter(registration => this.#catalogVisible(registration)).map(({ definition }) =>
      structuredClone(definition),
    );
  }

  catalog(): ToolCatalogEntry[] {
    return [...this.#registrations.values()].filter(registration => this.#catalogVisible(registration)).map((registration) =>
      structuredClone({
        definition: registration.definition,
        manifest: registration.manifest,
        parallelSafe: registration.parallelSafe === true,
        ...(registration.executionChannel
          ? { executionChannel: registration.executionChannel }
          : {}),
        visibleToChild: registration.visibleToChild !== false,
        ...(registration.registrationOwner
          ? { registrationOwner: registration.registrationOwner }
          : {}),
      }),
    );
  }

  childDefinitions(): ToolDefinition[] {
    return [...this.#registrations.values()]
      .filter(registration => this.#catalogVisible(registration))
      .filter((registration) => registration.visibleToChild)
      .map(({ definition }) => structuredClone(definition));
  }

  isParallelSafe(name: string): boolean {
    return this.#registrations.get(name)?.parallelSafe === true;
  }

  executionChannel(name: string): string {
    return this.#registrations.get(name)?.executionChannel ?? "runtime:default";
  }
}

function desktopControlScope({ turnId, turn }: DesktopControlContext): string {
  const taskId = turn?.request.metadata?.subagentTaskId;
  return typeof taskId === 'string' && taskId ? `task:${taskId}` : `turn:${turnId}`;
}

function normalizeRegistration<TInput>(candidate: ToolRegistration<TInput>): AnyToolRegistration {
  return {
    supersededBy: candidate.supersededBy,
    projectModelDefinition: candidate.projectModelDefinition,
    modelAvailable: candidate.modelAvailable,
    directInvocation: candidate.directInvocation,
    definition: toolDefinitionSchema.parse(candidate.definition),
    manifest: actionManifestTemplateSchema.parse(candidate.manifest),
    decodeInput: candidate.decodeInput as (input: unknown) => unknown,
    authorize: candidate.authorize as AnyToolRegistration["authorize"],
    execute: candidate.execute as AnyToolRegistration["execute"],
    renderModelResult: candidate.renderModelResult,
    projectModelResult: candidate.projectModelResult,
    projectModelPage: candidate.projectModelPage,
    parallelSafe: candidate.parallelSafe ?? false,
    executionChannel: candidate.executionChannel?.trim() || undefined,
    visibleToChild: candidate.visibleToChild ?? true,
    registrationOwner: candidate.registrationOwner?.trim() || undefined,
    deferredSchema: candidate.deferredSchema,
    mcpHook: candidate.mcpHook,
    mcpApp: candidate.mcpApp,
    sessionScope: candidate.sessionScope,
    delegatesToolExecution: candidate.delegatesToolExecution,
    forwardToolCall: candidate.forwardToolCall as AnyToolRegistration['forwardToolCall'],
    nestedCallable: candidate.nestedCallable ?? true,
    resources: candidate.resources as AnyToolRegistration['resources'],
  };
}
