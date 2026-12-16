import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { tmpdir } from 'node:os';
import * as protocol from '@cardbush/bush-protocol';
import { InMemoryRuntimeHost } from '@cardbush/bush-runtime';
import { loadChatTranscript } from './helpers/load-chat-transcript.mjs';

import ts from 'typescript';

const read = (...parts) => fs.readFileSync(path.join(process.cwd(), ...parts), 'utf8');
const api = read('src', 'backend', 'api.ts');
const goalState = read('src', 'shared', 'goalState.ts');
const hook = read('src', 'hooks', 'useCardbushChat.ts');
const runtimeChat = read('src', 'backend', 'runtimeChat.ts');

assert.doesNotMatch(api, /\/v1\/experimental|\/v1\/turns/);
assert.match(api, /runtime\.client\.getGoal\(normalized\)/);
assert.match(api, /runtime\.client\.updateGoal\(\{/);
assert.match(api, /export async function fetchGoalRuntimeStatus/);
assert.match(api, /streamRuntimeTurnEvents\(request\)/);
assert.match(runtimeChat, /runtime\.client\.events\(\{/);
assert.match(runtimeChat, /afterSequence: request\.afterSequence/);
assert.match(runtimeChat, /lastEventId: request\.lastEventId/);

assert.match(hook, /fetchExperimentalGoals\(normalized\)/);
assert.match(hook, /fetchGoalRuntimeStatus\(\)/);
assert.match(hook, /applyGoalExecution\(sessionId, execution\)/);
assert.match(hook, /streamTurnEvents\(\{/);
assert.match(hook, /fetchPendingInteraction\(sessionId\)/);
assert.match(hook, /Promise\.allSettled/);

const transpiled = ts.transpileModule(goalState, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});
const goalModule = { exports: {} };
vm.runInNewContext(transpiled.outputText, {
  module: goalModule,
  exports: goalModule.exports,
  require: id => id === '@cardbush/bush-protocol' ? protocol : {},
  Date,
  JSON,
});
const { applyGoalToolUpdate, goalToolUpdateFromExecution, isGoalSelfCheckMessage } = goalModule.exports;
const goal = {
  protocol: 'bush.goal.v1',
  goalId: 'goal-1',
  sessionId: 'session-1',
  objective: 'ship the feature',
  status: 'active',
  statusReason: '',
  consumedTokens: 12,
  revision: 2,
  createdAt: '2026-08-14T00:00:00Z',
  updatedAt: '2026-08-14T00:00:00Z',
};
const execution = (decision, status, reason) => ({
  id: `tool-${decision}`,
  name: 'functions.update_goal',
  state: 'completed',
  summary: '',
  output: JSON.stringify({
    goal_update: { goal_id: 'goal-1', session_id: 'session-1', decision, status, reason },
  }),
  success: true,
  createdAt: '2026-08-14T00:00:01Z',
  metadata: {},
});

const continued = goalToolUpdateFromExecution(execution('continue', 'active', 'more work remains'));
const native = goalToolUpdateFromExecution({ name: 'create_goal', success: true, output: '', metadata: { nativeResult: goal } });
assert.equal(applyGoalToolUpdate(null, native).goalId, goal.goalId);
const stopped = { ...goal, status: 'cancelled', revision: 3 };
assert.equal(applyGoalToolUpdate(stopped, native), stopped, 'late creation cannot overwrite cancellation');
assert.equal(applyGoalToolUpdate(stopped, continued), stopped, 'legacy progress cannot reopen a closed goal');
assert.equal(goalToolUpdateFromExecution({ ...execution('complete', 'complete', 'late'), success: false }), null);
const nativeComplete = { ...goal, status: 'complete', revision: 4, consumedTokens: 338 };
const completedReceipt = goalToolUpdateFromExecution({ name: 'update_goal', output: JSON.stringify(nativeComplete), metadata: {} });
assert.equal(applyGoalToolUpdate(goal, completedReceipt).consumedTokens, 338);
assert.equal(continued.decision, 'continue');
assert.equal(applyGoalToolUpdate(goal, continued).status, 'active');
const completed = goalToolUpdateFromExecution(execution('complete', 'complete', 'verified by tests'));
assert.equal(applyGoalToolUpdate(goal, completed).statusReason, 'verified by tests');
const blocked = goalToolUpdateFromExecution(execution('blocked', 'blocked', 'credential missing'));
assert.equal(applyGoalToolUpdate(goal, blocked).status, 'blocked');

assert.equal(isGoalSelfCheckMessage({
  id: 'runtime-user', role: 'user', content: 'call update_goal',
  metadata: { runtime_user_label: 'goal_self_check' },
}), true);
assert.equal(isGoalSelfCheckMessage({
  id: 'real-user', role: 'user', content: 'continue', metadata: {},
}), false);

// Exercise the real desktop continuation loop. Creating the session before the
// first send leaves its workspace binding on the request, not the saved session.
async function desktopContinuation() {
  const sessionId = 'empty-desktop-session';
  const root = fs.mkdtempSync(path.join(tmpdir(), 'cardbush-goal-'));
  const requests = [], turns = [], listeners = new Set();
  const actions = [
    ['create_goal', { objective: 'Verify the result' }], 'Working.',
    ['update_goal', { status: 'complete', statusReason: 'Verified.' }], 'Done.',
  ];
  const host = new InMemoryRuntimeHost({ dataRoot: root, provider: { async *stream(request) {
    const index = requests.push(structuredClone(request)) - 1;
    const step = actions[index];
    assert.ok(step, 'unexpected model request');
    const base = { protocol: 'bush.model_event.v1', requestId: request.requestId, createdAt: new Date().toISOString() };
    yield { ...base, sequence: 0, kind: 'usage', inputTokens: 100, cachedInputTokens: 70, outputTokens: 15 };
    if (typeof step === 'string') yield { ...base, sequence: 1, kind: 'text_delta', delta: step };
    else yield { ...base, sequence: 1, kind: 'tool_call_delta', index: 0, toolCallId: 'action-' + index,
      nameDelta: step[0], argumentsDelta: JSON.stringify(step[1]) };
    yield { ...base, sequence: 2, kind: 'response_completed', finishReason: typeof step === 'string' ? 'stop' : 'tool_calls' };
  } } });
  const runtime = {
    onStreamFrame(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    async startStream({ protocol, subscriptionId, request }) {
      const emit = frame => listeners.forEach(fn => fn({ protocol, type: 'stream_frame', subscriptionId, frame }));
      for await (const event of host.openEventStream(request)) emit({ kind: 'event', event });
      emit({ kind: 'end' });
    },
    async stopStream() {}, async cancelOperation() {},
    async command({ protocol: version, operationId, command }) {
      if (command.kind === protocol.RUN_RUNTIME_SESSION_TURN_COMMAND) turns.push(command.payload);
      const result = await host.sendCommand(structuredClone(command));
      return { protocol: version, type: 'command_response', operationId, ok: true, result };
    },
  };
  const cardbushDesktop = {
    runtime, readAgentInstructions: async () => [],
    async productHostCommand({ kind }) {
      if (kind === 'model.resolve') return { ok: true, value: { model: 'fixture', binding: { bindingId: 'local', revision: '1' } } };
      if (kind === 'subagents.get') return { ok: true, value: { model: { mode: 'inherit' }, disabledTools: [] } };
      return { ok: false };
    },
  };
  try {
    await host.sendCommand({ kind: 'runtime.create_session', payload: { sessionId, metadata: {} } });
    const { streamRuntimeChat } = await loadChatTranscript({
      source: `export { streamRuntimeChat } from ${JSON.stringify(path.resolve('src/backend/runtimeChat.ts'))};`,
      globals: { console, AbortController, DOMException, TextEncoder, TextDecoder, structuredClone, setTimeout, clearTimeout,
        CustomEvent, queueMicrotask, process: { env: { NODE_ENV: 'test' } },
        window: { setTimeout, clearTimeout, cardbushDesktop, dispatchEvent: () => true } },
    });
    await streamRuntimeChat({ sessionId, userInput: 'Verify the result.', workspaceDir: root, model: 'fixture',
      allowedTools: [...protocol.GOAL_TOOL_NAMES], uiLanguage: 'en', signal: AbortSignal.timeout(15000) });
    assert.equal(turns.length, 2);
    assert.equal(turns[1].metadata.goalContinuation.afterTurnId, turns[0].turnId);
    assert.equal(requests.length, actions.length);
    assert.ok(requests[0].messages.some(m => m.name === 'workspace_binding' && m.content.includes(root)));
    for (const [i, request] of requests.entries()) {
      if (!i) continue;
      const previous = requests[i - 1];
      assert.deepEqual(request.tools, previous.tools);
      assert.deepEqual(request.messages.slice(0, previous.messages.length), previous.messages);
    }
    const state = await host.sendCommand({ kind: 'runtime.get_goal', payload: { sessionId } });
    assert.equal(state.origin, 'agent');
    assert.equal(state.status, 'complete');
    assert.equal(state.consumedTokens, 180);
  } finally {
    await host.sendCommand({ kind: 'runtime.shutdown', payload: {} });
    fs.rmSync(root, { recursive: true, force: true });
  }
}

await desktopContinuation();
console.log('typed Goal contract tests passed');
