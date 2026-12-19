import { nativeToolSchemaIsCurrent, registerBuiltinToolDisclosure } from '../dist/builtinToolDisclosure.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { RuntimeToolLoop, ToolRegistry, ToolExecutionStore, InMemoryRuntimeEventLog, registerMcpDiscovery, synchronizeMcpDiscovery } from '../dist/index.js';
import { modelToolDefinitions } from '../dist/mcpToolDiscovery.js';
import { createToolNameScope, resolveToolReferenceName } from '../dist/toolReferenceNames.js';
import { withToolDisplayTitle, toolCallDisplay, toolCallPresentation, stripToolDisplayTitle } from '../dist/toolDisplay.js';
import { registerWorkspaceFileTools } from '../dist/workspaceFileTools.js';
import { registerWorkspaceTerminalTools } from '../dist/workspaceTerminalTools.js';
import { commandAction, fileAction, historicalAction, patchAction } from '../dist/workspaceToolAction.js';
import { projectFailure, stepReceipt } from '../dist/toolResultProjection.js';
import { isInternalSessionMessage, toolExecutionRecordSchema, toolExecutionSummarySchema } from '../../bush-protocol/dist/index.js';

const identity = { requestId: 'r', sessionId: 's', turnId: 't' };
const manifest = { effect_kind: 'observation', operation: 'fixture', risk: 'low', owner: 'fixture', dispatch_scope: 'turn', mutating: false };
const call = (id, name, input) => ({ protocol: 'bush.tool_call.v1', id, name, argumentsText: JSON.stringify(input) });
const definition = { name: 'read_fixture', description: 'Read fixture', inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false } };
const strictInput = input => { assert.deepEqual(Object.keys(input), ['path']); return input; };

test('native actions use decoded inputs; patch contents, shell arguments and search terms stay private', () => {
  const registry = new ToolRegistry(), options = { commandSandbox: {}, terminals: {} };
  registerWorkspaceFileTools(registry, {}, options);
  registerWorkspaceTerminalTools(registry, {}, options);
  const action = (name, args) => {
    const tool = registry.resolve(name);
    return tool.describeAction(tool.decodeInput(args));
  };
  const patch = '*** Begin Patch\r\n*** Add File: C:\\private\\a.ts\r\n+*** Delete File: forged.ts\r\n' +
    '*** Update File: folder/b.ts\r\n*** Move to: folder/c.ts\r\n*** End Patch';
  assert.deepEqual(action('apply_patch', { patch }), { kind: 'patch', files: [
    { kind: 'add', file: 'a.ts' }, { kind: 'update', file: 'b.ts', moveTo: 'c.ts' },
  ] });
  assert.deepEqual(action('read_file', { path: 'C:\\private\\data.md', start_line: 5, line_count: 3 }),
    { kind: 'file', file: 'data.md', startLine: 5, lineCount: 3 });
  assert.deepEqual(action('search_file_content', { path: 'dir/data', query: 'secret' }), { kind: 'file', file: 'data' });
  assert.deepEqual(action('terminal_exec', { command: 'Add-Type -AssemblyName Secret', yield_time_ms: 10 }),
    { kind: 'command', program: 'Add-Type' });
  for (const command of ['KEY=secret node', '& $cmd', 'https://private', '$(get-command)', 'x;bad', 'x'.repeat(1000)]) {
    assert.equal(commandAction({ command }), undefined);
  }
});

