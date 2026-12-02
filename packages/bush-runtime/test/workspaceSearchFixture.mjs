import { resolveLinuxSandboxExecutable } from '../dist/executionSandbox.js';

export async function withSearchEnvironment(run) {
  const keys = ['PATH', 'CARDBUSH_RG_PATH', 'CARDBUSH_BWRAP_PATH'];
  const original = keys.map(key => [key, process.env[key]]);
  // Search discovery tests change PATH while still requiring the host sandbox.
  if (process.platform === 'linux') {
    process.env.CARDBUSH_BWRAP_PATH = await resolveLinuxSandboxExecutable(process.env.CARDBUSH_BWRAP_PATH?.trim());
  }
  try {
    return await run();
  } finally {
    for (const [key, value] of original) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}
