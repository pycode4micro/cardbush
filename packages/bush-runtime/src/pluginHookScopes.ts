import { SessionIdSetStore } from './sessionIdSetStore.js';
import type { ModelRequest } from '@cardbush/bush-protocol';
import type { PluginHook } from './pluginExtensions.js';

/** Stores activation identities, never executable Hook definitions or trust decisions. */
export class PluginHookScopes {
  private readonly active: SessionIdSetStore;
  constructor(root: string) { this.active = new SessionIdSetStore(root, 'plugin_hook_scopes'); }
  cacheEntries() { return this.active.cacheEntries(); }
  activate(session: string, id: string) { return this.active.add(session, [id]); }
  remove(session: string) { return this.active.remove(session); }

  async select(hooks: PluginHook[], request: ModelRequest): Promise<PluginHook[]> {
    const skills = new Set([...await this.active.read(request.sessionId), ...(Array.isArray(request.metadata.pluginScopedSkillIds) ? request.metadata.pluginScopedSkillIds.filter((id): id is string => typeof id === 'string') : [])]);
    const disabled = Array.isArray(request.metadata.disabledSkills) ? request.metadata.disabledSkills : [];
    const selected = Array.isArray(request.metadata.registeredAgentHooks) ? request.metadata.registeredAgentHooks : [];
    return hooks.filter(hook => !hook.scope || selected.includes(hook.id) && hook.trusted === true || (hook.scope.kind === 'agent'
      ? hook.scope.id === request.metadata.pluginAgentId
      : skills.has(hook.scope.id) && !disabled.includes(hook.scope.id) && !disabled.includes(hook.scope.id.split(':').at(-1))));
  }
}