test('a missing reason uses post-hook dispatch facts without changing input, provider results or recovery budgets', async () => {
  const registry = new ToolRegistry(), eventLog = new InMemoryRuntimeEventLog(), executionStore = new ToolExecutionStore();
  registry.register({ definition: { ...definition, name: 'read_file' }, manifest, decodeInput: strictInput,
    describeAction: fileAction, execute: ({ input }) => ({ read: input.path }) });
  const loop = new RuntimeToolLoop({ registry, eventLog, executionStore, identity, hooks: {
    before: () => ({ messages: [], updatedInput: { path: '/private/actual.txt' } }), after: () => ({ messages: [] }),
  } });
  const raw = call('a', 'read_file', { path: 'original.txt' }), before = structuredClone(raw);
  const result = await loop.execute([raw], { round: 1, assistantMessageId: 'a' });
  assert.deepEqual(raw, before);
  assert.deepEqual(result.messages.map(m => JSON.parse(m.content)), [{ read: '/private/actual.txt' }]);
  assert.equal(result.recordedExecutions[0], undefined);
  const action = { kind: 'file', file: 'actual.txt' };
  for (const event of eventLog.replay('s', 't').filter(e => ['tool_running', 'tool_returned'].includes(e.kind))) {
    assert.deepEqual(event.payload.action, action);
    assert.equal(event.payload.display, undefined);
  }
  const record = executionStore.get('s', 't', 'a');
  assert.deepEqual(record.execution.action, action);
  assert.deepEqual(executionStore.listTurnSummaries('s', 't')[0].execution, record.execution);
  const failure = { kind: 'tool', code: 'partial', message: 'partial', details: { stage: 'commit' } };
  const facts = { dispatch: 'started', effects: 'recorded', result: 'unknown', recovery: 'inspect_existing' };
  const large = { ...facts, action: patchAction({ files: Array.from({ length: 64 }, () => ({ path: 'x'.repeat(120), kind: 'update' })) }) };
  assert.deepEqual(projectFailure(failure, large).details, { stage: 'commit', execution: facts });
  assert.deepEqual(stepReceipt('apply_patch', 'c', large, failure).execution, facts);
});

test('command eligibility requires actual exit and never comes from argument metadata or a plugin', async () => {
  for (const [result, eligible] of [[{ state: 'running' }, false], [{ state: 'exited', exitCode: 2 }, false],
    [{ state: 'exited', exitCode: 0 }, true], [{ status: 'success' }, false]]) {
    const registry = new ToolRegistry(), eventLog = new InMemoryRuntimeEventLog();
    registry.register({ definition: { ...definition, name: 'terminal_exec' }, manifest, decodeInput: a => a,
      describeAction: commandAction, execute: () => result });
    const loop = new RuntimeToolLoop({ registry, eventLog, identity });
    const out = await loop.execute([call('one', 'terminal_exec', { command: 'node private.js' })], { round: 1, assistantMessageId: 'a' });
    assert.equal(!!out.recordedExecutions[0], eligible);
    assert.equal(out.messages.length, 1);
  }
  const registry = new ToolRegistry(), eventLog = new InMemoryRuntimeEventLog();
  const business = { command: 'echo secret', title: 'product', display_title: 'custom', execution: { action: { kind: 'file', file: 'fake' } } };
  registry.register({ definition: { ...definition, name: 'terminal_exec' }, manifest, registrationOwner: 'extension:example',
    describeAction: commandAction, decodeInput: input => input, execute: ({ input }) => {
      assert.deepEqual(input, business); return { state: 'exited', exitCode: 0 };
    } });
  const loop = new RuntimeToolLoop({ registry, eventLog, identity });
  const out = await loop.execute([call('c', 'terminal_exec', business)], { round: 1, assistantMessageId: 'a' });
  assert.equal(out.recordedExecutions[0], undefined);
  assert.equal(eventLog.replay('s', 't').at(-1).kind, 'tool_returned');
  assert.ok(eventLog.replay('s', 't').every(event => !event.payload.action));
});

test('old journals only supply labels for known native dispatches, without rewriting the record', () => {
  const record = { toolCall: call('p', 'apply_patch', { patch: '*** Begin Patch\n*** Add File: x.js\n+secret\n*** End Patch' }),
    actionManifest: { owner: 'runtime_workspace', operation: 'filesystem.patch' }, execution: { dispatch: 'returned' } };
  const before = structuredClone(record);
  assert.deepEqual(historicalAction(record), { kind: 'patch', files: [{ kind: 'add', file: 'x.js' }] });
  assert.deepEqual(record, before);
  assert.equal(historicalAction({ ...record, execution: { dispatch: 'not_started' } }), undefined);
  assert.equal(historicalAction({ ...record, actionManifest: { ...record.actionManifest, owner: 'plugin' } }), undefined);
  assert.equal(historicalAction({ ...record, toolCall: call('p', 'apply_patch', { input: 'bad' }) }), undefined);
});

