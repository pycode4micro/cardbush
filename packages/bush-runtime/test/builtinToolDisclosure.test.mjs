import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { AutomationScheduler, InMemoryRuntimeHost, SessionStore, ToolRegistry, ToolExecutionCoordinator } from '../dist/index.js';
import { registerBuiltinToolDisclosure, synchronizeBuiltinSchemas } from '../dist/builtinToolDisclosure.js';
import { modelToolDefinitions, schemaSnapshot, schemaReloadDelta } from '../dist/mcpToolDiscovery.js';
import { createToolNameScope, resolveToolReferenceName } from '../dist/toolReferenceNames.js';
import { toolDefinitionUsage } from '../dist/toolDefinitionUsage.js';
import { PERSONAL_ASSISTANT_SESSION } from '@cardbush/bush-protocol';

const manifest = { effect_kind: 'observation', operation: 'fixture', risk: 'low', owner: 'runtime', dispatch_scope: 'session', mutating: false };
// Fixtures keep test executors but use metadata authored by the real tool owners.
const nativeRegistry = new ToolRegistry();
const catalogHost = new InMemoryRuntimeHost({ toolRegistry: nativeRegistry,
  loadPluginExtensions: async () => ({ hooks: [], agents: [], commands: [], skills: [] }) });
after(() => catalogHost.sendCommand({ kind: 'runtime.shutdown', payload: {} }));
function fixture(names, sessionId = 's') {
  const registry = new ToolRegistry();
  for (const name of names) {
    const native = nativeRegistry.resolve(name);
    registry.register({ definition: structuredClone(native?.definition ?? { name, description: `Inspect ${name}`,
      inputSchema: { type: 'object', properties: {}, additionalProperties: false } }),
      projectModelDefinition: native?.projectModelDefinition, disclosureActions: native?.disclosureActions,
      modelName: native?.modelName, modelAvailable: native?.modelAvailable, directInvocation: native?.directInvocation,
      manifest, decodeInput: x => x, execute: () => ({ inspected: name }) });
  }
  registerBuiltinToolDisclosure(registry);
  const request = { protocol: 'bush.model_request.v1', requestId: 'r', sessionId, turnId: 't', model: 'fixture',
    tools: registry.definitions(), messages: [], permissionMode: 'all_free', metadata: {} };
  const coordinator = new ToolExecutionCoordinator({ registry }); let ordinal = 0;
  const messages = [];
  const run = (name, args = {}) => coordinator.execute({ protocol: 'bush.tool_call.v1', id: `c${++ordinal}`, name, argumentsText: JSON.stringify(args) },
    { requestId: 'r', sessionId, turnId: 't', round: 1, ordinal }, undefined, { request, contextMessages: messages,
      toolNameScope: createToolNameScope({ ...request, messages, tools: modelToolDefinitions(registry, request) }, name => !!registry.resolve(name), registry) });
  const load = async name => {
    const outcome = await run('get_tool_schema', { name }); assert.equal(outcome.kind, 'returned', JSON.stringify(outcome));
    const id = `load-${ordinal}`;
    messages.push({ role: 'assistant', content: '', toolCalls: [{ id, name: 'get_tool_schema', argumentsText: JSON.stringify({ name }) }] },
      { role: 'tool', toolCallId: id, content: JSON.stringify(outcome.result) });
    synchronizeBuiltinSchemas(registry, request, messages);
    return outcome.result;
  };
  return { registry, request, messages, run, load, definitions: () => modelToolDefinitions(registry, request) };
}

test('retired handlers are absent from the actual registry and cannot be recalled', async () => {
  for (const name of ['mcp_call', 'parallel_tools', 'manage_tool_calls', 'manage_plugin_agents', 'await_subagents', 'read_subagent_conversation', 'solution_selection', 'request_permission']) {
    assert.equal(nativeRegistry.resolve(name), undefined, name);
    const f = fixture(['tasks']);
    assert.equal((await f.run('get_tool_schema', { name })).kind, 'failed');
    assert.equal((await f.run(name)).kind, 'failed');
  }
  for (const name of ['wait', 'tasks', 'exec', 'request_user_input_async', 'update_task_plan', 'terminal_list', 'read_file', 'mcp_app_status']) assert.ok(nativeRegistry.resolve(name), name);
});

