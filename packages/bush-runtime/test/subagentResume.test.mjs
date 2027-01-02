import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileSessionEventPersistence, FileSubagentTaskPersistence, InMemoryRuntimeHost, SessionStore, SubagentTaskStore, ToolRegistry, ToolExecutionCoordinator, registerSubagentTool } from '../dist/index.js';

test('one subagent entry guides the current child and rejects stale names and foreign IDs', async () => {
  const registry = new ToolRegistry(), tasks = new SubagentTaskStore(), guidance = [], browserScopes = [];
  let dispatched = 0;
  registerSubagentTool(registry, tasks, async () => { dispatched++; throw Error('must not dispatch'); }, {
    inheritBrowserScope: async (parent, child) => { browserScopes.push([parent, child]); },
    guideChild: async input => { assert.deepEqual(browserScopes.at(-1), ['parent', input.sessionId], 'new browser selection is available before guidance is delivered'); guidance.push(input); return { status: 'queued' }; },
    loadPluginAgents: async () => [{ id: 'fixture:reviewer', name: 'reviewer', description: 'Read only', mcpServers: ['docs'] }],
  });
  const request = { requestId: 'r', sessionId: 'parent', turnId: 't', model: 'fixture', tools: registry.definitions(), metadata: {}, permissionMode: 'ask_for_approval' };
  const coordinator = new ToolExecutionCoordinator({ registry, permissions: { request: async () => { throw Error('unexpected permission'); } } });
  const invoke = (name, args, sessionId = 'parent') => coordinator.execute(
    { protocol: 'bush.tool_call.v1', id: crypto.randomUUID(), name, argumentsText: JSON.stringify(args) },
    { requestId: 'r', sessionId, turnId: 't', round: 1, ordinal: 0 }, undefined, { request: { ...request, sessionId }, contextMessages: [] });
  tasks.start({ taskId: 'old', parentSessionId: 'parent', parentTurnId: 'previous', childSessionId: 'child', childTurnId: 'first', prompt: 'first', inheritContext: true, inheritedMessageCount: 0 });
  tasks.finish({ parentSessionId: 'parent', taskId: 'old', status: 'completed', finalResponse: 'done', errorMessage: '', usage: {} });
  tasks.start({ taskId: 'current', parentSessionId: 'parent', parentTurnId: 'previous', childSessionId: 'child', childTurnId: 'second', prompt: 'next', inheritContext: true, inheritedMessageCount: 0 });
  const receipt = await invoke('subagent', { task_id: 'old', prompt: 'Keep it read only' });
  assert.equal(receipt.result.status, 'message_queued'); assert.equal(receipt.result.taskId, 'current');
  assert.equal(guidance[0].turnId, 'second'); assert.equal(guidance[0].mode, 'interrupt_and_continue');
  const explicit = await invoke('subagent', { task_id: 'old', delivery: 'insert', prompt: 'Use the same active turn' });
  assert.equal(explicit.kind, 'returned'); assert.equal(explicit.result.taskId, 'current');
  assert.equal(guidance[1].turnId, 'second');
  assert.equal((await invoke('subagent', { task_id: 'old', prompt: 'x' }, 'foreign')).kind, 'failed');
  assert.equal((await invoke('subagent', { task_id: 'unknown', prompt: 'x' })).kind, 'failed');
  assert.equal((await invoke('subagent', { resume_task_id: 'old', prompt: 'x' })).kind, 'failed');
  assert.equal(guidance.length, 2); assert.equal(dispatched, 0); assert.equal(tasks.list('parent').length, 2);
  assert.deepEqual(browserScopes, [['parent', 'child'], ['parent', 'child']], 'foreign task IDs never transfer grants');
  assert.equal(registry.resolve('list_plugin_agents'), undefined);
  const options = await invoke('list_subagent_options', {});
  assert.deepEqual(options.result.registered_agents, [{ id: 'plugin:fixture:reviewer', name: 'reviewer', enabled: true, source: 'plugin', description: 'Read only',
    reference: '[@reviewer](cardbush-reference://agent?id=plugin%3Afixture%3Areviewer&title=reviewer)',
    invocation: { tool: 'subagent', arguments: { agent_id: 'plugin:fixture:reviewer' }, required: ['prompt'] } }]);
  const properties = registry.resolve('subagent').definition.inputSchema.properties;
  assert.ok(properties.task_id); assert.equal(properties.resume_task_id, undefined);
});

