import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { InMemoryRuntimeHost, SessionStore, SubagentTaskStore, ToolRegistry, ToolExecutionStore, AutomationScheduler,
  CoordinationStore, FileCoordinationPersistence, registerSkillTools } from '../dist/index.js';
import { PERSONAL_ASSISTANT_SESSION as id, ASSISTANT_MANAGEMENT_TOOLS, assistantProfileSchema } from '@cardbush/bush-protocol';
import { BridgePluginTools } from '../dist/botMessaging.js';
import { ConversationJournal } from '../dist/conversationJournal.js';

const until = async check => { for (let i = 0; i < 500; i++) { if (await check()) return; await new Promise(r => setTimeout(r, 10)); } assert.fail('condition timed out'); };
const manifest = { effect_kind: 'observation', operation: 'test', risk: 'low', owner: 'fixture', dispatch_scope: 'session', mutating: false };
async function fixture(t, now) {
  const root = await mkdtemp(join(tmpdir(), 'assistant-management-')), registry = new ToolRegistry(), sessions = new SessionStore(), executions = new ToolExecutionStore();
  sessions.ensureSession(id);
  await mkdir(join(root, 'skills', 'sheets'), { recursive: true });
  await writeFile(join(root, 'skills', 'sheets', 'SKILL.md'), '---\nname: sheets\ndescription: Build spreadsheet reports\n---\n# Instructions');
  registerSkillTools(registry, [join(root, 'skills')]);
  let executed = 0, batch = [], followups = [], sequence = 0;
  for (const visible of [true, false]) registry.register({ definition: { name: `mcp__fixture__${visible ? 'report' : 'hidden'}`, description: 'Read report data', inputSchema: { type: 'object', properties: {} } },
    manifest, decodeInput: x => x, execute: () => { executed++; return {}; }, mcpHook: { server: 'fixture', tool: visible ? 'report' : 'hidden', modelVisible: visible, call: async () => ({}) } });
  const runs = [], requests = [], results = new Map(), hooks = [], faults = {}, persistence = new FileCoordinationPersistence({ root: join(root, 'coordination') });
  const coordination = new CoordinationStore({ persistence });
  const scheduler = new AutomationScheduler({ path: join(root, 'automations.json'), now, canRun: () => true, sessionExists: key => key === id,
    run: async (job, run, ctx) => { runs.push({ job, run, ctx }); return { status: 'completed', reason: 'done', summary: 'Saved report' }; } });
  const host = new InMemoryRuntimeHost({ dataRoot: root, sessionStore: sessions, toolRegistry: registry, toolExecutionStore: executions, coordinationStore: coordination, automation: scheduler,
    loadPluginExtensions: async () => ({ commands: [{ id: 'fixture:report', name: 'report', description: 'Prepare a report', path: join(root, 'command.md'), pluginId: 'fixture', userInvocable: true }], skills: [], agents: [], hooks }),
    provider: { async *stream(request) {
      requests.push(request);
      for (const message of request.messages) if (message.role === 'tool') results.set(message.toolCallId, JSON.parse(message.content));
      const calls = batch; batch = followups.shift() ?? [];
      const base = { protocol: 'bush.model_event.v1', requestId: request.requestId, createdAt: new Date().toISOString() }; let sequence = 0;
      yield { ...base, sequence: sequence++, kind: 'response_started' };
      if (!calls.length && faults.reply) { faults.reply = false; yield { ...base, sequence: sequence++, kind: 'response_failed', code: 'fixture_failure', message: 'Fixture reply interrupted', retryable: false }; return; }
      for (const [index, call] of calls.entries()) yield { ...base, sequence: sequence++, kind: 'tool_call_delta', index, toolCallId: call.id, nameDelta: call.name, argumentsDelta: JSON.stringify(call.args) };
      if (!calls.length) yield { ...base, sequence: sequence++, kind: 'text_delta', delta: 'Done.' };
      yield { ...base, sequence, kind: 'response_completed', finishReason: calls.length ? 'tool_calls' : 'stop' };
    } } });
  const parent = () => ({ protocol: 'bush.session_turn_request.v1', requestId: `r-${sequence}`, sessionId: id, turnId: `t-${sequence}`, model: 'fixture-model',
    prefixMessages: [], inputMessages: [{ messageId: `input-${sequence}`, message: { role: 'user', content: 'Manage the requested work.' } }],
    tools: registry.definitions(), metadata: { workspaceDir: root, planEnabled: true, mcpToolDiscovery: true }, permissionMode: 'ask_for_approval', requestCapabilities: { interactiveRequests: true, vision: false } });
  const command = payload => host.sendCommand({ kind: 'runtime.assistant_conversation', payload: { sessionId: id, ...payload } });
  const read = () => command({ action: 'read' });
  const events = payload => host.sendCommand({ kind: 'runtime.friends', payload });
  const configureEvents = () => events({ action: 'configure', parent: parent(), assistant: assistantProfileSchema.parse({}),
    profile: { name: 'Assistant', recognition: {}, language: 'en', timeZone: 'Asia/Shanghai', confirmedAt: new Date(0).toISOString() } });
  const begin = async (name, args, patch = {}, nextCalls = []) => {
    sequence++; const callId = `call-${sequence}`; batch = [{ id: callId, name, args }];
    followups = nextCalls.map(({ name, args }, index) => [{ id: `${callId}-followup-${index}`, name, args }]);
    const { replyTo, ...parentPatch } = patch;
    await command({ action: 'turn', entry: { id: `input-${sequence}`, content: 'Manage the requested work.', role: 'user', source: 'text',
      visibility: 'conversation', createdAt: new Date().toISOString(), replyTo },
      parent: { ...parent(), ...parentPatch }, profile: assistantProfileSchema.parse({}) }); return callId;
  };
  const complete = async callId => { await until(async () => !(await read()).busy); assert.equal((await read()).error, ''); return results.get(callId); };
  const report = async (originId, name, args) => {
    const callId = 'report-' + (++sequence);
    await command({ action: 'append', entry: { id: callId, role: 'user', source: 'task', visibility: 'internal',
      content: JSON.stringify({ type: 'background_task_result', taskId: 'task-a', status: 'completed' }),
      responseTo: [originId], createdAt: new Date().toISOString() } });
    batch = [{ id: callId, name, args }];
    await command({ action: 'retry', parent: parent(), profile: assistantProfileSchema.parse({}) });
    return complete(callId);
  };
  t.after(async () => { await host.sendCommand({ kind: 'runtime.shutdown', payload: {} }); await scheduler.close(); persistence.close?.();
    assert.ok(root.startsWith(join(tmpdir(), 'assistant-management-'))); await rm(root, { recursive: true, force: true }); });
  return { root, host, registry, scheduler, runs, requests, results, hooks, faults, executions, coordination, persistence, read, command, begin, complete, parent, report, configureEvents,
    readEvents: () => events({ action: 'read' }),
    environment: () => host.readEnvironment(id),
    executed: () => executed, invoke: async (name, args, patch) => complete(await begin(name, args, patch)),
    answer: (permission, decision) => host.sendCommand({ kind: 'runtime.answer_permission', payload: { protocol: 'bush.runtime_permission_answer.v1', permissionId: permission.permissionId,
      answerId: randomUUID(), decision, ...(['allow_once', 'allow_session'].includes(decision) ? { grantedCapabilityIds: permission.request.requestedCapabilityIds } : {}) } }) };
}
const schedule = { action: 'create', name: 'Report', prompt: 'Read the fixture project and save report.html; return its path.', time_zone: 'Asia/Shanghai', trigger: { kind: 'once', at: '2099-10-30T10:00:00+08:00' } };
const reminder = { action: 'create', text: 'Remind me to review the report.', at: schedule.trigger.at };