test('schema loading preserves the frozen presentation and execution admission', async () => {
  const f = fixture(['tasks', 'native_fixture']), original = structuredClone(f.definitions());
  const receipt = await f.load('native_fixture');
  assert.equal(receipt.matches[0].name, 'native_fixture'); assert.equal(receipt.matches[0].source, 'native');
  f.registry.resolve('native_fixture').authorize = () => ({ kind: 'deny', code: 'fixture_denied', message: 'Denied' });
  assert.equal((await f.run('call_tool', { name: 'native_fixture', arguments: {} })).error.code, 'fixture_denied');
  delete f.registry.resolve('native_fixture').authorize;
  assert.equal((await f.run('call_tool', { name: 'native_fixture', arguments: {} })).kind, 'returned');
  assert.deepEqual(f.definitions(), original);
  const before = schemaSnapshot(f.registry, f.request, f.messages);
  f.messages.length = 0; synchronizeBuiltinSchemas(f.registry, f.request, []);
  assert.deepEqual(schemaReloadDelta(f.registry, f.request, before, []),
    { noLongerLoaded: [{ name: 'native_fixture' }], reloadBeforeUse: 'get_tool_schema' });
  assert.equal((await f.run('call_tool', { name: 'native_fixture', arguments: {} })).error.code, 'builtin_schema_required');
});

test('diagnostics stay callable on demand and direct when recall is unavailable', async () => {
  const names = ['mcp_app_status', 'terminal_list'];
  const f = fixture(names);
  const declarations = f.definitions().map(tool => tool.name);
  for (const name of names) {
    assert.ok(!declarations.includes(name), name);
    await f.load(name);
    assert.equal((await f.run('call_tool', { name, arguments: {} })).kind, 'returned');
  }
  const oldDefinitions = f.request.tools;
  f.request.metadata.mcpModelToolSnapshot = { ...f.request.metadata.mcpModelToolSnapshot, tools: oldDefinitions };
  assert.ok(f.definitions().every(tool => !names.includes(tool.name)));
  delete f.request.metadata.mcpModelToolSnapshot;
  f.request.tools = oldDefinitions.filter(tool => tool.name !== 'call_tool');
  assert.ok(names.every(name => f.definitions().some(tool => tool.name === name)));
});

