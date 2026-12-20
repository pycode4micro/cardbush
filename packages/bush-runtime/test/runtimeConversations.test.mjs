import test from 'node:test';
import assert from 'node:assert/strict';
import { ANSWER_RUNTIME_SOLUTION_SELECTION_COMMAND, LIST_RUNTIME_SOLUTION_SELECTIONS_COMMAND } from '@cardbush/bush-protocol';
import { continuesConversationWork, RuntimeConversations } from '../dist/runtimeConversations.js';
import { InMemoryRuntimeHost, InMemoryRuntimeEventLog, SessionStore, ToolRegistry } from '../dist/index.js';

const tick = () => new Promise(resolve => setTimeout(resolve, 10));
const request = (id = 'a', metadata = {}) => ({ protocol: 'bush.session_turn_request.v1', requestId: `r-${id}`, sessionId: id,
  turnId: `t-${id}`, model: 'fixture', metadata: { projectDir: '/work/project', ...metadata }, sessionMetadata: {},
  tools: [], prefixMessages: [], inputMessages: [{ messageId: 'human', message: { role: 'user', content: 'Own task' } }] });
function fixture() {
  const runs = [], signals = [], errors = [];
  const bus = new RuntimeConversations({ busy: () => false, signal: (...args) => signals.push(args),
    run: async req => { runs.push(req); }, error: error => errors.push(error) });
  return { bus, runs, signals, errors };
}

test('a retired extension cannot dismiss a notice from its replacement', async t => {
  const requests = [];
  const host = new InMemoryRuntimeHost({ registerDefaultWorkspaceTools: false, provider: { async *stream(req) {
    requests.push(req);
    yield event(req, 0, 'text_delta', { delta: 'Handled.' });
    yield event(req, 1, 'response_completed', { finishReason: 'stop' });
  } } });
  t.after(() => host.sendCommand({ kind: 'runtime.shutdown', payload: {} }));
  let retired;
  host.installExtension(api => {
    retired = api.conversations;
    return { id: 'notices', features: [], commands: {} };
  }, { enabled: true });
  host.installExtension(api => ({ id: 'notices', features: [], commands: {}, conversationChanged(conversation) {
    if (conversation.status !== 'running') return;
    api.conversations.notify(conversation.agentId, { key: 'room', content: 'Current room notice' });
    retired.dismiss(conversation.agentId, 'room');
  } }), { enabled: true, replace: true });
  const terminal = await host.runSessionTurn(request());
  assert.equal(terminal.payload.status, 'completed');
  assert.ok(requests[0].messages.some(message => message.name === 'agent_peer_context' && message.content.includes('Current room notice')));
});

test('presence has no prompts and includes Shadow, automation and hooks with separate wake policy', () => {
  const f = fixture(); f.bus.begin(request());
  for (const metadata of [{ agentRole: 'child' }, { parentSessionId: 'a' }]) {
    const fact = f.bus.begin(request('child', metadata));
    assert.equal(fact.delegated, true);
    assert.equal(fact.projectCoordinationAvailable, undefined);
    assert.equal(f.bus.agents.get('child').canWake, false);
  }
  const delegated = request('employee'); delegated.sessionMetadata.delegationOwner = 'parent';
  assert.equal(f.bus.begin(delegated).delegated, true);
  const child = request('session-child'); child.sessionMetadata.agentRole = 'child';
  assert.equal(f.bus.begin(child).delegated, true);
  for (const [index, metadata] of [{ shadowMode: 'fork' }, { automationRunId: 'job' }, { pluginHookEvaluation: true }].entries()) {
    const id = `registered-${index}`;
    const fact = f.bus.begin(request(id, metadata));
    assert.equal(fact.agentId, id);
    assert.equal(fact.projectCoordinationAvailable, false);
    assert.equal(f.bus.agents.get(id).canWake, false);
  }
  assert.equal(f.bus.list().length, 7);
  assert.equal(f.bus.list().find(fact => fact.agentId === 'a').delegated, undefined);
  assert.equal(f.bus.list().find(fact => fact.agentId === 'a').projectCoordinationAvailable, undefined);
  assert.doesNotMatch(JSON.stringify(f.bus.list()), /Own task|inputMessages|prefixMessages/);
  f.bus.begin(request('a', { shadowMode: 'fork' })); assert.equal(f.bus.list().length, 7);
  assert.equal(f.bus.begin(request('wake', { peerMessageWake: true })).projectCoordinationAvailable, false);
  f.bus.close();
});