function attachSource(f, name, server = 'fixture') {
  const serviceId = randomUUID();
  const handle = f.host.attachMcpThreadService({ server, serviceId, fingerprint: 'a'.repeat(64), activationHash: 'b'.repeat(64),
    event: { name, description: 'Incoming order updates', inputSchema: { type: 'object', properties: {
      kind: { type: 'string', enum: ['stockout', 'pickup_overdue'] } } }, validate: async () => {} },
    actions: [], listen: () => assert.fail('Search or denied authorization opened a stream') });
  return { serviceId, handle };
}

test('plugin search distinguishes native MCP events from catalog-only tools and keeps paging scoped to the live owner', async t => {
  const f = await fixture(t);
  const first = attachSource(f, 'order.exception'), second = attachSource(f, 'order.changed');
  attachSource(f, 'private.activity', 'elsewhere');
  const search = { mode: 'mcp', query: '*', server: 'fixture' };
  const page = await f.invoke('search_plugins', search);
  assert.equal(page.total, 3);
  assert.equal(page.matches.find(c => c.kind === 'mcp').assistant_access, 'catalog_only');
  const events = page.matches.filter(c => c.kind === 'mcp_event');
  assert.equal(events.length, 2);
  const match = events.find(c => c.name === 'order.exception');
  assert.equal(match.service_id, first.serviceId);
  assert.equal(match.connected, true);
  assert.equal(match.subscription_status, 'unsubscribed');
  assert.equal(match.requires_tool_access, false);
  assert.deepEqual(match.subscription, { tool: 'assistant_event', action: 'subscribe' });
  assert.deepEqual(match.inputSchema.properties.kind.enum, ['stockout', 'pickup_overdue']);
  assert.ok(!('routes' in match));
  const all = await f.invoke('search_plugins', { query: 'stockout', mode: 'all' });
  assert.equal(all.matches.filter(c => c.kind === 'mcp_event').length, 3);
  const partial = await f.invoke('search_plugins', { ...search, limit: 1 });
  assert.ok(partial.next_cursor);
  second.handle.close();
  const stale = await f.invoke('search_plugins', { cursor: partial.next_cursor });
  assert.equal(stale.code, 'plugin_search_cursor_stale');
  const tool = f.registry.resolve('search_plugins');
  for (const patch of [{ agentRole: 'child' }, { remoteDelegation: true }, { assistantReportId: 'background' },
    { botSourceRef: 'bridge' }, { disabledTools: ['assistant_event'] }, { toolExecutionPolicy: 'web_restricted' }]) {
    const request = { ...f.parent(), metadata: patch };
    const result = await tool.execute({ turn: { request }, input: tool.decodeInput(search) });
    assert.ok(!result.matches.some(c => c.kind === 'mcp_event'), JSON.stringify(patch));
  }
  for (const request of [{ ...f.parent(), sessionId: 'ordinary' }, { ...f.parent(), tools: [] }]) {
    const result = await tool.execute({ turn: { request }, input: tool.decodeInput(search) });
    assert.ok(!result.matches.some(c => c.kind === 'mcp_event'));
  }
  assert.equal(f.executed(), 0);
});

test('external service list supports query and paging, and service errors identify conflicting fields before approval', async t => {
  const f = await fixture(t);
  const { serviceId } = attachSource(f, 'order.exception');
  const other = attachSource(f, 'order.changed');
  attachSource(f, 'catalog.update', 'elsewhere');
  const list = { action: 'list', service: {}, query: 'order.', limit: 1 };
  const first = await f.invoke('assistant_event', list);
  assert.equal(first.total, 2);
  assert.equal(first.next_offset, 1);
  assert.equal(first.services[0].id, serviceId);
  const last = await f.invoke('assistant_event', { ...list, offset: first.next_offset });
  assert.equal(last.services[0].id, other.serviceId);
  assert.equal(last.next_offset, null);
  const exact = await f.invoke('assistant_event', { action: 'list', service: { id: serviceId } });
  assert.deepEqual(exact.services.map(s => s.id), [serviceId]);
  assert.equal(exact.services[0].connected, true);
  assert.equal(exact.services[0].subscription_status, 'unsubscribed');
  assert.deepEqual((await f.invoke('assistant_event', { action: 'list', service: { id: randomUUID() } })).services, []);
  assert.equal((await f.read()).management.permissions.length, 0);
  const service = { id: serviceId, routes: [{ target: 'assistant', arguments: { kind: 'stockout' } }] };
  for (const [input, conflict] of [
    [{ action: 'subscribe', service, text: 'x', topic: 'y' }, /text, topic|topic, text/],
    [{ action: 'subscribe', service, event_target: { target: 'child', task_id: 'z' } }, /event_target/],
    [{ action: 'create', service }, /Received create/],
    [{ action: 'subscribe', service: { id: serviceId } }, /routes/],
    [{ action: 'delete', service }, /routes/],
    [{ action: 'list', service, limit: 10 }, /routes/],
    [{ action: 'subscribe', service, limit: 1 }, /limit/],
  ]) {
    const result = await f.invoke('assistant_event', input);
    assert.equal(result.code, 'tool_arguments_schema_invalid', JSON.stringify(result));
    assert.match(result.error, conflict);
    assert.doesNotMatch(result.error, /Fixed recurrence/);
    assert.equal((await f.read()).management.permissions.length, 0);
  }
});

test('action disclosure separates external and scheduled subscriptions and preserves real approval', async t => {
  const f = await fixture(t);
  const { serviceId } = attachSource(f, 'order.exception');
  const bind = { action: 'subscribe', service: { id: serviceId, routes: [{ target: 'assistant', arguments: { kind: 'stockout' } }] } };
  const call = await f.begin('get_tool_schema', { name: 'assistant_event', action: 'subscribe' }, {}, [
    { name: 'call_tool', args: { name: 'assistant_event', arguments: bind } },
  ]);
  await until(async () => f.results.has(call) && ((await f.read()).management.permissions.length || f.results.has(call + '-followup-0')));
  const loaded = f.results.get(call).matches?.[0];
  assert.ok(loaded, JSON.stringify(f.results.get(call)));
  assert.equal(loaded.toolAction, 'subscribe');
  const [external, scheduled] = loaded.inputSchema.oneOf;
  assert.deepEqual(Object.keys(external.properties).sort(), ['action', 'service']);
  assert.deepEqual(external.properties.service.required.sort(), ['id', 'routes']);
  assert.ok(!scheduled.properties.service && scheduled.properties.recurrence && scheduled.properties.topic);
  const permission = (await f.read()).management.permissions[0];
  assert.ok(permission, JSON.stringify(f.results.get(call + '-followup-0')));
  assert.deepEqual(permission.request.actions, ['assistant.event.subscribe']);
  await f.answer(permission, 'deny');
  await f.complete(call);
  const state = await f.invoke('assistant_event', { action: 'list', service: {} });
  assert.equal(state.services[0].status, 'pending');
  assert.ok(!state.services[0].routes);
});

