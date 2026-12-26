const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');

// The runtime owns the individual transport, handshake and discovery deadlines.
// Allow for their combined defaults (15 + 15 + 60 s) and managed service teardown.
const observationMs = 110_000;
const protocol = 'bush.runtime_ipc.v1';

function diagnostic(snapshot, target, started, code) {
  const pending = snapshot?.pendingServerIds ?? [];
  const services = (snapshot?.servers ?? []).filter(s => target === s.id || pending.includes(s.id) ||
    s.updateState || s.health === 'unavailable').map(s => ({
    id: s.id, health: s.health, update: s.updateState, phase: s.lastFailure?.details?.phase, drainStage: s.lastFailure?.details?.stage,
    error: s.lastFailure?.code, tools: s.tools.length,
  }));
  // Avoid raw transport errors, environment and tool content in CI output.
  return Object.assign(new Error('MCP observation failed ' + JSON.stringify({
    target: target ?? 'configuration', elapsedMs: Math.round(performance.now() - started), code,
    state: snapshot?.applicationState, phase: snapshot?.applicationPhase, pending,
    revision: snapshot?.revision, pendingRevision: snapshot?.pendingRevision,
    configurationRevision: snapshot?.configurationRevision, services,
  })), { code });
}

function mcpWorkerWait(controller) {
  async function read(target, signal) {
    const operationId = randomUUID();
    const request = controller.command({ protocol, type: 'command', operationId,
      command: { kind: 'runtime.get_mcp_snapshot', payload: target ? { waitForServer: target } : {} } });
    let cancel;
    const timeout = new Promise((_, reject) => {
      cancel = () => {
        // Cancels only this observer. The service and other waiters continue.
        void controller.cancelOperation({ protocol, type: 'cancel_operation', operationId }).catch(() => {});
        reject(signal.reason);
      };
      signal.addEventListener('abort', cancel, { once: true });
    });
    try { return await Promise.race([request, timeout]); }
    finally { signal.removeEventListener('abort', cancel); }
  }

  async function wait(target, timeoutMs = observationMs) {
    const started = performance.now();
    const signal = AbortSignal.timeout(timeoutMs);
    let snapshot;
    try {
      while (true) {
        signal.throwIfAborted();
        const response = await read(target, signal);
        if (!response.ok) throw response.error;
        snapshot = response.result;
        if (!snapshot || snapshot.applicationState === 'failed') {
          throw Object.assign(new Error('MCP configuration failed'), { code: 'mcp_application_failed' });
        }
        if (target) {
          const server = snapshot.servers.find(s => s.id === target);
          if (server?.health !== 'ready' || server.updateState || snapshot.pendingServerIds?.includes(target)) {
            throw Object.assign(new Error('MCP server did not become ready'), { code: server?.lastFailure?.code ?? 'mcp_target_not_ready' });
          }
          return snapshot;
        }
        if (snapshot.applicationState === 'applied') return snapshot;
        await delay(25, undefined, { signal });
      }
    } catch (error) {
      const code = signal.aborted ? 'mcp_observation_timeout' : error?.details?.causeCode ?? error?.code ?? 'mcp_observation_failed';
      if (!snapshot) {
        const current = await read(undefined, AbortSignal.timeout(1_000)).catch(() => undefined);
        if (current?.ok) snapshot = current.result;
      }
      throw diagnostic(snapshot, target, started, code);
    }
  }
  return { applied: timeoutMs => wait(undefined, timeoutMs), waitForServer: wait };
}

module.exports = { mcpWorkerWait, observationMs };
