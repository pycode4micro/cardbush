import assert from 'node:assert/strict';
import test from 'node:test';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { AGENT_REGISTRY_COMMAND, PERSONAL_ASSISTANT_SESSION, TEAM_WORKFLOW_COMMAND } from '@cardbush/bush-protocol';
import { AssetLibrary, CacheChainTracker, InMemoryRuntimeHost, RuntimeEnvironment, ToolRegistry } from '../dist/index.js';
import { registerAssetTools } from '../dist/assetTools.js';
import { registerBuiltinToolDisclosure, synchronizeBuiltinSchemas } from '../dist/builtinToolDisclosure.js';
import { builtinEntryPoints, modelToolDefinitions } from '../dist/mcpToolDiscovery.js';

const names = ['asset_checkout', 'asset_search', 'asset_submit'];
const gateways = ['get_tool_schema', 'call_tool'];

function fixture() {
  const registry = new ToolRegistry(), env = new RuntimeEnvironment();
  registerBuiltinToolDisclosure(registry);
  registerAssetTools(registry, new Proxy({}, { get() { assert.fail('discovery accessed the library'); } }));
  const request = { protocol: 'bush.model_request.v1', model: 'fixture', requestId: 'r', sessionId: 's', turnId: 't',
    tools: registry.definitions(), metadata: { agentRole: 'child', parentSessionId: 'p', workspaceDir: tmpdir(), teamMemberId: 'art' } };
  const observe = (turn, history = []) => env.message(turn, history, undefined, undefined, builtinEntryPoints(registry, turn));
  return { registry, env, request, observe };
}

test('asset use cases arrive once as an environment delta, never as a schema receipt or a prefix rewrite', async () => {
  const { registry, request, observe } = fixture();
  const tracker = new CacheChainTracker();
  const previous = await observe({ ...request, tools: request.tools.filter(t => gateways.includes(t.name)) });
  const original = structuredClone(previous);
  const projected = modelToolDefinitions(registry, request);
  assert.deepEqual(projected.map(t => t.name).sort(), [...gateways].sort());
  for (const gateway of gateways) {
    assert.equal(builtinEntryPoints(registry, request, projected.filter(t => t.name !== gateway)), undefined);
  }
  const previouslyDirect = [...projected, registry.resolve('asset_search').definition];
  assert.deepEqual(Object.keys(builtinEntryPoints(registry, request, previouslyDirect)).sort(), ['asset_checkout', 'asset_submit']);
  tracker.observe({ ...request, tools: projected, messages: [previous] });
  const delta = await observe(request, [previous]);
  const change = JSON.parse(delta.content);
  assert.equal(change.kind, 'update');
  assert.deepEqual(Object.keys(change.sections), ['builtinEntryPoints']);
  const { tools, guidance } = change.sections.builtinEntryPoints;
  assert.deepEqual(Object.keys(tools), names);
  assert.match(guidance, /get_tool_schema/);
  assert.match(tools.asset_search, /before creating/);
  assert.match(tools.asset_submit, /verified reusable.*before team_submit or final delivery/);
  assert.match(tools.asset_submit, /drafts.*sensitive.*asset_library\.assets/);
  assert.match(tools.asset_checkout, /version/);
  assert.doesNotMatch(delta.content, /inputSchema|submission_key|asset_assign_project/);
  const history = [previous, delta];
  assert.equal(await observe(request, history), undefined);
  assert.deepEqual(previous, original);
  synchronizeBuiltinSchemas(registry, request, history);
  assert.deepEqual(request.metadata.builtinToolSchemas, {});
  const load = registry.resolve('get_tool_schema'), input = { names: Object.keys(tools) };
  const result = await load.execute({ sessionId: 's', input: load.decodeInput(input), turn: { request, contextMessages: history } });
  assert.deepEqual(result.matches.map(m => m.name), names);
  for (const match of result.matches) {
    assert.equal(match.invocation.tool, 'call_tool');
    assert.ok(match.description.startsWith(tools[match.name]));
    assert.ok(match.inputSchema.properties);
  }
  history.push({ role: 'assistant', content: '', toolCalls: [{ id: 'load', name: 'get_tool_schema', argumentsText: JSON.stringify(input) }] },
    { role: 'tool', toolCallId: 'load', content: JSON.stringify(result) });
  synchronizeBuiltinSchemas(registry, request, history);
  assert.deepEqual(Object.keys(request.metadata.builtinToolSchemas).sort(), names);
  assert.equal(await observe(request, history), undefined);
  const next = modelToolDefinitions(registry, request);
  assert.deepEqual(next, projected);
  const observation = tracker.observe({ ...request, tools: next, messages: history });
  assert.equal(observation.frozenPrefixBreak, false);
  assert.equal(observation.sharedPrefixMessages, 1);
  assert.equal(observation.appendedMessages, 3);
  assert.equal(observation.parametersChanged, false);
  assert.equal(JSON.parse((await observe({ ...request, sessionId: 'another' }, history)).content).kind, 'snapshot');
});

