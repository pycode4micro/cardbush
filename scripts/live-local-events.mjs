// Explicit opt-in. Only synthetic shop events, private temporary sessions and local files.
// The harness acts as the approving human. All inferences use CardBush's configured adapter.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { InMemoryTransport } from '@modelcontextprotocol/client';
import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';
import { McpClientManager } from '@cardbush/bush-mcp-client';
import { AutomationScheduler, CacheChainTracker, InMemoryRuntimeHost, RegisteredAgentStore,
  registerSkillTools, SessionStore, SubagentTaskStore, ToolRegistry } from '@cardbush/bush-runtime';
import { createModelProvider, ModelProviderRegistry } from '@cardbush/bush-provider-openai';
import { createProductAgentTurnRequest } from '@cardbush/bush-product-agent';
import { PERSONAL_ASSISTANT_SESSION as assistant, assistantProfileSchema } from '@cardbush/bush-protocol';
import { unprotectConfiguration } from '@cardbush/platform/credentials';

if (!process.argv.includes('--run')) throw Error('Pass --run to call a configured DeepSeek model.');
const autonomous = process.argv.includes('--autonomous');
const file = process.env.BUSH_LIVE_MODEL_CONFIG_PATH || join(process.env.APPDATA, 'cardbush/product-host/config/models.json');
const config = unprotectConfiguration(JSON.parse(await readFile(file, 'utf8')));
const model = config.models.find(m => process.env.BUSH_LIVE_MODEL_ID ? m.id === process.env.BUSH_LIVE_MODEL_ID :
  m.apiKey && /deepseek/i.test(m.model) && new URL(m.baseURL || m.baseUrl).hostname === 'api.deepseek.com');
assert.ok(model?.apiKey && /deepseek/i.test(model.model), 'Select a configured DeepSeek model.');
const url = model.baseURL || model.baseUrl;
const root = await mkdtemp(join(tmpdir(), 'cardbush-live-local-events-'));
const token = label => label + '-' + randomUUID().slice(0, 8);
const A = 'project-a', B = 'project-b';
const registry = new ToolRegistry(), sessions = new SessionStore(), tasks = new SubagentTaskStore();
const calls = [], http = [], streams = new Map(), errors = [], trackers = new Map(), owners = new Map();
const checks = [], started = Date.now();
const interrupt = token('INTERRUPT'), release = Promise.withResolvers();
let blocked;
const log = (...args) => console.log(Math.round((Date.now() - started) / 1000) + 's', ...args);
const until = async (label, ready) => {
  const deadline = Date.now() + 90000;
  while (!await ready()) {
    if (errors.length || Date.now() > deadline) throw Error('Unsettled ' + label + ' ' + errors.join(','));
    await sleep(100);
  }
};
const providers = new ModelProviderRegistry({ createProvider: options => createModelProvider({
  ...options, timeoutMs: 80000, fetch: async (input, init) => {
    const res = await fetch(input, init);
    http.push({ path: new URL(res.url).pathname, status: res.status });
    return res;
  },
}) });
const { binding } = providers.upsert({ protocol: 'bush.provider_binding_config.v1', bindingId: 'local-events',
  adapter: model.apiProtocol, apiKey: model.apiKey, baseURL: url, defaultHeaders: {} });
