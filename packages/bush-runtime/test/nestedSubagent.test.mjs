import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assistantProfileSchema, PERSONAL_ASSISTANT_SESSION } from '@cardbush/bush-protocol';
import { InMemoryRuntimeHost, SessionStore, SubagentTaskStore, ToolRegistry, ToolExecutionCoordinator,
  buildChildTurnRequest, registerSubagentTool } from '../dist/index.js';
import { SubagentResumeStore } from '../dist/subagentResumeStore.js';
import { RegisteredAgentStore } from '../dist/registeredAgents.js';
import { FileSessionEventPersistence } from '../dist/fileSessionEventPersistence.js';
import { FileSubagentTaskPersistence } from '../dist/fileSubagentTaskPersistence.js';
import { toChatCompletionsParams } from '../../bush-provider-openai/dist/chatCompletions.js';
import { toResponsesCreateParams } from '../../bush-provider-openai/dist/responses.js';

const pause = () => new Promise(resolve => setTimeout(resolve, 10));
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
async function until(read) {
  for (let attempt = 0; attempt < 500; attempt++) {
    const value = await read();
    if (value) return value;
    await pause();
  }
  assert.fail('Nested delegation did not settle');
}

function* answer(request, output) {
  const event = { protocol: 'bush.model_event.v1', requestId: request.requestId, createdAt: new Date().toISOString() };
  const calls = typeof output === 'string' ? [] : [output].flat();
  let sequence = 0;
  if (typeof output === 'string') yield { ...event, sequence: sequence++, kind: 'text_delta', delta: output };
  for (const [index, call] of calls.entries()) yield { ...event, sequence: sequence++, kind: 'tool_call_delta', index,
    toolCallId: randomUUID(), nameDelta: call.name, argumentsDelta: JSON.stringify(call.arguments) };
  yield { ...event, sequence, kind: 'response_completed', finishReason: calls.length ? 'tool_calls' : 'stop' };
}