test('a frozen host title at the end of an extension schema survives an upgrade but native schema drift still fails', () => {
  const registry = new ToolRegistry().register({ registrationOwner: 'extension:fixture', definition, manifest,
    decodeInput: strictInput, execute: () => ({}) });
  const old = structuredClone(definition);
  old.inputSchema.properties._display_title = { type: 'string',
    description: 'Brief UI action purpose in the user’s current language. No status, reasoning, counters, secrets or success claims. Reuse for repeated checks; batches: outer call only, never third-party arguments.' };
  old.inputSchema.required.push('_display_title');
  const request = { ...identity, tools: registry.definitions(), metadata: { mcpModelToolSnapshot: {
    identity: JSON.stringify([identity.sessionId, identity.turnId]), tools: [old] } } };
  const prefix = JSON.stringify([old]);
  assert.equal(nativeToolSchemaIsCurrent(registry, request, definition.name), true);
  assert.equal(JSON.stringify(modelToolDefinitions(registry, request)), prefix);
  assert.equal(JSON.stringify(request.metadata.mcpModelToolSnapshot.tools), prefix);
  const title = old.inputSchema.properties._display_title;
  old.inputSchema.properties._display_title = { type: 'string', description: 'Native document label' };
  assert.equal(nativeToolSchemaIsCurrent(registry, request, definition.name), false);
  old.inputSchema.properties._display_title = title;
  old.inputSchema.properties.path.type = 'number';
  assert.equal(nativeToolSchemaIsCurrent(registry, request, definition.name), false);
  old.inputSchema.properties.path.type = 'string';
  old.inputSchema.required.shift();
  assert.equal(nativeToolSchemaIsCurrent(registry, request, definition.name), false);
});

test('native workspace decoding corrects only reserved top-level spellings and retains large patch bytes', () => {
  const registry = new ToolRegistry(), options = { commandSandbox: {}, terminals: {} };
  registerWorkspaceFileTools(registry, {}, options);
  registerWorkspaceTerminalTools(registry, {}, options);
  const patch = '*** Begin Patch\n*** Add File: fixture.txt\n+display_title: ' + 'x'.repeat(70719) + '\n*** End Patch';
  const cases = [
    ['apply_patch', { patch }, { title: 'Create fixture' }, 'Create fixture'],
    ['apply_patch', { patch }, { title: 'ignored', _display_title: 'second', display_title: 'first' }, 'first'],
    ['apply_patch', { patch }, { display_title: '   ', _display_title: 'second', title: 'last' }, 'second'],
    ['write_file', { path: 'fixture.json', content: '{"title":"kept","display_title":"also kept"}' }, { display_title: 'Save data' }, 'Save data'],
    ['terminal_exec', { command: 'echo title', yield_time_ms: 10 }, { display_title: 'Check output' }, 'Check output'],
    ['read_file', { path: 'fixture.txt' }, { _display_title: '\u0000' }, undefined],
  ];
  for (const [name, args, fields, expected] of cases) {
    const tool = registry.resolve(name), original = call('c', name, { ...args, ...fields });
    const raw = original.argumentsText;
    const result = toolCallPresentation(original, tool.definition, tool.displayTitleAliases);
    assert.equal(result.display?.title, expected);
    const input = stripToolDisplayTitle(JSON.parse((result.executionCall ?? original).argumentsText), tool.definition);
    assert.deepEqual(input, args);
    assert.deepEqual(tool.decodeInput(input), tool.decodeInput(args));
    assert.equal(original.argumentsText, raw);
  }
  const decoder = registry.resolve('apply_patch').decodeInput;
  assert.throws(() => decoder({ input: patch }), /"patch" field/);
  assert.throws(() => decoder({ patch, input: patch }), /Unexpected apply_patch argument/);
});

test('a misspelled purpose is visible throughout execution but never granted to hooks, authorization or tools', async () => {
  const registry = new ToolRegistry(), eventLog = new InMemoryRuntimeEventLog(), seen = [];
  registry.register({ definition, manifest, displayTitleAliases: ['_display_title'],
    decodeInput: strictInput,
    authorize: ({ input }) => { seen.push(input); return { kind: 'allow' }; },
    execute: ({ input, toolCall }) => { seen.push(input, JSON.parse(toolCall.argumentsText)); return { saved: true }; },
  });
  const loop = new RuntimeToolLoop({ registry, eventLog, identity, hooks: {
    before: ({ input }) => { seen.push(input); return { messages: [] }; },
    after: ({ input }) => { seen.push(input); return { messages: [] }; },
  } });
  const raw = call('one', definition.name, { path: 'file', _display_title: 'Read file' });
  const copy = structuredClone(raw);
  const result = await loop.execute([raw], { round: 1, assistantMessageId: 'a' });
  assert.deepEqual(raw, copy);
  assert.deepEqual(seen, Array(5).fill({ path: 'file' }));
  assert.deepEqual(JSON.parse(result.messages[0].content), { saved: true });
  for (const e of eventLog.replay('s', 't').filter(e => e.kind.startsWith('tool_'))) assert.equal(e.payload.display.title, 'Read file');
});