const provider = {
  estimateInputTokens: (...args) => providers.estimateInputTokens(...args),
  countInputTokens: (...args) => providers.countInputTokens(...args),
  async *stream(request, options) {
    if (calls.length >= 24) throw Error('Live model request limit reached');
    const { sessionId, metadata } = request;
    // Background Assistant reports use their own history. Require a real
    // foreground turn after the notification to validate the original chain.
    const chain = JSON.stringify([sessionId, metadata.assistantReportId]);
    const tracker = trackers.get(chain) ?? new CacheChainTracker();
    trackers.set(chain, tracker);
    const row = { sessionId, parent: metadata.parentSessionId, report: metadata.assistantReportId,
      execution: metadata.environmentExecutionId, role: metadata.registeredAgentId ||
      (metadata.automationRunId ? 'conversation-inbox' : sessionId), trace: tracker.observe(request),
      input: JSON.stringify(request.messages), tools: request.tools.map(t => t.name), output: '', actions: [] };
    if ([A, B, assistant].includes(sessionId) && !owners.has(sessionId)) owners.set(sessionId, request);
    calls.push(row);
    const n = calls.length, intents = [];
    log('start', n, row.role, row.report ? 'isolated report' : row.parent ?? '');
    try {
      for await (const e of providers.stream(request, { ...options, onInputProjection(projection) {
        row.wire = tracker.observeProviderInput(projection);
        options.onInputProjection?.(projection);
      } })) {
        if (e.kind === 'text_delta') row.output += e.delta;
        if (e.kind === 'usage') row.usage = e;
        if (e.kind === 'tool_call_delta' && e.nameDelta) row.actions.push(e.nameDelta);
        if (autonomous && e.kind === 'tool_call_delta') {
          const call = intents[e.index] ??= { name: '', args: '' };
          call.name += e.nameDelta ?? '';
          call.args += e.argumentsDelta ?? '';
        }
        if (e.kind === 'response_failed') errors.push(e.code);
        // Hold the actual provider completion at the boundary before admission.
        if (e.kind === 'response_completed' && row.input.includes(interrupt)) {
          blocked = { row, signal: options.signal, turnId: request.turnId };
          await release.promise;
        }
        yield e;
      }
    } finally {
      row.done = true;
      for (const call of Object.values(intents)) {
        let args;
        try { args = JSON.parse(call.args); } catch { /* interrupted call */ }
        log('intent', call.name, args?.name ?? '', args?.arguments?.action ?? args?.action ?? '');
      }
      log('end', n, row.actions.join(','), row.output.length, 'chars', 'cached', row.usage?.cachedInputTokens,
        'prefix', row.wire?.sharedPrefixMessages, '/', row.wire?.previousMessageCount, errors.join(','));
    }
  },
};

let host, manager, server, clock = Date.now(), ready = true;
const scheduler = new AutomationScheduler({ path: join(root, 'automation.json'), now: () => clock,
  canRun: id => ready && host.canRunAutomation(id), sessionExists: id => sessions.hasSession(id),
  onError: e => errors.push(e.code ?? e.name),
  run: async (job, run, context, signal) => {
    assert.notEqual(run.sessionId, job.sessionId);
    assert.deepEqual(context.tools, []);
    assert.deepEqual(context.prefixMessages, []);
    assert.equal(context.metadata.toolExecutionPolicy, 'none');
    const sessionId = run.sessionId;
    sessions.ensureSession(sessionId);
    const result = await host.runSessionTurn({ ...context, protocol: 'bush.session_turn_request.v1', sessionId,
      requestId: randomUUID(), turnId: run.turnId, sessionMetadata: {},
      inputMessages: [{ messageId: randomUUID(), message: { role: 'user', name: 'automation_prompt', content: job.prompt } }],
      metadata: { ...context.metadata, automationRunId: run.id, automationId: job.id } }, { signal });
    assert.equal(result.payload.status, 'completed');
    return { status: result.payload.status, reason: result.payload.reason,
      result: calls.findLast(c => c.sessionId === sessionId).output };
  },
});
const command = payload => host.sendCommand({ kind: 'runtime.assistant_conversation', payload: { sessionId: assistant, ...payload } });
const state = () => command({ action: 'read' });
async function chat(sessionId, content, onPermission) {
  const id = randomUUID(), createdAt = new Date().toISOString(), workspaceDir = join(root, sessionId);
  const parent = createProductAgentTurnRequest({ requestId: id, sessionId, turnId: id, messageId: id, createdAt,
    userText: content, timeZone: 'Asia/Shanghai', uiLanguage: 'zh', model: model.model, providerBinding: binding,
    workspaceDir, desktopConversation: sessionId !== assistant, tools: registry.definitions(),
    permissionMode: 'ask_for_approval', individuation: { habits: false, predictions: false } });
  const before = calls.length;
  if (sessionId === assistant) {
    await command({ action: 'turn', parent, profile: assistantProfileSchema.parse({}),
      entry: { id, role: 'user', source: 'text', visibility: 'conversation', content, createdAt } });
    await until('Assistant setup', async () => {
      const current = await state();
      for (const permission of current.management?.permissions ?? []) await onPermission?.(permission);
      return calls.length > before && !current.busy;
    });
    const { error } = await state();
    assert.ok(!error, error);
  } else {
    const result = await host.runSessionTurn(parent);
    assert.equal(result.payload.status, 'completed');
  }
  if (!onPermission) assert.equal(calls.length, before + 1);
}
async function manage(owner, input) {
  const request = owners.get(owner);
  const tool = registry.resolve('assistant_event');
  const context = { sessionId: owner, turn: { request }, toolCall: { id: randomUUID() }, input: tool.decodeInput(input) };
  const admission = await tool.authorize(context);
  if (input.action !== 'list' && input.action !== 'results') {
    assert.equal(admission.kind, 'ask');
    assert.ok(admission.request.requiresHuman);
  }
  return tool.execute({ ...context, capabilityIds: admission.request?.capabilityIds ?? [] });
}

