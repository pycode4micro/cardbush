import { join } from 'node:path';
import { FileSessionEventPersistence, FileToolExecutionPersistence, InMemoryRuntimeHost,
  SessionStore, ToolExecutionStore, ToolRegistry } from '../../dist/index.js';

export function openRecoveryHost(root, launch = false) {
  const sessions = new FileSessionEventPersistence({ root: join(root, 'sessions') });
  const tools = new FileToolExecutionPersistence({ root: join(root, 'tools') });
  const store = new ToolExecutionStore({ persistence: tools }), registry = new ToolRegistry();
  const requests = [], errors = [];
  const host = new InMemoryRuntimeHost({ dataRoot: root, durableRecovery: true, settleOrphanedTurns: true,
    toolRegistry: registry, sessionStore: new SessionStore({ persistence: sessions }), toolExecutionStore: store,
    onRecoveryError: error => errors.push(error),
    provider: { async *stream(request) {
      requests.push(structuredClone(request));
      const base = { protocol: 'bush.model_event.v1', requestId: request.requestId, createdAt: new Date().toISOString() };
      yield { ...base, sequence: 0, kind: 'response_started' };
      const start = launch && requests.length === 1;
      if (start) {
        const windows = process.platform === 'win32';
        yield { ...base, sequence: 1, kind: 'tool_call_delta', index: 0, toolCallId: 'start-call',
          nameDelta: 'exec_command', argumentsDelta: JSON.stringify({
            command: windows ? "Write-Output 'private-marker'; while (!(Test-Path 'release')) { Start-Sleep -Milliseconds 50 }"
              : 'echo private-marker; for i in $(seq 1 100); do [ ! -f release ] || break; sleep 0.1; done',
            cwd: root, shell: windows ? 'powershell' : 'posix', yield_time_ms: 1, timeout_ms: 20000,
            ...(launch === 'manual' && { notify_on_exit: false }),
          }) };
      } else yield { ...base, sequence: 1, kind: 'text_delta', delta: 'Received.' };
      yield { ...base, sequence: 2, kind: 'response_completed', finishReason: start ? 'tool_calls' : 'stop' };
    } } });
  const run = (turnId, sessionId = 'owner') => host.runSessionTurn({
    protocol: 'bush.session_turn_request.v1', requestId: 'request-' + turnId, sessionId, turnId,
    model: 'fixture', permissionMode: 'all_free', prefixMessages: [], inputMessages: [
      { messageId: 'input-' + turnId, message: { role: 'user', content: turnId } },
    ], tools: registry.definitions(), metadata: { workspaceDir: root, individuation: { habits: false, predictions: false } },
  });
  return { host, run, requests, errors, store, async close() {
    try { await host.sendCommand({ kind: 'runtime.shutdown', payload: {} }); }
    finally { tools.close(); sessions.close(); }
  } };
}