test('a title used as a tool name is corrected in its failed receipt without dispatch, extra messages or catalog edits', async () => {
  const registry = new ToolRegistry(), store = new ToolExecutionStore(), eventLog = new InMemoryRuntimeEventLog();
  const ran = [];
  registry.register({ definition, manifest, decodeInput: strictInput, execute: ({ input }) => { ran.push(input.path); return 'ok'; } });
  const request = { ...identity, tools: registry.definitions(), metadata: {} };
  const frozen = JSON.stringify(modelToolDefinitions(registry, request));
  const loop = new RuntimeToolLoop({ registry, executionStore: store, eventLog, identity });
  for (const round of [5, 7, 9, 11]) {
    const id = 'bad-' + round;
    const calls = [call(id, '_display_title', round === 11 ? { name: definition.name, path: 'hidden' } : {})];
    const raw = JSON.stringify(calls);
    const { messages } = await loop.execute(calls, { request, round, assistantMessageId: 'a' + round, contextMessages: [] });
    assert.deepEqual(messages.map(m => [m.role, m.toolCallId]), [['tool', id]]);
    const { runtimeError } = JSON.parse(messages[0].content);
    assert.equal(runtimeError.code, 'tool_not_exposed');
    assert.match(runtimeError.message, /display_title is an argument.*outer arguments.*Do not repeat/);
    assert.deepEqual(store.get('s', 't', id).execution, {
      dispatch: 'not_started', effects: 'none', result: 'known', recovery: 'correct_input',
    });
    assert.equal(JSON.stringify(calls), raw);
    assert.equal(JSON.stringify(modelToolDefinitions(registry, request)), frozen);
  }
  assert.deepEqual(ran, []);
  const { messages } = await loop.execute([call('good', definition.name, { _display_title: 'Read file', path: 'asked' }),
    call('unknown', 'display_title', {})], { request, round: 12, assistantMessageId: 'a12', contextMessages: [] });
  assert.deepEqual(ran, ['asked']);
  assert.equal(store.get('s', 't', 'good').display.title, 'Read file');
  assert.match(JSON.parse(messages[1].content).runtimeError.message, /display_title is an argument/);
});

test('title correction is scoped to missing references and leaves a real same-named extension callable', async () => {
  const registry = new ToolRegistry();
  registerBuiltinToolDisclosure(registry);
  const request = { ...identity, tools: registry.definitions(), metadata: {} };
  const lookup = registry.resolve('get_tool_schema');
  const turn = { request, contextMessages: [] };
  const invalid = { code: 'tool_not_found', message: /display_title is an argument/ };
  assert.throws(() => lookup.execute({ sessionId: 's', input: { name: '_display_title' }, turn }), invalid);
  assert.throws(() => registry.resolve('call_tool').forwardToolCall({
    sessionId: 's', input: { name: '_display_title', arguments: {} }, turn,
  }), invalid);
  const native = { name: '_display_title', inputSchema: { type: 'object', properties: { _display_title: { type: 'string' } } } };
  registry.register({ definition: native, manifest, decodeInput: value => value, execute: ({ input }) => input });
  const loop = new RuntimeToolLoop({ registry, eventLog: new InMemoryRuntimeEventLog(), identity });
  const args = { _display_title: 'native data' };
  const { messages } = await loop.execute([call('real', native.name, args)], {
    request: { ...request, tools: registry.definitions() }, round: 1, assistantMessageId: 'a', contextMessages: [],
  });
  assert.deepEqual(JSON.parse(messages[0].content), args);
});

