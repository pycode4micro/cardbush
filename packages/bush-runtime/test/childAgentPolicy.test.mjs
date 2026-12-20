import assert from 'node:assert/strict';
import test from 'node:test';
import {
  individuationPreferenceText, PRODUCT_DELIVERY_GUIDANCE, REPORT_DELIVERY_INSTRUCTIONS, SOURCE_BINDING_INSTRUCTIONS,
} from '@cardbush/bush-protocol';
import {
  buildChildTurnRequest, CacheChainTracker, inheritedChildMessages, InMemoryRuntimeHost,
  SubagentTaskStore, ToolExecutionCoordinator, ToolRegistry, registerSubagentTool,
} from '../dist/index.js';
import { registerPluginCommandTools } from '../dist/pluginCommandTools.js';

const manifest = { effect_kind: 'observation', operation: 'fixture.read', risk: 'low', owner: 'fixture', dispatch_scope: 'turn', mutating: false };
const ids = { requestId: 'child-request', sessionId: 'child-session', turnId: 'child-turn', messageId: 'child-input' };
const definition = name => ({ name, description: name, inputSchema: { type: 'object', properties: {} } });
const request = (registry, overrides = {}) => ({ protocol: 'bush.model_request.v1', requestId: 'parent-request', sessionId: 'parent-session', turnId: 'parent-turn', model: 'fixture', tools: registry.definitions(), messages: [], metadata: {}, permissionMode: 'all_free', ...overrides });
const registration = (name, overrides = {}) => ({ definition: definition(name), manifest, decodeInput: value => value, execute: () => ({ ok: true }), ...overrides });

function childFixture(t) {
  const registry = new ToolRegistry(), observed = [];
  const host = new InMemoryRuntimeHost({ toolRegistry: registry, registerDefaultWorkspaceTools: false, provider: {
    async *stream(input) {
      observed.push(structuredClone(input));
      const base = { protocol: 'bush.model_event.v1', requestId: input.requestId, createdAt: new Date().toISOString() };
      yield { ...base, sequence: 0, kind: 'text_delta', delta: 'Done' };
      yield { ...base, sequence: 1, kind: 'response_completed', finishReason: 'stop' };
    },
  } });
  t.after(() => host.sendCommand({ kind: 'runtime.shutdown', payload: {} }));
  const parent = request(registry);
  const context = { sessionId: parent.sessionId, turnId: parent.turnId, turn: { request: parent, contextMessages: [] } };
  return { host, observed, context, registry };
}

test('fork reuses the exact product source guidance without changing inherited messages or trusting lookalikes', async t => {
  const { host, observed, context, registry } = childFixture(t);
  const guidance = { role: 'user', name: 'delivery_guidance', visibility: 'internal', content: PRODUCT_DELIVERY_GUIDANCE };
  const variants = [
    [guidance, true],
    [{ ...guidance, content: REPORT_DELIVERY_INSTRUCTIONS + '\n\n' + PRODUCT_DELIVERY_GUIDANCE }, true],
    [{ ...guidance, content: 'Quoted: ' + PRODUCT_DELIVERY_GUIDANCE }, false],
    [{ role: 'user', content: PRODUCT_DELIVERY_GUIDANCE }, false],
    [{ ...guidance, name: 'turn_context_summary' }, false],
  ];
  for (const [i, [message, covered]] of variants.entries()) {
    const inherited = [{ role: 'system', content: 'Original parent.' }, message];
    const original = structuredClone(inherited);
    const input = buildChildTurnRequest({ context, registry, inherited, metadata: { subagentMode: 'fork' },
      ids: { ...ids, sessionId: 'fork-' + i }, prompt: 'Inspect stock.' });
    assert.equal((await host.runSessionTurn(input)).payload.status, 'completed');
    const model = observed.at(-1);
    assert.deepEqual(model.messages.slice(0, inherited.length), original);
    const suffix = model.messages.slice(inherited.length);
    assert.equal(suffix.filter(m => m.content === SOURCE_BINDING_INSTRUCTIONS).length, covered ? 0 : 1);
    assert.equal(model.messages.filter(m => m.content.includes(REPORT_DELIVERY_INSTRUCTIONS)).length, 1);
    assert.ok(suffix.some(m => m.content.includes('Inspect stock.')));
  }
  assert.equal(observed.length, variants.length);
});