function* respond(request, name, args, text = 'parent done') {
  const base = { protocol: 'bush.model_event.v1', requestId: request.requestId, createdAt: new Date().toISOString() };
  yield { ...base, sequence: 0, kind: 'response_started' };
  if (name) yield { ...base, sequence: 1, kind: 'tool_call_delta', index: 0, toolCallId: crypto.randomUUID(), nameDelta: name, argumentsDelta: JSON.stringify(args) };
  else yield { ...base, sequence: 1, kind: 'text_delta', delta: text };
  yield { ...base, sequence: 2, kind: 'response_completed', finishReason: name ? 'tool_calls' : 'stop' };
}

for (const remote of [false, true]) test(`a ${remote ? 'remote' : 'local'} child question wakes a waiting parent and resumes the original child`, { timeout: 8000 }, async () => {
  const tasks = new SubagentTaskStore(), registry = new ToolRegistry();
  let parentRound = 0, childRound = 0, childRequest, answered = false, waitedAfterAnswer = false;
  const pending = Promise.withResolvers();
  const provider = { async *stream(request) {
    if (request.metadata.agentRole === 'child') {
      if (++childRound === 1) { await new Promise(resolve => setTimeout(resolve, 80)); yield* respond(request, 'ask_parent', { text: 'Which date should I use?' }); }
      else { assert.match(JSON.stringify(request.messages), /October 30/); yield* respond(request, undefined, undefined, 'child finished'); }
      return;
    }
    parentRound++;
    if (parentRound === 1) yield* respond(request, 'subagent', { prompt: 'Prepare the release', ...(remote ? { target_agent: 'worker' } : {}) });
    else if (parentRound === 2) yield* respond(request, 'wait', { task_ids: [tasks.list('parent')[0].taskId] });
    else if (!answered) {
      const notice = request.messages.find(m => typeof m.content === 'string' && /Your child task .* (asks:|needs a response)/.test(m.content));
      assert.ok(notice, JSON.stringify(request.messages.slice(-4)));
      const task = tasks.list('parent')[0];
      const interactionId = remote ? 'question' : JSON.parse(notice.content.split('\n').at(-1)).interactionId;
      answered = true;
      yield* respond(request, 'subagent', { task_id: task.taskId, response: { kind: 'answer', interactionId, text: 'October 30' } });
    } else if (!waitedAfterAnswer) {
      waitedAfterAnswer = true;
      yield* respond(request, 'wait', { task_ids: [tasks.list('parent')[0].taskId] });
    } else yield* respond(request);
  } };
  const host = new InMemoryRuntimeHost({ provider, toolRegistry: registry, subagentTaskStore: tasks, ...(remote ? { remoteAgents: {
    list: async () => [{ id: 'worker', name: 'Worker', agentId: 'instance' }],
    run: async (request, _signal, onAccepted) => { childRequest = request; onAccepted(); await pending.promise; return { status: 'completed', finalResponse: 'child finished', errorMessage: '', usage: {} }; },
    control: async ({ control }) => {
      assert.equal(control.taskId, childRequest.taskId);
      if (control.operation === 'respond') { assert.equal(control.response.text, 'October 30'); pending.resolve(); return { accepted: true }; }
      return { contextId: control.contextId, taskId: control.taskId, cursor: 1, state: answered ? 'completed' : 'input_required', progress: { phase: 'waiting', text: '', completedActions: 0, failedActions: 0 },
        interactions: answered ? [] : [{ kind: 'question', contextId: control.contextId, taskId: control.taskId, interactionId: 'question', text: 'Which date should I use?', suggestions: [], blocking: true, createdAt: new Date().toISOString() }] };
    },
  } } : {}) });
  const terminal = await host.runSessionTurn({ protocol: 'bush.session_turn_request.v1', requestId: 'parent-request', sessionId: 'parent', turnId: 'parent-turn', model: 'fixture',
    prefixMessages: [], inputMessages: [{ messageId: 'user', message: { role: 'user', content: 'Prepare the release.' } }], tools: registry.definitions(), permissionMode: 'all_free', metadata: { individuation: { habits: false, predictions: false } } }, { signal: AbortSignal.timeout(6000) });
  assert.equal(terminal.payload.status, 'completed', JSON.stringify(terminal));
  assert.equal(answered, true); assert.equal(tasks.list('parent').length, 1);
  assert.equal(tasks.list('parent')[0].status, 'completed');
  assert.ok(parentRound <= 5, 'answering must not create a polling model loop');
});
test('resumes original fork history after host recreation with the current parent model configuration', async t => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'subagent-resume-'));
  t.after(() => rm(dataRoot, { recursive: true, force: true }));
  const sessions = new SessionStore(), tasks = new SubagentTaskStore();
  const requests = [], parentRounds = new Map(), browserScopes = []; let resumeId;
  const provider = { async *stream(request) {
    if (request.metadata.agentRole === 'child') {
      assert.deepEqual(browserScopes.at(-1), ['parent', request.sessionId]);
      requests.push(request);
      yield* respond(request, undefined, undefined, requests.length === 1 ? 'private child identity alpha; read position 4' : 'continued alpha'); return;
    }
    const round = (parentRounds.get(request.turnId) ?? 0) + 1; parentRounds.set(request.turnId, round);
    if (round === 1) yield* respond(request, 'subagent', resumeId ? { task_id: resumeId, prompt: 'continue' } : { prompt: 'first task' });
    else if (round === 2) yield* respond(request, 'wait', { task_ids: [JSON.parse(request.messages.findLast(m => m.role === 'tool').content).taskId] });
    else yield* respond(request);
  } };
  const makeHost = () => new InMemoryRuntimeHost({ provider, sessionStore: sessions, subagentTaskStore: tasks, dataRoot,
    inheritBrowserScope: async (parent, child) => { browserScopes.push([parent, child]); } });
  let host = makeHost();
  const run = async (turn) => host.runModelTurn({ protocol: 'bush.model_request.v1', requestId: `r-${turn}`, sessionId: 'parent', turnId: turn, model: turn === 'first' ? 'original-model' : 'new-parent-model',
    providerBinding: { bindingId: turn, revision: `revision-${turn}` },
    maxOutputTokens: turn === 'first' ? 512 : 2048, reasoningEffort: turn === 'first' ? 'low' : 'high',
    tools: await host.sendCommand({ kind: 'runtime.get_tool_catalog', payload: {} }), messages: [{ role: 'system', content: 'original prefix' }, { role: 'user', content: turn }],
    metadata: { contextWindowTokens: turn === 'first' ? 128000 : 256000 } });
  const first = await run('first');
  assert.equal(first.payload.status, 'completed', JSON.stringify(first.payload));
  resumeId = tasks.list('parent')[0].taskId;
  host = makeHost();
  assert.equal((await run('second')).payload.status, 'completed');
  assert.equal(requests.length, 2);
  assert.deepEqual(browserScopes, [['parent', requests[0].sessionId], ['parent', requests[0].sessionId]], 'initial and resumed children inherit browser scope');
  assert.equal(requests[1].sessionId, requests[0].sessionId);
  assert.notEqual(requests[1].turnId, requests[0].turnId);
  assert.equal(requests[1].model, 'new-parent-model');
  assert.deepEqual(requests[1].providerBinding, { bindingId: 'second', revision: 'revision-second' });
  assert.equal(requests[1].maxOutputTokens, 2048);
  assert.equal(requests[1].reasoningEffort, 'high');
  assert.equal(requests[1].metadata.contextWindowTokens, 256000);
  const projection = await host.sendCommand({ kind: 'runtime.get_session', payload: { sessionId: requests[0].sessionId } });
  assert.deepEqual(projection.metadata.executionModel, { model: 'new-parent-model', modelConfigId: 'second', turnId: requests[1].turnId }, 'the child UI observes the new executing configuration');
  assert.ok(requests[1].messages.some(m => m.content.includes('private child identity alpha')));
  assert.equal(requests[1].messages.filter(m => m.content === 'original prefix').length, 1);
  assert.equal(tasks.list('parent')[1].resumedFromTaskId, resumeId);
  assert.equal(sessions.snapshot(requests[0].sessionId).turns.length, 2);
});