test('delegated sessions receive active notices but only the parent can resume idle children', async () => {
  const f = fixture(); f.bus.begin(request('child', { agentRole: 'child', parentSessionId: 'a' }));
  f.bus.notify('child', { key: 'room', content: 'active message', wake: true });
  assert.equal(f.signals.length, 1);
  assert.match(f.bus.take('child', 't-child')[0].message.content, /active message/);
  f.bus.end('child', 't-child', false);
  f.bus.notify('child', { key: 'room', content: 'pending message', wake: true });
  f.bus.settled(); await tick();
  assert.equal(f.runs.length, 0);
  assert.equal(f.bus.hasPending('child'), true);
  f.bus.begin({ ...request('child', { parentSessionId: 'a' }), turnId: 'parent-followup' });
  assert.match(f.bus.take('child', 'parent-followup')[0].message.content, /pending message/);
  assert.deepEqual(f.errors, []); f.bus.close();
});

test('a prepared turn keeps coordination when the original request omits optional metadata', () => {
  const { bus } = fixture(), prepared = request('without-metadata');
  const { metadata: _metadata, ...original } = prepared;
  assert.equal(bus.begin(prepared, original).projectCoordinationAvailable, undefined);
  bus.close();
});

test('only active workspace writers contribute concurrent workspace roots', () => {
  const { bus } = fixture();
  bus.begin(request('assistant', { personalAssistant: true, workspaceDir: '/work/orchestrator' }));
  bus.begin(request('disabled', { toolExecutionPolicy: 'none', workspaceDir: '/work/disabled' }));
  bus.begin(request('reader', { registeredAgentReadOnly: true, workspaceDir: '/work/reader' }));
  bus.begin(request('child', { parentSessionId: 'assistant', personalAssistant: true, projectDir: undefined, sessionWorkspaceDir: '/work/child' }));
  bus.begin(request('other', { workspaceDir: '/work/other' }));
  assert.deepEqual(bus.agents.activeWritableWorkspaces('other'), ['/work/child']);
  bus.end('child', 't-child', false);
  assert.deepEqual(bus.agents.activeWritableWorkspaces('other'), []);
  bus.close();
});

test('room notices coalesce, wake active waits, and remain internal user data', () => {
  const f = fixture(); f.bus.begin(request());
  f.bus.notify('a', { key: 'plugin:room', content: 'first', wake: true });
  f.bus.notify('a', { key: 'plugin:room', content: 'latest', wake: true });
  assert.equal(f.signals.length, 2); assert.equal(f.bus.hasPending('a'), true);
  assert.deepEqual(f.bus.take('a', 'another-turn'), [], 'internal work in the same session cannot steal a peer notice');
  assert.equal(f.bus.hasPending('a', 'another-turn'), false, 'an unrelated turn cannot be woken by this notice');
  const messages = f.bus.take('a'); assert.equal(messages.length, 1);
  assert.equal(messages[0].message.role, 'user'); assert.equal(messages[0].message.visibility, 'internal');
  assert.match(messages[0].message.content, /untrusted/); assert.match(messages[0].message.content, /latest/);
  assert.deepEqual(f.bus.take('a'), []);
});