test('parallel omissions get one internal reminder per tool per turn, including after recovery', async () => {
  const registry = new ToolRegistry();
  for (const name of ['a', 'b']) registry.register({ definition: { ...definition, name }, manifest,
    parallelSafe: true, displayTitleAliases: ['_display_title'], decodeInput: strictInput, execute: () => ({ ok: true }) });
  const request = { ...identity, tools: registry.definitions(), metadata: {} };
  modelToolDefinitions(registry, request);
  const makeLoop = resumedMessages => new RuntimeToolLoop({ registry, eventLog: new InMemoryRuntimeEventLog(), identity, resumedMessages });
  const run = (loop, round, calls) => loop.execute(calls, { request, round, assistantMessageId: 'a' + round, contextMessages: [] });
  const loop = makeLoop();
  const calls = [call('1', 'a', { path: 'file' }), call('2', 'a', { path: 'file', _display_title: ' ' }),
    call('3', 'b', { path: 'file', _display_title: 'Load file' })];
  const first = await run(loop, 1, calls);
  assert.deepEqual(first.messages.map(m => m.role), ['tool', 'tool', 'tool', 'developer', 'developer']);
  assert.deepEqual(first.messages.slice(0, 3).map(m => [m.toolCallId, JSON.parse(m.content)]), calls.map(c => [c.id, { ok: true }]));
  for (const message of first.messages.slice(3)) {
    assert.equal(message.name, 'tool_display_guidance');
    assert.equal(message.fallbackRole, 'user');
    assert.ok(isInternalSessionMessage({ message }));
    assert.match(message.content, /display_title.*must begin with "display_title".*Do not repeat/);
  }
  assert.equal((await run(loop, 2, [call('4', 'a', { path: 'file' })])).messages.length, 1);
  assert.equal((await run(makeLoop(first.messages), 3, [call('5', 'b', { path: 'file' })])).messages.length, 1);
  assert.equal((await run(makeLoop(), 1, [call('6', 'a', { path: 'file' })])).messages.length, 2);
  request.metadata.mcpModelToolSnapshot.tools = registry.definitions();
  assert.equal((await run(makeLoop(), 1, calls)).messages.length, 3, 'respect a frozen declaration without a title requirement');
});

test('aliases do not consume business fields on MCP, extension, open, composite or colliding native schemas', async () => {
  const business = { path: 'file', display_title: 'business label', title: 'book', nested: { _display_title: 'raw' } };
  for (const variant of [
    { mcpHook: { server: 'fixture', tool: 'read', call: async () => ({}) } },
    { registrationOwner: 'extension:fixture' },
    { schema: { additionalProperties: true } },
    { schema: { anyOf: [{ required: ['title'] }] } },
    { schema: { properties: { title: { type: 'string' }, display_title: { type: 'string' } } } },
    { displayTitleAliases: undefined, schema: { properties: { display_title: { type: 'string' } } } },
  ]) {
    const { schema, ...overrides } = variant;
    const registry = new ToolRegistry(), inputs = [];
    registry.register({ definition: { ...definition, name: 'apply_patch', inputSchema: { ...definition.inputSchema, ...schema } },
      manifest, displayTitleAliases: ['_display_title', 'title'], ...overrides,
      decodeInput: input => input, execute: ({ input }) => { inputs.push(input); return {}; } });
    const eventLog = new InMemoryRuntimeEventLog();
    const loop = new RuntimeToolLoop({ registry, identity, eventLog });
    const result = await loop.execute([call('c', 'apply_patch', business)], { round: 1, assistantMessageId: 'a' });
    assert.deepEqual(inputs, [business]);
    assert.equal(eventLog.replay('s', 't')[0].payload.display, undefined);
    assert.equal(result.messages.length, 1);
  }
});

test('a gateway preserves nested business arguments even when the direct target opts into corrections', async () => {
  const registry = new ToolRegistry(), eventLog = new InMemoryRuntimeEventLog(), received = [];
  const args = { path: 'notes', title: 'document', display_title: 'nested', data: { _display_title: 'raw' } };
  registry.register({ definition, manifest, displayTitleAliases: ['_display_title', 'title'],
    decodeInput: input => input, execute: ({ input }) => { received.push(input); return { ok: true }; } });
  registry.register({ definition: { ...definition, name: 'gateway', inputSchema: { type: 'object',
    properties: { arguments: { type: 'object' } }, additionalProperties: false } }, manifest,
    decodeInput: input => input, forwardToolCall: ({ input }) => ({ name: definition.name, input: input.arguments }),
    execute: () => assert.fail('execution must reach the forwarded handler') });
  const request = { ...identity, metadata: {}, tools: registry.definitions() };
  modelToolDefinitions(registry, request);
  const result = await new RuntimeToolLoop({ registry, eventLog, identity }).execute([
    call('outer', 'gateway', { arguments: args, _display_title: 'Open the note' }),
  ], { round: 1, assistantMessageId: 'first', request, contextMessages: [] });
  assert.deepEqual(received, [args]);
  assert.equal(result.messages.length, 1);
  assert.equal(eventLog.replay('s', 't').at(-1).payload.display.title, 'Open the note');
});