for (const { routing = 'parent', mode = 'text', ordinary = false, report = false, count = 1, decision = 'allow_once', hostConfirmation = false, quotaWake = false } of [
  { count: 3 }, { routing: 'user' }, { mode: 'voice' }, { report: true }, { decision: 'deny' },
  { ordinary: true, count: 4 }, { ordinary: true, report: true }, { ordinary: true, routing: 'user' }, { ordinary: true, decision: 'deny' },
  { hostConfirmation: true }, { count: 4, quotaWake: true },
]) {
  test(`${ordinary ? 'Ordinary conversation' : 'Assistant'} background child ${routing} approval (${mode}, ${quotaWake ? 'retry after quota' : hostConfirmation ? 'host requires user' : report ? 'report requested' : `${count} ${decision} requests`})`, { timeout: 12000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), 'assistant-approval-'));
    const registry = new ToolRegistry(), sessions = new SessionStore(), tasks = new SubagentTaskStore();
    const startChild = Promise.withResolvers(), finishChild = Promise.withResolvers(), attention = [], approvalIds = new Set(), requests = [];
    let childRounds = 0, manualRequests = 0, executions = 0;
    const allowed = !hostConfirmation && routing === 'parent' && decision === 'allow_once';
    const sessionId = ordinary ? 'ordinary-approval' : id;
    sessions.ensureSession(sessionId);
    registry.register({
      definition: { name: 'edit_home_component', description: 'Edit the protected Home component fixture.', inputSchema: { type: 'object' } },
      manifest, visibleToChild: true, decodeInput: value => value,
      authorize: () => ({ kind: 'ask', request: { reason: 'Edit the LCQ component fixture', actions: ['external_tool_call'],
        targets: [{ kind: 'mcp_resource', value: 'mcp://fixture/tools/edit_home_component' }], capabilityIds: ['fixture:edit'],
        ...(hostConfirmation ? { requiresHuman: true } : {}) } }),
      execute: () => { executions++; return { edited: true }; },
    });
    function* response(request, output, preamble) {
      const base = { protocol: 'bush.model_event.v1', requestId: request.requestId, createdAt: new Date().toISOString() };
      yield { ...base, sequence: 0, kind: 'response_started' };
      let sequence = 1;
      if (preamble) yield { ...base, sequence: sequence++, kind: 'text_delta', delta: preamble };
      if (typeof output === 'string') yield { ...base, sequence: sequence++, kind: 'text_delta', delta: output };
      else yield { ...base, sequence: sequence++, kind: 'tool_call_delta', index: 0, toolCallId: randomUUID(),
        nameDelta: output.name, argumentsDelta: JSON.stringify(output.args) };
      yield { ...base, sequence, kind: 'response_completed', finishReason: typeof output === 'string' ? 'stop' : 'tool_calls' };
    }
    const host = new InMemoryRuntimeHost({ dataRoot: root, sessionStore: sessions, toolRegistry: registry, subagentTaskStore: tasks,
      onAssistantAttention: notice => attention.push(notice),
      requestBackgroundPermission: async () => { manualRequests++; return false; },
      ...(ordinary ? { loadPluginExtensions: async () => ({ skills: [], agents: [], hooks: [] }) } : {}),
      provider: { async *stream(request) {
        if (request.metadata.agentRole === 'child') {
          assert.equal(request.metadata.pluginBackground, true);
          assert.equal(request.metadata.permissionRouting, routing);
          if (++childRounds === 1) await startChild.promise;
          else {
            const receipt = request.messages.filter(message => message.role === 'tool').at(-1).content;
            assert.match(receipt, allowed ? /"edited":true/ : /permission_rejected/);
            if (!allowed) assert.equal(JSON.parse(receipt).runtimeError.details.answeredBy, routing === 'user' || hostConfirmation ? 'user' : 'parent');
          }
          if (childRounds <= count) yield* response(request, { name: 'edit_home_component', args: {} });
          else {
            await finishChild.promise;
            yield* response(request, 'Fixture child settled.');
          }
          return;
        }
        requests.push(request);
        if (requests.length === 1) {
          yield* response(request, { name: 'subagent', args: { prompt: 'Edit the LCQ component.', ...(ordinary ? { run_in_background: true } : {}) } });
          return;
        }
        const notices = request.messages.filter(message => message.name === 'child_interaction').map(message => JSON.parse(message.content.split('\n').at(-1)));
        const interaction = notices.find(item => !approvalIds.has(item.interactionId));
        if (interaction) {
          assert.equal(routing, 'parent');
          if (!ordinary) {
            assert.equal(request.metadata.assistantReportId, undefined, 'approval wake uses the Assistant conversation');
            assert.deepEqual(request.tools.map(tool => tool.name), ['subagent']);
            assert.ok(request.messages.some(message => message.role === 'assistant' && message.content === 'Fixture dispatched.'));
          }
          if (quotaWake && request.model === 'fixture' && approvalIds.size === count - 1) {
            yield { protocol: 'bush.model_event.v1', requestId: request.requestId, createdAt: new Date().toISOString(),
              sequence: 0, kind: 'response_failed', code: 'insufficient_quota', status: 429, retryable: false, message: 'Fixture quota exhausted.' };
            return;
          }
          assert.equal(interaction.authority, 'parent_delegate');
          assert.equal(interaction.resources[0].value, 'mcp://fixture/tools/edit_home_component');
          assert.ok(request.messages.find(message => message.name === 'child_interaction').content.includes('report_approval=true'));
          assert.equal(request.tools.find(tool => tool.name === 'subagent').inputSchema.properties.report_approval.type, 'boolean');
          approvalIds.add(interaction.interactionId);
          yield* response(request, { name: 'subagent', args: { task_id: interaction.taskId,
            ...(report ? { report_approval: true } : {}),
            response: { kind: 'permission', interactionId: interaction.interactionId, actionDigest: interaction.actionDigest, decision } } }, 'Routine approval narration.');
          return;
        }
        const completed = request.messages.some(message => message.name === 'background_task_result' ||
          (message.name === 'subagent_result' && message.content.includes('Fixture child settled.')));
        if (completed) yield* response(request, 'Fixture completion delivered.');
        else if (report && approvalIds.size && request.messages.some(message => message.role === 'tool' && /"decision":"allow_once"/.test(message.content))) {
          yield* response(request, 'I approved the component edit.');
        } else yield* response(request, requests.length === 2 ? 'Fixture dispatched.' : 'Unexpected approval follow-up.');
      } },
    });
    t.after(async () => {
      startChild.resolve(); finishChild.resolve();
      await host.sendCommand({ kind: 'runtime.shutdown', payload: {} });
      await rm(root, { recursive: true, force: true });
    });
    const command = payload => host.sendCommand({ kind: 'runtime.assistant_conversation', payload: { sessionId, ...payload } });
    const content = `Edit the LCQ component.${report ? ' Tell me after you approve the edit.' : ''}`;
    const parent = { protocol: 'bush.session_turn_request.v1', requestId: 'fixture-request', sessionId, turnId: 'fixture-turn',
        model: 'fixture', prefixMessages: [], inputMessages: [{ messageId: 'user-fixture', message: { role: 'user', content } }],
        tools: registry.definitions(), permissionMode: 'ask_for_approval', metadata: { subagentPermissionRouting: routing,
          assistantOutputMode: mode, individuation: { habits: false, predictions: false } } };
    if (ordinary) assert.equal((await host.runSessionTurn(parent)).payload.status, 'completed');
    else {
      await command({ action: 'turn', parent, entry: { id: 'user-fixture', role: 'user', source: mode, visibility: 'conversation', content,
        createdAt: new Date().toISOString() }, profile: assistantProfileSchema.parse({}) });
      await until(async () => !(await command({ action: 'read' })).busy);
    }
    assert.equal(requests.length, 2);
    startChild.resolve();
    if (quotaWake) {
      await until(async () => (await command({ action: 'read' })).canRetry);
      assert.equal(requests.length, 2 + count, 'quota failure does not cause an automatic resend');
      assert.equal(executions, count - 1, 'only the unapproved operation remains blocked');
      assert.deepEqual((await command({ action: 'read' })).reportIssues, []);
      await command({ action: 'retry', parent: { ...parent, model: 'fixture-recovered' }, profile: assistantProfileSchema.parse({}) });
    }
    if (hostConfirmation) {
      let pending;
      await until(async () => { pending = (await command({ action: 'read' })).management.permissions[0]; return !!pending; });
      const child = tasks.list(sessionId)[0];
      assert.equal(pending.sourceTurnId, child.childTurnId);
      assert.equal(pending.subagentTaskId, child.taskId);
      assert.equal(executions, 0);
      await host.sendCommand({ kind: 'runtime.answer_permission', payload: { protocol: 'bush.runtime_permission_answer.v1',
        permissionId: pending.permissionId, answerId: 'fixture-human-answer', decision: 'deny', grantedCapabilityIds: [] } });
      assert.deepEqual((await command({ action: 'read' })).management.permissions, []);
    }
    await until(() => childRounds === count + 1);
    if (ordinary && routing === 'parent') {
      const approvalTurns = () => sessions.snapshot(sessionId).turns.filter(turn => turn.turnId.startsWith('peer_turn_'));
      await until(() => approvalTurns().length === count);
      if (!report) {
        assert.ok(approvalTurns().every(turn => !turn.messages.some(({ message }) => message.role === 'assistant' && message.content)));
        for (const turn of approvalTurns()) {
          const events = host.events(sessionId, turn.turnId);
          assert.equal(events.at(-1).payload.reason, 'child_approval_completed');
          assert.ok(events.every(event => !event.kind.startsWith('assistant_segment_')));
        }
      }
    } else if (!ordinary) await until(async () => !(await command({ action: 'read' })).busy);
    const modelApprovals = routing === 'parent' && !hostConfirmation ? count : 0;
    assert.equal(requests.length, 2 + modelApprovals + Number(report) + Number(quotaWake), 'approval adds one decision request and only an explicitly requested reply');
    const task = tasks.list(sessionId)[0];
    const events = host.events(task.childSessionId, task.childTurnId);
    assert.equal(approvalIds.size, modelApprovals);
    assert.equal(manualRequests, routing === 'user' ? 1 : 0);
    assert.equal(executions, allowed ? count : 0);
    assert.equal(events.filter(event => event.kind === 'permission_requested').length, approvalIds.size + Number(hostConfirmation));
    const answers = events.filter(event => event.kind === (allowed ? 'permission_answered' : 'permission_rejected'));
    assert.equal(answers.length, approvalIds.size + Number(hostConfirmation));
    for (const answer of answers) assert.equal(answer.payload.answeredBy, hostConfirmation ? 'user' : 'parent');
    assert.equal(attention.filter(notice => notice.interaction).length, Number(hostConfirmation), 'only explicit host confirmations should ask the desktop user');
    const visible = async () => ordinary ? sessions.snapshot(sessionId).turns.flatMap(turn => turn.messages.map(fact => fact.message))
      .filter(message => message.role === 'assistant' && message.content).map(message => message.content)
      : (await command({ action: 'read' })).entries.filter(entry => entry.role === 'assistant' && entry.visibility === 'conversation').map(entry => entry.content);
    const before = ['Fixture dispatched.', ...(report ? ['I approved the component edit.'] : [])];
    assert.deepEqual(await visible(), before);
    finishChild.resolve();
    await until(async () => (await visible()).includes('Fixture completion delivered.'));
    if (ordinary) {
      assert.equal(tasks.get(sessionId, task.taskId).status, 'completed');
      assert.equal(requests.at(-1).metadata.peerMessageWake, true);
      assert.equal(requests.at(-1).messages.filter(message => message.content?.includes('Fixture child settled.')).length, 1);
    }
    assert.deepEqual(await visible(), [...before, 'Fixture completion delivered.']);
    assert.equal(requests.length, 3 + modelApprovals + Number(report) + Number(quotaWake));
  });
}