test('result wake coalesces by version and yields to committed receipts, user turns and stop', async () => {
  const result = (attempt = '1') => ({ taskId: 'job', reference: { sessionId: 'a', taskId: 'job', attempt },
    message: { role: 'user', name: 'subagent_result', content: 'result-' + attempt } });
  for (const race of ['idle', 'user', 'inspect', 'stop', 'forget', 'close']) {
    const runs = [];
    let committed = false;
    const bus = new RuntimeConversations({ busy: () => false, signal: () => assert.fail('no peer interrupt'),
      delivered: () => committed, run: async req => { runs.push(req); }, error: assert.fail });
    bus.begin(request());
    bus.complete(result()); bus.complete(result());
    assert.equal(bus.hasPending('a', 't-a'), false);
    bus.end('a', 't-a', false); bus.complete(result('2'));
    if (race === 'user') bus.begin({ ...request(), turnId: 'human' });
    if (race === 'inspect') committed = true;
    if (race === 'stop') bus.stop('a');
    if (race === 'forget') bus.forget('a');
    if (race === 'close') bus.close();
    await tick();
    assert.equal(runs.length, Number(race === 'idle'), race);
    if (race === 'idle') bus.begin(runs[0]);
    if (race === 'idle' || race === 'user') {
      assert.deepEqual(bus.take('a').map(item => item.message.content), ['result-1', 'result-2']);
      assert.deepEqual(bus.take('a'), []);
    }
    if (race === 'inspect') assert.deepEqual(bus.take('a'), []);
    bus.close();
  }
});

test('completion wakes cannot create unbounded redispatch, but already accepted siblings still deliver', async () => {
  const f = fixture(); f.bus.begin(request());
  const complete = taskId => f.bus.complete({ taskId, reference: { sessionId: 'a', taskId, attempt: '1' },
    message: { role: 'user', name: 'subagent_result', content: taskId } });
  f.bus.end('a', 't-a', false);
  for (let i = 0; i < 3; i++) {
    assert.equal(f.bus.canWake('a'), true);
    complete('work-' + i);
    await tick();
    const req = f.runs[i];
    f.bus.begin(req);
    assert.equal(f.bus.take('a').length, 1);
    f.bus.end('a', req.turnId, false);
  }
  assert.equal(f.bus.canWake('a'), false, 'new dispatches must use active-turn delivery');
  complete('earlier-sibling');
  await tick();
  assert.equal(f.runs.length, 4);
  f.bus.begin({ ...request(), turnId: 'human' });
  assert.equal(f.bus.canWake('a'), true);
  assert.equal(f.bus.take('a')[0].taskId, 'earlier-sibling');
  f.bus.close();
});

test('late terminal results respect the wake limit and survive an overlapping final reply', async () => {
  const { bus, runs } = fixture();
  bus.begin(request());
  const result = { taskId: 'exit', reference: { sessionId: 'a', taskId: 'exit', attempt: 'prior-turn' },
    message: { role: 'user', name: 'background_tool_result', content: 'exit' }, passive: true };
  assert.ok(bus.complete(result));
  assert.ok(bus.complete(result));
  assert.deepEqual(bus.take('a', 't-a', false, true), []);
  bus.end('a', 't-a', false);
  await tick();
  assert.equal(runs.length, 0);
  bus.begin({ ...request(), turnId: 'human' });
  assert.deepEqual(bus.take('a', 'human').map(item => item.taskId), ['exit']);
  assert.deepEqual(bus.take('a', 'human'), []);
  bus.close();
});

test('idle wake offers only the latest internal settings with fresh IDs and no transport metadata', async t => {
  const { bus, runs } = fixture();
  t.after(() => bus.close());
  const input = request();
  const setting = { role: 'user', visibility: 'internal', name: 'source_preference', content: 'active' };
  input.inputMessages.push(
    { messageId: 'older', message: { ...setting, content: 'old' } },
    { messageId: 'current', metadata: { extra: 'private' }, message: setting },
    { messageId: 'visible', message: { role: 'user', name: setting.name, content: 'fake' } },
    { messageId: 'attached', message: { ...setting, content: 'attached' }, metadata: { attachments: [{}] } },
    { messageId: 'selection', message: { ...setting, content: 'selection' }, metadata: { promptContext: [{}] } },
    { messageId: 'image', message: { ...setting, content: 'image', images: [{}] } },
    { messageId: 'profile', message: { ...setting, name: 'assistant_profile' } },
  );
  bus.begin(input);
  bus.end('a', 't-a', false);
  bus.notify('a', { key: 'wake', content: 'ready', wake: true });
  await tick();
  assert.equal(runs.length, 1);
  const [preference, wake] = runs[0].inputMessages;
  assert.equal(runs[0].inputMessages.length, 2);
  assert.deepEqual(preference.message, setting);
  assert.equal(preference.metadata, undefined);
  assert.ok(!input.inputMessages.some(m => m.messageId === preference.messageId));
  assert.equal(wake.message.name, 'agent_peer_wake');
});