test('common event and task actions remain directly declared across recall and model rounds', async () => {
  const names = ['assistant_event', 'tasks', 'wait'];
  const f = fixture(names, PERSONAL_ASSISTANT_SESSION);
  const initial = f.definitions();
  const event = initial.find(tool => tool.name === 'assistant_event').inputSchema;
  const tasks = initial.find(tool => tool.name === 'tasks').inputSchema;
  assert.ok(['create', 'subscribe', 'list', 'read', 'continue', 'pause', 'resume', 'run', 'stop', 'delete'].every(action => event.properties.action.enum.includes(action)));
  assert.ok(event.properties.recurrence && event.properties.at && event.properties.expected_revision && event.properties.source_ref);
  for (const name of ['trigger', 'session_hook', 'presentation', 'run_ids', 'time_zone', 'execution_mode']) assert.equal(event.properties[name], undefined, name);
  assert.ok(!event.properties.action.enum.includes('results'));
  assert.deepEqual(tasks.properties.action.enum, ['list', 'inspect', 'stop']);
  assert.ok(tasks.properties.node_ids);
  assert.equal(tasks.properties.cursor, undefined);
  assert.ok(initial.some(tool => tool.name === 'wait'));
  const fullEvent = (await f.load('assistant_event')).matches[0].inputSchema;
  assert.ok(fullEvent.properties.trigger && fullEvent.properties.session_hook && fullEvent.properties.run_ids);
  assert.ok(fullEvent.properties.action.enum.includes('results'));
  const fullTasks = (await f.load('tasks')).matches[0].inputSchema;
  assert.ok(fullTasks.properties.cursor);
  assert.ok(fullTasks.properties.action.enum.includes('conversation') && fullTasks.properties.action.enum.includes('cancel_observation'));
  assert.equal((await f.run('call_tool', { name: 'tasks', arguments: { action: 'conversation', task_ids: ['owned'] } })).kind, 'returned');
  assert.deepEqual(f.definitions(), initial);
  assert.deepEqual(f.request.metadata.mcpModelToolSnapshot.tools, initial);

  const direct = fixture(names, PERSONAL_ASSISTANT_SESSION);
  direct.request.tools = direct.request.tools.filter(tool => tool.name !== 'call_tool');
  assert.deepEqual(direct.definitions().find(tool => tool.name === 'assistant_event').inputSchema.properties.action.enum, fullEvent.properties.action.enum);
  assert.deepEqual(direct.definitions().find(tool => tool.name === 'tasks').inputSchema.properties.action.enum, fullTasks.properties.action.enum);

  const legacy = fixture(names, PERSONAL_ASSISTANT_SESSION);
  legacy.definitions();
  legacy.request.metadata.mcpModelToolSnapshot.tools = [
    ...initial.filter(tool => tool.name !== 'assistant_event'),
    { name: 'scheduled_results', description: 'Saved execution history', inputSchema: { type: 'object' } },
  ];
  const migrated = legacy.definitions();
  assert.ok(!migrated.some(tool => tool.name === 'scheduled_results'));
  assert.ok(migrated.find(tool => tool.name === 'assistant_event').inputSchema.properties.action.enum.includes('results'));
});

