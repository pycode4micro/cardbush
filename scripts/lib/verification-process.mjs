import { once } from 'node:events';

async function exited(child, timeout) {
  if (child.exitCode !== null || child.signalCode !== null) return true;
  try {
    await once(child, 'exit', { signal: AbortSignal.timeout(timeout) });
    return true;
  } catch (error) {
    if (error.name === 'AbortError') return false;
    throw error;
  }
}

// Only accept a child launched by this verification. A stale agent.lock or
// service descriptor is never authority to kill a process.
export async function finishVerificationChild(child, label, timeout = 30_000) {
  if (!child?.pid) return;
  if (!await exited(child, timeout)) {
    child.kill('SIGKILL');
    const stopped = await exited(child, 5000);
    throw Error(`${label} shutdown timed out. Owned child ${child.pid} ${stopped ? 'terminated' : 'is still running'}.`);
  }
  if (child.exitCode !== 0) throw Error(`${label} exited with ${child.signalCode ?? child.exitCode}.`);
}
