import test from 'node:test';
import assert from 'node:assert/strict';
import { finalizeRuntimeTurn } from '../dist/runtimeTurnFinalization.js';

test('post-commit failures leave one terminal event and still acknowledge background work', async () => {
  const steps = [], errors = [];
  const terminal = await finalizeRuntimeTurn({ status: 'completed', reason: 'model_completed', details: {} }, {
    workspace: {
      async checkpoint() { steps.push('checkpoint'); return { sessionId: 'parent' }; },
      publish() { steps.push('workspace'); throw Error('projection'); },
    },
    async prepareSession() { steps.push('prepare'); return 'new title'; },
    completedAt: () => '2026-12-02T00:00:00Z',
    commitSession(payload) { steps.push('commit'); assert.equal(payload.completedAt, '2026-12-02T00:00:00Z'); },
    updateTitle(title) { steps.push('title'); assert.equal(title, 'new title'); },
    async beforeTerminal() { steps.push('hooks'); throw Error('lifecycle hook'); },
    publishTerminal(payload) { steps.push('terminal'); return { kind: 'turn_terminal', payload }; },
    background: {
      stop: () => assert.fail('Completed work must not be stopped'),
      async acknowledge() { steps.push('acknowledge'); throw Error('acknowledgement'); },
    },
    async emitStop() { steps.push('automation'); },
    reportError(error) { errors.push(error.message); throw Error('diagnostics'); },
  });
  assert.equal(terminal.payload.status, 'completed');
  assert.deepEqual(steps, ['checkpoint', 'prepare', 'commit', 'title', 'hooks', 'workspace', 'terminal', 'acknowledge', 'automation']);
  assert.deepEqual(errors, ['lifecycle hook', 'projection', 'acknowledgement']);
});