test('a clean child reopens its disk session on a cold host and prepares its own provider once', async t => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'subagent-cold-resume-'));
  t.after(() => rm(dataRoot, { recursive: true, force: true }));
  const childRequests = [], selections = [];
  let taskId;
  for (const revision of ['1', '2']) {
    const tasks = new SubagentTaskStore({ persistence: new FileSubagentTaskPersistence({ root: join(dataRoot, 'subagents') }) });
    const sessions = new SessionStore({ persistence: new FileSessionEventPersistence({ root: join(dataRoot, 'sessions') }) });
    let round = 0, prepared = false;
    const host = new InMemoryRuntimeHost({
      dataRoot, subagentTaskStore: tasks, sessionStore: sessions,
      subagentModels: {
        list: async () => [],
        isPrepared: async binding => prepared && binding.revision === revision,
        resolve: async id => {
          selections.push(id);
          prepared = true;
          return { id, model: 'child-model', providerBinding: { bindingId: id, revision } };
        },
      },
      provider: { async *stream(request) {
        if (request.metadata.agentRole === 'child') {
          if (!prepared || request.providerBinding?.revision !== revision) throw Error('runtime_provider_binding_not_found');
          childRequests.push(request);
          yield* respond(request, undefined, undefined, 'child reply ' + revision);
        } else if (++round === 1) yield* respond(request, 'subagent', taskId
          ? { task_id: taskId, prompt: 'continue' }
          : { mode: 'clean', system_prompt: 'private system', prompt: 'first', settings: { model_id: 'reviewer' } });
        else if (round === 2) yield* respond(request, 'wait', { task_ids: [JSON.parse(request.messages.findLast(m => m.role === 'tool').content).taskId] });
        else yield* respond(request);
      } },
    });
    try {
      await host.runModelTurn({ protocol: 'bush.model_request.v1', requestId: 'parent-' + revision, sessionId: 'parent',
        turnId: 'turn-' + revision, model: 'parent-model', providerBinding: { bindingId: 'parent', revision },
        tools: await host.sendCommand({ kind: 'runtime.get_tool_catalog', payload: {} }),
        messages: [{ role: 'user', content: 'parent private' }], metadata: {} });
      const latest = tasks.list('parent').at(-1);
      assert.equal(latest.status, 'completed', latest.errorMessage);
      if (taskId) assert.equal(latest.resumedFromTaskId, taskId);
      taskId = latest.taskId;
    } finally { await host.sendCommand({ kind: 'runtime.shutdown', payload: {} }); }
  }
  assert.deepEqual(selections, ['reviewer', 'reviewer']);
  assert.equal(childRequests.length, 2);
  assert.equal(childRequests[0].sessionId, childRequests[1].sessionId);
  assert.equal(childRequests[1].model, 'child-model');
  assert.equal(childRequests[1].messages.filter(m => m.content === 'child reply 1').length, 1);
  assert.ok(!childRequests[1].messages.some(m => m.content.includes('parent private')));
});