test('ordinary conversation scheduler executes reminders directly and recalls saved history', async t => {
  const root = mkdtempSync(join(tmpdir(), 'cardbush-event-disclosure-'));
  const sessionId = 'ordinary-events', registry = new ToolRegistry(), sessions = new SessionStore();
  sessions.ensureSession(sessionId);
  const scheduler = new AutomationScheduler({ path: join(root, 'automations.json'), canRun: () => true, sessionExists: id => id === sessionId,
    now: () => Date.parse('2098-01-01T00:00:00Z'), run: async () => assert.fail('future reminders must stay scheduled') });
  const requests = [], results = new Map();
  const batches = new Map([
    ['project-actions', [['project-schemas', 'get_tool_schema', {
      requests: ['list', 'subscribe', 'delete'].map(action => ({ name: 'assistant_event', action })),
    }]]],
    ['direct', [['remind', 'assistant_event', { action: 'create', at: '2099-01-01T00:00:00Z', text: 'Review the report' }]]],
    ['history', [['load', 'get_tool_schema', { name: 'assistant_event' }],
      ['results', 'call_tool', { name: 'assistant_event', arguments: { action: 'results' } }]]],
  ]);
  const host = new InMemoryRuntimeHost({ dataRoot: root, toolRegistry: registry, sessionStore: sessions, automation: scheduler,
    loadPluginExtensions: async () => ({ hooks: [], agents: [], commands: [], skills: [] }),
    provider: { async *stream(request) {
      requests.push(structuredClone(request));
      for (const m of request.messages) if (m.role === 'tool') results.set(m.toolCallId, JSON.parse(m.content));
      const call = batches.get(request.turnId).shift();
      const event = { protocol: 'bush.model_event.v1', requestId: request.requestId, createdAt: new Date().toISOString() };
      if (call) yield { ...event, sequence: 0, kind: 'tool_call_delta', index: 0, toolCallId: call[0], nameDelta: call[1], argumentsDelta: JSON.stringify(call[2]) };
      else yield { ...event, sequence: 0, kind: 'text_delta', delta: 'Done.' };
      yield { ...event, sequence: 1, kind: 'response_completed', finishReason: call ? 'tool_calls' : 'stop' };
    } } });
  t.after(async () => { await host.sendCommand({ kind: 'runtime.shutdown', payload: {} }); await scheduler.close();
    assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep + 'cardbush-event-disclosure-')); rmSync(root, { recursive: true, force: true }); });
  await scheduler.remember({ sessionId, model: 'fixture', prefixMessages: [], tools: registry.definitions(),
    permissionMode: 'all_free', requestCapabilities: { interactiveRequests: true, vision: false }, metadata: { workspaceDir: root } });
  for (const turnId of batches.keys()) {
    const terminal = await host.runModelTurn({ protocol: 'bush.model_request.v1', requestId: `request-${turnId}`, sessionId, turnId, model: 'fixture',
      messages: [{ role: 'user', content: 'Manage events' }], tools: registry.definitions(), permissionMode: 'all_free', metadata: { workspaceDir: root } });
    assert.equal(terminal.payload.status, 'completed', JSON.stringify(terminal));
  }
  assert.equal(requests.filter(request => request.turnId === 'direct').length, 2);
  assert.equal(requests.filter(request => request.turnId === 'history').length, 3);
  assert.match(results.get('remind').eventId ?? '', /^session-event:/, JSON.stringify(results.get('remind')));
  assert.ok(results.get('load').matches?.[0].inputSchema.properties.action.enum.includes('results'), JSON.stringify(results.get('load')).slice(0, 600));
  const eventFields = results.get('load').matches[0].inputSchema.properties;
  assert.ok(eventFields.session_hook && eventFields.run_ids && eventFields.recurrence);
  for (const key of ['service', 'event_target', 'targetAt', 'expiresAt', 'trigger', 'presentation', 'reminderText', 'destination', 'source_ref'])
    assert.equal(eventFields[key], undefined, key);
  const result = results.get('project-schemas');
  assert.equal(result.matches.length, 3);
  for (const { inputSchema, toolAction } of result.matches) {
    assert.equal(inputSchema.oneOf, undefined);
    assert.deepEqual(inputSchema.properties.action.enum, [toolAction]);
    assert.equal(inputSchema.properties.service, undefined);
    assert.equal(inputSchema.properties.event_target, undefined);
    assert.equal(Boolean(inputSchema.properties.session_hook), toolAction === 'subscribe');
  }
  assert.deepEqual(results.get('results').results, []);
  const initial = requests[0].tools.find(tool => tool.name === 'assistant_event');
  assert.ok(!initial.inputSchema.properties.action.enum.includes('results'));
  for (const request of requests) assert.deepEqual(request.tools.find(tool => tool.name === 'assistant_event'), initial);
});

test('recalling specific event actions cannot restore service fields in a project conversation', async () => {
  const f = fixture(['assistant_event'], 'project');
  const requests = ['list', 'subscribe', 'delete'].map(action => ({ name: 'assistant_event', action }));
  const { result } = await f.run('get_tool_schema', { requests });
  assert.deepEqual(result.matches, []);
  assert.equal(result.errors.length, 3, 'a project without a scheduler cannot load any action');
  const personal = fixture(['assistant_event'], PERSONAL_ASSISTANT_SESSION);
  const live = await personal.run('get_tool_schema', { requests });
  assert.equal(live.result.matches.length, 3);
  for (const { inputSchema } of live.result.matches)
    assert.ok(inputSchema.oneOf.some(schema => schema.properties.service));
});