test('Assistant reads pre-checkpoint evidence through its real management tool', async t => {
  const f = await fixture(t);
  const history = new ConversationJournal(join(f.root, 'conversation-journal')).modelHistory(id);
  history.append([{ role: 'user', content: 'Use X-29 instead.' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'inspect', name: 'tasks', argumentsText: '{}' }] },
    { role: 'tool', toolCallId: 'inspect', content: '{"status":"interrupted","job":"Q819"}' }]);
  history.checkpoint(3, 'Previous job was interrupted.', [], 2000);
  const locator = history.read().memory.match(/conversation-history:\/\/[^\n]+/)[0];
  const result = await f.invoke('read_conversation_history', { locator });
  assert.equal(result.session_id, id, JSON.stringify(result));
  assert.match(result.text, /Use X-29 instead/);
  assert.match(result.text, /Q819/);
});
test('Assistant history honors a chosen page size across a split record and a later correction', async t => {
  const f = await fixture(t);
  const history = new ConversationJournal(join(f.root, 'conversation-journal')).modelHistory(id);
  history.append([{ role: 'user', content: 'Initial request.' },
    { role: 'assistant', content: 'Long reply. '.repeat(450), toolCalls: [] },
    { role: 'user', content: 'Later correction.' }]);
  history.checkpoint(3, 'Archived conversation.', [], 2000);
  const locator = history.read().memory.match(/conversation-history:\/\/[^\n]+/)[0];
  const first = await f.invoke('read_conversation_history', { locator, max_chars: 4000 });
  assert.equal(first.next_offset, 4000);
  assert.match(first.text, /Initial request/);
  assert.doesNotMatch(first.text, /Later correction/);
  const rest = await f.invoke('read_conversation_history', {
    locator, offset: first.next_offset, revision: first.revision, max_chars: 8192,
  });
  assert.equal(rest.next_offset, null);
  assert.equal((first.text + rest.text).trim().split('\n').map(JSON.parse).at(-1).message.content, 'Later correction.');
});