test('resuming a failed child keeps applied guidance and the completed tool receipt exactly once', { timeout: 15000 }, async t => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'subagent-failed-resume-'));
  t.after(() => rm(dataRoot, { recursive: true, force: true, maxRetries: 4 }));
  const tasks = new SubagentTaskStore(), sessions = new SessionStore(), requests = [];
  const guide = 'Retain the finished index and only check search.';
  let parentRound = 0, original;
  const host = new InMemoryRuntimeHost({ dataRoot, sessionStore: sessions, subagentTaskStore: tasks,
    provider: { async *stream(request) {
      if (request.metadata.agentRole !== 'child') {
        if (++parentRound === 1) yield* respond(request, 'subagent', original
          ? { task_id: original.taskId, prompt: 'Continue from the saved progress.' }
          : { prompt: 'Check the index.' });
        else if (parentRound === 2) yield* respond(request, 'wait', {
          task_ids: [JSON.parse(request.messages.findLast(m => m.role === 'tool').content).taskId],
        });
        else yield* respond(request);
        return;
      }
      requests.push(request);
      if (requests.length === 1) {
        await host.sendCommand({ kind: 'runtime.enqueue_guidance', payload: {
          protocol: 'bush.runtime_guidance.v1', sessionId: request.sessionId, turnId: request.turnId,
          messageId: 'msg_preserve', content: guide, createdAt: new Date().toISOString(), mode: 'append_context',
        } });
        yield* respond(request, 'get_tool_schema', { name: 'read_file' });
      } else if (requests.length === 2) {
        yield { protocol: 'bush.model_event.v1', requestId: request.requestId, sequence: 0, createdAt: new Date().toISOString(),
          kind: 'response_failed', code: 'fixture_failure', message: 'Fixture interrupted after the tool.', retryable: false };
      } else yield* respond(request, undefined, undefined, 'Review finished.');
    } },
  });
  t.after(() => host.sendCommand({ kind: 'runtime.shutdown', payload: {} }));
  const dispatch = async turnId => {
    parentRound = 0;
    await host.runModelTurn({ protocol: 'bush.model_request.v1', requestId: 'request-' + turnId, sessionId: 'parent',
      turnId, model: 'fixture', tools: await host.sendCommand({ kind: 'runtime.get_tool_catalog', payload: {} }),
      messages: [{ role: 'user', content: turnId }], metadata: {} });
    return tasks.list('parent').at(-1);
  };
  original = await dispatch('initial');
  assert.equal(original.status, 'failed');
  const saved = sessions.snapshot(original.childSessionId).turns[0];
  const receipt = saved.messages.find(item => item.message.role === 'tool').message;
  assert.equal(host.events(original.childSessionId, original.childTurnId).filter(e => e.kind === 'tool_returned').length, 1);
  const next = await dispatch('continue');
  assert.equal(next.status, 'completed', next.errorMessage);
  assert.equal(next.resumedFromTaskId, original.taskId);
  assert.equal(next.childSessionId, original.childSessionId);
  assert.notEqual(next.childTurnId, original.childTurnId);
  assert.equal(requests.length, 3);
  assert.equal(requests[2].messages.filter(m => m.name === 'turn_guidance' && m.content === guide).length, 1);
  assert.deepEqual(requests[2].messages.filter(m => m.toolCallId === receipt.toolCallId), [receipt]);
  const turns = sessions.snapshot(next.childSessionId).turns;
  assert.equal(turns.length, 2);
  assert.deepEqual(turns[0], saved);
  const events = host.events(next.childSessionId, next.childTurnId);
  assert.ok(!events.some(e => ['tool_running', 'guidance_queued', 'guidance_applied'].includes(e.kind)));
  const chain = events.find(e => e.kind === 'cache_chain_observed').payload;
  assert.equal(chain.prefixComparisonAvailable, true);
  assert.equal(chain.frozenPrefixBreak, false);
  assert.equal(chain.parametersChanged, false);
});