test('Team editing and node recovery stay discoverable while task observation stays on tasks', async () => {
  const f = fixture(['tasks', 'team', 'subagent']);
  const initial = structuredClone(f.definitions());
  const compact = initial.find(tool => tool.name === 'team').inputSchema;
  assert.deepEqual(compact.properties.action.enum, ['list', 'get', 'run', 'resume', 'rerun', 'diagnostics']);
  assert.ok(compact.properties.run_id);
  assert.equal(compact.properties.node_ids.minItems, 1, 'exposed node recovery can carry its required target');
  const receipt = await f.load('team'), full = receipt.matches[0].inputSchema;
  const save = (await f.run('get_tool_schema', { name: 'team', action: 'save' })).result.matches[0];
  assert.deepEqual(save.inputSchema.required, ['action', 'definition', 'expected_revision']);
  assert.deepEqual(Object.keys(save.inputSchema.properties).sort(), ['action', 'definition', 'expected_revision']);
  assert.deepEqual(save.inputSchema.properties.action.enum, ['save']);
  for (const action of ['status', 'wait', 'stop']) assert.ok(!full.properties.action.enum.includes(action));
  for (const action of ['rerun', 'diagnostics']) assert.ok(full.properties.action.enum.includes(action));
  assert.ok(full.properties.definition); assert.ok(full.properties.expected_revision);
  assert.equal(receipt.invocation.tool, 'call_tool'); assert.deepEqual(f.definitions(), initial);
  const scoped = { ...f.request, turnId: 'restricted', metadata: {}, tools: f.request.tools.filter(tool => tool.name !== 'tasks') };
  assert.deepEqual(modelToolDefinitions(f.registry, scoped).find(tool => tool.name === 'team').inputSchema.properties.action.enum, ['list', 'get', 'run', 'resume', 'rerun', 'diagnostics']);
});

test('compact delegation does not offer clean mode without its required system prompt', async () => {
  const f = fixture(['subagent']);
  const initial = structuredClone(f.definitions());
  const compact = initial.find(tool => tool.name === 'subagent');
  assert.equal(compact.inputSchema.properties.mode, undefined);
  assert.equal(compact.inputSchema.properties.system_prompt, undefined);
  assert.ok(compact.inputSchema.properties.agent_id, 'saved clean employees remain directly selectable');
  const loaded = await f.load('subagent');
  assert.deepEqual(loaded.matches[0].inputSchema.properties.mode.enum, ['fork', 'clean']);
  assert.equal(loaded.matches[0].inputSchema.properties.system_prompt.minLength, 1);
  assert.deepEqual(loaded.matches[0].inputSchema.properties.action.enum, ['run']);
  assert.equal(loaded.matches[0].inputSchema.properties.agent, undefined);
  assert.equal(loaded.matches[0].inputSchema.properties.expected_revision, undefined);
  assert.equal(loaded.invocation.tool, 'call_tool');
  assert.deepEqual(f.definitions(), initial, 'reading the full definition does not mutate the compact catalog');
  const withoutRecall = fixture(['subagent']);
  withoutRecall.request.tools = withoutRecall.request.tools.filter(tool => tool.name !== 'call_tool');
  const full = withoutRecall.definitions().find(tool => tool.name === 'subagent');
  assert.deepEqual(full.inputSchema.properties.mode.enum, ['fork', 'clean']);
  assert.equal(full.inputSchema.properties.system_prompt.minLength, 1, 'full definitions keep mode and its required configuration together');
});

test('operation receipts cannot authorize another action and historical full receipts still resolve', async () => {
  const f = fixture(['subagent']);
  await f.load('subagent');
  const save = { name: 'subagent', arguments: { action: 'save', agent: { id: 'reviewer', name: 'Reviewer', system_prompt: 'Review.' }, expected_revision: 0 } };
  const failure = await f.run('call_tool', save);
  assert.equal(failure.error.code, 'builtin_schema_required');
  assert.deepEqual(failure.error.details.load.arguments, { name: 'subagent', action: 'save' });
  assert.equal((await f.run('get_tool_schema', { name: 'subagent', action: 'toString' })).error.code, 'tool_schema_action_unknown');
  const definition = f.registry.resolve('subagent').definition;
  const revision = createHash('sha256').update(JSON.stringify(definition)).digest('hex');
  f.messages.push(
    { role: 'assistant', content: '', toolCalls: [{ id: 'legacy', name: 'get_tool_schema', argumentsText: '{"name":"subagent"}' }] },
    { role: 'tool', toolCallId: 'legacy', content: JSON.stringify({ protocol: 'bush.tool_schema.v1', sessionId: 's', action: 'load',
      matches: [{ ...definition, revision, source: 'native' }] }) },
  );
  assert.equal((await f.run('call_tool', save)).kind, 'returned');
});