test('Assistant loads and invokes an owned bridge directly with normal file/source admission', async t => {
  const f = await fixture(t), calls = [], connectionId = '11111111-1111-4111-8111-111111111111';
  const file = join(f.root, 'screenshot.png'); await writeFile(file, 'fixture bytes');
  let connected = true;
  const source = { sourceRef: 'webhook:fixture', connectionId, available: true, capabilities: { text: true, files: true } };
  const bridge = new BridgePluginTools(f.registry, {
    catalog: async () => connected ? [{ connectionId, sessionId: id, expiresAt: Date.now() + 60000, revision: 'a'.repeat(64), plugin: {
      id: 'fixture', name: 'Fixture', version: '1', description: 'Fixture bridge', tools: [{ name: 'send_file', description: 'Send file', fileArguments: ['file'],
        inputSchema: { type: 'object', properties: { file: { type: 'string' } }, required: ['file'], additionalProperties: false } }] } }] : [],
    context: async () => ({ available: true, targets: [source] }),
    call: async (session, input, signal, files) => { calls.push({ session, input, files }); return { status: 'accepted' }; },
  }, session => session);
  await bridge.sync(id);
  const name = f.registry.definitions().find(tool => tool.name.startsWith('mcp__bridge_')).name;
  const schema = await f.invoke('get_tool_schema', { name });
  assert.equal(schema.matches[0].name, name);
  assert.equal((await f.invoke('call_tool', { name, arguments: { file } })).status, 'accepted');
  assert.equal(calls.length, 1); assert.equal(calls[0].session, id); assert.equal(calls[0].input.sourceRef, source.sourceRef);
  assert.equal(calls[0].files.length, 1, 'file identity admission was not bypassed');
  const narrow = join(f.root, 'narrow'); await mkdir(narrow);
  const denied = await f.begin(name, { file }, { metadata: { ...f.parent().metadata, workspaceDir: narrow } });
  await until(async () => { const current = await f.read(); if (!current.busy) assert.fail(JSON.stringify(f.results.get(denied))); return current.management.permissions.length === 1; });
  await f.answer((await f.read()).management.permissions[0], 'deny');
  assert.equal((await f.complete(denied)).status, 'failed'); assert.equal(calls.length, 1);
  assert.equal((await f.invoke(name, { file }, { metadata: { ...f.parent().metadata, botDeliveryLocalOnly: true } })).status, 'failed');
  assert.equal((await f.invoke(name, { file }, { metadata: { ...f.parent().metadata, toolExecutionPolicy: 'web_restricted' } })).status, 'failed');
  assert.equal((await f.invoke(name, { file, source_ref: 'another-source' }, { metadata: { ...f.parent().metadata, botSourceRef: source.sourceRef } })).status, 'failed');
  assert.equal(calls.length, 1);
  connected = false; await bridge.sync(id);
  assert.equal((await f.invoke('get_tool_schema', { name })).status, 'failed');
});
async function seedExistingSchedule(f) {
  await f.scheduler.remember(f.parent());
  return f.scheduler.manage({ action: 'create', definition: {
    name: schedule.name, sessionId: id, prompt: schedule.prompt, trigger: schedule.trigger, timeZone: schedule.time_zone,
  } });
}

test('assistant manages existing schedules using saved execution settings, reads results and preserves them across context reset', async t => {
  const f = await fixture(t);
  const created = await seedExistingSchedule(f);
  assert.equal(created.state, 'active', JSON.stringify(created));
  const eventId = 'session-event:' + created.id;
  assert.equal((await f.invoke('assistant_event', { action: 'list' }))[0].id, eventId);
  const schemas = f.requests[0].tools.map(tool => tool.name);
  for (const name of ASSISTANT_MANAGEMENT_TOOLS) assert.ok(schemas.includes(name), name);
  for (const name of ['call_tool', 'get_tool_schema']) assert.ok(schemas.includes(name), name);
  for (const name of ['mcp_search', 'search_skills', 'mcp__fixture__report', 'terminal_exec', 'update_goal']) assert.ok(!schemas.includes(name), name);
  const saved = JSON.parse(await readFile(join(f.root, 'automations.json'), 'utf8')).jobContexts[created.id];
  assert.equal(saved.model, 'fixture-model'); assert.equal(saved.permissionMode, 'ask_for_approval'); assert.equal(saved.metadata.workspaceDir, f.root);
  assert.ok(saved.tools.some(tool => tool.name === 'mcp__fixture__report'), 'timer retains execution tools');
  assert.equal(saved.messages, undefined, 'timer does not inherit the conversational history');
  const detail = await f.invoke('assistant_event', { action: 'read', eventId });
  assert.equal(detail.intent, schedule.prompt, JSON.stringify(detail));
  await f.invoke('assistant_event', { action: 'pause', eventId });
  assert.equal((await f.scheduler.list()).jobs[0].state, 'paused');
  await f.invoke('assistant_event', { action: 'resume', eventId });
  assert.equal((await f.scheduler.list()).jobs[0].state, 'active');
  const current = (await f.scheduler.list()).jobs[0];
  const updated = await f.invoke('assistant_event', { action: 'continue', eventId, expected_revision: current.revision, topic: 'Updated report' });
  assert.equal(updated.eventId, eventId);
  assert.equal((await f.scheduler.list()).jobs[0].name, 'Updated report');
  assert.equal((await f.invoke('assistant_event', { action: 'continue', eventId, expected_revision: 1, text: 'Stale change' })).status, 'failed');
  const queued = await f.invoke('assistant_event', { action: 'run', eventId });
  assert.match(queued.runId, /^run_/);
  await until(async () => (await f.scheduler.list()).jobs[0].runs.at(-1)?.status === 'completed');
  assert.equal(f.runs.length, 1); assert.notEqual(f.runs[0].run.sessionId, id);
  const inbox = await f.invoke('assistant_event', { action: 'results' });
  assert.equal(inbox.results.length, 1); assert.equal(inbox.results[0].status, 'completed');
  await f.command({ action: 'reset' });
  assert.equal((await f.scheduler.list()).jobs.length, 1, 'resetting conversation does not delete scheduled work');
  const foreign = await f.scheduler.manage({ action: 'create', definition: { name: 'Other', sessionId: id, prompt: 'Other task', timeZone: 'Asia/Shanghai', trigger: schedule.trigger } });
  assert.equal((await f.invoke('assistant_event', { action: 'delete', eventId: 'session-event:foreign-or-missing' })).status, 'failed');
  await f.invoke('assistant_event', { action: 'delete', eventId });
  assert.deepEqual((await f.scheduler.list()).jobs.map(job => job.id), [foreign.id]);
});