test('resume refuses other owners and running children, and concurrent requests cannot reuse one identity', async () => {
  const registry = new ToolRegistry(), tasks = new SubagentTaskStore(); let started = 0, saved;
  let taskIndex = 0;
  registerSubagentTool(registry, tasks, async request => { started++; await new Promise(resolve => setTimeout(resolve, 15));
    return { terminal: { kind: 'turn_terminal', payload: { status: 'completed', finalMessageId: 'answer' } }, session: { turns: [{ turnId: request.turnId, messages: [{ messageId: 'answer', message: { role: 'assistant', content: 'ok' } }] }] } };
  }, { asyncDispatch: false, createTaskId: () => `task${++taskIndex}`, saveChildRequest: async request => { saved = request; }, loadChildRequest: async () => { await Promise.resolve(); return saved; } });
  const coordinator = new ToolExecutionCoordinator({ registry, permissions: { request: async () => { throw Error('unexpected'); } } });
  const run = (args, sessionId = 'parent') => coordinator.execute({ protocol: 'bush.tool_call.v1', id: crypto.randomUUID(), name: 'subagent', argumentsText: JSON.stringify(args) },
    { requestId: 'r', sessionId, turnId: 't', round: 1, ordinal: 0 }, undefined,
    { request: { requestId: 'r', sessionId, turnId: 't', model: 'fixture', tools: registry.definitions(), metadata: {}, permissionMode: 'ask_for_approval' }, contextMessages: [{ role: 'system', content: 'prefix' }] });
  assert.equal((await run({ prompt: 'one' })).kind, 'returned');
  assert.equal((await run({ prompt: 'steal', task_id: 'task1' }, 'other')).kind, 'failed');
  const pair = await Promise.all([run({ prompt: 'continue', task_id: 'task1' }), run({ prompt: 'duplicate', task_id: 'task1' })]);
  assert.equal(pair.filter(result => result.kind === 'returned').length, 1); assert.equal(started, 2);
  assert.equal((await run({ prompt: 'override', task_id: 'task1', mode: 'clean' })).kind, 'failed');
});