test('child dispatch and wait agree on async delivery across recall without rewriting a frozen provider contract', async () => {
  const f = fixture(['subagent', 'wait', 'tasks']);
  const tools = structuredClone(f.definitions());
  const status = tools.find(tool => tool.name === 'wait');
  assert.match(status.description, /Asynchronously wait for all selected tasks/);
  assert.match(status.description, /already started.*instead of polling.*For synchronous steps call the original tool/);
  assert.deepEqual(Object.keys(status.inputSchema.properties), ['task_ids']);
  const compact = tools.find(tool => tool.name === 'subagent');
  const full = (await f.load('subagent')).matches[0];
  for (const dispatch of [compact, full]) {
    assert.match(dispatch.description, /result_delivery/);
    assert.match(dispatch.description, /without polling/);
    assert.doesNotMatch(dispatch.description, /\bawait\b/i, 'the wait tool owns its wait semantics');
  }
  assert.deepEqual(f.definitions(), tools);
  const legacy = structuredClone(tools);
  legacy.find(tool => tool.name === 'subagent').description = 'Previously bound dispatch instructions.';
  legacy.find(tool => tool.name === 'wait').name = 'await';
  legacy.find(tool => tool.name === 'await').inputSchema.properties.yield_time_ms = { type: 'integer' };
  f.request.metadata.mcpModelToolSnapshot.tools = structuredClone(legacy);
  assert.deepEqual(f.definitions(), legacy.filter(tool => tool.name !== 'await'), 'retired tools are omitted while other entries keep their descriptions and order');
  f.request.turnId = 'new-unbound-turn';
  assert.deepEqual(f.definitions(), tools, 'a different turn cannot reuse the stale in-memory snapshot');
});

test('execution tools describe their own wait and background delivery behavior', () => {
  assert.match(nativeRegistry.resolve('terminal_exec').definition.description, /timeout_ms to limit local execution/);
  assert.match(nativeRegistry.resolve('terminal_poll').definition.description, /yield_time_ms bounds the wait/);
  assert.match(nativeRegistry.resolve('start_mcp_tool').definition.description, /plugin-native tool when the call must wait synchronously/);
  for (const name of ['terminal_exec', 'terminal_poll', 'start_mcp_tool']) {
    assert.doesNotMatch(nativeRegistry.resolve(name).definition.description, /\bawait\b|manage_tool_calls|await_subagents/);
  }
});

test('only confirmed empty plugin command catalogs hide command tools; Skills and native scope remain intact', async () => {
  const f = fixture(['list_plugin_commands', 'run_plugin_command', 'run_skill']);
  f.request.metadata.builtinPluginCommandsAvailable = false;
  const visible = f.definitions();
  assert.ok(!f.definitions().some(tool => tool.name === 'list_plugin_commands' || tool.name === 'run_plugin_command'));
  assert.ok(f.definitions().some(tool => tool.name === 'run_skill'));
  assert.equal((await f.run('get_tool_schema', { name: 'run_plugin_command' })).kind, 'failed');
  assert.equal((await f.run('list_plugin_commands')).kind, 'returned', 'presentation is not an execution permission');
  f.request.metadata.builtinPluginCommandsAvailable = true;
  assert.deepEqual(f.definitions(), visible, 'hot enable keeps the frozen names/order/schemas');
  await f.load('list_plugin_commands');
  assert.equal((await f.run('call_tool', { name: 'list_plugin_commands', arguments: {} })).kind, 'returned');
  delete f.request.metadata.builtinPluginCommandsAvailable;
  assert.deepEqual(f.definitions(), visible, 'a temporary capability observation does not rewrite the prefix');
});

