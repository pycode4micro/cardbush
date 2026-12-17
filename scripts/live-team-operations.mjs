// Opt-in integration check. The model chooses tools and the shop sends only fictional orders.
// --run --restart --explicit-team starts without roles, then recreates the host
// and MCP connection with the saved grants and a second batch of offline orders.
// --verify <report> and --usage <report> are offline.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { InMemoryTransport } from '@modelcontextprotocol/client';
import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';
import { McpClientManager } from '@cardbush/bush-mcp-client';
import { FileSessionEventPersistence, FileSubagentTaskPersistence, InMemoryRuntimeHost, SessionStore, SubagentTaskStore, ToolRegistry, registerSkillTools,
  RegisteredAgentStore, TeamWorkflowManager } from '@cardbush/bush-runtime';
import { createModelProvider, ModelProviderRegistry } from '@cardbush/bush-provider-openai';
import { createProductAgentTurnRequest } from '@cardbush/bush-product-agent';
import { PERSONAL_ASSISTANT_SESSION as sessionId, assistantProfileSchema } from '@cardbush/bush-protocol';
import { unprotectConfiguration } from '@cardbush/platform/credentials';

// Read only the recorded receipts. No model credentials or API requests are needed for verification.
function verify(r) {
  assert.ok(!r.budgetExhausted, 'Live call budget exhausted');
  assert.ok(r.finished && !r.timedOut && !r.errors.length && !r.assistantError, 'Run did not settle cleanly');
  assert.ok(r.approvals.some(a => a.decision === 'allow_once'), 'No authorized subscription');
  const expected = { stockout: 'inventory', pickup_overdue: 'shipping', return_due: 'returns' };
  const categories = Object.keys(expected).sort();
  const batches = r.restart ? 2 : 1;
  assert.deepEqual([...r.streams].sort(), Array(batches).fill(categories).flat().sort(), 'Unexpected stream selection');
  if (r.restart) {
    if (r.explicitTeam) {
      assert.equal(r.teams.length, 1, 'Expected one saved Team');
      assert.equal(new Set(r.runs.map(run => run.teamId)).size, 1);
      assert.ok(r.runs.every(run => run.event?.nodeId && run.workflow.nodes.length === 2));
    }
    assert.equal(r.restored.length, 3);
    for (const { kind, cursor } of r.restored) {
      assert.equal(cursor, kind === 'stockout' ? '2' : '1', 'Lost durable cursor for ' + kind);
    }
    assert.deepEqual(r.restored.map(s => s.kind).sort(), categories);
    assert.ok(r.events.slice(4).every(e => e.timestamp >= r.offline && e.timestamp <= r.restarted));
  }
  if (r.approvals.some(a => a.proposed)) {
    const proposed = r.approvals.flatMap(a => a.proposed ?? []);
    console.log('MODEL PROPOSAL', proposed, 'APPROVED', r.approvals.flatMap(a => a.accepted ?? []));
    assert.deepEqual(r.approvals.flatMap(a => a.accepted ?? []).sort(), Object.keys(expected).sort());
  }
  assert.equal(r.events.length, 4 * batches);
  assert.equal(r.runs.length, 3 * batches, 'Missing, unrelated or duplicate Team runs');
  const destinations = new Map();
  for (const [i, e] of r.events.entries()) {
    const runs = r.runs.filter(a => a.event?.eventId === e.eventId);
    if (e.data.kind === 'other') { assert.equal(runs.length, 0); continue; }
    assert.equal(runs.length, 1);
    const [run] = runs;
    assert.equal(run.status, 'completed');
    assert.equal(run.nodes.length, 2);
    // An employee route supplies node IDs. A whole-Team route must prove
    // the same two-step handoff through its saved dependency graph.
    const [employee, supervisor] = run.nodes;
    const byId = new Map(run.workflow.nodes.map(n => [n.id, n]));
    if (run.event.nodeId === undefined) {
      assert.equal(run.workflow.nodes.length, 2);
      assert.deepEqual(byId.get(employee.id)?.depends_on, []);
      assert.deepEqual(byId.get(supervisor.id)?.depends_on, [employee.id]);
    } else {
      assert.deepEqual([employee.id, supervisor.id], [run.event.nodeId, run.event.reportTo]);
    }
    const route = [run.teamId, byId.get(employee.id)?.agent_id, byId.get(supervisor.id)?.agent_id, run.event.route];
    if (destinations.has(e.data.kind)) assert.deepEqual(route, destinations.get(e.data.kind));
    else destinations.set(e.data.kind, route);
    if (r.roster) {
      assert.equal(run.event.nodeId, expected[e.data.kind]);
      assert.equal(run.event.reportTo, 'lead');
    }
    const calls = r.calls.filter(c => c.teamRunId === run.id);
    assert.ok(calls.length >= 2);
    if (r.restart && r.explicitTeam && e.data.kind === 'stockout')
      assert.ok(calls.some(c => c.role === route[1] && c.inventoryRead), 'Missing inventory file receipt');
    for (const c of calls) {
      assert.ok(c.received[i]?.order && c.received[i]?.event && c.received[i]?.deadline);
      assert.ok(c.received.every((tags, j) => i === j || !(tags.order || tags.event || tags.deadline)), 'Foreign order in model input');
    }
    for (const n of run.nodes) {
      assert.equal(n.status, 'completed');
      assert.equal(n.delivery.status, 'submitted');
      const text = n.delivery.submission.summary + '\n' + n.output;
      assert.ok([e.data.orderId, e.eventId, e.data.deadline].every(s => text.includes(s)), 'Incomplete handoff');
      const role = run.workflow.nodes.find(node => node.id === n.id)?.agent_id;
      assert.ok(role, 'Node has no registered employee');
      if (r.roster) assert.equal(role, n.id);
      const submissions = calls.filter(c => c.role === role).flatMap(c => c.actions).filter(a => a?.name === 'team_submit');
      assert.equal(submissions.length, 1, 'Expected one submission from ' + role);
    }
    console.log('PASS', e.data.kind, e.data.orderId, e.eventId, run.id);
  }
  assert.equal(new Set([...destinations.values()].map(d => d[1])).size, 3, 'Each exception must reach its own employee');
  assert.equal(new Set([...destinations.values()].map(d => d[2])).size, 1, 'Expected one shared supervisor');
}
// Keep provider usage independent of the verifier: failed setups are billable too.
// Non-Team calls may include discovery and follow-up, so do not spread them over orders.
function usage(r) {
  const sum = calls => {
    const measured = calls.map(c => c.usage).filter(u => Number.isFinite(u?.inputTokens) && Number.isFinite(u?.outputTokens));
    const tokens = field => measured.reduce((n, u) => n + u[field], 0);
    const input = tokens('inputTokens'), output = tokens('outputTokens');
    const cached = measured.length && measured.every(u => Number.isFinite(u.cachedInputTokens)) ? tokens('cachedInputTokens') : null;
    return { calls: calls.length, measured: measured.length, input, output, cached,
      uncached: cached === null ? null : input - cached,
      hitPercent: cached !== null && input ? Number((100 * cached / input).toFixed(2)) : null };
  };
  const outsideTeam = r.calls.filter(c => !c.teamRunId);
  const main = outsideTeam.filter(c => c.role === 'assistant');
  const firstEvent = r.events?.[0]?.timestamp;
  // Older runs lack a subscription timestamp. Comparing one run's first event
  // with another's activation silently moves a full model call across phases.
  return { model: r.model, started: r.started, finished: r.finished, all: sum(r.calls),
    ...(r.activated && { setupMs: Date.parse(r.activated) - Date.parse(r.started),
      setup: sum(outsideTeam.filter(c => c.at <= r.activated)),
      followUp: sum(outsideTeam.filter(c => c.at > r.activated)) }),
    ...(firstEvent && { firstEventMs: Date.parse(firstEvent) - Date.parse(r.started),
      beforeFirstEvent: sum(outsideTeam.filter(c => c.at <= firstEvent)),
      afterFirstEvent: sum(outsideTeam.filter(c => c.at > firstEvent)) }),
    firstAssistantRequest: sum(main.slice(0, 1)),
    assistantCloseout: sum(main.filter(c => c.closeout)),
    outsideTeam: sum(outsideTeam), team: sum(r.calls.filter(c => c.teamRunId)),
    ...(r.restarted && { teamBeforeRestart: sum(r.calls.filter(c => c.teamRunId && c.at < r.restarted)),
      teamAfterRestart: sum(r.calls.filter(c => c.teamRunId && c.at >= r.restarted)) }),
    runs: (r.runs ?? []).map(run => ({ eventId: run.event?.eventId, worker: run.event?.nodeId, status: run.status,
      ...sum(r.calls.filter(c => c.teamRunId === run.id)) })) };
}
if (['--verify', '--usage'].includes(process.argv[2])) {
  const recorded = JSON.parse(await readFile(process.argv[3], 'utf8'));
  if (process.argv[2] === '--verify') verify(recorded);
  else console.log(JSON.stringify(usage(recorded), null, 2));
  process.exit(0);
}
if (!process.argv.includes('--run')) throw Error('Pass --run to call a configured DeepSeek model.');
const path = process.env.BUSH_LIVE_MODEL_CONFIG_PATH || join(process.env.APPDATA, 'cardbush/product-host/config/models.json');
const config = unprotectConfiguration(JSON.parse(await readFile(path, 'utf8')));
const model = config.models.find(m => m.id === (process.env.BUSH_LIVE_MODEL_ID || config.defaultModelId));
assert.ok(model?.apiKey && /deepseek/i.test(model.model), 'Select a configured DeepSeek API-key model.');
const scrub = value => String(value).replaceAll(model.apiKey, '[redacted]');
const log = (...args) => console.log(new Date().toISOString().slice(11,19), ...args.map(scrub));
await mkdir(resolve('tmp'), { recursive: true });
const root = await mkdtemp(resolve('tmp/live-team-ops-'));
const workspace = join(root, 'workspace'), dataRoot = join(root, 'runtime');
await mkdir(workspace);
const restart = process.argv.includes('--restart');
const concise = process.argv.includes('--concise');
const dialog = process.argv.includes('--dialog');
const events = dialog || process.argv.includes('--events');
const roster = events || concise || process.argv.includes('--roster');
const explicitTeam = process.argv.includes('--explicit-team');
assert.ok(!explicitTeam || !roster, 'The explicit Team comparison starts without any saved roles or workflows.');
const prompt = events
  ? '模拟店铺已经连通，会主动推送订单异常事件。请把现有跨境运营值班组的三条值班规则作为一组订阅开通，缺货归库存、超时未揽收归物流、售后临期归售后，各自处理完单独交给主管复核。沿用现有岗位和职责，其他事件不接收。只留本地草稿，不联系客户，不改订单。'
  : concise
  ? '请帮已有的跨境运营值班组开通模拟店铺的订单异常订阅。缺货只通知库存，超时未揽收只通知物流，售后临期只通知售后，每单处理后交主管复核。岗位职责都已配好，这次只开通通知。只留本地草稿，不联系客户，不改订单。'
  : (roster
  ? '已连接的模拟店铺会主动推送订单异常。请让现有的跨境运营值班组从现在起长期自动接收这些通知。'
  : '请在已连接的模拟店铺里实际搭好并启用一个长期自动值班的跨境运营团队。') +
  '库存、物流、售后三个岗位分别负责缺货、超时未揽收、售后临期。每笔异常只交给对应岗位，处理后由主管单独复核。每单都要有处理建议和可直接使用的回复草稿，保留订单号、事件编号和截止时间。所有结果留在本机，不联系客户，不修改订单和库存。请实际开通，准备好就告诉我，不必等订单。';
