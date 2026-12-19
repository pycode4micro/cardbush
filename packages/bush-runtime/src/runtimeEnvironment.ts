import { approvalMode, type ModelMessage, type ModelRequest, type RuntimeAgentFact, type RuntimeEnvironmentSnapshot } from '@cardbush/bush-protocol';
import type { AgentExecutionRegistry } from './agentExecutionRegistry.js';
import { renderPromptTemplate } from '@cardbush/platform/prompts';
import { canonical } from './environmentEncoding.js';
import { projectProcesses, type ProcessFact } from './processObservation.js';
import type { schemaReloadDelta } from './mcpToolDiscovery.js';

export type EnvironmentRequest = Pick<ModelRequest, 'sessionId' | 'turnId' | 'metadata'> & Partial<Pick<ModelRequest, 'permissionMode' | 'requestCapabilities' | 'tools'>>;
export interface EnvironmentReadContext { request: EnvironmentRequest; signal?: AbortSignal }
export type EnvironmentSource = (context: EnvironmentReadContext) => unknown | Promise<unknown>;

/** One model-facing observation boundary. Sources retain ownership of resources. */
export class RuntimeEnvironment {
  constructor(private readonly agents: Pick<AgentExecutionRegistry, 'get' | 'related'> & {
    peerRequests?: (session: string, turn: string) => { agentId: string; executionId: string; requestId: string }[] | undefined;
    presentPeers?: (session: string, turn: string, peers: RuntimeAgentFact[], limit: number) => RuntimeAgentFact[];
  } = { get: () => undefined, related: () => [] }, private sourceTimeoutMs = 1000) {}
  private sources = new Map<string, EnvironmentSource>();
  private owners = new Map<string, { sources: Map<string, EnvironmentSource>; enabled: boolean; revision: number }>();
  register(section: string, source: EnvironmentSource): () => void {
    validateEnvironmentSource(section, source);
    if (['agents', 'host', 'workspace', 'capabilities', 'plugins', 'mcpEntryPoints', 'builtinEntryPoints'].includes(section) || this.sources.has(section)) throw Error(`Environment section already owned: ${section}`);
    this.sources.set(section, source);
    return () => { if (this.sources.get(section) === source) this.sources.delete(section); };
  }
  /** Plugin identity namespaces state exactly as tool ownership does. No plugin can replace host facts. */
  replaceOwned(owner: string, sources: Map<string, EnvironmentSource>, enabled: boolean) {
    this.owners.set(owner, { sources, enabled, revision: 0 });
  }
  setOwnerEnabled(owner: string, enabled: boolean) {
    const entry = this.owners.get(owner);
    if (entry) { entry.enabled = enabled; entry.revision++; }
  }
  removeOwned(owner: string) { this.owners.delete(owner); }
  async snapshot(request: EnvironmentRequest, signal?: AbortSignal, modelView = false): Promise<RuntimeEnvironmentSnapshot> {
    signal?.throwIfAborted();
    const isActive = (status: string) => ['queued', 'running', 'waiting'].includes(status);
    const related = this.agents.related(request.sessionId).sort((a, b) =>
      Number(b.agentId === request.sessionId) - Number(a.agentId === request.sessionId) ||
      Number(isActive(b.status)) - Number(isActive(a.status)) ||
      (!isActive(a.status) && !isActive(b.status) ? b.updatedAt.localeCompare(a.updatedAt) : 0));
    const executionId = request.metadata.agentRole !== 'child' && typeof request.metadata.environmentExecutionId === 'string'
      ? request.metadata.environmentExecutionId : request.turnId;
    const self = this.agents.get(request.sessionId, executionId) ?? this.agents.get(request.sessionId);
    // Inspectors retain complete observations. Model context separates current
    // work from unverified remote observations and omits terminal history.
    // A voice call and a text turn can share an agent. Only the exact execution
    // already present in self is redundant. Exclude it before paging peers.
    const isSelf = (fact: RuntimeAgentFact) => fact.agentId === self?.agentId && fact.executionId === self.executionId;
    const current = related.filter(fact => isSelf(fact) || isActive(fact.status) || fact.status === 'unavailable');
    const peers = current.filter(fact => !isSelf(fact));
    const lastKnown = peers.filter(fact => fact.transport === 'remote' && ['last_known', 'unavailable'].includes(fact.observationStatus ?? ''));
    const live = peers.filter(fact => !lastKnown.includes(fact));
    const projectDir = typeof request.metadata.projectDir === 'string' ? request.metadata.projectDir : self?.projectDir ?? null;
    const workspaceDir = typeof request.metadata.workspaceDir === 'string' ? request.metadata.workspaceDir : self?.workspaceDir ?? projectDir;
    const mode = request.permissionMode ?? self?.permissionMode;
    const modelFact = (fact: RuntimeAgentFact) => fact.permissionMode === undefined ? fact : { ...fact, permissionMode: approvalMode(fact.permissionMode) };
    const requests = modelView && this.agents.peerRequests?.(request.sessionId, request.turnId);
    const sections: Record<string, unknown> = {
      host: { platform: process.platform, architecture: process.arch },
      workspace: { projectDir, workspaceDir },
      agents: modelView ? { self: self && modelFact(self),
        ...(requests && requests.length && { requests }),
        items: (this.agents.presentPeers?.(request.sessionId, request.turnId, live, 64) ?? live.slice(0, 64)).map(modelFact), total: live.length,
        ...(lastKnown.length ? { lastKnown: lastKnown.slice(0, 64).map(modelFact), lastKnownTotal: lastKnown.length } : {}),
        ...(related.length > current.length ? { historicalCount: related.length - current.length } : {}),
      } : { self, items: related.slice(0, 64), total: related.length },
      capabilities: { permissionMode: mode === undefined ? null : modelView ? approvalMode(mode) : mode,
        interactiveRequests: request.requestCapabilities?.interactiveRequests ?? self?.interactiveRequests ?? null,
        readOnly: self?.readOnly ?? null },
    };
    const read = async (source: EnvironmentSource) => {
      try {
        const encoded = JSON.stringify(await this.readSource(source, { request: structuredClone(request), signal }) ?? null);
        return encoded.length > 65536 ? { status: 'unavailable', reason: 'snapshot_too_large' } : JSON.parse(encoded);
      } catch { signal?.throwIfAborted(); return { status: 'unavailable' }; }
    };
    const plugins: Record<string, unknown> = Object.create(null);
    await Promise.all([
      ...[...this.sources].map(async ([name, source]) => {
        const value = await read(source);
        if (this.sources.get(name) === source) sections[name] = value;
      }),
      ...[...this.owners].filter(([, entry]) => entry.enabled).map(async ([owner, entry]) => {
        const revision = entry.revision, values: Record<string, unknown> = Object.create(null);
        await Promise.all([...entry.sources].map(async ([name, source]) => {
          const value = await read(source);
          if (entry.sources.get(name) === source) values[name] = value;
        }));
        if (this.owners.get(owner) === entry && entry.enabled && entry.revision === revision && Object.keys(values).length) plugins[owner] = JSON.stringify(values).length <= 65536 ? values : { status: 'unavailable', reason: 'snapshot_too_large' };
      }),
    ]);
    if (Object.keys(plugins).length) sections.plugins = plugins;
    signal?.throwIfAborted();
    return { protocol: 'bush.runtime_environment.v1', sessionId: request.sessionId, kind: 'snapshot', effectiveAt: new Date().toISOString(), sections };
  }
  private async readSource(source: EnvironmentSource, context: EnvironmentReadContext) {
    const observer = new AbortController();
    const abort = () => observer.abort(context.signal?.reason);
    context.signal?.addEventListener('abort', abort, { once: true });
    const timeout = setTimeout(() => observer.abort(Error('Environment source timed out.')), this.sourceTimeoutMs);
    try {
      context.signal?.throwIfAborted();
      return await Promise.race([
        Promise.resolve().then(() => source({ ...context, signal: observer.signal })),
        new Promise<never>((_, reject) => observer.signal.addEventListener('abort', () => reject(observer.signal.reason), { once: true })),
      ]);
    } finally { clearTimeout(timeout); context.signal?.removeEventListener('abort', abort); observer.abort(); }
  }
  async message(request: EnvironmentRequest, history: ModelMessage[], signal?: AbortSignal, entryPoints?: readonly string[],
    builtinUsage?: Readonly<Record<string, string>>, schemaDelta?: ReturnType<typeof schemaReloadDelta>): Promise<ModelMessage | undefined> {
    return (await this.modelObservation(request, history, signal, entryPoints, builtinUsage, schemaDelta)).message;
  }
  /** The current host observation is available even when its model delta is empty. */
  async modelObservation(request: EnvironmentRequest, history: ModelMessage[], signal?: AbortSignal, entryPoints?: readonly string[],
    builtinUsage?: Readonly<Record<string, string>>, schemaDelta?: ReturnType<typeof schemaReloadDelta>) {
    const snapshot = await this.snapshot(request, signal, true);
    if (entryPoints?.length) snapshot.sections.mcpEntryPoints = { names: entryPoints, guidance: renderPromptTemplate('mcp-entry-points') };
    if (builtinUsage) snapshot.sections.builtinEntryPoints = { tools: builtinUsage, guidance: renderPromptTemplate('builtin-entry-points') };
    return { snapshot, message: this.projectMessage(request, history, snapshot, schemaDelta) };
  }
  private projectMessage(request: EnvironmentRequest, history: ModelMessage[], snapshot: RuntimeEnvironmentSnapshot,
    schemaDelta?: ReturnType<typeof schemaReloadDelta>): ModelMessage | undefined {
    const previous: Record<string, unknown> = Object.create(null);
    const observation = renderPromptTemplate('runtime-environment-observation');
    const sessionFacts: ProcessFact[] = [];
    let hasSnapshot = false;
    let hasObservation = false;
    for (let index = history.length - 1; index >= 0; index--) {
      const message = history[index]!;
      if (message.role !== 'user' || message.name !== 'runtime_environment' || message.visibility !== 'internal') continue;
      try {
        const fact = JSON.parse(message.content);
        if (fact.protocol !== snapshot.protocol || !fact.sections || !['snapshot', 'update'].includes(fact.kind)) continue;
        // Forks can retain the shared instructions, but only this session's facts form its baseline.
        if (fact.observation === observation) hasObservation = true;
        if (!hasSnapshot && fact.sessionId === request.sessionId) {
          sessionFacts.push(fact);
          for (const [name, value] of Object.entries(fact.sections)) if (!Object.hasOwn(previous, name)) previous[name] = value;
          hasSnapshot = fact.kind === 'snapshot';
        }
        if (hasSnapshot && hasObservation) break;
      } catch { /* Old or summarized facts are not a current snapshot. */ }
    }
    const changes = Object.fromEntries(Object.entries(snapshot.sections).filter(([name, value]) => !hasSnapshot || canonical(value) !== canonical(previous[name])));
    if (hasSnapshot) for (const name of Object.keys(previous)) if (!(name in snapshot.sections) && previous[name] !== null) changes[name] = null;
    const processes = Object.hasOwn(snapshot.sections, 'processes')
      ? projectProcesses(request, sessionFacts, hasSnapshot, snapshot.sections.processes, renderPromptTemplate('runtime-process-observation'))
      : undefined;
    if (processes?.kind === 'full') changes.processes = snapshot.sections.processes;
    if (processes?.kind === 'delta' || processes?.kind === 'unchanged') delete changes.processes;
    if (!schemaDelta && hasObservation && processes?.kind !== 'delta' && !Object.keys(changes).length) return;
    const processFields = processes?.kind === 'unchanged' ? undefined : processes?.fields;
    return { role: 'user', name: 'runtime_environment', visibility: 'internal', content: canonical({
      ...snapshot, kind: hasSnapshot ? 'update' : 'snapshot', sections: changes, ...processFields,
      ...(schemaDelta && { schemaDelta }),
      ...(!hasObservation && { observation }),
    }) };
  }
  close() { this.sources.clear(); this.owners.clear(); }
}

export function validateEnvironmentSource(section: string, source: EnvironmentSource) {
  if (!/^[a-z][A-Za-z0-9_]*$/.test(section) || ['constructor', 'prototype'].includes(section) || typeof source !== 'function') throw Error('Invalid environment source.');
}
