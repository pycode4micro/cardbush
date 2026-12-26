import { installToolTimeoutMs } from './pluginInstallBudget.js';

// The desktop worker and real-service checks must negotiate the same policy.
export function productManagementServer(managementUrl: string, managementToken: string) {
  return {
    id: 'cardbush_management',
    toolTimeoutMs: 5 * 60_000,
    transport: { kind: 'streamable_http', url: managementUrl,
      headers: { Authorization: `Bearer ${managementToken}` } },
    defaultToolPolicy: { permission: 'ask', parallelSafe: false, visibleToChild: true },
    toolPolicies: {
      // The installer owns the per-destination lock. Independent packages can
      // stage together while the MCP scheduler still caps server concurrency.
      install_plugin: { permission: 'ask', parallelSafe: true, visibleToChild: true, toolTimeoutMs: installToolTimeoutMs },
      list_mcp_servers: { permission: 'allow', parallelSafe: true, visibleToChild: true },
      read_appearance: { permission: 'allow', parallelSafe: true, visibleToChild: true },
      list_managed_runtimes: { permission: 'allow', parallelSafe: true, visibleToChild: true },
      read_home_component: { permission: 'allow', parallelSafe: true, visibleToChild: true },
      preview_home_component: { permission: 'allow', parallelSafe: false, visibleToChild: true },
      preview_html: { permission: 'allow', parallelSafe: false, visibleToChild: true },
      list_plugin_connections: { permission: 'allow', parallelSafe: true, visibleToChild: true },
      list_plugin_marketplaces: { permission: 'allow', parallelSafe: true, visibleToChild: true },
      inspect_plugin: { permission: 'allow', parallelSafe: true, visibleToChild: true },
    },
  } as const;
}