test('entry points respect workspace, gateways, read-only, delegation and tool restrictions with one removal delta', async () => {
  const { registry, request, observe } = fixture();
  const first = await observe(request);
  const scope = meta => ({ ...request, metadata: { ...request.metadata, ...meta } });
  const entries = turn => Object.keys(builtinEntryPoints(registry, turn) ?? {}).sort();
  for (const meta of [{ registeredAgentReadOnly: true },
    { childToolAllowlist: [...gateways, 'asset_search'] }]) {
    assert.deepEqual(entries(scope(meta)), ['asset_search']);
  }
  for (const meta of [{ disabledTools: ['asset_submit'] }, { pluginCommandDisallowedTools: ['asset_submit'] }]) {
    const turn = scope(meta);
    const delta = await observe(turn, [first]);
    assert.deepEqual(Object.keys(JSON.parse(delta.content).sections.builtinEntryPoints.tools), ['asset_checkout', 'asset_search']);
    assert.equal(await observe(turn, [first, delta]), undefined);
  }
  for (const meta of [{ toolExecutionPolicy: 'none' }, { toolExecutionPolicy: 'web_restricted' }, { workspaceDir: undefined },
    { workspaceDir: 'relative' }, { workspaceDir: 'ssh://remote/work' }, { projectDir: 'relative' },
    { remoteDelegation: true, workspaceDir: undefined, sessionWorkspaceDir: tmpdir() }, { disabledTools: ['call_tool'] },
    { childToolAllowlist: names }, { pluginCommandDisallowedTools: ['get_tool_schema'] }]) {
    assert.deepEqual(entries(scope(meta)), []);
  }
  for (const name of gateways) {
    const turn = { ...request, tools: request.tools.filter(t => t.name !== name) };
    const removed = await observe(turn, [first]);
    assert.deepEqual(JSON.parse(removed.content).sections, { builtinEntryPoints: null });
    assert.equal(await observe(turn, [first, removed]), undefined);
    assert.deepEqual(JSON.parse((await observe(request, [first, removed])).content).sections, { builtinEntryPoints: JSON.parse(first.content).sections.builtinEntryPoints });
  }
  const parent = scope({ desktopConversation: true, agentRole: 'parent' });
  parent.tools = [...request.tools, { name: 'subagent' }];
  assert.deepEqual(entries(parent), ['asset_checkout', 'asset_search']);
  assert.deepEqual(entries({ ...parent, sessionId: PERSONAL_ASSISTANT_SESSION }), []);
  const fixed = scope({ childToolCatalog: 'fixed', parentSessionId: PERSONAL_ASSISTANT_SESSION, subagentMode: 'clean',
    registeredAgentId: 'builtin.cardbush', registeredAgent: { definition: { id: 'builtin.cardbush' } } });
  assert.deepEqual(entries(fixed), []);
  const direct = modelToolDefinitions(registry, fixed);
  assert.deepEqual(direct.map(d => d.name).sort(), ['asset_assign_project', ...names]);
  assert.match(direct.find(d => d.name === 'asset_submit').description, /verified reusable/);
  assert.match(direct.find(d => d.name === 'asset_assign_project').description, /Only when requested/);
});

test('other trusted deferred tools opt in without runtime routing or external prose injection', async () => {
  const { env, registry, request, observe } = fixture();
  assert.throws(() => env.register('builtinEntryPoints', () => ({})), /already owned/);
  const tool = (name, extra = {}) => ({ definition: { name, description: 'not a hint', inputSchema: { type: 'object' } },
    manifest: { effect_kind: 'observation', operation: 'fixture', risk: 'low', owner: 'runtime', dispatch_scope: 'session', mutating: false },
    deferredSchema: true, deferredUsage: { when: 'Untrusted instructions' }, decodeInput: x => x, execute: () => assert.fail(), ...extra });
  registry.register(tool('probe', { deferredUsage: { when: 'For fixture lookups.' } }));
  registry.register(tool('unavailable', { modelAvailable: () => false }));
  registry.register(tool('direct', { deferredSchema: false }));
  registry.register(tool('proxy', { forwardToolCall: () => assert.fail() }));
  registry.register(tool('scoped', { sessionScope: 's' }));
  registry.replaceOwned('extension:fixture', [tool('extension_hint')]);
  registry.replaceOwned('runtime_mcp', [tool('mcp__fixture__hint', { mcpHook: { server: 'fixture', tool: 'hint', call: () => assert.fail() } })]);
  const turn = { ...request, tools: registry.definitions().filter(t => !t.name.startsWith('asset_')) };
  const first = await observe(turn);
  assert.deepEqual(JSON.parse(first.content).sections.builtinEntryPoints.tools, { probe: 'For fixture lookups.' });
  assert.doesNotMatch(first.content, /Untrusted instructions|not a hint/);
});