test('resume preserves clean configuration while intersecting current permissions, tools and skills', async () => {
  const registry = new ToolRegistry(), tasks = new SubagentTaskStore(), requests = [];
  for (const name of ['read_file', 'write_file', 'delete_file']) registry.register({
    definition: { name, inputSchema: { type: 'object' } }, decodeInput: value => value, execute: () => ({}),
    manifest: { effect_kind: 'observation', operation: 'test', risk: 'low', owner: 'test', dispatch_scope: 'turn', mutating: false },
  });
  let saved, taskIndex = 0;
  registerSubagentTool(registry, tasks, async request => {
    requests.push(request);
    return { terminal: { kind: 'turn_terminal', payload: { status: 'completed', finalMessageId: 'answer' } },
      session: { turns: [{ turnId: request.turnId, messages: [{ messageId: 'answer', message: { role: 'assistant', content: 'ok' } }] }] } };
  }, { createTaskId: () => `task${++taskIndex}`, saveChildRequest: async request => { saved = request; }, loadChildRequest: async () => saved });
  const coordinator = new ToolExecutionCoordinator({ registry, permissions: { request: async () => { throw Error('unexpected'); } } });
  const run = (args, metadata, tools = registry.definitions(), permissionMode = 'all_free', model = 'fixture') => coordinator.execute(
    { protocol: 'bush.tool_call.v1', id: crypto.randomUUID(), name: 'subagent', argumentsText: JSON.stringify(args) },
    { requestId: 'r', sessionId: 'parent', turnId: 't', round: 1, ordinal: 0 }, undefined,
    { request: { requestId: 'r', sessionId: 'parent', turnId: 't', model, tools, metadata, permissionMode, maxOutputTokens: 4096 }, contextMessages: [] });
  const first = await run({ prompt: 'first', mode: 'clean', system_prompt: 'private instructions', allowed_tools: ['read_file', 'write_file'],
    settings: { max_context_tokens: 8192, max_output_tokens: 512, max_turns: 4, permission_routing: 'parent',
      permission_mode: 'user_free', allowed_skills: ['a', 'b'], disabled_skills: ['old-disabled'], disabled_tools: ['write_file'] } },
    { contextWindowTokens: 65536 });
  assert.equal(first.kind, 'returned', JSON.stringify(first));
  const resumed = await run({ prompt: 'continue', task_id: 'task1' },
    { contextWindowTokens: 32768, pluginAgentMaxTurns: 2, allowedSkills: ['b', 'c'], disabledSkills: ['new-disabled'],
      childAgentPolicy: { disabledTools: ['delete_file'] } }, registry.definitions().filter(tool => tool.name !== 'write_file'), 'ask_for_approval', 'new-parent-model');
  assert.equal(resumed.kind, 'returned', JSON.stringify(resumed));
  const child = requests[1];
  assert.equal(child.model, 'fixture', 'explicit clean configuration remains independent');
  assert.equal(child.metadata.contextWindowTokens, 8192); assert.equal(child.maxOutputTokens, 512);
  assert.equal(child.metadata.pluginAgentMaxTurns, 2); assert.equal(child.permissionMode, 'ask_for_approval');
  assert.equal(child.metadata.permissionScopeSessionId, child.sessionId);
  assert.deepEqual(child.tools.map(tool => tool.name), ['read_file']);
  assert.deepEqual(child.metadata.allowedSkills, ['b']);
  assert.ok(child.metadata.disabledTools.includes('write_file')); assert.ok(child.metadata.disabledTools.includes('delete_file'));
  assert.deepEqual(child.metadata.disabledSkills, ['old-disabled', 'new-disabled']);
  assert.deepEqual(child.prefixMessages, [{ role: 'system', content: 'private instructions' }]);
  assert.deepEqual(child.prefixMessages, requests[0].prefixMessages);
  assert.equal((await run({ prompt: 'continue again', task_id: 'task2' }, { contextWindowTokens: 32768 }, registry.definitions(), 'ask_for_approval', 'third-model')).kind, 'returned');
  assert.equal(requests[2].model, 'fixture');
  assert.equal(requests[2].maxOutputTokens, 512);
  assert.equal(requests[2].metadata.subagentMode, 'clean', 'repeated continuations retain the original explicit mode');
  assert.deepEqual(requests[2].prefixMessages, requests[0].prefixMessages);
  assert.equal((await run({ prompt: 'Use human approval', task_id: 'task3' }, { subagentPermissionRouting: 'user' })).kind, 'returned');
  assert.equal(requests[3].metadata.permissionRouting, 'user');
  assert.equal(requests[3].metadata.permissionScopeSessionId, 'parent');
  assert.equal((await run({ prompt: 'Use model approval', task_id: 'task4' }, { subagentPermissionRouting: 'parent' })).kind, 'returned');
  assert.equal(requests[4].metadata.permissionRouting, 'parent');
  assert.equal(requests[4].metadata.permissionScopeSessionId, requests[4].sessionId);
});