for (const { mode, decision, assistant, firstMode = 'fork', recover = false } of [
  { mode: 'fork', decision: 'allow_once', assistant: false, firstMode: 'clean' },
  { mode: 'clean', decision: 'allow_once', assistant: true },
  { mode: 'fork', decision: 'deny', assistant: true },
  { mode: 'clean', decision: 'stop', assistant: false },
  { mode: 'fork', decision: 'allow_once', assistant: true, recover: true },
  { mode: 'clean', decision: 'deny', assistant: false, recover: true },
]) test(`${mode} nested request ${recover ? 'recovers from direct dispatch and ' : ''}waits for its owning parent's ${decision} (${assistant ? 'Assistant' : 'chat'})`, { timeout: 12000 }, async t => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'cardbush-nesting-'));
  const sessions = new SessionStore(), tasks = new SubagentTaskStore(), registry = new ToolRegistry();
  const root = assistant ? PERSONAL_ASSISTANT_SESSION : 'nesting-root';
  sessions.ensureSession(root);
  const letParentDecide = Promise.withResolvers();
  let parentStarted = false, childStarted = false, grandchildCalls = 0, prompts = 0;
  let reportReceipt, interaction, beforeDenial, afterDenial;
  const host = new InMemoryRuntimeHost({
    dataRoot, sessionStore: sessions, subagentTaskStore: tasks, toolRegistry: registry,
    requestBackgroundPermission: async () => { prompts++; return false; },
    loadPluginExtensions: async () => ({ skills: [], agents: [], hooks: [] }),
    provider: { async *stream(request) {
      if (request.metadata.subagentDepth === 2) {
        grandchildCalls++;
        assert.equal(request.metadata.subagentMode, mode);
        assert.ok(!request.tools.some(tool => tool.name === 'request_subagent'));
        const prefix = request.messages.find(message => message.role === 'system')?.content ?? '';
        if (mode === 'clean') {
          assert.equal(prefix, 'Independent specialist instructions.');
          assert.ok(!request.messages.some(message => message.content.includes('Parent-only context fact.')));
        } else assert.ok(request.messages.some(message => message.content.includes('Parent-only context fact.')));
        yield* answer(request, 'Nested deliverable.');
        return;
      }
      if (request.metadata.agentRole === 'child') {
        if (recover && !beforeDenial) {
          beforeDenial = structuredClone(request);
          yield* answer(request, { name: 'subagent', arguments: { prompt: 'Run the separate analysis.' } });
          return;
        }
        if (!childStarted) {
          if (recover) afterDenial = structuredClone(request);
          childStarted = true;
          assert.equal(request.metadata.subagentMode, firstMode);
          assert.ok(request.tools.some(tool => tool.name === 'request_subagent'));
          yield* answer(request, { name: 'request_subagent', arguments: { mode, prompt: 'Run the separate analysis.',
            ...(mode === 'clean' ? { system_prompt: 'Independent specialist instructions.' } : {}) } });
          return;
        }
        if (request.messages.some(message => message.role === 'tool' && /permission_rejected|Nested deliverable\./.test(message.content)) ||
            request.messages.some(message => message.name === 'subagent_result' && message.content.includes('Nested deliverable.'))) {
          reportReceipt = true;
        }
        yield* answer(request, reportReceipt ? 'First-level result.' : 'First-level acknowledgement.');
        return;
      }
      if (!parentStarted) {
        parentStarted = true;
        yield* answer(request, { name: 'subagent', arguments: { prompt: 'Parent-only context fact.',
          ...(firstMode === 'clean' ? { mode: 'clean', system_prompt: 'First-level coordinator.' } : {}) } });
        return;
      }
      const notices = request.messages.filter(message => message.name === 'child_interaction' || message.name === 'plugin_hook_feedback');
      const notice = notices.find(message => message.content.includes('agent.delegate_child'));
      if (notice && !interaction) {
        interaction = JSON.parse(notice.content.split('\n').at(-1));
        assert.equal(interaction.authority, 'parent_delegate');
        await letParentDecide.promise;
        yield* answer(request, { name: 'subagent', arguments: { task_id: interaction.taskId,
          response: { kind: 'permission', interactionId: interaction.interactionId, actionDigest: interaction.actionDigest,
            decision: decision === 'stop' ? 'allow_once' : decision } } });
        return;
      }
      if (!assistant && tasks.list(root).some(task => task.status === 'running') &&
          !request.messages.some(message => message.role === 'tool' && message.content.includes('"wake_reason":"yield_timeout"'))) {
        yield* answer(request, { name: 'await', arguments: { mode: 'all', yield_time_ms: 4000 } });
        return;
      }
      yield* answer(request, 'Root reply.');
    } },
  });
  t.after(async () => {
    letParentDecide.resolve();
    await host.sendCommand({ kind: 'runtime.shutdown', payload: {} });
    await rm(dataRoot, { recursive: true, force: true });
  });
  const entry = { messageId: 'u', message: { role: 'user', content: 'Start the assigned analysis.' } };
  const parent = { protocol: 'bush.session_turn_request.v1', requestId: 'r', sessionId: root, turnId: 't',
    model: 'fixture', permissionMode: 'all_free', tools: registry.definitions(), prefixMessages: [], inputMessages: [entry],
    metadata: { subagentPermissionRouting: 'user' } };
  const run = assistant
    ? host.sendCommand({ kind: 'runtime.assistant_conversation', payload: { action: 'turn', sessionId: root,
      entry: { id: 'u', role: 'user', content: entry.message.content, source: 'text', visibility: 'conversation', createdAt: new Date().toISOString() },
      parent, profile: assistantProfileSchema.parse({}) } })
    : host.runSessionTurn(parent);
  const child = await until(() => tasks.list(root)[0]);
  const approval = await until(() => host.events(child.childSessionId, child.childTurnId)
    .find(event => event.kind === 'permission_requested' && event.payload.actions.includes('agent.delegate_child')));
  assert.equal(approval.payload.permissionRouting, 'parent');
  if (recover) {
    const events = host.events(child.childSessionId, child.childTurnId);
    assert.equal(events.filter(event => event.kind === 'permission_requested').length, 1);
    const receipt = afterDenial.messages.findLast(message => message.role === 'tool');
    const error = JSON.parse(receipt.content).runtimeError;
    assert.equal(error.code, 'child_agent_dispatch_unavailable');
    assert.equal(error.details.execution.dispatch, 'not_started');
    assert.equal(error.details.execution.effects, 'none');
    assert.match(error.message, /use request_subagent.*parent Agent must approve/);
    for (const convert of [req => toChatCompletionsParams(req, 'https://api.openai.com/v1'),
      req => toResponsesCreateParams(req, { baseURL: 'https://api.openai.com/v1' })]) {
      const first = convert(beforeDenial), next = convert(afterDenial);
      assert.deepEqual(next.tools, first.tools);
      assert.equal(next.prompt_cache_key, first.prompt_cache_key);
      const prefix = first.messages ?? first.input;
      assert.deepEqual((next.messages ?? next.input).slice(0, prefix.length), prefix);
    }
  }
  assert.equal(tasks.list(child.childSessionId).length, 0);
  await assert.rejects(async () => await host.sendCommand({ kind: 'runtime.answer_permission', payload: {
    protocol: 'bush.runtime_permission_answer.v1', permissionId: approval.payload.permissionId, answerId: 'forged',
    decision: 'allow_once', answeredBy: 'parent', grantedCapabilityIds: approval.payload.requestedCapabilityIds,
  } }), error => error.code === 'parent_approval_required');
  if (decision === 'stop') {
    await host.sendCommand({ kind: 'runtime.stop_turn', payload: { sessionId: child.childSessionId, turnId: child.childTurnId } });
    letParentDecide.resolve();
    await until(() => host.events(child.childSessionId, child.childTurnId).some(event =>
      event.kind === 'permission_cancelled' && event.payload.permissionId === approval.payload.permissionId));
    await until(() => tasks.get(root, child.taskId)?.status === 'stopped');
    await run;
    assert.equal(tasks.list(child.childSessionId).length, 0);
    assert.equal(grandchildCalls, 0);
    assert.equal(prompts, 0);
    return;
  }
  letParentDecide.resolve();
  await until(() => host.events(child.childSessionId, child.childTurnId).some(event =>
    event.kind === (decision === 'deny' ? 'permission_rejected' : 'permission_answered') && event.payload.answeredBy === 'parent'));
  await until(() => tasks.get(root, child.taskId)?.status === 'completed');
  await run;
  assert.equal(grandchildCalls, decision === 'deny' ? 0 : 1);
  assert.equal(tasks.list(child.childSessionId).length, decision === 'deny' ? 0 : 1);
  assert.equal(prompts, 0);
  assert.ok(reportReceipt);
});