test('registered agents and Team nodes reuse only their own visible policy and keep each assignment', async t => {
  const { host, observed, context, registry } = childFixture(t);
  const prior = new Map();
  for (const i of [0, 1, 2]) for (const team of [false, true]) {
    const sessionId = team ? 'team-child' : 'registered-child', turnId = sessionId + i;
    const input = buildChildTurnRequest({ context, registry, ids: { sessionId, turnId, requestId: turnId, messageId: 'user-' + turnId },
      prompt: 'Recheck stock.', inherited: [], cleanSystemPrompt: 'Check inventory.',
      metadata: { registeredAgentId: 'inventory', individuation: { habits: i === 2 },
        ...(team ? { teamRunId: 'run', teamMemberId: 'inventory' } : {}) } });
    const result = await host.runSessionTurn(input);
    assert.equal(result.payload.status, 'completed', JSON.stringify(result.payload));
    const model = observed.at(-1), previous = prior.get(sessionId);
    if (previous) {
      assert.deepEqual(model.messages.slice(0, previous.messages.length), previous.messages);
      assert.deepEqual(model.tools, previous.tools);
    }
    prior.set(sessionId, model);
    const guidance = model.messages.filter(m => m.name === 'delivery_guidance');
    assert.deepEqual(guidance.map(m => m.content), [REPORT_DELIVERY_INSTRUCTIONS, SOURCE_BINDING_INSTRUCTIONS]);
    assert.equal(model.messages.filter(m => m.name === 'individuation_preference').length, i === 2 ? 2 : 1);
    assert.equal(model.messages.filter(m => m.content?.includes('Recheck stock.')).length, i + 1);
  }
  assert.equal(observed.length, 6);
});
const coordinator = (registry, hooks) => new ToolExecutionCoordinator({ registry, hooks, permissions: { request: async () => { throw Error('Unexpected permission request'); } } });
const invoke = (runner, req, name, input = {}) => runner.execute({ protocol: 'bush.tool_call.v1', id: `call-${name}`, name, argumentsText: JSON.stringify(input) }, { requestId: req.requestId, sessionId: req.sessionId, turnId: req.turnId, round: 1, ordinal: 0 }, undefined, { request: req, contextMessages: req.messages });

test('a child switching models uses its own effort, while an inherited model keeps the parent override', () => {
  const registry = new ToolRegistry(), parent = request(registry, { reasoningEffort: 'max' });
  const context = { sessionId: parent.sessionId, turnId: parent.turnId, turn: { request: parent, contextMessages: [] } };
  const build = options => buildChildTurnRequest({ context, registry, ids, prompt: 'Review', inherited: [], metadata: {}, ...options });
  assert.equal(build({}).reasoningEffort, 'max');
  const cleanModel = { id: 'other', model: 'fixture', providerBinding: { bindingId: 'other', revision: '1' }, reasoningEffort: 'low' };
  assert.equal(build({ cleanModel }).reasoningEffort, 'low');
  assert.equal(build({ cleanModel: { ...cleanModel, reasoningEffort: undefined } }).reasoningEffort, undefined);
  assert.equal(build({ cleanModel, cleanSettings: { reasoning_effort: 'high' } }).reasoningEffort, 'high');
});