test('a foreground Assistant registration can trigger on its own successful tool receipt without a timer or inference', async t => {
  const f = await fixture(t); await f.configureEvents();
  const receipt = await f.invoke('assistant_event', { action: 'create', text: 'Report the next successful event tool receipt',
    destination: 'here', reminderText: 'Received.',
    trigger: { source: 'runtime', code: "return Number(observation.kind === 'tool_returned' && observation.toolName === 'assistant_event' && observation.status === 'completed')" } });
  await until(async () => (await f.read()).entries.some(entry => entry.eventId === receipt.eventId && entry.content === 'Received.'));
  const event = await f.invoke('assistant_event', { action: 'read', eventId: receipt.eventId });
  assert.equal(event.status, 'completed'); assert.equal(event.nextAt, null); assert.equal(event.result.text, 'Received.');
  assert.equal(f.requests.filter(request => request.metadata.friendsExecution).length, 0);
});

test('a timed reminder shares one receipt between event history, desktop journal and the next Assistant request', async t => {
  const f = await fixture(t);
  await f.configureEvents();
  const at = new Date(Date.now() + 1000).toISOString();
  const targetAt = new Date(Date.parse(at) + 600000).toISOString();
  const { eventId } = await f.invoke('assistant_event', { action: 'create', at, text: 'Major reminder',
    targetAt, expiresAt: targetAt, destination: 'here', reminderText: 'G2 vs NAVI' });
  assert.ok(eventId);
  await until(async () => (await f.readEvents()).events.find(e => e.id === eventId)?.receipts?.[0].deliveredAt);
  const [receipt] = (await f.readEvents()).events.find(e => e.id === eventId).receipts;
  const entries = (await f.read()).entries.filter(e => e.eventId === eventId);
  assert.equal(entries.length, 1);
  assert.equal(receipt.scheduledAt, at);
  assert.equal(receipt.expiresAt, targetAt);
  assert.deepEqual(entries[0].eventReceipt, receipt);
  assert.equal(entries[0].createdAt, receipt.deliveredAt);
  assert.equal(f.requests.length, 2, 'registration and its reply only');
  for (let round = 0; round < 2; round++) {
    const before = f.requests.length;
    await f.invoke('assistant_event', { action: 'list' });
    const notifications = f.requests[before].messages.filter(m => m.role === 'assistant' && m.content?.includes(eventId));
    assert.deepEqual(notifications.map(m => JSON.parse(m.content)), [
      { eventId, result: 'G2 vs NAVI', eventReceipt: receipt, createdAt: receipt.deliveredAt },
    ]);
  }
});

test('new assistant reminders and subscriptions register only as events while a pre-existing timer still fires once', async t => {
  let time = Date.parse('2099-10-29T00:00:00Z');
  const f = await fixture(t, () => time);
  await f.configureEvents();
  const old = await seedExistingSchedule(f);
  const blocked = await f.invoke('schedule_task', schedule);
  assert.equal(blocked.status, 'failed');
  assert.ok(!f.requests[0].tools.some(tool => ['schedule_task', 'scheduled_results'].includes(tool.name)));
  assert.equal(f.registry.resolve('schedule_task'), undefined);
  assert.equal(f.registry.resolve('scheduled_results'), undefined);

  const beforeCreate = f.requests.length;
  const once = await f.invoke('assistant_event', reminder);
  assert.equal(f.requests.length - beforeCreate, 2, 'one-time reminders execute directly and use one reply round');
  const recurring = { action: 'subscribe', text: 'Remind me to review the report every Friday at 10:00 Asia/Shanghai.', topic: 'Friday report', at: '2099-10-30T10:00:00+08:00' };
  const subscription = await f.invoke('assistant_event', recurring);
  assert.equal((await f.invoke('assistant_event', recurring)).eventId, subscription.eventId);
  const state = await f.readEvents();
  assert.deepEqual(state.events.map(event => [event.id, Boolean(event.subscription), event.status]),
    [[once.eventId, false, 'watching'], [subscription.eventId, true, 'watching'], ['session-event:' + old.id, false, 'watching']]);
  assert.deepEqual(state.detections.map(detection => Date.parse(detection.at)), [reminder.at, recurring.at, old.nextRunAt].map(Date.parse));
  assert.deepEqual((await f.scheduler.list()).jobs.map(job => job.id), [old.id]);

  time = Date.parse(old.nextRunAt);
  await f.scheduler.tick(); await until(async () => (await f.scheduler.list()).jobs[0].state === 'completed');
  await f.scheduler.tick();
  assert.deepEqual(f.runs.map(run => run.job.id), [old.id]);
  assert.equal(f.runs[0].ctx.metadata.workspaceDir, f.root);
  const beforeHistory = f.requests.length;
  const loadId = await f.begin('get_tool_schema', { name: 'assistant_event' }, {}, [
    { name: 'call_tool', args: { name: 'assistant_event', arguments: { action: 'results' } } },
  ]);
  const definition = await f.complete(loadId);
  assert.ok(definition.matches[0].inputSchema.properties.action.enum.includes('results'));
  const history = f.results.get(`${loadId}-followup-0`);
  assert.equal(history.results?.[0]?.jobId, old.id, JSON.stringify(history));
  const rounds = f.requests.slice(beforeHistory);
  assert.equal(rounds.length, 3, 'reading history adds only its schema round');
  const compact = rounds[0].tools.find(tool => tool.name === 'assistant_event');
  assert.ok(!compact.inputSchema.properties.action.enum.includes('results'));
  for (const request of rounds) assert.deepEqual(request.tools, rounds[0].tools);
});

test('assistant registers and edits a local calendar rule through ordinary tool admission', async t => {
  const f = await fixture(t); await f.configureEvents();
  const recurrence = { unit: 'week', interval: 1, startLocal: '2099-04-06T09:00', timeZone: 'Asia/Shanghai' };
  const registration = { action: 'subscribe', text: 'Send the weekly report.', topic: 'Reports', recurrence };
  const receipt = await f.invoke('assistant_event', registration);
  assert.equal(receipt.nextAt, '2099-04-06T01:00:00.000Z', JSON.stringify(receipt));
  const revised = { ...recurrence, timeZone: '+05:30' };
  const edit = { action: 'continue', eventId: receipt.eventId, text: 'Use the new time zone.', recurrence: revised };
  assert.equal((await f.invoke('assistant_event', edit)).nextAt, '2099-04-06T03:30:00.000Z');
  assert.equal((await f.invoke('assistant_event', { ...edit, recurrence: { ...revised, interval: Number.MAX_SAFE_INTEGER } })).status, 'failed');
  assert.equal((await f.invoke('assistant_event', { ...registration, at: schedule.trigger.at })).status, 'failed');
  const snapshot = await f.readEvents();
  assert.deepEqual(snapshot.events.map(event => event.recurrence), [revised]);
  assert.equal(snapshot.detections.length, 1);
  assert.equal((await f.scheduler.list()).jobs.length, 0);
});