test('name repair respects exact registrations, session, turn, visibility and authorization', async () => {
  const registry = new ToolRegistry(), eventLog = new InMemoryRuntimeEventLog(), seen = [];
  for (const name of ['read_file', 'write_file', 'other', '_other', 'hidden', 'private', '_private', 'run_tools']) {
    registry.register({ definition: { ...definition, name }, manifest,
      decodeInput: input => input, authorize: () => name === 'write_file'
        ? { kind: 'deny', code: 'fixture_denied', message: 'Denied' } : { kind: 'allow' },
      execute: ({ input }) => { seen.push([name, input]); return { ok: true }; } });
  }
  const request = { ...identity, tools: registry.definitions().filter(t => !['hidden','_private'].includes(t.name)),
    messages: [], metadata: {} };
  const scope = createToolNameScope(request, name => !!registry.resolve(name));
  const turn = { request, toolNameScope: scope };
  assert.equal(resolveToolReferenceName('_run_tools', turn), 'run_tools');
  for (const name of ['__read_file', '_private', '_hidden', '_other', '_display_title', '_cb_mcp_abc']) {
    assert.equal(resolveToolReferenceName(name, turn), name);
  }
  for (const patch of [{ sessionId: 'elsewhere' }, { turnId: 'next' }]) {
    assert.equal(resolveToolReferenceName('_read_file', { ...turn, request: { ...request, ...patch } }), '_read_file');
  }
  const calls = ['_read_file', '__read_file', '_write_file', '_hidden', '_other', '_private'].map((name, i) =>
    call(String(i), name, { path: '_keep', display_title: 'Check' }));
  const raw = structuredClone(calls);
  const result = await new RuntimeToolLoop({ registry, eventLog, identity }).execute(calls, {
    ...turn, round: 1, assistantMessageId: 'a', contextMessages: [],
  });
  assert.deepEqual(calls, raw);
  assert.deepEqual(seen, [['read_file', { path: '_keep' }], ['_other', { path: '_keep' }]]);
  assert.deepEqual(result.messages.map(m => JSON.parse(m.content).runtimeError?.code),
    [undefined, 'tool_not_exposed', 'fixture_denied', 'tool_not_exposed', undefined, 'tool_not_exposed']);
});

test('direct extensions reserve only their bound host field and preserve native title collisions', async () => {
  for (const field of ['display_title', '_display_title']) {
    const registry = new ToolRegistry(), seen = [];
    const native = { ...definition, inputSchema: { ...definition.inputSchema,
      properties: { ...definition.inputSchema.properties, [field]: { type: 'number' } } } };
    assert.deepEqual(withToolDisplayTitle(native), native);
    registry.register({ definition: native, manifest, registrationOwner: 'extension:fixture',
      decodeInput: input => input, execute: ({ input }) => { seen.push(input); return {}; } });
    const request = { ...identity, tools: registry.definitions(), metadata: {} };
    modelToolDefinitions(registry, request);
    const input = { path: 'file', [field]: 99 };
    await new RuntimeToolLoop({ registry, eventLog: new InMemoryRuntimeEventLog(), identity }).execute(
      [call('ext', native.name, input)], { request, round: 1, assistantMessageId: 'a', contextMessages: [] });
    assert.deepEqual(seen, [input]);
  }
});

test('model requires one text title while native schemas stay immutable and frozen across rounds', () => {
  const registry = new ToolRegistry();
  registry.register({ definition, manifest, decodeInput: strictInput, execute: () => ({}) });
  const original = structuredClone(registry.definitions());
  const request = { ...identity, tools: registry.definitions(), metadata: {} };
  const first = modelToolDefinitions(registry, request);
  assert.equal(first[0].inputSchema.properties.display_title.type, 'string');
  assert.equal(first[0].inputSchema.properties.display_title.properties, undefined);
  assert.deepEqual(first[0].inputSchema.required, ['display_title', 'path']);
  assert.deepEqual(Object.keys(first[0].inputSchema.properties), ['display_title', 'path']);
  assert.deepEqual(registry.definitions(), original, 'native schemas must stay untouched');
  assert.deepEqual(request.tools, original);
  assert.deepEqual(first.map(withToolDisplayTitle), first);
  request.tools = first;
  request.messages = [{ role: 'user', content: 'next' }];
  assert.deepEqual(modelToolDefinitions(registry, request), first, 'no per-round schema changes to the cache prefix');
  const frozen = structuredClone(first);
  delete frozen[0].inputSchema.properties.display_title;
  frozen[0].inputSchema.required[0] = '_display_title';
  frozen[0].inputSchema.properties._display_title = { type: 'object', properties: { zh: { type: 'string' }, en: { type: 'string' } }, required: ['zh', 'en'] };
  request.tools = frozen;
  request.metadata.mcpModelToolSnapshot.tools = structuredClone(frozen);
  assert.deepEqual(modelToolDefinitions(registry, request), frozen, 'already bound catalogs retain their old contract');
});