test('inherited child input extends the exact cached prefix with frozen definitions in parent order', () => {
  const registry = new ToolRegistry();
  registry.register(registration('read_file'));
  registry.register(registration('root_only', { visibleToChild: false }));
  registry.register(registration('subagent'));
  const parent = request(registry, {
    tools: registry.definitions().reverse().map(tool => ({ ...tool, description: `frozen: ${tool.name}` })),
    maxOutputTokens: 4096, reasoningEffort: 'high',
    messages: [
      { role: 'system', content: `Shared system instructions.\n\n${REPORT_DELIVERY_INSTRUCTIONS}` },
      { role: 'user', name: 'global_instructions', content: 'User AGENTS.md preferences.' },
      { role: 'developer', name: 'runtime_context', content: 'Workspace: C:/fixture' },
      { role: 'user', name: 'turn_runtime_context', visibility: 'internal', content: 'ui_language_fallback: zh-CN\nMode: concise' },
      { role: 'user', content: '修复并验证这个问题。' },
      { role: 'assistant', content: '已经读取实现。', toolCalls: [{ id: 'read', name: 'read_file', argumentsText: '{}' }] },
      { role: 'tool', toolCallId: 'read', name: 'read_file', content: 'verified evidence' },
    ],
    metadata: { subagentChildPrefixMessages: [{ role: 'system', content: 'Obsolete alternate prompt must not replace the inherited prefix.' }] },
  });
  const before = structuredClone(parent);
  const context = { sessionId: parent.sessionId, turnId: parent.turnId, turn: { request: parent, contextMessages: parent.messages } };
  const child = buildChildTurnRequest({ context, registry, ids, prompt: '请验证修改；我将处理界面，接口结果稍后提供。', inherited: inheritedChildMessages(context, true), metadata: {}, additionalPrefixMessages: [{ role: 'developer', name: 'plugin_agent_role', content: 'Verify the implementation.' }] });
  assert.deepEqual(child.prefixMessages.slice(0, parent.messages.length), parent.messages);
  assert.equal(child.prefixMessages.at(-1).name, 'plugin_agent_role');
  assert.deepEqual(child.tools, parent.tools);
  assert.deepEqual(child.inputMessages.map(item => item.message), [
    { role: 'user', name: 'delivery_guidance', visibility: 'internal',
      content: SOURCE_BINDING_INSTRUCTIONS },
    { role: 'user', name: 'individuation_preference', visibility: 'internal', content: individuationPreferenceText() },
    { role: 'user', content: 'You are currently a child Agent.\n\n请验证修改；我将处理界面，接口结果稍后提供。' },
  ]);
  const tracker = new CacheChainTracker();
  const baseline = tracker.observe(parent);
  const observation = tracker.observe({ ...child, messages: [...child.prefixMessages, ...child.inputMessages.map(item => item.message)] });
  assert.equal(observation.stableInputDigest, baseline.stableInputDigest);
  assert.equal(observation.frozenPrefixBreak, false);
  assert.equal(observation.sharedPrefixMessages, parent.messages.length);
  assert.equal(observation.appendedMessages, 4, 'plugin role, delivery guidance, memory preference and assignment extend the parent prefix');
  child.tools[0].description = 'child-local edit';
  child.prefixMessages[0].content = 'child-local edit';
  assert.deepEqual(parent, before, 'constructing or modifying the child must not change the parent chain');
});