test('Assistant discovers capabilities without acquiring the child execution catalog', async t => {
  const f = await fixture(t);
  const found = await f.invoke('search_plugins', { mode: 'skill', query: 'spreadsheet' });
  assert.equal(found.total, 1);
  assert.equal((await f.invoke('list_plugin_commands', {})).code, 'tool_unavailable');
  assert.ok(f.requests.every(request => !request.tools.some(tool => tool.name === 'list_plugin_commands')));
  assert.equal((await f.invoke('get_tool_schema', { name: 'list_plugin_commands' })).code, 'tool_not_exposed');
  assert.equal((await f.invoke('call_tool', { name: 'list_plugin_commands', arguments: {} })).code, 'tool_not_exposed');
  assert.equal((await f.invoke('get_tool_schema', { name: 'mcp__fixture__report' })).code, 'tool_not_exposed');
  assert.equal((await f.invoke('call_tool', { name: 'mcp__fixture__report', arguments: {} })).code, 'tool_not_exposed');
  assert.equal(f.executed(), 0);
  assert.equal((await f.invoke('assistant_event', reminder, { tools: [] })).code, 'tool_unavailable');
  assert.equal((await f.invoke('assistant_event', reminder, { metadata: { toolExecutionPolicy: 'none' } })).code, 'tool_unavailable');
  assert.equal((await f.invoke('assistant_event', reminder, { metadata: { agentRole: 'child' } })).code, 'tool_unavailable');
  assert.equal((await f.scheduler.list()).jobs.length, 0);
});

test('Assistant plans use task-specific revision checks and clear durably on reset', async t => {
  const f = await fixture(t);
  const first = await f.invoke('update_task_plan', { nodes: [{ step: 'Prepare report', status: 'in_progress' }, { step: 'Deliver report', status: 'pending' }] });
  assert.equal(first.revision, 1);
  assert.equal((await f.read()).management.plan.plan.nodes.length, 2);
  const other = await f.invoke('update_task_plan', { nodes: [{ step: 'Unrelated work', status: 'pending' }] });
  assert.notEqual(first.plan.plan_id, other.plan.plan_id);
  const reported = await f.report('input-1', 'update_task_plan', { action: 'patch', expected_revision: 1,
    updates: [{ id: first.plan.nodes[0].id, status: 'completed' }] });
  assert.equal(reported.sessionId, first.sessionId);
  assert.equal(reported.revision, 2);
  const reportRequest = f.requests.find(request => request.metadata.assistantReportId);
  assert.ok(f.executions.listTurn(id, reportRequest.turnId).some(record => record.toolCall.name === 'update_task_plan'));
  const plan = f.executions.diagnostics(id, reportRequest.turnId).find(row => row.tool === 'update_task_plan');
  assert.equal(plan.modelCall.name, 'update_task_plan');
  assert.equal(plan.modelCall.eventTurnId, reportRequest.turnId);
  assert.ok(plan.modelCall.observationSequence > 0);
  assert.equal(plan.dispatch, 'returned');
  assert.equal((await f.read()).management.plan.plan.plan_id, other.plan.plan_id);
  const sameTask = { replyTo: { messageId: 'input-1' } };
  const updated = await f.invoke('update_task_plan', { action: 'patch', expected_revision: 2, active: false,
    updates: [{ id: first.plan.nodes[1].id, status: 'completed' }] }, sameTask);
  assert.equal(updated.revision, 3, JSON.stringify(updated));
  assert.equal((await f.invoke('update_task_plan', { action: 'patch', expected_revision: 1, explanation: 'Stale' }, sameTask)).status, 'failed');
  const reloaded = () => new CoordinationStore({ persistence: f.persistence }).getPlan(first.sessionId);
  assert.equal(reloaded().revision, 3);
  assert.equal(f.coordination.getPlan(other.sessionId).revision, 1);
  await f.command({ action: 'reset' });
  assert.equal((await f.read()).management.plan, undefined); assert.equal(reloaded(), undefined);
  const replacement = await f.invoke('update_task_plan', { nodes: [{ step: 'New task', status: 'in_progress' }] });
  assert.equal(replacement.revision, 1); assert.notEqual(replacement.plan.plan_id, first.plan.plan_id);
});

test('local Assistant installer requires schema, parent grant and live approval, including after a previous successful call', async t => {
  const f = await fixture(t), writes = [];
  const name = 'mcp__cardbush_management__install_plugin';
  const args = { source: { kind: 'local', path: f.root } };
  const invoke = { name: 'call_tool', args: { name, arguments: args } };
  f.registry.register({
    definition: { name, description: 'Install the fixture', inputSchema: { type: 'object',
      properties: { source: { type: 'object' } }, required: ['source'], additionalProperties: false } },
    registrationOwner: 'runtime_mcp',
    manifest: { effect_kind: 'external_mcp', operation: 'mcp.cardbush_management.install_plugin',
      risk: 'requires_user_permission', owner: 'mcp:cardbush_management', dispatch_scope: 'external', mutating: true },
    mcpHook: { server: 'cardbush_management', tool: 'install_plugin', modelVisible: true, call: async () => ({}) },
    decodeInput: input => input,
    authorize: () => ({ kind: 'ask', request: { reason: 'Install requires approval', actions: ['external_tool_call'],
      targets: [{ kind: 'mcp_resource', value: name }], capabilityIds: ['install-fixture'] } }),
    execute: ({ input }) => { writes.push(input); return { status: 'installed', plugin_id: 'fixture' }; },
  });
  const target = f.registry.resolve(name);
  const { presetAllows } = await import('../dist/registeredAgentPresets.js');
  const desktop = { ...f.parent(), sessionId: 'local-test', metadata: { desktopConversation: true } };
  for (const tool of ['install_plugin', 'list_plugin_marketplaces', 'inspect_plugin']) {
    const directName = 'mcp__cardbush_management__' + tool;
    const entry = { ...target, definition: { ...target.definition, name: directName }, mcpHook: { ...target.mcpHook, tool } };
    assert.equal(presetAllows(desktop, entry), true);
    for (const metadata of [{ agentRole: 'child', subagentMode: 'fork' }, { agentRole: 'child', subagentMode: 'clean' },
      { botSourceRef: 'external' }, { botSourceRefs: ['external'] }, { remoteDelegation: true }, { automationRunId: 'job' },
      { toolExecutionPolicy: 'web_restricted' }, { toolExecutionPolicy: 'none' }, { disabledTools: [directName] },
      { excludedPluginTools: [directName] }, { assistantReportId: 'report' }, { pluginHookEvaluation: true },
      { runtimeTask: 'internal' }, { runtimeMaintenance: true }]) {
      assert.equal(presetAllows({ ...desktop, metadata: { ...desktop.metadata, ...metadata } }, entry), false, JSON.stringify(metadata));
    }
    for (const spoof of [{ registrationOwner: 'extension:untrusted' }, { mcpHook: undefined },
      { mcpHook: { ...entry.mcpHook, server: 'other' } }, { mcpHook: { ...entry.mcpHook, modelVisible: false } }]) {
      assert.equal(presetAllows(desktop, { ...entry, ...spoof }), false);
    }
  }
  assert.equal((await f.invoke(name, args)).code, 'tool_not_exposed');
  assert.equal((await f.invoke(invoke.name, invoke.args)).code, 'mcp_discovery_required');
  for (const decision of ['deny', 'allow_once']) {
    const call = await f.begin('get_tool_schema', { name }, {}, [invoke]);
    await until(async () => (await f.read()).management.permissions.length === 1);
    const [permission] = (await f.read()).management.permissions;
    assert.deepEqual(permission.request.requestedCapabilityIds, ['install-fixture']);
    assert.equal(writes.length, 0);
    await f.answer(permission, decision);
    await f.complete(call);
    assert.equal(f.results.get(call).matches[0].name, name);
    assert.equal(writes.length, decision === 'deny' ? 0 : 1);
  }
  for (const patch of [{ tools: f.parent().tools.filter(t => t.name !== name) },
    { metadata: { ...f.parent().metadata, disabledTools: [name] } },
    { metadata: { ...f.parent().metadata, excludedPluginTools: [name] } }]) {
    assert.equal((await f.invoke(invoke.name, invoke.args, patch)).code, 'tool_not_exposed');
  }
  assert.deepEqual(writes, [args]);
  assert.deepEqual((await f.read()).management.permissions, []);
  assert.ok(f.requests.every(r => !r.tools.some(tool => tool.name === name)));
});