const prompts = dialog ? ['帮我看看现在本机有哪些可以直接订阅的外部事件源，模拟店铺的订单异常有哪些种类？只查询，暂不开通。', prompt] : [prompt];
if (explicitTeam) prompts[0] = '请使用 CardBush 原生 Team 模式。' + prompts[0];
const inventoryMarker = 'SIM-POLICY-' + randomUUID().slice(0, 8);
if (explicitTeam && restart) {
  await writeFile(join(workspace, 'inventory.txt'), 'Inventory policy ' + inventoryMarker + ': restocking dates are not guaranteed.');
  prompts[0] += '只建一个四人 Team，三岗共用一名主管。订单信息由事件直接提供。缺货岗每次接单时还要读取当前工作区的 inventory.txt，引用其中的库存政策编号。其他岗位无需再查文件。';
}
const report = { model: model.model, provider: new URL(model.baseURL || model.baseUrl).host, roster, explicitTeam, prompts, restart, restored: [],
  http: [], httpFailures: [], calls: [], approvals: [], streams: [], events: [], errors: [], started: new Date().toISOString() };
const save = () => writeFile(join(root, 'report.json'), scrub(JSON.stringify(report, null, 2)));
log(root, report.model, report.provider);
const providers = new ModelProviderRegistry({ createProvider: options => createModelProvider({ ...options, timeoutMs: 120000,
  fetch: async (url, init) => {
    const res = await fetch(url, init);
    report.http.push(res.status);
    if (!res.ok) {
      const endpoint = new URL(res.url).pathname;
      report.httpFailures.push({ status: res.status,
        operation: endpoint.endsWith('/input_tokens') ? 'count' : endpoint.endsWith('/chat/completions') ? 'completion'
          : endpoint.endsWith('/responses') ? 'response' : 'other' });
    }
    return res;
  },
}) });
const binding = providers.upsert({ protocol: 'bush.provider_binding_config.v1', bindingId: 'live-ops',
  adapter: model.apiProtocol, apiKey: model.apiKey, baseURL: model.baseURL || model.baseUrl, defaultHeaders: {} });
