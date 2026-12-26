// One MCP install can acquire a marketplace archive, prepare Python, run both
// package managers serially, publish atomically and finally probe the services.
export const installBudget = {
  acquisition: 600_000,
  pythonPrepare: 60_000,
  dependencyInstall: 300_000,
  verification: 30_000,
  // Queueing, staging, publication, cleanup and delivery share this headroom.
  overhead: 90_000,
} as const;

export const installToolTimeoutMs = installBudget.acquisition + installBudget.pythonPrepare
  + 2 * installBudget.dependencyInstall + installBudget.verification + installBudget.overhead;