test('fork resumes share immutable prefix messages at a cut and keep branch additions independent', async () => {
  const store = new SubagentResumeStore();
  const root = { role: 'system', content: 'Shared context.' };
  const cut = { role: 'user', content: 'Assignment at fork time.' };
  const extra = { role: 'assistant', content: 'First branch only.' };
  const request = (sessionId, prefixMessages) => ({ sessionId, prefixMessages, metadata: { subagentMode: 'fork' } });
  await store.save(request('a', [root, cut, extra]));
  await store.save(request('b', [root, cut, { role: 'assistant', content: 'Second branch only.' }]));
  cut.content = 'Later parent correction.';
  const a = await store.load('a'), b = await store.load('b');
  assert.equal(a.prefixMessages[0], b.prefixMessages[0]);
  assert.equal(a.prefixMessages[1], b.prefixMessages[1]);
  assert.equal(b.prefixMessages[1].content, 'Assignment at fork time.');
  assert.ok(Object.isFrozen(a.prefixMessages[1]));
  a.prefixMessages.pop();
  assert.equal((await store.load('a')).prefixMessages[2].content, 'First branch only.');
  assert.equal((await store.load('b')).prefixMessages[2].content, 'Second branch only.');
});

test('a plugin role tool allowlist cannot acquire a nested request tool by inheritance', () => {
  const registry = new ToolRegistry(), tasks = new SubagentTaskStore();
  registerSubagentTool(registry, tasks, async () => { assert.fail('Nothing should launch'); }, { localControl: async () => null });
  const parent = { sessionId: 'root', turnId: 'turn', model: 'fixture', tools: registry.definitions(), metadata: {} };
  const request = buildChildTurnRequest({
    context: { sessionId: parent.sessionId, turnId: parent.turnId, turn: { request: parent, contextMessages: [] } },
    registry, ids: { requestId: 'r', sessionId: 'child', turnId: 'child-turn', messageId: 'm' },
    metadata: { pluginAgentId: 'fixture:limited' }, allowedToolNames: ['list_subagent_options'], prompt: 'List options.', inherited: [],
  });
  assert.deepEqual(request.tools.map(tool => tool.name), ['list_subagent_options']);
});