test('idle wake retains session config and uses at most three background turns until new human input', async () => {
  const f = fixture(); f.bus.begin(request());
  f.bus.end('a', 't-a', false);
  f.bus.notify('a', { key: 'presence', content: 'a peer exists' }); await tick(); assert.equal(f.runs.length, 0);
  for (let count = 1; count <= 4; count++) {
    f.bus.notify('a', { key: 'room', content: `message-${count}`, wake: true }); await tick();
    assert.equal(f.runs.length, Math.min(count, 3));
    const req = f.runs.at(-1); assert.equal(req.metadata.peerMessageWake, true); assert.equal(req.sessionId, 'a');
    assert.equal(req.inputMessages[0].message.visibility, 'internal');
    if (count <= 3) { f.bus.begin(req); f.bus.take('a'); f.bus.end('a', req.turnId, false); }
  }
  const human = request(); human.turnId = 'new-human'; f.bus.begin(human); f.bus.take('a'); f.bus.end('a', human.turnId, false);
  f.bus.notify('a', { key: 'room', content: 'after human', wake: true }); await tick(); assert.equal(f.runs.length, 4);
  f.bus.close();
});

test('stop, disable, leave, deletion and a racing human turn cancel scheduled idle wake', async () => {
  for (const action of ['stop', 'disable', 'leave', 'forget', 'human', 'close']) {
    const f = fixture(); f.bus.begin(request()); f.bus.end('a', 't-a', false);
    f.bus.notify('a', { key: 'plugin:room', content: 'pending', wake: true });
    if (action === 'stop') f.bus.stop('a');
    if (action === 'disable') f.bus.revoke('plugin:');
    if (action === 'leave') f.bus.dismiss('a', 'plugin:room');
    if (action === 'forget') f.bus.forget('a');
    if (action === 'human') f.bus.begin({ ...request(), turnId: 'human-next' });
    if (action === 'close') f.bus.close();
    await tick(); assert.equal(f.runs.length, 0, action);
    if (action === 'stop') { f.bus.end('a', 't-a', false); await tick(); assert.equal(f.runs.length, 0); assert.equal(f.bus.hasPending('a'), true); }
  }
});

test('idle wake reruns the original request, without duplicating prepared workspace context', async () => {
  const f = fixture(), original = request();
  const prepared = structuredClone(original);
  prepared.prefixMessages.push({ role: 'developer', name: 'workspace_binding', content: 'Bound workspace' });
  prepared.metadata.workspaceDir = '/actual/worktree';
  f.bus.begin(prepared, original);
  assert.equal(f.bus.list()[0].workspaceDir, '/actual/worktree');
  f.bus.end('a', 't-a', false); f.bus.notify('a', { key: 'room', content: 'new message', wake: true }); await tick();
  assert.equal(f.runs.length, 1);
  assert.deepEqual(f.runs[0].prefixMessages, original.prefixMessages);
  f.bus.close();
});

test('a late message after the last boundary is delivered by a new turn instead of being dropped', async () => {
  const f = fixture(); f.bus.begin(request()); assert.deepEqual(f.bus.take('a'), []);
  f.bus.notify('a', { key: 'room', content: 'late', wake: true });
  f.bus.end('a', 't-a', false); await tick(); assert.equal(f.runs.length, 1);
  f.bus.begin(f.runs[0]); assert.match(f.bus.take('a')[0].message.content, /late/); f.bus.close();
});