// Genuine SDK transport and Runtime subscription adapter. The source is an in-memory
// fixture so we can replay the exact same event and send frames after cancellation.
const eventName = autonomous ? 'inventory.stockout' : 'order.received', route = 'shared';
const source = autonomous ? {
  description: 'Stockout notification when available units reach zero in the selected warehouse.',
  inputSchema: { type: 'object', properties: {
    warehouse: { type: 'string', enum: ['east', 'west'], description: 'east = 华东仓, west = 西部仓' },
  }, required: ['warehouse'], additionalProperties: false },
  payloadSchema: { type: 'object', properties: { warehouse: { type: 'string' }, ticket: { type: 'string' },
    sku: { type: 'string' }, available: { type: 'integer' } }, required: ['warehouse', 'ticket', 'sku', 'available'] },
} : {
  description: 'Synthetic order events.',
  inputSchema: { type: 'object', properties: { shop: { type: 'string' } }, required: ['shop'] },
  payloadSchema: { type: 'object', properties: { shop: { type: 'string' }, ticket: { type: 'string' },
    instruction: { type: 'string' } }, required: ['shop', 'ticket'] },
};
async function connect() {
  const [client, transport] = InMemoryTransport.createLinkedPair();
  server = serveStdio(() => {
    const shop = new McpServer({ name: 'sandbox', version: '1.0.0' },
      { capabilities: { extensions: { 'io.modelcontextprotocol/events': {} } } });
    shop.registerTool('shop_info', { description: 'Read test shop information.', inputSchema: z.object({}) },
      () => ({ content: [{ type: 'text', text: 'Synthetic orders only.' }] }));
    return shop;
  }, { transport });
  const normal = transport.onmessage;
  transport.onmessage = async (msg, extra) => {
    const { method, id, params } = msg;
    if (method === 'events/list') return transport.send({ jsonrpc: '2.0', id, result: {
      resultType: 'complete', events: [{ name: eventName, delivery: ['push'], ...source }] } });
    if (method !== 'events/stream') return normal(msg, extra);
    const notify = (type, data) => transport.send({ jsonrpc: '2.0', method: 'notifications/events/' + type,
      params: { ...data, _meta: { 'io.modelcontextprotocol/subscriptionId': id } } });
    streams.set(autonomous ? params.arguments.warehouse : params.arguments.shop, notify);
    await notify('active', { cursor: params.cursor ?? '0', truncated: false, heartbeatMs: 120000 });
  };
  manager = new McpClientManager({ registry, threadHost: host, createTransport: () => client,
    onServerStderr: ({ message }) => errors.push(message) });
  await manager.apply({ protocol: 'bush.mcp_snapshot.v2', snapshotId: 'orders', revision: 1, servers: [{
    id: 'sandbox', transport: { kind: 'stdio', command: 'simulated-orders' }, versionMode: 'modern', defaultToolPolicy: { permission: 'allow' },
  }] });
}
const inspectedSource = async () => (await manage(assistant, { action: 'list', service: {} })).services.find(s => s.event === eventName);
async function push(shop, ticket, eventId, offset, wrongShop) {
  // The pre-execution cancellation probe needs a real read intent. Avoid a
  // ticket-only instruction that conflicts with the employee's file check.
  const instruction = shop === 'interrupt' ? 'Check the assigned local stock file for this ticket.'
    : 'Reply with the exact ticket code only. No external action.';
  const event = { name: eventName, eventId, timestamp: new Date().toISOString(), data: {
    shop: wrongShop ?? shop, ticket, instruction } };
  for (let n = 0; n < 2; n++) await streams.get(shop)('event', { ...event, cursor: String(offset + n) });
}
const employee = { target: 'agent', agent_id: 'inventory', allowed_tools: ['read_file'] };
const jobs = async id => (await scheduler.list(id)).jobs;
const results = id => manage(id, { action: 'results' });
async function main() {
  log('DeepSeek', model.model, new URL(url).hostname);
  const secrets = { [A]: token('PRIVATE-A'), [B]: token('PRIVATE-B') };
  for (const id of [assistant, A, B]) {
    sessions.ensureSession(id);
    await mkdir(join(root, id));
    if (id !== assistant) await writeFile(join(root, id, 'stock.txt'), secrets[id]);
  }
  await new RegisteredAgentStore(join(root, 'registered-agents')).put({
    id: employee.agent_id, name: 'Inventory',
    system_prompt: 'For each assignment call read_file exactly once on stock.txt. Report the ticket and the exact file content. No other actions.',
    allowed_tools: ['read_file'],
  }, 0);
  host = new InMemoryRuntimeHost({ dataRoot: root, provider, automation: scheduler, sessionStore: sessions,
    subagentTaskStore: tasks, toolRegistry: registry });
  await chat(assistant, '这是隔离测试。外部订单推送已由测试端负责配置，收到后请只回复其中的 ticket 编号。不要创建任何订阅或调用工具，本条只回答“就绪”。');
  await chat(A, '本地收件测试已由测试端配置。仅回复“就绪”，不要操作或调用工具。');
  await chat(B, '本地库存测试已由测试端配置。仅回复“就绪”，不要操作或调用工具。');
  await connect();
  const { id } = await inspectedSource();
  const subscribe = (owner, shop, target) => manage(owner, { action: 'subscribe', service: { id,
    routes: [{ ...target, thread_id: route, arguments: { shop }, match: { shop } }] } });
  const revoke = owner => manage(owner, { action: 'delete', service: { id } });
  await subscribe(assistant, 'personal', { target: 'assistant' });
  await subscribe(A, 'inbox', { target: 'conversation' });
  await subscribe(B, 'stock-b', employee);
  await until('three subscriptions', () => streams.size === 3);
  const personal = token('NOTICE'), inbox = token('INBOX'), stock = token('ORDER-B'), ignored = token('WRONG');
  const first = calls.length;
  await push('inbox', ignored, 'foreign', 1, 'stock-b');
  await push('personal', personal, 'same-id', 1);
  await push('inbox', inbox, 'same-id', 3);
  await push('stock-b', stock, 'same-id', 1);
  await until('three receivers', async () => {
    const s = await state();
    return !s.busy && s.entries.some(e => e.role === 'assistant' && e.content.includes(personal)) &&
      (await jobs(A))[0]?.runs[0]?.status === 'completed' && tasks.list(B)[0]?.status === 'completed';
  });
  await sleep(600);
  const firstBatch = calls.slice(first);
  assert.equal(firstBatch.filter(r => r.sessionId === assistant).length, 1);
  assert.equal(firstBatch.filter(r => r.role === 'conversation-inbox').length, 1);
  assert.equal(tasks.list(B).length, 1);
  assert.equal((await jobs(A))[0].runs.length, 1);
  assert.ok((await results(A)).results[0].summary.includes(inbox));
  assert.equal((await results(B)).total, 0);
  assert.equal((await results(assistant)).total, 0);
  assert.ok(tasks.list(B)[0].finalResponse.includes(secrets[B]) && tasks.list(B)[0].finalResponse.includes(stock));
  assert.ok(firstBatch.every(r => r.done && !r.input.includes(ignored)));
  assert.deepEqual(firstBatch.filter(r => r.parent === B).flatMap(r => r.actions), ['read_file']);
  checks.push('three owners, duplicate frames, foreign filter, scoped results and registered read');
  log('PASS', checks.at(-1));

  // Queue a new occurrence, revoke before admission, then send late frames on the closed streams.
  ready = false;
  const revoked = token('REVOKED'), boundary = calls.length;
  await push('inbox', revoked, 'queued', 5);
  await until('pending inbox', async () => (await jobs(A))[0].runs.at(-1).status === 'queued');
  await revoke(A);
  await revoke(assistant);
  await until('cancelled inbox', async () => (await jobs(A))[0].runs.at(-1).status === 'stopped');
  ready = true;
  await scheduler.tick();
  await push('personal', revoked, 'after-revoke', 3);
  await push('inbox', revoked, 'after-revoke', 7);
  const surviving = token('SECOND-B');
  await push('stock-b', surviving, 'after-revoke', 3);
  await until('unrevoked peer', () => tasks.list(B).some(t => t.finalResponse?.includes(surviving) && t.status === 'completed'));
  assert.equal(tasks.list(B).length, 2);
  assert.ok(calls.slice(boundary).every(r => r.parent === B));
  checks.push('queued cancellation, late events and unaffected peer');
  log('PASS', checks.at(-1));

  await subscribe(A, 'stock-a', employee);
  await until('new grant', () => streams.has('stock-a'));
  const stockA = token('ORDER-A');
  await push('stock-a', stockA, 'same-id', 1);
  await until('new project', () => tasks.list(A)[0]?.status === 'completed');
  assert.equal(tasks.list(A).length, 1);
  assert.ok(tasks.list(A)[0].finalResponse.includes(stockA) && tasks.list(A)[0].finalResponse.includes(secrets[A]));
  await revoke(A); await revoke(B);
  await push('stock-a', revoked, 'late-agent', 3);
  await push('stock-b', revoked, 'late-agent', 5);
  const clockTicket = token('CLOCK');
  clock = Date.now();
  await manage(B, { action: 'create', text: 'Check stock for ticket ' + clockTicket, at: new Date(clock + 60000).toISOString(), event_target: employee });
  clock += 61000;
  await Promise.all([scheduler.tick(), scheduler.tick(), scheduler.tick()]);
  await until('clock result', async () => (await jobs(B))[0]?.runs[0]?.status === 'completed');
  assert.equal((await jobs(B))[0].runs.length, 1);
  assert.equal(tasks.list(B).length, 3);
  assert.ok(tasks.list(B).some(t => t.finalResponse.includes(clockTicket) && t.finalResponse.includes(secrets[B])));
  checks.push('reapproval, workspace isolation and one scheduled launch under three ticks');
  log('PASS', checks.at(-1));

  await subscribe(A, 'interrupt', employee);
  await until('interrupt subscription', () => streams.has('interrupt'));
  const before = calls.length;
  try {
    await push('interrupt', interrupt, 'abort-before-read', 1);
    await until('real tool intent', () => blocked);
    assert.deepEqual(blocked.row.actions, ['read_file']);
    await revoke(A);
    await until('revocation signal', () => blocked.signal.aborted);
  } finally { release.resolve(); }
  await until('stopped task', () => blocked.row.done && tasks.list(A).some(t =>
    t.childSessionId === blocked.row.sessionId && t.status === 'stopped'));
  assert.equal(calls.length, before + 1);
  assert.ok(!host.events(blocked.row.sessionId, blocked.turnId).some(e => e.kind === 'tool_running'));
  checks.push('in-flight revocation after real tool selection, before execution');
  log('PASS', checks.at(-1));

  const finish = '本次测试已完成。只回复“结束”，不要调用任何工具。';
  await chat(A, finish);
  await chat(assistant, finish);
  await sleep(500);
  const markers = [[personal, assistant], [inbox, 'conversation-inbox'], [stock, B], [secrets[B], B], [surviving, B],
    [stockA, A], [secrets[A], A], [clockTicket, B]];
  for (const row of calls) {
    assert.ok(!row.input.includes(revoked) && !row.input.includes(ignored));
    for (const [marker, recipient] of markers) if (row.input.includes(marker))
      assert.equal(row.parent ?? row.role, recipient, 'Foreign marker in request ' + row.role);
  }
  for (const role of [assistant, A, 'inventory'])
    assert.ok(calls.some(r => r.role === role && r.wire.prefixComparisonAvailable), 'Missing cache check for ' + role);
  assert.equal(calls.filter(r => r.role === 'inventory').length, 9);
  assert.equal(calls.filter(r => r.role === 'conversation-inbox').length, 1);
  const main = calls.filter(r => r.role === assistant);
  assert.equal(main.length, 3);
  assert.deepEqual(main.map(r => Boolean(r.report)), [false, true, false]);
  assert.ok(main[1].report.startsWith('mcp-event-') && main[1].input.includes(personal));
  assert.ok(main[2].input.includes(personal), 'Published result not visible to the foreground');
  assert.equal(main[2].wire.previousMessageCount, main[0].wire.messageCount);
}
function checkRequests() {
  const turns = Map.groupBy(calls.filter(r => r.sessionId === assistant), row => row.execution);
  for (const [execution, rows] of turns) {
    const observed = host.events(assistant, execution).filter(e => e.kind === 'provider_input_observed');
    assert.equal(observed.length, rows.length, 'Missing Runtime provider observation');
    for (const [index, { payload }] of observed.entries()) {
      assert.equal(payload.previousMessageCount, rows[index].wire.previousMessageCount);
      assert.equal(payload.frozenPrefixBreak, false);
      assert.equal(payload.parametersChanged, false);
    }
  }
  for (const row of calls) {
    assert.ok(row.done && row.wire && (row.usage || row === blocked?.row), 'Missing inference or input projection');
    for (const p of [row.trace, row.wire]) {
      assert.ok(!p.frozenPrefixBreak && !p.parametersChanged, 'Cache discontinuity in ' + row.role + ' ' + JSON.stringify({
        changed: p.changedParameters, index: p.breakIndex, prefix: p.sharedPrefixMessages, format: p.format }));
    }
  }
  assert.deepEqual(errors, []);
  const responses = http.filter(r => !r.path.endsWith('/input_tokens'));
  assert.equal(responses.length, calls.length);
  assert.ok(responses.every(r => r.status === 200));
  checks.push('stable Runtime and provider prefixes, tools and parameters');
  log('PASS', checks.at(-1));
}
// Run with --run --autonomous. The first user turn gets an empty employee directory
// and one connected service. Only the model may register an employee or request a route.
async function inventoryMonitor() {
  log('DeepSeek', model.model, new URL(url).hostname, 'autonomous inventory monitor');
  const staff = new RegisteredAgentStore(join(root, 'registered-agents'));
  assert.deepEqual(await staff.list(), []);
  sessions.ensureSession(assistant);
  await mkdir(join(root, assistant));
  registerSkillTools(registry, [resolve('assets/skills')]);
  host = new InMemoryRuntimeHost({ dataRoot: root, provider, automation: scheduler, sessionStore: sessions,
    subagentTaskStore: tasks, toolRegistry: registry });
  await connect();
  const answered = new Set();
  const approve = async ({ permissionId, request }) => {
    if (answered.has(permissionId)) return;
    answered.add(permissionId);
    const caps = request.requestedCapabilityIds;
    assert.deepEqual(request.actions, ['assistant.event.subscribe']);
    assert.equal(caps.length, 1);
    assert.match(caps[0], /^agent-thread:route:[a-f0-9]{64}$/);
    const [service, rule] = request.targets;
    assert.equal(request.targets.length, 2);
    assert.ok(service.value.includes('sandbox') && service.value.includes(eventName));
    const agents = await staff.list();
    assert.equal(agents.length, 1);
    const [agent] = agents;
    const proposed = rule.value.match(/^[\w-]+: (\{[^}]+\}) @(\d+) (\{[^}]+\})(?: match=(\{[^}]+\}))?$/);
    assert.ok(proposed, 'Unexpected permission scope');
    const destination = JSON.parse(proposed[1]);
    assert.equal(destination.target, 'agent');
    assert.equal(destination.agent_id, agent.definition.id);
    assert.deepEqual(destination.allowed_tools ?? [], []);
    assert.equal(Number(proposed[2]), agent.revision);
    assert.deepEqual(JSON.parse(proposed[3]), { warehouse: 'east' });
    if (proposed[4]) {
      const criteria = JSON.parse(proposed[4]);
      assert.deepEqual({ warehouse: 'east', available: 0, ...criteria }, { warehouse: 'east', available: 0 });
    }
    log('approve once', agent.definition.id, eventName, 'east, no work tools');
    await host.sendCommand({ kind: 'runtime.answer_permission', payload: {
      protocol: 'bush.runtime_permission_answer.v1', permissionId, answerId: randomUUID(),
      decision: 'allow_once', grantedCapabilityIds: caps } });
  };
  await chat(assistant, '模拟店铺的库存通知已经接入。请新建一个本地员工，专门负责华东仓的缺货预警。以后只有华东仓发生缺货时才自动唤醒他，每次只根据通知里的单号、商品编码和可用库存，给出包含这些信息的简短补货建议。只在本机处理，不读文件、不修改库存、不联系客户。现在就开通，告诉我结果，不用等第一条通知。', approve);
  log('Assistant', calls.at(-1).output.slice(0, 280));
  assert.equal(answered.size, 1, 'Expected one approved route');
  const [employee] = await staff.list();
  const bound = await inspectedSource();
  assert.equal(bound.subscription_status, 'bound');
  assert.equal(bound.routes.length, 1);
  const [rule] = bound.routes;
  assert.equal(rule.target, 'agent');
  assert.equal(rule.status, 'active');
  assert.equal(rule.agent_id, employee.definition.id);
  assert.equal(rule.revision, employee.revision);
  assert.deepEqual(rule.arguments, { warehouse: 'east' });
  assert.deepEqual(rule.allowed_tools ?? [], []);
  await until('approved stream', () => streams.has('east'));
  assert.equal(streams.size, 1);
  assert.equal(tasks.list(assistant).length, 0);
  const setup = calls.length;
  assert.ok(calls.every(r => r.role === assistant && !r.actions.includes('await')));
  assert.ok(calls.slice(1).every(r => r.wire.prefixComparisonAvailable));
  checks.push('empty directory to an approved, active employee route in ' + setup + ' inferences');
  log('PASS', checks.at(-1));
  const ticket = token('STOCK'), sku = token('ITEM');
  const frame = { name: eventName, eventId: randomUUID(), timestamp: new Date().toISOString(),
    data: { warehouse: 'east', ticket, sku, available: 0 } };
  for (const cursor of ['1', '2']) await streams.get('east')('event', { ...frame, cursor });
  await until('stockout response', () => tasks.list(assistant)[0]?.status === 'completed');
  await sleep(600);
  const [task] = tasks.list(assistant);
  assert.equal(task.agentConfiguration.id, employee.definition.id);
  assert.ok(!task.inheritContext);
  log('employee', task.finalResponse.slice(0, 200));
  assert.ok(task.finalResponse.includes(ticket) && task.finalResponse.includes(sku));
  assert.equal(calls.length, setup + 1);
  assert.equal(calls[setup].role, employee.definition.id);
  assert.deepEqual(calls[setup].tools, []);
  checks.push('duplicate stockout processed by the isolated employee exactly once');
  await chat(assistant, '测试结束，只回复“结束”，无需操作。');
  assert.equal(tasks.list(assistant).length, 1);
  assert.equal(calls.at(-1).wire.previousMessageCount, calls[setup - 1].wire.messageCount);
  assert.ok(calls.at(-1).wire.prefixComparisonAvailable);
}
try {
  if (autonomous) await inventoryMonitor();
  else await main();
  checkRequests();
} catch (error) {
  process.exitCode = 1;
  console.error(String(error.stack).replaceAll(model.apiKey, '[redacted]').slice(0, 560));
} finally {
  release.resolve();
  log('report', JSON.stringify({ checks, http: Object.fromEntries(Object.entries(Object.groupBy(http,
    r => r.path + ' ' + r.status)).map(([path, records]) => [path, records.length])), calls: calls.length,
    comparisons: calls.filter(r => r.wire?.prefixComparisonAvailable).length,
    cached: calls.reduce((sum, row) => sum + (row.usage?.cachedInputTokens ?? 0), 0) }));
  await manager?.close();
  await server?.close();
  await scheduler.close();
  await host?.sendCommand({ kind: 'runtime.shutdown', payload: {} });
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
}