for (const change of ['revision', 'replacement', 'plugin']) test(`a clean Agent ${change} change invalidates its pending nested request`, async t => {
  const registry = new ToolRegistry(), tasks = new SubagentTaskStore(), agents = new RegisteredAgentStore();
  const pending = Promise.withResolvers(), release = Promise.withResolvers();
  const role = { id: 'specialist', name: 'Specialist', system_prompt: 'First role.' };
  const plugin = { id: 'qa:specialist', pluginId: 'qa', root: '/fixture', name: 'specialist', description: 'QA', prompt: 'Review' };
  await agents.put(role, 0);
  tasks.start({ taskId: 'owner', parentSessionId: 'root', parentTurnId: 'root-turn', childSessionId: 'branch', childTurnId: 'branch-turn',
    prompt: 'Lead this branch.', inheritContext: false, inheritedMessageCount: 0 });
  let calls = 0;
  const dispatch = registerSubagentTool(registry, tasks, async request => {
    calls++;
    return { terminal: { kind: 'turn_terminal', payload: { status: 'completed', finalMessageId: 'answer' } },
      session: { turns: [{ turnId: request.turnId, messages: [{ messageId: 'answer', message: { role: 'assistant', content: 'done' } }] }] } };
  }, { agents, loadPluginAgents: async () => [plugin], localControl: async () => null });
  t.after(() => { dispatch.closeObservations(); release.resolve(); });
  const request = { sessionId: 'branch', turnId: 'branch-turn', requestId: 'req', model: 'fixture', tools: registry.definitions(),
    metadata: { agentRole: 'child', subagentDepth: 1, parentSessionId: 'root', subagentTaskId: 'owner' }, permissionMode: 'all_free' };
  const coordinator = new ToolExecutionCoordinator({ registry, permissions: { request: async input => {
    pending.resolve();
    await release.promise;
    return { decision: 'allow_once', answeredBy: 'parent', grantedCapabilityIds: input.capabilityIds };
  } } });
  const result = coordinator.execute({ protocol: 'bush.tool_call.v1', name: 'request_subagent', id: 'call',
    argumentsText: JSON.stringify({ agent_id: change === 'plugin' ? 'plugin:qa:specialist' : role.id, prompt: 'Do specialist work.' }) },
    { sessionId: request.sessionId, turnId: request.turnId, requestId: request.requestId, round: 1, ordinal: 0 },
    AbortSignal.timeout(4000), { request, contextMessages: [] });
  await pending.promise;
  if (change === 'plugin') plugin.prompt = 'Unexpected new instructions.';
  else {
    if (change === 'replacement') await agents.remove(role.id, 1);
    await agents.put({ ...role, system_prompt: 'Changed role.' }, change === 'replacement' ? 0 : 1);
  }
  release.resolve();
  const receipt = await result;
  assert.equal(receipt.kind, 'failed');
  assert.equal(receipt.error.code, 'nested_delegation_changed');
  assert.equal(calls, 0);
  assert.deepEqual(tasks.list('branch'), []);
});