test('tasks wait any returns the first result while its sibling stays running', async t => {
  let releaseB, parentRound = 0;
  const gateB = new Promise(resolve => { releaseB = resolve; });
  t.after(() => releaseB());
  const registry = new ToolRegistry();
  registry.register({ definition: { name: 'release_b', inputSchema: { type: 'object' } },
    manifest: { effect_kind: 'observation', operation: 'test', risk: 'low', owner: 'test', dispatch_scope: 'turn', mutating: false }, decodeInput: value => value,
    execute: () => { releaseB(); return {}; } });
  const provider = { async *stream(request) {
    if (request.metadata.agentRole === 'child') {
      if (request.messages.at(-1).content.endsWith('B')) await gateB;
      else await new Promise(resolve => setTimeout(resolve, 70));
      yield* respond(request, undefined, undefined, request.messages.at(-1).content.endsWith('B') ? 'result B' : 'result A'); return;
    }
    parentRound++;
    if (parentRound <= 2) yield* respond(request, 'subagent', { prompt: parentRound === 1 ? 'A' : 'B' });
    else if (parentRound === 3) yield* respond(request, 'wait', { task_ids: [JSON.parse(request.messages.find(m => m.role === 'tool').content).taskId] });
    else if (parentRound === 4) {
      const result = request.messages.find(m => m.name === 'subagent_result');
      assert.match(result.content, /result A/); assert.doesNotMatch(result.content, /result B/);
      yield* respond(request, 'release_b', {});
    } else yield* respond(request);
  } };
  const host = new InMemoryRuntimeHost({ provider, toolRegistry: registry });
  const terminal = await host.runModelTurn({ protocol: 'bush.model_request.v1', requestId: 'r', sessionId: 'parent', turnId: 't', model: 'fixture', tools: registry.definitions(), messages: [{ role: 'user', content: 'two children' }] });
  assert.equal(terminal.payload.status, 'completed'); assert.ok(parentRound >= 5);
});

test('fresh child recovery survives lost snapshots and never borrows prior context or capabilities', async () => {
  const tasks = new SubagentTaskStore(), registry = new ToolRegistry(), requests = [];
  let loads = 0;
  const dispatcher = registerSubagentTool(registry, tasks, async request => {
    requests.push(request);
    return { terminal: { kind: 'turn_terminal', payload: { status: 'completed', reason: 'model_completed', finalMessageId: 'answer' } },
      session: { sessionId: request.sessionId, turns: [{ turnId: request.turnId, status: 'completed', usage: {},
        messages: [{ messageId: 'answer', message: { role: 'assistant', content: 'done', toolCalls: [] } }] }] } };
  }, { loadChildRequest: async () => { loads++; throw Error('runtime_provider_binding_not_found'); } });
  const tool = registry.resolve('subagent');
  assert.deepEqual(tool.definition.inputSchema.properties.recovery_mode.enum, ['resume', 'rebase', 'restart']);
  const invoke = (args, sessionId = 'parent') => dispatcher.dispatch({
    input: tool.decodeInput(args), sessionId, turnId: 'new', toolCall: { id: crypto.randomUUID() }, capabilityIds: [],
    turn: { request: { sessionId, turnId: 'new', model: 'current', tools: registry.definitions(), metadata: { workspaceDir: '/current' },
      permissionMode: 'ask_for_approval' }, contextMessages: [{ role: 'user', content: 'PRIVATE PARENT' }] }
  }, { waitForResult: true });
  const start = { taskId: 'old', parentSessionId: 'parent', parentTurnId: 'previous', childSessionId: 'old-child', childTurnId: 'first',
    prompt: 'OLD ASSIGNMENT', agentName: 'Art', inheritContext: true, inheritedMessageCount: 15 };
  tasks.start(start);
  const args = { task_id: 'old', prompt: 'updated assignment', recovery_mode: 'rebase' };
  await assert.rejects(invoke(args), /running/);
  tasks.finish({ parentSessionId: 'parent', taskId: 'old', status: 'failed', finalResponse: 'OLD OUTPUT', errorMessage: 'expired', usage: {} });
  const source = tasks.get('parent', 'old');
  await assert.rejects(invoke(args, 'foreign'), /owned/);
  await assert.rejects(invoke({ ...args, recovery_mode: 'resume' }), /runtime_provider_binding_not_found/);
  for (const patch of [{ delivery: 'queue' }, { delivery: 'insert' }, { response: {} }, { task_id: undefined }, { recovery_mode: 'auto' }])
    assert.throws(() => tool.decodeInput({ ...args, ...patch }));
  const linked = await invoke(args);
  const clean = await invoke({ ...args, recovery_mode: 'restart' });
  assert.equal(loads, 1);
  assert.equal(linked.recoveredFromTaskId, 'old');
  assert.equal(tasks.get('parent', linked.taskId).recoveredFromTaskId, 'old');
  assert.equal(clean.recoveredFromTaskId, undefined);
  assert.equal(clean.restartedFromTaskId, undefined, 'UI replacement is not a result handoff');
  assert.equal(tasks.get('parent', clean.taskId).restartedFromTaskId, 'old');
  assert.equal(tasks.get('parent', linked.taskId).restartedFromTaskId, undefined);
  assert.equal(new Set(['old-child', linked.childSessionId, clean.childSessionId]).size, 3);
  assert.equal(requests.length, 2);
  for (const result of [linked, clean]) {
    assert.equal(result.status, 'completed');
    assert.equal(result.inheritedMessageCount, 0);
    assert.equal(tasks.get('parent', result.taskId).resumedFromTaskId, undefined);
  }
  for (const request of requests) {
    assert.equal(request.model, 'current');
    assert.equal(request.metadata.workspaceDir, '/current');
    assert.match(JSON.stringify(request), /updated assignment/);
    assert.doesNotMatch(JSON.stringify(request), /OLD ASSIGNMENT|OLD OUTPUT|PRIVATE PARENT|old-child/);
  }
  assert.deepEqual(tasks.get('parent', 'old'), source);
});

