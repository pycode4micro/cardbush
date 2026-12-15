import { commandSandboxConfiguration, loadCommandSandboxConfiguration } from '@cardbush/bush-runtime';
import type { McpHostBridge } from './mcpHostBridge.js';
import type { SandboxSetupStatus } from './sandboxTypes.js';

/** One private readiness response per desktop worker. Never cache a command's policy across invocations. */
export function runtimeCommandSandbox(env: NodeJS.ProcessEnv, host: Pick<McpHostBridge, 'request'>) {
  const commandSandbox = commandSandboxConfiguration(env);
  let pending = env.CARDBUSH_SANDBOX_STARTUP_CHECK === '1' && !env.CARDBUSH_SERVICE_ID;
  const check = pending ? host.request<SandboxSetupStatus['state']>('sandbox.initialized', {})
    .catch(error => {
      console.warn('[sandbox-check] host unavailable', error);
      return 'blocked' as const;
    }).finally(() => { pending = false; }) : undefined;
  return {
    commandSandbox,
    sandboxCheckPending: () => pending,
    async loadCommandSandbox() {
      const state = await check;
      // A failed first probe cannot turn the absence of a settings file into
      // an implicit opt-out. Saved choices and administrator policies win.
      const policyEnv = state === 'blocked' && !env.CARDBUSH_EXECUTION_SANDBOX?.trim()
        ? { ...env, CARDBUSH_EXECUTION_SANDBOX: 'auto' } : env;
      return loadCommandSandboxConfiguration(policyEnv, env.CARDBUSH_SANDBOX_SETTINGS_PATH);
    },
  };
}