test('two branches share a cumulative nested budget and a depth-two turn cannot spend it', async t => {
  const registry = new ToolRegistry(), tasks = new SubagentTaskStore();
  for (const branch of ['a', 'b']) {
    tasks.start({ taskId: branch, parentSessionId: 'root', parentTurnId: 'root-turn', childSessionId: branch,
      childTurnId: branch + '-turn', prompt: branch, inheritContext: true, inheritedMessageCount: 0 });
  }
  const dispatcher = registerSubagentTool(registry, tasks, async request => ({
    terminal: { kind: 'turn_terminal', payload: { status: 'completed', finalMessageId: 'final' } },
    session: { turns: [{ turnId: request.turnId, messages: [{ messageId: 'final', message: { role: 'assistant', content: 'done' } }] }] },
  }), { localControl: async () => null });
  t.after(() => dispatcher.closeObservations());
  let approvals = 0;
  const coordinator = new ToolExecutionCoordinator({ registry, permissions: { request: async input => {
    approvals++;
    return { decision: 'allow_once', answeredBy: 'parent', grantedCapabilityIds: input.capabilityIds };
  } } });
  const invoke = (sessionId, turnId, parentSessionId, subagentTaskId, subagentDepth, name = 'request_subagent') => {
    const request = { sessionId, turnId, requestId: turnId, model: 'fixture', tools: registry.definitions(), permissionMode: 'all_free',
      metadata: { agentRole: 'child', parentSessionId, subagentTaskId, subagentDepth } };
    const args = { prompt: 'Independent local work.', mode: 'fork' };
    return coordinator.execute({ protocol: 'bush.tool_call.v1', id: randomUUID(), name, argumentsText: JSON.stringify(args) },
      { sessionId, turnId, requestId: turnId, round: 1, ordinal: 0 }, undefined, { request, contextMessages: [] });
  };
  for (const branch of ['a', 'b', 'b', 'a']) {
    assert.equal((await invoke(branch, branch + '-turn', 'root', branch, 1)).kind, 'returned');
  }
  assert.equal((await invoke('b', 'b-turn', 'root', 'b', 1)).error.code, 'nested_delegation_limit');
  const direct = await invoke('b', 'b-turn', 'root', 'b', 1, 'subagent');
  assert.equal(direct.error.code, 'child_agent_dispatch_unavailable');
  assert.match(direct.error.message, /all four nested executions.*parent Agent/);
  assert.doesNotMatch(direct.error.message, /request_subagent/);
  const leaf = tasks.list('a')[0];
  assert.equal((await invoke(leaf.childSessionId, leaf.childTurnId, 'a', leaf.taskId, 2)).error.code, 'nested_delegation_unavailable');
  assert.equal(approvals, 4);
  assert.equal(tasks.list('a').length + tasks.list('b').length, 4);
  assert.equal(tasks.list(leaf.childSessionId).length, 0);
});