test('fresh remote children enforce assignment ownership, current identity and deployment policy before dispatch', async () => {
  const { PERSONAL_ASSISTANT_SESSION: sessionId } = await import('@cardbush/bush-protocol');
  const tasks = new SubagentTaskStore(), registry = new ToolRegistry(), calls = [];
  let identity = 'different-worker';
  const dispatcher = registerSubagentTool(registry, tasks, async () => assert.fail('unexpected local dispatch'), {
    remoteAgents: {
      list: async () => [{ id: 'worker', name: 'Worker', agentId: identity }],
      run: async (request, signal, accept) => { calls.push(request); accept(); return { status: 'completed', finalResponse: 'done', errorMessage: '', usage: {} }; },
    },
  });
  for (const [taskId, extra] of [['remote', { remote: { connectionId: 'worker', agentId: 'expected-worker' } }],
      ['local', {}], ['member', { origin: 'team', teamId: 'example', teamMemberId: 'art' }], ['removed', { agentProfileId: 'registered:missing' }]]) {
    tasks.start({ taskId, parentSessionId: sessionId, parentTurnId: 'first', originMessageIds: ['a'], childSessionId: 'prior-' + taskId, childTurnId: 'child',
      prompt: 'old assignment', inheritContext: false, inheritedMessageCount: 0, ...extra });
    tasks.finish({ parentSessionId: sessionId, taskId, status: 'failed', errorMessage: 'expired', finalResponse: '', usage: {} });
  }
  const invoke = (task_id, metadata = {}, recovery_mode = 'rebase') => dispatcher.dispatch({
    input: registry.resolve('subagent').decodeInput({ task_id, recovery_mode, prompt: 'new assignment' }),
    sessionId, turnId: 'second', toolCall: { id: crypto.randomUUID() }, capabilityIds: [],
    turn: { request: { sessionId, turnId: 'second', model: 'current', tools: registry.definitions(), permissionMode: 'ask_for_approval',
      metadata: { assistantEventEvidence: [{ id: 'b' }], ...metadata } }, contextMessages: [] },
  }, { waitForResult: true });
  await assert.rejects(invoke('member'), /Team/);
  await assert.rejects(invoke('removed'), /does not exist/);
  await assert.rejects(invoke('local', { toolExecutionPolicy: 'web_restricted' }), /forbidden/);
  await assert.rejects(invoke('remote'), /identity changed/);
  identity = 'expected-worker';
  for (const mode of ['rebase', 'restart']) await assert.rejects(invoke('remote', { assistantReportId: 'report-b' }, mode), { code: 'assistant_origin_mismatch' });
  assert.equal(calls.length, 0);
  const result = await invoke('remote');
  assert.equal(result.status, 'completed');
  assert.equal(calls.length, 1);
  assert.notEqual(calls[0].sessionId, 'prior-remote');
  assert.deepEqual(tasks.get(sessionId, result.taskId).originMessageIds, ['b']);
  assert.doesNotMatch(calls[0].prompt, /old assignment/);
});