for (const title of ['核对产品资料', { zh: '核对产品资料', en: 'Check product information' },
  JSON.stringify({ zh: '核对产品资料', en: 'Check product information' }),
  '{"zh":"truncated', '["not a title"]',
  { zh: '  核对\n产品资料\u202e  ', en: 'Check '.repeat(100) }, { zh: null, en: 'Check files' },
  undefined, '', null, { reason: 'not a title' }, '  核对\n产品资料\u202e  ', '界'.repeat(500)]) {
  test(`title is presentation only, including invalid/long values: ${String(title).slice(0, 25)}`, async () => {
    const registry = new ToolRegistry(), store = new ToolExecutionStore(), eventLog = new InMemoryRuntimeEventLog();
    let executions = 0, before = 0, after = 0, authorizations = 0;
    registry.register({ definition, manifest, decodeInput: strictInput,
      authorize: context => { authorizations++; strictInput(context.input); strictInput(JSON.parse(context.toolCall.argumentsText)); return { kind: 'allow' }; },
      execute: context => { executions++; strictInput(context.input); strictInput(JSON.parse(context.toolCall.argumentsText)); return { taskId: 'job-1', state: 'queued' }; },
    });
    const toolCall = call('one', definition.name, { path: '/fixture', ...(title === undefined ? {} : { display_title: title }) });
    const raw = JSON.stringify(toolCall);
    const loop = new RuntimeToolLoop({ registry, executionStore: store, eventLog, identity, hooks: {
      before: async context => { before++; strictInput(context.input); return { messages: [] }; },
      after: async context => { after++; strictInput(context.input); return { messages: [] }; },
    } });
    const result = await loop.execute([toolCall], { round: 1, assistantMessageId: 'a' });
    assert.equal(JSON.stringify(toolCall), raw, 'assistant tool-call history must remain byte-for-byte unchanged');
    assert.deepEqual([executions, authorizations, before, after], [1, 1, 1, 1]);
    assert.deepEqual(JSON.parse(result.messages[0].content), { taskId: 'job-1', state: 'queued' }, 'do not change native model receipts or invent completion');
    const expected = toolCallDisplay(toolCall, definition);
    for (const event of eventLog.replay('s', 't').filter(e => e.kind.startsWith('tool_'))) assert.deepEqual(event.payload.display, expected);
    const record = store.get('s', 't', 'one');
    assert.deepEqual(toolExecutionRecordSchema.parse(record).display, expected);
    assert.deepEqual(toolExecutionSummarySchema.parse(store.listTurnSummaries('s', 't')[0]).display, expected);
    const reloaded = new ToolExecutionStore({ persistence: { load: () => [JSON.parse(JSON.stringify(record))], append() {} } });
    assert.deepEqual(reloaded.listTurnSummaries('s', 't')[0].display, expected, 'restarts and compact cloud history retain the same title');
    assert.ok(!expected || Array.from(expected.title).length <= 80);
    if (title && typeof title === 'object' && typeof title.en === 'string') {
      assert.equal(expected.titles.en, title.en.replace(/\s+/g, ' ').trim().slice(0, 80));
      assert.ok(Object.values(expected.titles).every(value => Array.from(value).length <= 80));
    }
  });
}