test('definition diagnostics measure the sent projection and retain only names and sizes', () => {
  const f = fixture(['read_file', 'update_task_plan', 'extension_tool']);
  f.registry.resolve('extension_tool').registrationOwner = 'extension:fixture';
  const definitions = f.definitions(), usage = toolDefinitionUsage(f.registry, definitions);
  assert.equal(usage.count, definitions.length);
  assert.equal(usage.chars, JSON.stringify(definitions).length);
  assert.equal(usage.estimatedTokens, Math.ceil(usage.chars / 4));
  assert.equal(usage.builtinCount, definitions.length - 1);
  assert.equal(usage.descriptionChars, definitions.reduce((sum, tool) => sum + tool.description.length, 0));
  assert.equal(usage.schemaChars, definitions.reduce((sum, tool) => sum + JSON.stringify(tool.inputSchema).length, 0));
  assert.doesNotMatch(JSON.stringify(usage), /Inspect |inputSchema|display_title/);
  assert.equal(toolDefinitionUsage(f.registry, []).estimatedTokens, 0);
});

test('real model rounds follow plugin capability changes and persist actual tool sizes without extra model context', async t => {
  const root = mkdtempSync(join(tmpdir(), 'cardbush-tool-presentation-'));
  t.after(() => { assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep + 'cardbush-tool-presentation-')); rmSync(root, { recursive: true, force: true }); });
  let commands = [], dispatches = 0; const requests = [], registry = new ToolRegistry();
  registry.register({ definition: { name: 'fixture_next', description: 'Advance fixture', inputSchema: { type: 'object' } }, manifest, decodeInput: x => x,
    execute: () => { commands = ++dispatches === 1 ? [{ id: 'fixture:hello', name: 'hello', pluginId: 'fixture', root, description: 'Say hello', argumentHint: '', prompt: 'Hello', userInvocable: true, disableModelInvocation: false }] : []; return { done: true }; } });
  const host = new InMemoryRuntimeHost({ dataRoot: root, toolRegistry: registry, loadPluginExtensions: async () => ({ hooks: [], agents: [], commands }),
    provider: { async *stream(request) {
      requests.push(request);
      const event = (sequence, kind, extra) => ({ protocol: 'bush.model_event.v1', requestId: request.requestId, sequence, kind, createdAt: new Date().toISOString(), ...extra });
      if (requests.length <= 2) {
        yield event(0, 'tool_call_delta', { index: 0, toolCallId: `c-${requests.length}`, nameDelta: 'fixture_next', argumentsDelta: '{}' });
        yield event(1, 'response_completed', { finishReason: 'tool_calls' });
      } else {
        yield event(0, 'text_delta', { delta: 'Done' }); yield event(1, 'response_completed', { finishReason: 'stop' });
      }
    } } });
  const terminal = await host.runModelTurn({ protocol: 'bush.model_request.v1', requestId: 'r', sessionId: 's', turnId: 't', model: 'fixture',
    messages: [{ role: 'user', content: 'private fixture request' }], tools: registry.definitions(), permissionMode: 'all_free', metadata: { workspaceDir: root } });
  assert.equal(terminal.payload.status, 'completed', JSON.stringify(terminal));
  assert.equal(requests.length, 3);
  assert.deepEqual(requests.map(request => request.tools.some(tool => tool.name === 'run_plugin_command')), [false, false, false]);
  assert.ok(requests.every(request => JSON.stringify(request.tools) === JSON.stringify(requests[0].tools)), 'hot reload does not rewrite the prefix');
  assert.ok(requests.every(request => request.tools.some(tool => tool.name === 'run_skill')));
  assert.ok(requests.every(request => !request.tools.some(tool => tool.name === 'manage_plugin_agents')));
  assert.ok(requests.every(request => request.tools.some(tool => tool.name === 'update_task_plan')));
  assert.ok(registry.resolve('run_plugin_command') && !registry.resolve('manage_plugin_agents'));
  const observations = host.events('s', 't').filter(event => event.kind === 'cache_chain_observed');
  assert.equal(observations.length, 3);
  assert.ok(observations.every(event => !event.payload.frozenPrefixBreak));
  for (let index = 0; index < requests.length; index++) {
    assert.deepEqual(observations[index].payload.toolDefinitions, toolDefinitionUsage(registry, requests[index].tools));
    assert.doesNotMatch(JSON.stringify(observations[index].payload.toolDefinitions), /private fixture request|Advance fixture/);
    assert.ok(!requests[index].messages.some(message => message.content?.includes('runtime-tool-json-chars-v1')));
  }
});