test('Assistant cannot invoke a migrated plugin lifecycle tool through a stale catalog or a recalled schema', async t => {
  const f = await fixture(t), performed = [];
  const name = 'mcp__cardbush_management__uninstall_plugin';
  f.registry.register({
    definition: { name, description: 'Uninstall a local fixture plugin', inputSchema: { type: 'object',
      properties: { plugin_id: { type: 'string' } }, required: ['plugin_id'], additionalProperties: false } },
    registrationOwner: 'runtime_mcp',
    manifest: { effect_kind: 'external_mcp', operation: 'mcp.cardbush_management.uninstall_plugin',
      risk: 'requires_user_permission', owner: 'mcp:cardbush_management', dispatch_scope: 'external', mutating: true },
    mcpHook: { server: 'cardbush_management', tool: 'uninstall_plugin', modelVisible: true, call: async () => ({}) },
    decodeInput: input => input,
    authorize: () => ({ kind: 'ask', request: { reason: 'Uninstall requires approval', actions: ['external_tool_call'],
      targets: [{ kind: 'mcp_resource', value: name }], capabilityIds: ['uninstall-fixture'] } }),
    execute: ({ input }) => { performed.push(input.plugin_id); return { status: 'uninstalled', plugin_id: input.plugin_id }; },
  });
  const schema = await f.invoke('get_tool_schema', { name });
  assert.ok(schema.status === 'failed' || schema.matches?.length === 0, JSON.stringify(schema));
  assert.equal((await f.invoke('call_tool', { name, arguments: { plugin_id: 'isolated-test' } })).code, 'tool_not_exposed');
  assert.ok(!f.requests.at(-1).tools.some(tool => tool.name === name));
  const restricted = await f.invoke(name, { plugin_id: 'isolated-test' }, { metadata: { toolExecutionPolicy: 'web_restricted' } });
  assert.equal(restricted.code, 'tool_unavailable');
  assert.deepEqual(performed, []);
  assert.deepEqual((await f.read()).management.permissions, []);
});

for (const decision of ['deny', 'cancel', 'allow_once', 'allow_session', 'reset']) test(`management permission ${decision} follows the host broker and records the actual outcome`, async t => {
  const f = await fixture(t); await f.configureEvents();
  f.registry.resolve('assistant_event').authorize = () => ({ kind: 'ask', request: { reason: 'Reminder needs approval', actions: ['event.create'], targets: [{ kind: 'path', value: f.root }], capabilityIds: ['event.create'] } });
  const call = await f.begin('assistant_event', reminder);
  await until(async () => { const state = await f.read(); if (!state.busy) assert.fail(JSON.stringify(f.results.get(call))); return state.management.permissions.length === 1; });
  assert.equal((await f.readEvents()).events.length, 0);
  const permission = (await f.read()).management.permissions[0];
  assert.equal(permission.sessionId, id); assert.equal(permission.toolCallId, call);
  assert.deepEqual(permission.request.requestedCapabilityIds, ['event.create']);
  assert.equal((await f.environment()).sections.agents.self.status, 'waiting');
  if (decision === 'reset') await f.command({ action: 'reset' }); else await f.answer(permission, decision);
  await f.complete(call);
  assert.equal((await f.environment()).sections.agents.self?.status, decision === 'reset' ? undefined : 'completed');
  assert.equal((await f.read()).management.permissions.length, 0);
  const granted = decision.startsWith('allow');
  assert.equal((await f.readEvents()).events.length, granted ? 1 : 0);
  await until(() => f.executions.get(id, 't-1', call));
  assert.equal(f.executions.get(id, 't-1', call).outcome, granted ? 'returned' : decision === 'deny' ? 'failed' : 'cancelled');
  if (decision === 'allow_session') {
    const second = await f.invoke('assistant_event', { ...reminder, text: 'Second reminder' }); assert.ok(second.eventId);
    assert.equal((await f.read()).management.permissions.length, 0);
  }
});

test('full-control management uses ordinary admission semantics without creating a human permission card', async t => {
  const f = await fixture(t); await f.configureEvents();
  f.registry.resolve('assistant_event').authorize = () => ({ kind: 'ask', request: { reason: 'Reminder needs approval', actions: ['event.create'], targets: [{ kind: 'path', value: f.root }], capabilityIds: ['event.create'] } });
  const created = await f.invoke('assistant_event', reminder, { permissionMode: 'all_free' });
  assert.ok(created.eventId); assert.equal((await f.read()).management.permissions.length, 0);
});

test('trusted pre-tool policy still blocks assistant management even with full control', async t => {
  const f = await fixture(t), script = join(f.root, 'block.cjs'); await f.configureEvents();
  await writeFile(script, `console.log(JSON.stringify({hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:'deny',permissionDecisionReason:'Blocked by fixture policy'}}));`);
  f.hooks.push({ id: 'block-event', pluginId: 'fixture', root: f.root, event: 'PreToolUse', matcher: 'assistant_event', dialect: 'claude', type: 'command',
    trusted: true, command: process.execPath, args: [script], timeout: 10 });
  const result = await f.invoke('assistant_event', reminder, { permissionMode: 'all_free' });
  assert.equal(result.status, 'failed'); assert.match(result.error, /Blocked by fixture policy/);
  assert.equal((await f.readEvents()).events.length, 0);
});

test('retrying a reply after registration retains the receipt and never resubmits the event', async t => {
  const f = await fixture(t); await f.configureEvents(); f.faults.reply = true;
  const call = await f.begin('assistant_event', reminder);
  await until(async () => !(await f.read()).busy);
  assert.match((await f.read()).error, /Fixture reply interrupted/);
  const event = (await f.readEvents()).events[0]; assert.ok(event);
  assert.equal(f.executions.get(id, 't-1', call).outcome, 'returned');
  await f.command({ action: 'retry', parent: f.parent(), profile: assistantProfileSchema.parse({}) });
  await f.complete(call);
  assert.deepEqual((await f.readEvents()).events.map(item => item.id), [event.id]);
  assert.ok(f.requests.at(-1).messages.some(item => item.role === 'tool' && item.toolCallId === call && JSON.parse(item.content).eventId === event.id));
});
