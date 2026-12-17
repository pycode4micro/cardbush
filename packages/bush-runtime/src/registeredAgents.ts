import { isPluginAgentId, registeredAgentSchema, type RegisteredAgent, type DefinitionReceipt } from '@cardbush/bush-protocol';
import { DefinitionStore } from './definitionStore.js';
import { CLEAN_AGENT_SETTINGS_SCHEMA, decodeCleanAgentSettings } from './cleanAgentSettings.js';
import type { PluginAgent, PluginHook } from './pluginExtensions.js';
import { registeredAgentPreset } from './registeredAgentPresets.js';
import { matchesWorker, remoteTargets, unavailableHook, type AgentSources } from './agentCatalog.js';
import { commandNotStarted, withToolFailureFacts } from './toolFailureFacts.js';

export const REGISTERED_AGENT_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['id', 'name', 'system_prompt'], properties: {
    id: { type: 'string', pattern: '^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$' }, name: { type: 'string' }, description: { type: 'string' },
    system_prompt: { type: 'string', description: 'Persistent role, principles, task boundaries and output requirements.' },
    remote: { type: 'object', additionalProperties: false, required: ['connection_id', 'agent_id'], properties: {
      connection_id: { type: 'string', description: 'Saved worker connection ID from list_subagent_options.remote_agents. Credentials are managed by the host, never included here.' },
      agent_id: { type: 'string', description: 'Verified service instance ID from that connection. A different instance requires a new registration.' },
    }, description: 'Register a remote worker as a reusable subagent. Its own model, workspace and tools execute the role. Omit local allowed_tools, settings, hooks and guards.' },
    allowed_tools: { type: 'array', items: { type: 'string' }, description: 'Exact work tools. Omit to inherit the host catalog, [] for no work tools. Team assignments retain their read-only team_submit lifecycle capability unless explicitly disabled.' },
    settings: CLEAN_AGENT_SETTINGS_SCHEMA,
    hooks: { type: 'array', items: { type: 'string' }, description: 'Exact trusted hook IDs from list_subagent_options section=settings. Host hooks always remain enforced.' },
    guards: { type: 'array', items: { type: 'string', enum: ['read_only'] }, description: 'Runtime-enforced guards. read_only denies resource mutations.' },
    enabled: { type: 'boolean', default: true },
  },
};

function decodeDefinition(value: unknown) {
  const agent = registeredAgentSchema.parse(value);
  if (agent.settings) agent.settings = { ...decodeCleanAgentSettings(agent.settings) };
  return agent;
}

function assertEditable(id: string) {
  if (isPluginAgentId(id)) throw new Error('Plugin Agents are managed by their plugin.');
  if (registeredAgentPreset(id)) throw new Error('This built-in Agent is managed by the host.');
}

export class RegisteredAgentStore extends DefinitionStore<RegisteredAgent> {
  private mutations: Promise<unknown> = Promise.resolve();
  beforeRemove?: (id: string) => Promise<void>;

  override get(id: string, pinnedRevision?: number) {
    const agent = registeredAgentPreset(id);
    if (!agent) return super.get(id, pinnedRevision);
    return Promise.resolve({ definition: structuredClone(agent.registration), revision: agent.revision, updatedAt: new Date(0).toISOString() });
  }

  override async list() {
    return (await super.list()).filter(record => !registeredAgentPreset(record.definition.id));
  }

  override put(value: unknown, expectedRevision: number, signal?: AbortSignal) {
    const agent = registeredAgentSchema.parse(value);
    assertEditable(agent.id);
    return super.put(agent, expectedRevision, signal);
  }

  /** Both desktop and tool edits validate live references before entering the versioned store. */
  async save(value: unknown, expectedRevision: number, sources: Pick<AgentSources, 'loadHooks' | 'remoteAgents'>, signal?: AbortSignal) {
    let agent: RegisteredAgent;
    try {
      signal?.throwIfAborted();
      agent = decodeDefinition(value);
      assertEditable(agent.id);
      if (agent.hooks.length) validateRegisteredHooks(agent, await sources.loadHooks?.() ?? []);
      if (agent.remote && !matchesWorker(await remoteTargets(sources, signal), agent.remote)) {
        throw new Error('Verify the saved worker connection and its service identity before registering this remote subagent.');
      }
      signal?.throwIfAborted();
    } catch (error) {
      throw withToolFailureFacts(error instanceof Error ? error : new Error(String(error)), commandNotStarted);
    }
    // The write may have succeeded even if its receipt is lost.
    return this.put(agent, expectedRevision, signal);
  }

  withDefinitionMutation<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.mutations.then(operation);
    this.mutations = next.catch(() => undefined);
    return next;
  }

  override remove(id: string, expectedRevision: number, signal?: AbortSignal) {
    assertEditable(id);
    return this.withDefinitionMutation(async () => {
      await this.beforeRemove?.(id);
      await super.remove(id, expectedRevision, signal);
    });
  }

  constructor(directory?: string) {
    super(decodeDefinition, directory, { retainDeletedRevision: true });
  }
}

/** A pinned thread may survive edits, but must never attach to a replacement registration. */
export async function activeRegistration(store: RegisteredAgentStore | undefined, id: string, revision: number) {
  const current = await store?.get(id, revision);
  if (!current?.definition.enabled) throw new Error('The registered Agent is unavailable or disabled.');
  return current;
}

/** Adapt registered roles to the existing scoped tool environment; no second execution engine. */
export function registeredAgentProfile(receipt: DefinitionReceipt<RegisteredAgent>): PluginAgent {
  const agent = registeredAgentSchema.parse(receipt.definition);
  return { id: `registered:${agent.id}`, pluginId: 'builtin', root: '', name: agent.id, description: agent.description,
    prompt: agent.system_prompt,
    permissionMode: agent.guards.includes('read_only') ? 'plan' : 'default',
    definitionHash: String(receipt.revision), trusted: true };
}

export function validateRegisteredHooks(agent: RegisteredAgent, hooks: PluginHook[]) {
  const id = unavailableHook(agent.hooks, hooks);
  if (id !== undefined) throw new Error(`Registered Agent hook ${id} is unavailable or untrusted.`);
}