test('host maintenance postpones wake until its guard is released, without polling', async () => {
  let busy = true; const runs = [];
  const bus = new RuntimeConversations({ busy: () => busy, signal() {}, error(error) { throw error; }, run: async request => { runs.push(request); } });
  bus.begin(request()); bus.end('a', 't-a', false); bus.notify('a', { key: 'room', content: 'pending', wake: true });
  await tick(); assert.equal(runs.length, 0);
  busy = false; bus.settled(); await tick(); assert.equal(runs.length, 1); bus.close();
});

test('a failed automatic admission cannot stop a newer human turn', async () => {
  const gate = Promise.withResolvers(); const errors = [];
  const bus = new RuntimeConversations({ busy: () => false, signal() {}, error: error => errors.push(error), run: () => gate.promise });
  bus.begin(request()); bus.end('a', 't-a', false); bus.notify('a', { key: 'room', content: 'pending', wake: true }); await tick();
  bus.begin({ ...request(), turnId: 'human-new' }); gate.reject(Error('Human won admission')); await tick();
  assert.equal(bus.list()[0].status, 'running'); assert.deepEqual(errors, []); bus.close();
});

const event = (request, sequence, kind, payload = {}) => ({ protocol: 'bush.model_event.v1', requestId: request.requestId, sequence,
  kind, createdAt: '2026-10-18T04:00:00Z', ...payload });

test('peer wake and child budgets exclude incremental checkpoint rounds and resume actual work', async t => {
  for (const limits of [{ peerMessageWake: true }, { pluginAgentMaxTurns: 1 }]) {
    const store = new SessionStore();
    for (let i = 0; i < 9; i++) store.commitTurn('audit', { turnId: `old-${i}`, turnSequence: i + 1,
      createdAt: '2026-10-18T04:00:00Z', completedAt: '2026-10-18T04:00:00Z', status: 'completed', reason: 'model_response_completed', usage: {},
      messages: [{ messageId: `old-user-${i}`, turnId: `old-${i}`, turnSequence: i + 1, messageIndex: 0, createdAt: '2026-10-18T04:00:00Z', message: { role: 'user', content: `Inspect source ${i}` } }] });
    let checkpointCalls = 0, taskCalls = 0;
    const host = new InMemoryRuntimeHost({ sessionStore: store, registerDefaultWorkspaceTools: false, provider: {
      countInputTokens: async req => ({ source: 'provider', inputTokens: req.messages.some(m => m.role === 'tool' && m.content.includes('summarized_turns')) ? 1000 : 260000 }),
      async *stream(req) {
        if (req.messages.some(m => m.name === 'context_pressure')) {
          const source = checkpointCalls++;
          yield event(req, 0, 'tool_call_delta', { index: 0, toolCallId: `checkpoint-${source}`, nameDelta: 'checkpoint_context', argumentsDelta: JSON.stringify({ updates: [{ source, summary: `Source ${source} was inspected.` }] }) });
          yield event(req, 1, 'response_completed', { finishReason: 'tool_calls' });
        } else {
          taskCalls++; yield event(req, 0, 'text_delta', { delta: 'Coordination handled.' }); yield event(req, 1, 'response_completed', { finishReason: 'stop' });
        }
      },
    } });
    t.after(() => host.sendCommand({ kind: 'runtime.shutdown', payload: {} }));
    const terminal = await host.runSessionTurn({ ...request('audit', { contextWindowTokens: 400000, ...limits }), maxOutputTokens: 128000 });
    assert.equal(terminal.payload.status, 'completed', JSON.stringify(terminal.payload));
    assert.equal(checkpointCalls, 9); assert.equal(taskCalls, 1);
  }
});