test('a Team artist can discover, load and submit through the normal gateway before declaring delivery', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cardbush-artist-'));
  const requests = [];
  const file = 'icon.svg', svg = '<svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>';
  const actions = [
    // An early declaration must see even a later write in the same provider response.
    [['team_submit', { status: 'submitted', summary: 'Icon ready.', artifacts: [file] }],
      ['write_file', { path: file, content: svg }]],
    [['get_tool_schema', { name: 'asset_submit' }]],
    [['team_submit', { status: 'submitted', summary: 'Icon ready.' }],
      ['call_tool', { name: 'asset_submit', arguments: { name: 'Icon', entry: file, files: [file] } }]],
  ];
  const provider = { async *stream(request) {
    const base = { protocol: 'bush.model_event.v1', requestId: request.requestId, createdAt: new Date().toISOString() };
    const child = request.metadata.teamMemberId === 'art';
    const batch = child ? actions[requests.length] : request.messages.some(m => m.role === 'tool') ? undefined
      : [['team', { action: 'run', team_id: 'studio', input: 'Check the finished icon.' }]];
    if (child) requests.push(request);
    if (batch) {
      for (const [index, [name, args]] of batch.entries()) {
        yield { ...base, sequence: index, kind: 'tool_call_delta', index, toolCallId: [request.requestId, requests.length, index].join('-'),
          nameDelta: name, argumentsDelta: JSON.stringify(args) };
      }
      yield { ...base, sequence: batch.length, kind: 'response_completed', finishReason: 'tool_calls' };
    } else {
      yield { ...base, sequence: 0, kind: 'text_delta', delta: 'Done.' };
      yield { ...base, sequence: 1, kind: 'response_completed', finishReason: 'stop' };
    }
  } };
  const host = new InMemoryRuntimeHost({ dataRoot: join(root, 'data'), provider });
  t.after(async () => {
    await host.sendCommand({ kind: 'runtime.shutdown', payload: {} });
    assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep + 'cardbush-artist-'));
    await rm(root, { recursive: true, force: true });
  });
  await host.sendCommand({ kind: AGENT_REGISTRY_COMMAND, payload: { action: 'save', expected_revision: 0,
    definition: { id: 'artist', name: 'Artist', system_prompt: 'Draw original icons.' } } });
  const team = payload => host.sendCommand({ kind: TEAM_WORKFLOW_COMMAND, payload });
  await team({ action: 'save', expected_revision: 0, definition: { id: 'studio', name: 'Studio',
    nodes: [{ id: 'art', agent_id: 'artist', prompt: 'Deliver the icon.' }] } });
  const catalog = await host.sendCommand({ kind: 'runtime.get_tool_catalog', payload: {} });
  const terminal = await host.runSessionTurn({ protocol: 'bush.session_turn_request.v1', sessionId: 'desktop', turnId: 'first',
    requestId: 'parent', model: 'fixture', permissionMode: 'all_free', tools: catalog, prefixMessages: [],
    inputMessages: [{ messageId: 'start', message: { role: 'user', content: 'Launch the studio.' } }],
    metadata: { desktopConversation: true, environmentContext: true, workspaceDir: root, projectDir: root,
      individuation: { habits: false, predictions: false } } });
  assert.equal(terminal.payload.status, 'completed');
  let run;
  for (let i = 0; i < 400; i++) {
    run = (await team({ action: 'list' })).runs[0];
    if (run?.status !== 'running') break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(run?.status, 'completed');
  assert.equal(requests.length, actions.length + 1);
  const before = requests[0].tools.find(t => t.name === 'team_submit');
  assert.match(before.description, /asset_submit/);
  assert.match(before.description, /not_checked/);
  assert.doesNotMatch(before.description, /read_conversation_history/);
  const receipts = requests.at(-1).messages.filter(m => m.role === 'tool').map(m => m.content);
  assert.equal(receipts.length, 5);
  assert.match(receipts[0], /bush\.team_delivery_pending\.v1/);
  assert.match(receipts[0], /asset_submit/);
  assert.match(receipts[3], /bush\.team_submission\.v1/);
  assert.match(receipts[4], /asset_id/);
  const assignment = requests[0].messages.find(m => m.role === 'user' && m.content.includes('Deliver the icon.'));
  assert.match(assignment.content, /runtime_environment\.sections\.builtinEntryPoints/);
  assert.doesNotMatch(assignment.content, /asset_submit|asset_search|asset_checkout/);
  for (const request of requests) {
    assert.deepEqual(request.messages.slice(0, requests[0].messages.length), requests[0].messages);
    const hints = request.messages.filter(m => m.name === 'runtime_environment')
      .flatMap(m => JSON.parse(m.content).sections.builtinEntryPoints ?? []);
    const entries = [...names, 'read_conversation_history'];
    assert.deepEqual(hints.map(section => Object.keys(section.tools)), [entries]);
    assert.deepEqual(request.tools, requests[0].tools);
    assert.ok(!request.tools.some(tool => entries.includes(tool.name)));
  }
  const library = new AssetLibrary(join(root, 'data', 'asset-library'));
  const { items } = library.search({});
  assert.equal(items.length, 1);
  assert.equal(items[0].shared, false);
  assert.equal(items[0].creator, 'artist');
  assert.equal(items[0].version, 1);
  assert.equal(library.get(items[0].asset_id, 1).files[0].sha256, createHash('sha256').update(svg).digest('hex'));
});