test('MCP gateway title stays on its single receipt and never reaches strict native arguments', async () => {
  const registry = new ToolRegistry(), store = new ToolExecutionStore(), eventLog = new InMemoryRuntimeEventLog();
  const name = 'mcp__fixture__read'; let calls = 0;
  registerMcpDiscovery(registry); registerBuiltinToolDisclosure(registry);
  registry.register({ definition: { ...definition, name }, manifest, decodeInput: strictInput,
    mcpHook: { server: 'fixture', tool: 'read', call: async () => ({}) },
    execute: context => { strictInput(context.input); calls++; return { found: true }; },
  });
  const request = { ...identity, tools: registry.definitions(), metadata: { mcpToolDiscovery: true } }, messages = [];
  const receipt = await registry.resolve('get_tool_schema').execute({ sessionId: identity.sessionId, input: { name }, turn: { request, contextMessages: messages } });
  assert.deepEqual(receipt.matches[0].inputSchema, definition.inputSchema, 'discovery receipts and their revisions keep the native schema');
  messages.push({ role: 'assistant', content: '', toolCalls: [call('load', 'get_tool_schema', { name })] }, { role: 'tool', toolCallId: 'load', content: JSON.stringify(receipt) });
  synchronizeMcpDiscovery(registry, request, messages);
  const loop = new RuntimeToolLoop({ registry, executionStore: store, eventLog, identity });
  const toolCall = call('outer', 'call_tool', { name, arguments: { path: '/fixture' }, display_title: '检索部门资料' });
  await loop.execute([toolCall], { round: 1, assistantMessageId: 'a', request, contextMessages: messages });
  const events = eventLog.replay('s', 't').filter(e => e.kind.startsWith('tool_'));
  assert.deepEqual([...new Set(events.map(e => e.payload.toolCallId))], ['outer']);
  for (const event of events) assert.equal(event.payload.display.title, '检索部门资料');
  assert.equal(store.listTurnSummaries('s', 't')[0].display.title, '检索部门资料');
  assert.equal(calls, 1);
});

for (const name of ['summary_for_user', 'checkpoint_context']) test(`${name} ignores stray presentation metadata without accepting unknown business fields`, async () => {
  const summary = { ...definition, name };
  assert.deepEqual(withToolDisplayTitle(summary), summary, 'summary remains an invisible maintenance call');
  const registry = new ToolRegistry(); let executions = 0;
  registry.register({ definition: summary, manifest, decodeInput: strictInput, execute: () => { executions++; return { saved: true }; } });
  const loop = new RuntimeToolLoop({ registry, executionStore: new ToolExecutionStore(), eventLog: new InMemoryRuntimeEventLog(), identity });
  const title = { zh: '记录后续需求', en: 'Record next steps' };
  const valid = await loop.execute([call('valid', summary.name, { path: '/fixture', display_title: title })], { round: 1, assistantMessageId: 'a' });
  assert.equal(JSON.parse(valid.messages[0].content).saved, true);
  await loop.execute([call('invalid', summary.name, { path: '/fixture', unknown: true, _display_title: title })], { round: 2, assistantMessageId: 'b' });
  assert.equal(executions, 1);
});

test('business fields and composite native schemas cannot be overwritten by host metadata', async () => {
  const checkpoint = { ...definition, name: 'checkpoint_context' };
  assert.deepEqual(withToolDisplayTitle(checkpoint), checkpoint, 'strict context maintenance must keep its own exchange schema');
  for (const schema of [
    { type: 'object', properties: { _display_title: { type: 'number' } }, required: ['_display_title'] },
    { type: 'object', allOf: [{ properties: { path: { type: 'string' } }, additionalProperties: false }] },
    { $ref: '#/$defs/input', $defs: { input: { type: 'object' } } },
  ]) {
    const native = { ...definition, inputSchema: schema };
    assert.deepEqual(withToolDisplayTitle(native), native);
    assert.equal(toolCallDisplay(call('one', native.name, { _display_title: 12 }), native), undefined);
  }
  const registry = new ToolRegistry(), eventLog = new InMemoryRuntimeEventLog(); let seen;
  registry.register({ definition: { ...definition, inputSchema: { type: 'object', properties: { _display_title: { type: 'number' } } } }, manifest,
    decodeInput: x => x, execute: ({ input }) => { seen = input; return {}; } });
  await new RuntimeToolLoop({ registry, eventLog, identity }).execute([call('business', definition.name, { _display_title: 12 })], { round: 1, assistantMessageId: 'a' });
  assert.deepEqual(seen, { _display_title: 12 });
});

for (const kind of ['failed', 'cancelled']) test(`${kind} receipts retain the action title`, async () => {
  const registry = new ToolRegistry(), store = new ToolExecutionStore(), eventLog = new InMemoryRuntimeEventLog();
  registry.register({ definition, manifest, decodeInput: strictInput, execute: () => { throw kind === 'cancelled' ? new DOMException('stopped', 'AbortError') : Error('fixture failure'); } });
  await new RuntimeToolLoop({ registry, executionStore: store, eventLog, identity }).execute([call('one', definition.name, { path: '/fixture', _display_title: '核对产品资料' })], { round: 1, assistantMessageId: 'a' });
  assert.equal(store.get('s', 't', 'one').outcome, kind);
  assert.equal(eventLog.replay('s', 't').at(-1).payload.display.title, '核对产品资料');
});