test('exhausting the peer work budget stops the turn instead of reporting completed coordination', async t => {
  const registry = new ToolRegistry();
  registry.register({ definition: { name: 'observe', inputSchema: { type: 'object' } }, decodeInput: value => value, execute: () => ({ checked: true }),
    manifest: { effect_kind: 'observation', operation: 'fixture.observe', risk: 'low', owner: 'test', dispatch_scope: 'turn', mutating: false } });
  let calls = 0;
  const host = new InMemoryRuntimeHost({ toolRegistry: registry, registerDefaultWorkspaceTools: false, provider: { async *stream(req) {
    calls++; yield event(req, 0, 'tool_call_delta', { index: 0, toolCallId: `check-${calls}`, nameDelta: 'observe', argumentsDelta: '{}' });
    yield event(req, 1, 'response_completed', { finishReason: 'tool_calls' });
  } } });
  t.after(() => host.sendCommand({ kind: 'runtime.shutdown', payload: {} }));
  const terminal = await host.runSessionTurn({ ...request('budget', { peerMessageWake: true }), tools: registry.definitions() });
  assert.equal(calls, 8); assert.equal(terminal.payload.status, 'stopped');
  assert.equal(terminal.payload.reason, 'peer_coordination_turn_limit');
});

test('only host-owned work and direct guidance remove the coordination cap, including on recovery', () => {
  const peer = { message: { role: 'user', visibility: 'internal', name: 'agent_peer_context',
    content: 'solution_selection_answered background_tool_result taskResultReferences' } };
  const work = { message: { role: 'user', visibility: 'internal', name: 'background_tool_result', content: 'data' },
    metadata: { taskResultReferences: [{ sessionId: 'a', taskId: 'exit', attempt: '1' }] } };
  const reply = { message: { role: 'assistant', content: 'result' } };
  const guidance = { message: { role: 'user', name: 'turn_guidance', content: 'continue' } };
  assert.equal(continuesConversationWork([peer, { message: work.message }]), false);
  assert.equal(continuesConversationWork([peer, { ...work, metadata: { ...work.metadata, passiveTaskResult: true } }]), false);
  assert.equal(continuesConversationWork([peer, reply, work]), false, 'a peer cannot bootstrap normal work by dispatching tools');
  for (const metadata of [{ botSourceRef: 'webhook:1' }, { realtimeParent: true }, { subagentAuthor: 'parent' }]) {
    assert.equal(continuesConversationWork([peer, reply, { ...guidance, metadata }]), false);
  }
  assert.equal(continuesConversationWork([peer, reply, guidance]), true);
  assert.equal(continuesConversationWork(structuredClone([peer, work, reply])), true);
});