test('child restrictions reject calls before hooks or execution, including full-control and empty disabledTools', async () => {
  const registry = new ToolRegistry();
  let executions = 0, hookCalls = 0;
  for (const name of ['subagent', 'team_delegate', 'request_user_input_async', 'schedule_task', 'restricted', 'root_only', 'ordinary']) {
    registry.register(registration(name, { visibleToChild: name !== 'root_only', execute: () => { executions++; return {}; } }));
  }
  registry.register(registration('indirect', { execute: context => context.invokeTool('subagent', { prompt: 'nested' }) }));
  const runner = coordinator(registry, { before: async () => { hookCalls++; return { messages: [] }; }, after: async () => ({ messages: [] }) });
  const child = request(registry, { metadata: { agentRole: 'child', disabledTools: [] } });
  for (const name of ['subagent', 'team_delegate']) {
    const outcome = await invoke(runner, child, name);
    assert.equal(outcome.kind, 'failed');
    assert.equal(outcome.error.code, 'child_agent_dispatch_unavailable');
    assert.match(outcome.error.message, /currently a child Agent/);
  }
  assert.equal((await invoke(runner, child, 'root_only')).error.code, 'child_agent_tool_unavailable');
  for (const name of ['request_user_input_async', 'schedule_task']) {
    assert.equal((await invoke(runner, { ...child, metadata: { agentRole: 'child' } }, name)).error.code, 'child_agent_tool_unavailable');
  }
  assert.equal((await invoke(runner, { ...child, metadata: { agentRole: 'child', disabledTools: ['restricted'] } }, 'restricted')).error.code, 'child_agent_tool_unavailable');
  assert.equal(executions, 0);
  assert.equal(hookCalls, 0, 'blocked calls must not run plugin hooks');
  assert.equal((await invoke(runner, child, 'indirect')).error.code, 'child_agent_dispatch_unavailable');
  assert.equal(executions, 0);
  assert.equal((await invoke(runner, child, 'ordinary')).kind, 'returned');
  assert.equal((await invoke(runner, request(registry), 'root_only')).kind, 'returned');
  assert.equal(executions, 2, 'normal child work and parent tools still execute');
});

test('direct dispatch and child construction reject nested work without allocating tasks', async () => {
  const registry = new ToolRegistry(), tasks = new SubagentTaskStore();
  let allocated = 0;
  registerSubagentTool(registry, tasks, async () => { throw Error('Unexpected child run'); }, {
    createTaskId: () => { allocated++; return 'unexpected'; },
  });
  const req = request(registry, { metadata: { agentRole: 'child', disabledTools: [] } });
  const context = { sessionId: req.sessionId, turnId: req.turnId, turn: { request: req, contextMessages: [] }, input: { prompt: 'nested', inheritContext: true } };
  for (const name of ['subagent']) await assert.rejects(registry.resolve(name).execute(context), { code: 'child_agent_dispatch_unavailable' });
  assert.throws(() => buildChildTurnRequest({ context, registry, ids, prompt: 'nested', inherited: [], metadata: {} }), { code: 'child_agent_dispatch_unavailable' });
  assert.equal(allocated, 0);
  assert.equal(tasks.list(req.sessionId).length, 0);
});