test('three sibling branches race for two nested slots without mixing context or rewriting provider history', { timeout: 18000 }, async t => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'cardbush-nested-race-'));
  const branches = ['Alpha', 'Bravo', 'Charlie'];
  const allRequested = Promise.withResolvers(), releaseLeaves = Promise.withResolvers();
  const approvals = new Set(), requested = new Set(), owners = new Map(), streams = new Map(), leaves = new Map();
  const outcomes = new Map();
  let runtimeScopes = 0, rootStarted = false, desktopPrompts = 0;
  const start = (name, args = {}) => ({ name, arguments: args });
  const registerFact = registry => registry.register({
    definition: { name: 'branch_fact', description: 'Recall a fixture fact.', inputSchema: { type: 'object' } },
    manifest: { effect_kind: 'observation', operation: 'fixture.fact', risk: 'low', owner: 'test', dispatch_scope: 'session', mutating: false },
    decodeInput: input => input, execute: ({ input }) => ({ fact: 'PRIVATE-' + input.branch }),
  });
  const provider = { async *stream(request) {
      const incoming = request.messages.filter(message => message.role === 'user' && !message.name).at(-1)?.content ?? '';
      const stage = request.metadata.subagentDepth;
      const turn = request.sessionId;
      const snapshot = streams.get(turn) ?? [];
      const chat = toChatCompletionsParams(request, 'https://api.openai.com/v1');
      const responses = toResponsesCreateParams(request, { baseURL: 'https://api.openai.com/v1' });
      snapshot.push({ chat: chat.messages, response: responses.input, chatKey: chat.prompt_cache_key, responsesKey: responses.prompt_cache_key,
        chatTools: digest(chat.tools), responsesTools: digest(responses.tools) });
      streams.set(turn, snapshot);
      if (stage === 2) {
        const branch = /Leaf=(\w+)/.exec(incoming)?.[1];
        leaves.set(branch, { request, facts: request.messages.filter(m => m.role === 'tool' && m.content.includes('PRIVATE-')).map(m => m.content) });
        await releaseLeaves.promise;
        yield* answer(request, 'Leaf done ' + branch);
        return;
      }
      if (stage === 1) {
        const branch = owners.get(turn) ?? /Branch=(\w+)/.exec(incoming)?.[1];
        owners.set(turn, branch);
        if (snapshot.length === 1) {
          yield* answer(request, start('branch_fact', { branch }));
        } else if (!requested.has(branch)) {
          requested.add(branch);
          if (requested.size === branches.length) allRequested.resolve();
          const clean = branch === 'Bravo';
          yield* answer(request, start('request_subagent', { mode: clean ? 'clean' : 'fork',
            prompt: 'Leaf=' + branch, ...(clean ? { system_prompt: 'Independent leaf.' } : {}) }));
        } else {
          const failed = request.messages.some(message => message.role === 'tool' && message.content.includes('nested_delegation_limit'));
          const delivered = request.messages.find(message => message.name === 'subagent_result' && message.content.includes('Leaf done '));
          if (failed || delivered) outcomes.set(branch, failed ? 'limit' : delivered.content);
          yield* answer(request, (outcomes.has(branch) ? 'Finished ' : 'Waiting ') + branch);
        }
        return;
      }
      if (!rootStarted) {
        rootStarted = true;
        yield* answer(request, branches.map(branch => start('subagent', { prompt: 'Branch=' + branch })));
        return;
      }
      await allRequested.promise;
      const pending = request.messages.flatMap(message => {
        if (!message.content.includes('agent.delegate_child') || !/Your child task/.test(message.content)) return [];
        try { return [JSON.parse(message.content.split('\n').at(-1))]; } catch { return []; }
      }).find(interaction => !approvals.has(interaction.interactionId));
      if (pending) {
        approvals.add(pending.interactionId);
        yield* answer(request, start('subagent', { task_id: pending.taskId,
          response: { kind: 'permission', interactionId: pending.interactionId, actionDigest: pending.actionDigest, decision: 'allow_once' } }));
        return;
      }
      if (approvals.size < branches.length && runtimeScopes++ < 4) yield* answer(request, start('await', { mode: 'all' }));
      else yield* answer(request, 'Root result.');
    } };
  const running = new Set();
  const startHost = () => {
    const sessionPersistence = new FileSessionEventPersistence({ root: join(dataRoot, 'sessions') });
    const taskPersistence = new FileSubagentTaskPersistence({ root: join(dataRoot, 'subagents') });
    const sessions = new SessionStore({ persistence: sessionPersistence });
    const tasks = new SubagentTaskStore({ persistence: taskPersistence });
    const registry = new ToolRegistry();
    registerFact(registry);
    const host = new InMemoryRuntimeHost({ dataRoot, sessionStore: sessions, subagentTaskStore: tasks, toolRegistry: registry,
      requestBackgroundPermission: async () => { desktopPrompts++; return false; }, provider });
    const stop = async () => {
      await host.sendCommand({ kind: 'runtime.shutdown', payload: {} });
      sessionPersistence.close(); taskPersistence.close();
      running.delete(stop);
    };
    running.add(stop);
    return { host, registry, tasks, stop };
  };
  const { host, registry, tasks, stop } = startHost();
  t.after(async () => {
    allRequested.resolve(); releaseLeaves.resolve();
    await Promise.all([...running].map(close => close()));
    await rm(dataRoot, { recursive: true, force: true });
  });
  const root = 'parallel-root';
  const stablePrefix = { role: 'system', content: 'Fixture shared context. '.repeat(280) };
  const run = host.runSessionTurn({ protocol: 'bush.session_turn_request.v1', sessionId: root, turnId: 'user-turn', requestId: 'request',
    model: 'fixture', prefixMessages: [stablePrefix], inputMessages: [{ messageId: 'u', message: { role: 'user', content: 'Three independent branches.' } }],
    tools: registry.definitions(), permissionMode: 'all_free', metadata: {} }, { signal: AbortSignal.timeout(15000) });
  await until(() => approvals.size === 3 && leaves.size === 2 && [...outcomes.values()].includes('limit'));
  assert.equal(tasks.list(root).length, 3);
  assert.equal(tasks.list(root).flatMap(child => tasks.list(child.childSessionId)).length, 2);
  for (const [branch, { request, facts }] of leaves) {
    assert.ok(branches.includes(branch));
    assert.ok(!request.tools.some(tool => tool.name === 'request_subagent'));
    assert.equal(request.messages[0].content, branch === 'Bravo' ? 'Independent leaf.' : stablePrefix.content);
    assert.deepEqual(facts, branch === 'Bravo' ? [] : [JSON.stringify({ fact: 'PRIVATE-' + branch })]);
  }
  releaseLeaves.resolve();
  await until(() => outcomes.size === branches.length);
  const terminal = await run;
  assert.equal(terminal.payload.status, 'completed');
  assert.equal(desktopPrompts, 0);
  for (const [branch, outcome] of outcomes) if (outcome !== 'limit') assert.match(outcome, new RegExp('Leaf done ' + branch));
  const [branch, { request: finishedLeaf }] = [...leaves].find(([branch]) => branch !== 'Bravo');
  await stop();
  const restored = startHost();
  const changedTools = restored.registry.definitions().reverse();
  assert.ok(restored.tasks.list(finishedLeaf.metadata.parentSessionId).some(task => task.childSessionId === finishedLeaf.sessionId));
  const resumed = await restored.host.runSessionTurn({ protocol: 'bush.session_turn_request.v1', sessionId: finishedLeaf.sessionId,
    turnId: 'resumed', requestId: 'restored', model: finishedLeaf.model, maxOutputTokens: finishedLeaf.maxOutputTokens,
    providerBinding: finishedLeaf.providerBinding, reasoningEffort: finishedLeaf.reasoningEffort, prefixMessages: [],
    inputMessages: [{ messageId: 'resume', message: { role: 'user', content: 'Continue. Leaf=' + branch } }],
    tools: changedTools, permissionMode: 'all_free', metadata: {} });
  assert.equal(resumed.payload.status, 'completed');
  const routeKeys = [...streams.values()].map(([first]) => first.chatKey);
  assert.ok(routeKeys.every(key => /^cb-[a-f0-9]{48}$/.test(key)));
  assert.equal(new Set(routeKeys).size, streams.size, 'distinct sessions have distinct provider cache routes');
  for (const [session, snapshots] of streams) {
    for (let index = 1; index < snapshots.length; index++) {
      const before = snapshots[index - 1], after = snapshots[index];
      assert.equal(after.chatKey, before.chatKey, `${session} chat cache route`);
      assert.equal(after.responsesKey, before.responsesKey, `${session} Responses cache route`);
      assert.equal(after.chatTools, before.chatTools, `${session} Chat tool order at round ${index + 1}`);
      assert.equal(after.responsesTools, before.responsesTools, `${session} Responses tool order at round ${index + 1}`);
      assert.deepEqual(after.chat.slice(0, before.chat.length), before.chat, `${session} chat prefix at round ${index + 1}`);
      assert.deepEqual(after.response.slice(0, before.response.length), before.response, `${session} Responses prefix at round ${index + 1}`);
    }
  }
});