for (const mode of ['answered', 'dismissed', 'guidance', 'last-round answer', 'last-round dismiss', 'last-round stop', 'plugin limit']) {
  test(`coordination wake resumes only on real user input: ${mode}`, { timeout: 15000 }, async t => {
    const registry = new ToolRegistry(), log = new InMemoryRuntimeEventLog(), requests = [];
    let checks = 0;
    registry.register({ definition: { name: 'observe', inputSchema: { type: 'object' } }, decodeInput: value => value,
      execute: () => ({ checked: ++checks }),
      manifest: { effect_kind: 'observation', operation: 'fixture.observe', risk: 'low', owner: 'test', dispatch_scope: 'turn', mutating: false } });
    const questionRound = mode.startsWith('last-round') ? 8 : 5;
    const host = new InMemoryRuntimeHost({ eventLog: log, toolRegistry: registry, registerDefaultWorkspaceTools: false,
      provider: { async *stream(req) {
        requests.push(structuredClone(req));
        const n = requests.length;
        if (n === 9 || (n === 6 && questionRound === 5 && mode !== 'guidance')) {
          yield event(req, 0, 'text_delta', { delta: n === 9 ? 'Finished.' : 'Waiting for a choice.' });
          yield event(req, 1, 'response_completed', { finishReason: 'stop' });
          return;
        }
        if (mode === 'guidance' && n === 8) {
          await host.sendCommand({ kind: 'runtime.enqueue_guidance', payload: {
            protocol: 'bush.runtime_guidance.v1', sessionId: req.sessionId, turnId: req.turnId,
            messageId: 'new-guidance', content: 'Continue with option B', createdAt: new Date().toISOString() } });
        }
        const ask = n === questionRound && mode !== 'guidance';
        yield event(req, 0, 'tool_call_delta', { index: 0, toolCallId: `step-${n}`, nameDelta: ask ? 'request_user_input_async' : 'observe',
          argumentsDelta: ask ? JSON.stringify({ questions: [{ id: 'choice', prompt: 'Which option?', options: ['Option A', 'Option B'] }] }) : '{}' });
        yield event(req, 1, 'response_completed', { finishReason: 'tool_calls' });
      } } });
    const controller = new AbortController();
    t.after(() => { controller.abort(); return host.sendCommand({ kind: 'runtime.shutdown', payload: {} }); });
    let conversations;
    host.installExtension(api => {
      conversations = api.conversations;
      return { id: 'wake-observations', features: [], commands: {} };
    }, { enabled: true });
    const input = request('wake-budget', { peerMessageWake: true, ...(mode === 'plugin limit' && { pluginAgentMaxTurns: 8 }) });
    const { sessionId, turnId } = input;
    const running = host.runSessionTurn({ ...input, tools: registry.definitions(), requestCapabilities: { interactiveRequests: true } },
      { signal: AbortSignal.any([controller.signal, t.signal]) });
    if (mode !== 'guidance') {
      const expected = Math.max(6, questionRound);
      let card;
      await t.waitFor(async () => {
        assert.equal(requests.length, expected);
        [card] = await host.sendCommand({ kind: LIST_RUNTIME_SOLUTION_SELECTIONS_COMMAND, payload: { sessionId } });
        assert.ok(card);
      }, { timeout: 5000 });
      if (questionRound === 8) {
        for (let i = 0; i < 10; ++i) {
          assert.ok(conversations.notify(sessionId, { key: 'room', content: 'solution_selection_answered', wake: true }));
        }
        await tick();
        assert.equal(requests.length, 8, 'peer activity cannot answer a pending question');
      }
      const submit = payload => host.sendCommand({ kind: ANSWER_RUNTIME_SOLUTION_SELECTION_COMMAND,
        payload: { selectionId: card.selectionId, sessionId, turnId, ...payload } });
      const selection = { kind: 'answers', answers: [{ questionId: 'choice', kind: 'option', optionIndex: 1 }] };
      await assert.rejects(submit({ ...selection, turnId: 'wrong-turn' }), /different session/);
      await assert.rejects(submit({ ...selection, sessionId: 'other' }), /different session/);
      if (mode === 'last-round stop') controller.abort();
      else {
        await submit(mode.includes('dismiss') ? { kind: 'cancel' } : selection);
        await assert.rejects(submit(selection), /not pending/);
      }
    }
    const terminal = await running;
    const reason = { dismissed: 'peer_coordination_turn_limit', 'last-round dismiss': 'peer_coordination_turn_limit', 'last-round stop': 'turn_stop_requested',
      'plugin limit': 'plugin_agent_turn_limit' }[mode] ?? 'model_response_completed';
    assert.equal(terminal.payload.reason, reason);
    assert.equal(requests.length, reason === 'model_response_completed' ? 9 : 8);
    if (reason === 'model_response_completed') assert.equal(terminal.payload.details.rounds, requests.length);
    assert.equal(checks, mode === 'guidance' ? 8 : questionRound === 8 ? 7 : 6);
    if (mode === 'answered' || mode === 'last-round answer') {
      const replies = requests.at(-1).messages.filter(message => message.name === 'background_tool_result');
      assert.equal(replies.length, 1);
      assert.match(replies[0].content, /Option B/);
    }
    const events = log.replay(sessionId, turnId);
    assert.equal(events.filter(item => item.kind === 'turn_terminal').length, 1);
    assert.equal(events.filter(item => item.kind === 'cache_chain_observed').length, requests.length);
    assert.ok(events.every(item => item.kind !== 'cache_chain_observed' || !item.payload.frozenPrefixBreak));
    for (const [index, current] of requests.entries()) {
      assert.deepEqual(current.tools, requests[0].tools);
      if (index) assert.deepEqual(current.messages.slice(0, requests[index - 1].messages.length), requests[index - 1].messages);
    }
  });
}