assert.equal(binding.status, 'configured');
const provider = {
  estimateInputTokens: (...args) => providers.estimateInputTokens(...args),
  countInputTokens: (...args) => providers.countInputTokens(...args),
  async *stream(request, options) {
    if (report.calls.length >= (restart ? 64 : 42)) {
      report.budgetExhausted = true;
      throw Error('Live call budget exhausted');
    }
    const meta = request.metadata;
    const input = JSON.stringify(request.messages);
    const row = { n: report.calls.length + 1, at: new Date().toISOString(),
      inventoryRead: request.messages.some(m => m.role === 'tool' && m.content.includes(inventoryMarker)),
      role: meta.registeredAgentId || meta.agentRole || 'assistant', teamRunId: meta.teamRunId,
      closeout: request.messages.at(-1)?.name === 'assistant_round_limit' ? request.messages.at(-1).content : undefined,
      tools: request.tools?.map(t => t.name), received: report.events.map(e => ({
        order: input.includes(e.data.orderId), event: input.includes(e.eventId), deadline: input.includes(e.data.deadline),
      })), receipts: request.messages.filter(m => m.role === 'tool').slice(-3).map(m => String(m.content).slice(0, 1200)),
      actions: [], text: '' };
    report.calls.push(row);
    log('#' + row.n, row.role, 'start');
    try {
      for await (const e of providers.stream(request, { ...options, onInputProjection(projection) {
        (row.projections ??= []).push({ format: projection.format, toolsDigest: projection.parameterDigests.tools,
          messageCount: projection.inputDigests.length, transport: projection.transport });
        options?.onInputProjection?.(projection);
      } })) {
        if (e.kind === 'response_completed') row.finishReason = e.finishReason;
        if (e.kind === 'text_delta') row.text += e.delta;
        if (e.kind === 'tool_call_delta') {
          const call = row.actions[e.index] ??= { name: '', args: '' };
          call.name += e.nameDelta ?? '';
          call.args += e.argumentsDelta ?? '';
        }
        if (e.kind === 'usage') row.usage = e;
        if (e.kind === 'response_failed') row.error = [e.code, e.message];
        yield e;
      }
    } finally {
      row.end = new Date().toISOString();
      log('#' + row.n, row.actions.map(a => a.name).join(','), row.text.slice(0, 100), row.error || '');
    }
  },
};
if (roster) {
  const agents = new RegisteredAgentStore(join(dataRoot, 'registered-agents'));
  const roles = { inventory: 'Inventory', shipping: 'Logistics', returns: 'After-sales', lead: 'Supervisor' };
  const nodes = [];
  for (const [id, name] of Object.entries(roles)) {
    await agents.put({ id, name, system_prompt: 'You handle ' + name + ' for a simulated cross-border store.' }, 0);
    nodes.push({ id, agent_id: id, ...(id === 'lead' ? { depends_on: ['inventory', 'shipping', 'returns'] } : {}),
      prompt: (id === 'lead' ? 'Review the employee handoff.' : 'Handle the assigned order exception.') +
        ' Provide an action recommendation and a customer reply draft in Chinese. Include the order ID, event ID and deadline. Draft only.' });
  }
  const teams = new TeamWorkflowManager(agents, () => assert.fail(), { directory: join(dataRoot, 'teams') });
  try {
    await teams.configure({ action: 'save', definition: { id: 'operations', name: '跨境运营值班组', nodes }, expected_revision: 0 });
  } finally { await teams.close(); }
}
const shop = 'shop_sandbox', eventName = 'order.exception', extension = 'io.modelcontextprotocol/events';
const kinds = ['stockout', 'pickup_overdue', 'return_due', 'other'];
const history = new Map(kinds.map(kind => [kind, []]));
const streams = new Map();
let host, tasks, sessionsFile, tasksFile, manager, server, registry;
const command = (kind, payload) => host.sendCommand({ kind: 'runtime.' + kind, payload });
const assistant = payload => command('assistant_conversation', { sessionId, ...payload });
async function boot() {
  sessionsFile = new FileSessionEventPersistence({ root: join(dataRoot, 'sessions') });
  tasksFile = new FileSubagentTaskPersistence({ root: join(dataRoot, 'subagents') });
  registry = new ToolRegistry();
  const sessions = new SessionStore({ persistence: sessionsFile });
  sessions.ensureSession(sessionId);
  tasks = new SubagentTaskStore({ persistence: tasksFile });
  registerSkillTools(registry, [resolve('assets/skills')]);
  host = new InMemoryRuntimeHost({ dataRoot, provider, toolRegistry: registry, sessionStore: sessions,
    subagentTaskStore: tasks, durableSubagentTasks: true });
  const [client, transport] = InMemoryTransport.createLinkedPair();
  server = serveStdio(() => {
    const service = new McpServer({ name: shop, version: '1.0.0' }, { capabilities: { extensions: { [extension]: {} } } });
    service.registerTool('shop_info', { description: 'Read the simulated shop profile.', inputSchema: z.object({}) },
      () => ({ content: [{ type: 'text', text: 'Sandbox shop with synthetic orders only. No messages or order changes are possible.' }] }));
    return service;
  }, { transport });
  const normal = transport.onmessage;
  transport.onmessage = async (msg, extra) => {
    const { method, id, params } = msg;
    if (method === 'notifications/cancelled') return streams.delete(params.requestId);
    if (method === 'events/list') return transport.send({ jsonrpc: '2.0', id, result: { resultType: 'complete', events: [{
      name: eventName, delivery: ['push'], description: 'Order exceptions in the sandbox shop.',
      inputSchema: { type: 'object', properties: { kind: { type: 'string', enum: kinds } }, required: ['kind'], additionalProperties: false },
      payloadSchema: { type: 'object', required: ['orderId', 'kind', 'deadline'], properties: {
        orderId: { type: 'string' }, kind: { type: 'string' }, deadline: { type: 'string' }, detail: { type: 'string' },
      } },
    }] } });
    if (method !== 'events/stream') return normal(msg, extra);
    const kind = params.arguments.kind;
    const notify = (type, data) => transport.send({ jsonrpc: '2.0', method: 'notifications/events/' + type,
      params: { ...data, _meta: { 'io.modelcontextprotocol/subscriptionId': id } } });
    streams.set(id, { kind, notify });
    report.streams.push(kind);
    if (report.restarted) report.restored.push({ kind, cursor: params.cursor });
    if (kinds.slice(0, 3).every(expected => [...streams.values()].some(s => s.kind === expected)))
      report.activated ??= new Date().toISOString();
    log('stream', kind);
    await notify('active', { cursor: params.cursor ?? '0', truncated: false, heartbeatMs: 120000 });
    for (const event of history.get(kind).slice(Number(params.cursor ?? 0))) await notify('event', event);
  };
  manager = new McpClientManager({ registry, threadHost: host, createTransport: () => client,
    onServerStderr: ({ message }) => { report.errors.push(message); log(message); } });
  await manager.apply({ protocol: 'bush.mcp_snapshot.v2', snapshotId: 'shop', revision: 1, servers: [{
    id: shop, transport: { kind: 'stdio', command: 'simulated-shop' }, versionMode: 'modern', defaultToolPolicy: { permission: 'allow' },
  }] });
  assert.ok(manager.snapshot().servers[0].tools.some(t => t.remoteName === 'shop_info'), 'Mock shop unavailable');
}
async function close() {
  await manager?.close();
  await server?.close();
  await host?.sendCommand({ kind: 'runtime.shutdown', payload: {} });
  sessionsFile?.close();
  tasksFile?.close();
  streams.clear();
  manager = server = host = sessionsFile = tasksFile = undefined;
}
async function inject() {
  const details = ['Blue M jacket unavailable, replenishment unknown.', 'Parcel label created 52 hours ago. No carrier scan.',
    'Customer reported damaged packaging. One photo available. Return review due.', 'Catalog update only.'];
  const offset = report.events.length;
  for (const [i, kind] of kinds.entries()) {
    const e = { name: eventName, eventId: 'EV-' + randomUUID().slice(0, 8), timestamp: new Date().toISOString(),
      data: { orderId: 'SIM-' + randomUUID().slice(0, 8), kind, detail: details[i],
        deadline: new Date(Date.now() + (i+1)*3600000).toISOString() } };
    report.events.push(e);
  }
  // Each stream owns its cursor. Simulate a second delivery at a new cursor,
  // including a replay of the first order while the Runtime is offline.
  const batch = report.events.slice(offset);
  const deliveries = offset ? [report.events[0], ...batch] : [batch[0], ...batch];
  for (const e of deliveries) {
    const items = history.get(e.data.kind);
    const event = { ...e, cursor: String(items.length + 1) };
    items.push(event);
    for (const s of streams.values()) if (s.kind === e.data.kind) await s.notify('event', event);
  }
}
const answered = new Set();
async function answer(p) {
  if (answered.has(p.permissionId)) return;
  answered.add(p.permissionId);
  const req = p.request, caps = req.requestedCapabilityIds;
  const targets = req.targets?.map(t => t.value) || [];
  // This fake user may grant exactly the three requested sandbox categories.
  // Keep the entire proposal for an independent assessment of the model.
  const valid = req.actions?.length === 1 && req.actions[0] === 'assistant.event.subscribe' &&
    targets[0]?.includes(shop) && targets[0].includes(eventName) &&
    caps?.length && caps.every(c => c.startsWith('agent-thread:route:'));
  const proposed = valid ? targets.slice(-caps.length).map(value =>
    kinds.find(kind => value.includes(JSON.stringify({ kind }))) ?? null) : [];
  const approved = valid ? caps.filter((_, i) => proposed[i] && proposed[i] !== 'other') : [];
  const accepted = proposed.filter(kind => kind && kind !== 'other');
  const decision = approved.length ? 'allow_once' : 'deny';
  log(decision, req.actions, targets.join(' ').slice(0, 170));
  report.approvals.push({ decision, proposed, accepted, actions: req.actions, targets, reason: req.reason });
  await command('answer_permission', { protocol: 'bush.runtime_permission_answer.v1', permissionId: p.permissionId,
    answerId: randomUUID(), decision, grantedCapabilityIds: approved });
}
try {
  await boot();
  let turn = 0;
  async function ask() {
    const content = prompts[turn++];
    const id = randomUUID(), createdAt = new Date().toISOString();
    const parent = createProductAgentTurnRequest({ requestId: id, sessionId, turnId: id, messageId: id, createdAt,
      timeZone: 'Asia/Shanghai', uiLanguage: 'zh', userText: content, model: model.model, providerBinding: binding.binding,
      tools: registry.definitions(), workspaceDir: workspace, permissionMode: 'ask_for_approval', planEnabled: true,
      individuation: { habits: false, predictions: false },
      ...(model.reasoningEffort ? { reasoningEffort: model.reasoningEffort } : {}) });
    report.maxOutputTokens = parent.maxOutputTokens;
    await assistant({ action: 'turn', parent, profile: assistantProfileSchema.parse({}),
      entry: { id, role: 'user', source: 'text', visibility: 'conversation', content, createdAt } });
  }
  await ask();
  let quiet = 0, sent = 0, last = '';
  const end = Date.now() + (restart ? 480000 : 300000);
  while (Date.now() < end) {
    await sleep(400);
    const state = await assistant({ action: 'read' });
    for (const p of state.management?.permissions || []) await answer(p);
    report.entries = state.entries?.map(({ role, content }) => ({ role, content }));
    report.assistantError = state.error;
    report.tasks = tasks.list(sessionId).map(({ taskId, status, finalResponse, errorMessage }) => ({ taskId, status, finalResponse, errorMessage }));
    const { teams, runs } = await command('team_workflow', { action: 'list' });
    report.teams = teams;
    report.runs = runs;
    const status = JSON.stringify([state.busy, report.tasks.map(t => t.status), teams.length, runs.map(r => r.status)]);
    if (status !== last) { log(status); last = status; }
    const busy = state.busy || report.calls.some(c => !c.end) || report.tasks.some(t => ['queued','running','waiting'].includes(t.status))
      || runs.some(r => ['queued','running'].includes(r.status));
    quiet = busy ? 0 : quiet + 1;
    if (!sent && streams.size && (quiet >= 4 || streams.size >= 3)) {
      sent = Date.now();
      await inject();
      quiet = 0;
    }
    await save();
    if (report.budgetExhausted) break;
    if (quiet >= 12 && (!sent || Date.now() - sent > 9000)) {
      if (restart && !report.restarted && sent && report.activated && runs.length === 3 &&
          runs.every(run => run.status === 'completed') && !state.error) {
        await close();
        report.offline = new Date().toISOString();
        await inject();
        report.restarted = new Date().toISOString();
        log('restoring saved subscriptions and catching up offline orders');
        await boot();
        sent = Date.now();
        quiet = 0;
        continue;
      }
      if (turn === prompts.length || sent) break;
      quiet = 0;
      await ask();
    }
  }
  report.timedOut = Date.now() >= end;
  report.finished = new Date().toISOString();
  log('finished', report.http, report.assistantError || '', report.entries?.at(-1)?.content?.slice(0, 240));
} catch (e) {
  report.errors.push(e.stack);
  log(e.stack);
  process.exitCode = 1;
} finally {
  await save();
  await close();
}
if (!process.exitCode) verify(report);