test('direct dispatch recovery requires a live, visible and permitted nested route without side effects', async t => {
  const registry = new ToolRegistry(), tasks = new SubagentTaskStore();
  let runs = 0, approvals = 0, hooks = 0;
  const dispatcher = registerSubagentTool(registry, tasks, async () => { runs++; throw Error('Unexpected launch'); },
    { localControl: async () => null });
  t.after(() => dispatcher.closeObservations());
  const runner = new ToolExecutionCoordinator({ registry,
    permissions: { request: async () => { approvals++; throw Error('Unexpected approval'); } },
    hooks: { before: async () => { hooks++; return { messages: [] }; } } });
  const metadata = { agentRole: 'child', subagentDepth: 1, parentSessionId: 'root', subagentTaskId: 'owner' };
  const child = request(registry, { metadata });
  tasks.start({ taskId: 'owner', parentSessionId: 'root', parentTurnId: 'root-turn',
    childSessionId: child.sessionId, childTurnId: child.turnId, prompt: 'Lead', inheritContext: true, inheritedMessageCount: 0 });
  const hidden = child.tools.filter(tool => tool.name !== 'request_subagent');
  const identity = JSON.stringify([child.sessionId, child.turnId]);
  const denied = async (changes = {}, overrides = {}) => {
    const req = { ...child, metadata: { ...metadata, ...changes }, ...overrides };
    const before = structuredClone(req);
    const result = await invoke(runner, req, 'subagent', { prompt: 'Extra work' });
    assert.equal(result.kind, 'failed');
    assert.equal(result.execution.dispatch, 'not_started');
    assert.equal(result.execution.effects, 'none');
    assert.deepEqual(req, before);
    return result.error;
  };
  assert.match((await denied()).message, /use request_subagent.*parent Agent must approve/);
  assert.match((await denied({ mcpModelToolSnapshot: { identity: 'old-turn', tools: hidden } })).message, /use request_subagent/);
  for (const [changes, reason, overrides] of [
    [{ subagentDepth: 2 }, /maximum delegation depth.*parent Agent/],
    [{ subagentDepth: undefined }, /first-level/],
    [{ remoteDelegation: true }, /Remote/],
    [{ shadowMode: 'fork' }, /Shadow/],
    [{ pluginHookEvaluation: true }, /hook/],
    [{ pluginAgentDontAsk: true }, /disallows.*approval/],
    [{ childToolAllowlist: ['subagent'] }, /tool policy/],
    [{ disabledTools: ['request_subagent'] }, /tool policy/],
    [{ pluginCommandDisallowedTools: ['request_subagent'] }, /tool policy/],
    [{ mcpModelToolSnapshot: { identity, tools: hidden } }, /tool policy/],
    [{}, /tool policy/, { tools: hidden }],
    [{ subagentTaskId: 'unknown' }, /no matching active/],
    [{}, /no matching active/, { turnId: 'stale' }],
    [{}, /no matching active/, { sessionId: 'sibling' }],
  ]) {
    const error = await denied(changes, overrides);
    assert.equal(error.code, 'child_agent_dispatch_unavailable');
    assert.match(error.message, reason);
    assert.doesNotMatch(error.message, /request_subagent/);
  }
  assert.equal((await denied({ registeredAgentReadOnly: true })).code, 'registered_agent_read_only');
  assert.equal((await denied({ toolExecutionPolicy: 'none' })).code, 'tools_disabled');
  assert.deepEqual(tasks.list(child.sessionId), []);
  for (const taskId of ['leaf1', 'leaf2']) {
    tasks.start({ taskId, parentSessionId: child.sessionId, parentTurnId: child.turnId, childSessionId: taskId,
      childTurnId: taskId + '-turn', prompt: 'In flight', inheritContext: true, inheritedMessageCount: 0 });
  }
  const full = await denied();
  assert.match(full.message, /concurrent nested executions are in use/);
  assert.doesNotMatch(full.message, /request_subagent/);
  tasks.finish({ parentSessionId: child.sessionId, taskId: 'leaf1', status: 'completed', finalResponse: 'Done', errorMessage: '', usage: {} });
  assert.match((await denied()).message, /use request_subagent/, 'capacity is checked again without changing the catalog');
  tasks.finish({ parentSessionId: 'root', taskId: 'owner', status: 'stopped', finalResponse: '', errorMessage: '', usage: {} });
  assert.match((await denied()).message, /no matching active/);
  tasks.get = () => { throw Error('private store error'); };
  const unavailable = await denied();
  assert.equal(unavailable.code, 'child_agent_dispatch_unavailable');
  assert.match(unavailable.message, /Report .*parent Agent/);
  assert.doesNotMatch(unavailable.message, /private store error|request_subagent/);
  assert.deepEqual({ runs, approvals, hooks }, { runs: 0, approvals: 0, hooks: 0 });
});