test('public names match direct and recalled tools without widening the active scope or retaining retired tool aliases', async () => {
  const names = { terminal_exec: 'exec_command', terminal_write: 'write_stdin' };
  const f = fixture(['exec', 'wait', ...Object.keys(names)]);
  const tools = structuredClone(f.definitions());
  for (const [host, name] of Object.entries(names)) {
    assert.ok(tools.some(tool => tool.name === name), name);
    assert.ok(!tools.some(tool => tool.name === host), host);
    const { matches: [loaded], invocation } = await f.load(name);
    assert.equal(loaded.name, name);
    assert.equal(invocation.tool === 'call_tool' ? invocation.arguments.name : invocation.tool, name);
    assert.equal(f.request.metadata.builtinToolSchemas[host], loaded.revision);
    assert.deepEqual(f.definitions(), tools);
  }
  const bad = await f.run('call_tool', { name: 'wait', arguments: { task_ids: ['some-id'] } });
  assert.equal(bad.error.code, 'tool_requires_direct_call');
  assert.equal(bad.error.details.corrected_call.name, 'wait');
  for (const name of ['run_tools', 'await']) {
    assert.equal(f.registry.resolve(name), undefined);
    assert.equal((await f.run('get_tool_schema', { name })).error.code, 'tool_not_found');
  }
  for (const name of ['exec', 'wait']) {
    assert.equal((await f.load(name)).matches[0].name, name);
    assert.deepEqual(f.definitions(), tools);
  }
  const scoped = { ...f.request, tools: tools.filter(t => t.name === 'wait') };
  const toolNameScope = createToolNameScope(scoped, n => !!f.registry.resolve(n), f.registry);
  const turn = { request: scoped, toolNameScope };
  assert.equal(resolveToolReferenceName('exec_command', turn), 'exec_command');
  assert.equal(resolveToolReferenceName('wait', turn), 'wait');
  assert.equal(resolveToolReferenceName('_wait', turn), 'wait');
  assert.equal(resolveToolReferenceName('wait', { ...turn, request: { ...scoped, turnId: 'other' } }), 'wait');
  f.request.tools = f.request.tools.filter(t => t.name !== 'terminal_exec');
  assert.equal((await f.run('get_tool_schema', { name: 'terminal_exec' })).error.code, 'tool_not_exposed');
});

test('plugin names and parameters cannot take over the public alias table', () => {
  const f = fixture(['exec', 'wait']);
  const plugin = name => ({ definition: { name, description: 'Fixture', inputSchema: { type: 'object' } },
    modelName: 'exec', manifest, decodeInput: v => v, execute: c => c.input });
  f.registry.replaceOwned('plugin:fixture', [plugin('external')]);
  assert.equal(f.registry.modelToolName('external'), 'external');
  assert.throws(() => f.registry.replaceOwned('plugin:fixture', [plugin('wait')]), /another registration/);
  for (const name of ['run_tools', 'await']) {
    assert.throws(() => f.registry.replaceOwned('plugin:fixture', [plugin(name)]), /Retired execution/);
    assert.throws(() => f.registry.register({ ...plugin('replacement'), modelName: name }), /Retired execution/);
    assert.equal(f.registry.resolve(name), undefined);
  }
  assert.ok(f.registry.resolve('external'));
  assert.equal(f.registry.hostToolName('wait'), 'wait');
  assert.throws(() => f.registry.register(plugin('exec')), /already registered/);
});