test('forking Skills and Commands reject child dispatch before dynamic context; inline Skills remain usable', async () => {
  for (const skill of [false, true]) {
    const registry = new ToolRegistry();
    let forks = 0, invocations = 0, terminalAdmissions = 0;
    registry.register(registration('terminal_exec', { authorize: () => { terminalAdmissions++; return { kind: 'allow' }; } }));
    const command = { id: 'fixture:work', pluginId: 'fixture', name: 'work', path: 'C:/fixture/SKILL.md', root: 'C:/fixture', arguments: [], prompt: 'Verify the result.', shell: 'powershell', userInvocable: true };
    registerPluginCommandTools(registry, async () => [
      { ...command, id: 'fixture:fork', context: 'fork', prompt: '!`throw "must never run"`' },
      command,
      { ...command, id: 'fixture:dynamic', prompt: '!`throw "must never run"`' },
    ], { skill, fork: async () => { forks++; return ''; }, onInvoke: async () => { invocations++; } });
    const runner = coordinator(registry), req = request(registry, { metadata: { agentRole: 'child', disabledTools: ['terminal_exec'] } });
    const name = skill ? 'run_skill' : 'run_plugin_command';
    assert.equal((await invoke(runner, req, name, { command: 'fixture:fork' })).error.code, 'child_agent_dispatch_unavailable');
    assert.equal((await invoke(runner, req, name, { command: 'fixture:dynamic' })).error.code, 'child_agent_tool_unavailable');
    assert.equal(forks, 0);
    assert.equal(invocations, 0);
    assert.equal(terminalAdmissions, 0);
    assert.equal((await invoke(runner, req, name, { command: 'fixture:work' })).kind, 'returned');
    assert.equal(invocations, 1);
  }
});

test('runtime child receives a restriction result and finishes without starting a grandchild', async () => {
  const requests = [], counts = new Map();
  const provider = { async *stream(req) {
    requests.push(structuredClone(req));
    const round = (counts.get(req.sessionId) ?? 0) + 1; counts.set(req.sessionId, round);
    const base = { protocol: 'bush.model_event.v1', requestId: req.requestId, createdAt: '2026-09-12T00:00:00Z' };
    yield { ...base, sequence: 0, kind: 'response_started' };
    if (round === 1) {
      yield { ...base, sequence: 1, kind: 'tool_call_delta', index: 0, toolCallId: `dispatch-${req.sessionId}`, nameDelta: 'subagent', argumentsDelta: JSON.stringify({ prompt: '验证结果；主 agent 继续实现。' }) };
      yield { ...base, sequence: 2, kind: 'response_completed', finishReason: 'tool_calls' };
    } else {
      if (req.metadata.agentRole === 'child') assert.ok(req.messages.some(message => message.role === 'tool' && message.content.includes('child_agent_dispatch_unavailable')));
      yield { ...base, sequence: 1, kind: 'text_delta', delta: '验证完成。' };
      yield { ...base, sequence: 2, kind: 'response_completed', finishReason: 'stop' };
    }
  } };
  const host = new InMemoryRuntimeHost({ provider });
  const tools = await host.sendCommand({ kind: 'runtime.get_tool_catalog', payload: {} });
  const terminal = await host.runModelTurn({ protocol: 'bush.model_request.v1', requestId: 'parent-request', sessionId: 'parent', turnId: 'parent-turn', model: 'fixture', tools, messages: [{ role: 'system', content: 'Shared root and child policy.' }, { role: 'user', content: '并行检查。' }], permissionMode: 'all_free', metadata: {} });
  assert.equal(terminal.payload.status, 'completed');
  assert.equal(counts.size, 2, 'only the parent and one child may call the provider');
  const parent = requests.find(req => req.sessionId === 'parent'), child = requests.find(req => req.metadata.agentRole === 'child');
  assert.deepEqual(child.tools.filter(tool => tool.name !== 'request_subagent'), parent.tools);
  assert.ok(child.tools.some(tool => tool.name === 'request_subagent'), 'child can ask for explicitly approved nested delegation');
  assert.deepEqual(child.messages.slice(0, parent.messages.length), parent.messages);
  const appended = child.messages.slice(parent.messages.length);
  assert.equal(appended[0].name, 'delivery_guidance');
  assert.equal(appended[0].content, REPORT_DELIVERY_INSTRUCTIONS);
  assert.equal(appended[1].name, 'delivery_guidance');
  assert.match(appended[1].content, /self-contained Markdown footnotes/);
  assert.equal(appended[2].name, 'individuation_preference');
  assert.equal(appended[2].content, individuationPreferenceText());
  assert.ok(appended[3].content.startsWith('You are currently a child Agent.\n'));
});
