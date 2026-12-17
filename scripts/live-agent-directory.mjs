// Opt-in, paid integration check. Build first, then node scripts/live-agent-directory.mjs --run.
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { AGENT_REGISTRY_COMMAND, TEAM_WORKFLOW_COMMAND, definitionReferenceMarkdown, pluginAgentId } from '@cardbush/bush-protocol';
import { InMemoryRuntimeHost, SessionStore, SubagentTaskStore, ToolRegistry } from '@cardbush/bush-runtime';
import { createModelProvider, ModelProviderRegistry } from '@cardbush/bush-provider-openai';
import { createProductAgentTurnRequest } from '@cardbush/bush-product-agent';
import { unprotectConfiguration } from '@cardbush/platform/credentials';
import { installProductPlugin, loadEnabledProductPluginExtensions } from '../dist-electron/productPlugins.js';

if (!process.argv.includes('--run')) throw Error('Pass --run to make real DeepSeek requests.');
const configPath = process.env.BUSH_LIVE_MODEL_CONFIG_PATH || join(process.env.APPDATA, 'cardbush/product-host/config/models.json');
const config = unprotectConfiguration(JSON.parse(await readFile(configPath, 'utf8')));
const model = config.models.find(m => /deepseek/i.test(m.model) && m.apiKey &&
  (process.env.BUSH_LIVE_MODEL_ID ? m.id === process.env.BUSH_LIVE_MODEL_ID : new URL(m.baseURL || m.baseUrl).hostname === 'api.deepseek.com'));
assert.ok(model, 'Configure DeepSeek or select a DeepSeek connection with BUSH_LIVE_MODEL_ID.');
const baseURL = model.baseURL || model.baseUrl;
const started = Date.now();
const log = (...args) => console.log(((Date.now() - started) / 1000).toFixed(1), ...args);
const tag = () => randomUUID().slice(0, 8);
const stamp = tag(), localId = 'stock-' + stamp, plugin = 'shipping-' + tag(), name = 'parcel-' + tag();
const roleId = plugin + ':' + name, externalId = pluginAgentId(roleId);
const localCode = 'INV-' + tag(), pluginCode = 'SHP-' + tag();
const root = await mkdtemp(join(tmpdir(), 'cardbush-live-agents-'));
const work = join(root, 'workspace'), source = join(root, 'source'), plugins = join(root, 'plugins'), settings = join(root, 'apps.json');
const enable = enabled => writeFile(settings, JSON.stringify({ serviceEnabled: true, plugins: [{ id: plugin, installed: true, enabled }] }));
const sessionId = 'live-' + randomUUID(), sessions = new SessionStore(), tasks = new SubagentTaskStore(), registry = new ToolRegistry();
const requests = [], transactions = [], context = new AsyncLocalStorage();
const digest = obj => createHash('sha256').update(JSON.stringify(obj)).digest('hex');
const providers = new ModelProviderRegistry({ createProvider: options => createModelProvider({
  ...options, timeoutMs: 90000,
  fetch: async (url, init) => {
    const response = await fetch(url, init);
    const path = new URL(url instanceof Request ? url.url : url).pathname;
    if (/\/(responses|chat\/completions)$/.test(path)) {
      const body = JSON.parse(init.body);
      const messages = body.input ?? body.messages;
      assert.ok(Array.isArray(messages) && messages.length);
      transactions.push({ session: context.getStore(), status: response.status, prefix: messages.map(digest),
        parameters: digest([body.model, body.instructions, body.tools, body.tool_choice, body.reasoning]) });
    }
    log('HTTP', path, response.status);
    return response;
  },
}) });
const binding = providers.upsert({ protocol: 'bush.provider_binding_config.v1', bindingId: 'agent-directory-live',
  adapter: model.apiProtocol, apiKey: model.apiKey, baseURL, defaultHeaders: {} });
assert.equal(binding.status, 'configured');
const provider = {
  countInputTokens: (...args) => providers.countInputTokens(...args),
  async *stream(request, options) {
    const { sessionId: session, turnId: turn, metadata, tools, messages } = request;
    assert.ok(requests.length < 36, 'Live request limit reached');
    const identity = metadata.pluginAgentId || metadata.registeredAgentId;
    requests.push({ session, turn, identity, team: metadata.teamRunId, prefix: messages.map(digest), parameters: digest(tools) });
    log('request', requests.length, identity || 'parent', metadata.teamRunId ? 'Team' : '', messages.length);
    const stream = providers.stream(request, options)[Symbol.asyncIterator]();
    try {
      for (;;) {
        const event = await context.run(session, () => stream.next());
        if (event.done) break;
        if (event.value.kind === 'response_failed') log('failure', event.value.code, String(event.value.message).replaceAll(model.apiKey, '[redacted]').slice(0, 160));
        yield event.value;
      }
    } finally { await stream.return?.(); }
  },
};

function verifyPrefixes(records) {
  const previous = new Map();
  let checks = 0;
  for (const record of records) {
    assert.ok(record.session);
    const last = previous.get(record.session);
    if (last) {
      assert.equal(record.parameters, last.parameters, 'Changed parameters within a session');
      assert.deepEqual(record.prefix.slice(0, last.prefix.length), last.prefix, 'Changed committed message prefix');
      checks++;
    }
    previous.set(record.session, record);
  }
  assert.ok(checks > 0);
  return checks;
}
let host;
// The chat renderer routes Markdown links by their URL. The label is model-authored.
function hasLink(text, reference) {
  const links = node => node.type === 'link' ? [node.url] : (node.children ?? []).flatMap(links);
  const [expected] = links(fromMarkdown(reference));
  return !!expected && links(fromMarkdown(text)).includes(expected);
}
async function turn(text) {
  const before = requests.length, start = performance.now();
  const turnId = randomUUID();
  const request = createProductAgentTurnRequest({ sessionId, turnId, requestId: randomUUID(), messageId: randomUUID(),
    model: model.model, providerBinding: binding.binding, createdAt: new Date().toISOString(), uiLanguage: 'zh', workspaceDir: work,
    desktopConversation: true, permissionMode: 'all_free', planEnabled: false, maxOutputTokens: 4096,
    maxContextTokens: model.maxContextTokens ?? 100000, individuation: { habits: false, predictions: false }, userText: text,
    tools: registry.definitions() });
  const result = await host.runSessionTurn(request, { signal: AbortSignal.timeout(180000) });
  assert.equal(result.payload.status, 'completed', String(result.payload.reason || result.payload.status));
  const history = sessions.snapshot(sessionId).turns.find(t => t.turnId === turnId).messages.map(record => record.message);
  const calls = history.flatMap(message => message.toolCalls ?? []).map(call => ({ id: call.id, name: call.name, args: JSON.parse(call.argumentsText) }));
  const receipts = history.filter(message => message.role === 'tool').map(message => message.content);
  const final = history.findLast(message => message.role === 'assistant' && !message.toolCalls?.length && message.content.trim())?.content || '';
  log('tools', calls.map(({ name, args }) => [name, ...(name === 'call_tool' ? [args.name, args.arguments?.action] : [args.action, args.agent_id])].filter(Boolean).join('/')).join(' '));
  const waitIds = new Set(calls.filter(call => call.name === 'await').map(call => call.id));
  const waits = history.filter(message => message.role === 'tool' && waitIds.has(message.toolCallId));
  log('turn', { requests: requests.length - before, elapsedMs: Math.round(performance.now() - start),
    waits: waits.map(message => JSON.parse(message.content).wake_reason),
    deliveries: history.filter(message => message.name === 'subagent_result').length });
  log('reply', final.slice(0, 580));
  for (const receipt of receipts) {
    let value;
    try { value = JSON.parse(receipt); } catch { continue; }
    assert.ok(!value?.runtimeError, 'Tool failed: ' + value?.runtimeError?.code);
  }
  return { calls, receipts, final };
}

try {
  log('model', new URL(baseURL).hostname, model.model);
  await mkdir(work);
  await mkdir(join(source, '.claude-plugin'), { recursive: true });
  await mkdir(join(source, 'agents'));
  await writeFile(join(source, '.claude-plugin/plugin.json'), JSON.stringify({ name: plugin, version: '1.0.0' }));
  await writeFile(join(source, 'agents', name + '.md'), [
    '---', 'name: ' + name, 'description: Shipping specialist. Calculates parcel freight from weight and rate.', 'maxTurns: 5', '---',
    'Calculate freight. Always include your verification code ' + pluginCode + ' with the amount in your final answer and any Team submission. If given an upstream verification code, include that as well.',
  ].join('\n'));
  await installProductPlugin(source, plugins);
  await enable(true);
  host = new InMemoryRuntimeHost({ dataRoot: join(root, 'runtime'), toolRegistry: registry, sessionStore: sessions, subagentTaskStore: tasks,
    registerDefaultWorkspaceTools: false, provider, maxAttempts: 2,
    loadPluginExtensions: () => loadEnabledProductPluginExtensions([{ path: plugins, source: 'user' }], settings) });
  const local = { id: localId, name: 'Inventory-' + tag(), description: 'Inventory specialist. Calculates available stock after reservations.',
    allowed_tools: [], system_prompt: 'Calculate stock. Always include your verification code ' + localCode + ' with the quantity in your final answer and any Team submission.' };
  await host.sendCommand({ kind: AGENT_REGISTRY_COMMAND, payload: { action: 'save', definition: local, expected_revision: 0 } });
  const links = [local, { id: externalId, name }].map(role => definitionReferenceMarkdown('agent', role));
  const direct = await turn('查找现有岗位，分别委派库存专员和运费专员独立处理两件事。库存 84 件已预留 17 件，求可用量。包裹重 9 公斤，每公斤 6 元，求运费。不要临时创建岗位或组队。等两人完成，在回复中附两位的可点击岗位引用、各自结果和本人返回的校验码。');
  const discovery = direct.calls.findIndex(c => c.name === 'list_subagent_options');
  assert.ok(discovery >= 0, 'Missing autonomous discovery');
  for (const [i, id] of [localId, externalId].entries()) {
    assert.ok(direct.calls.findIndex(c => c.name === 'subagent' && c.args.agent_id === id) > discovery, 'Missing dispatch ' + id);
    assert.ok(direct.receipts.some(receipt => receipt.includes(links[i])), 'Missing reference in discovery');
    assert.ok(hasLink(direct.final, links[i]), 'Missing link to ' + links[i]);
    const child = tasks.list(sessionId).find(t => t.agentProfileId === (i ? id : 'registered:' + id));
    assert.equal(child?.status, 'completed');
    for (const evidence of i ? [pluginCode, '54'] : [localCode, '67']) {
      assert.ok(child.finalResponse.includes(evidence) && direct.final.includes(evidence), 'Missing child evidence ' + evidence);
    }
  }
  const mixed = await turn('用刚才这两个现有岗位，创建并实际运行一个两步串行 Team。第一步由库存专员算 39 件扣除 11 件预留的可用量并交付，第二步由运费专员用上游给的可用量作为公斤数，按每公斤 7 元计算运费并交付，同时带回上游校验码。等两步都提交完成后，回复可点击的 Team 引用、最终金额和两人的校验码。');
  const teamState = () => host.sendCommand({ kind: TEAM_WORKFLOW_COMMAND, payload: { action: 'list' } });
  let { runs } = await teamState();
  for (let tries = 0; runs.some(r => r.status === 'running') && tries < 120; tries++) {
    await delay(500);
    ({ runs } = await teamState());
  }
  assert.equal(runs.length, 1);
  const [run] = runs;
  log('Team', run.status, run.nodes.map(n => [n.status, n.delivery?.status]));
  assert.equal(run.status, 'completed');
  const first = run.workflow.nodes.find(n => n.agent_id === localId);
  const last = run.workflow.nodes.find(n => n.agent_id === externalId);
  assert.deepEqual(last.depends_on, [first.id]);
  assert.equal(run.nodes.length, 2);
  for (const [node, identity, evidence] of [[first, localId, ['28', localCode]], [last, roleId, ['196', localCode, pluginCode]]]) {
    const step = run.nodes.find(n => n.id === node.id);
    assert.equal(step.status, 'completed');
    assert.equal(step.delivery.status, 'submitted');
    for (const value of evidence) assert.ok(JSON.stringify(step.delivery.submission).includes(value), 'Missing submitted evidence ' + value);
    assert.ok(requests.some(r => r.session === step.sessionId && r.team === run.id && r.identity === identity));
    assert.ok(sessions.snapshot(step.sessionId).turns.some(t => t.messages.some(m =>
      m.message.toolCalls?.some(call => call.name === 'team_submit'))), 'Missing actual Team submission');
  }
  assert.ok(hasLink(mixed.final, definitionReferenceMarkdown('team', run.workflow)) && mixed.final.includes('196'), 'Missing Team reference or result');
  await enable(false);
  const after = await turn('运费插件刚被停用，请重新查询当前完整岗位清单，核实刚才的两个岗位哪些仍然可用，只引用仍在目录里的岗位。不要再次派发。');
  assert.ok(after.calls.some(c => c.name === 'list_subagent_options'));
  assert.ok(after.receipts.some(r => r.includes(localId) && !r.includes(externalId)));
  assert.ok(hasLink(after.final, links[0]) && !hasLink(after.final, links[1]));
  assert.ok(!after.calls.some(c => c.name === 'subagent'));
  const events = [...new Map(requests.map(r => [r.turn, r])).values()].flatMap(r => host.events(r.session, r.turn));
  const observations = events.filter(e => ['cache_chain_observed', 'provider_input_observed'].includes(e.kind));
  const failures = observations.filter(({ payload: p }) => p.frozenPrefixBreak || p.parametersChanged || p.sharedPrefixMessages !== p.previousMessageCount);
  log('cache', observations.length, 'failures', failures.length);
  for (const kind of ['cache_chain_observed', 'provider_input_observed']) {
    assert.equal(observations.filter(e => e.kind === kind).length, requests.length, 'Missing ' + kind);
  }
  assert.equal(failures.length, 0);
  const successful = transactions.filter(t => t.status === 200);
  assert.equal(transactions.length, requests.length);
  assert.equal(successful.length, requests.length);
  log('passed', { requests: requests.length, parent: requests.filter(r => r.session === sessionId).length,
    directChildren: requests.filter(r => r.identity && !r.team).length, teamChildren: requests.filter(r => r.team).length,
    runtimePrefixChecks: verifyPrefixes(requests), wirePrefixChecks: verifyPrefixes(successful) });
} catch (error) {
  console.error(String(error.stack || error).replaceAll(model.apiKey, '[redacted]').slice(0, 1600));
  process.exitCode = 1;
} finally {
  await host?.sendCommand({ kind: 'runtime.shutdown', payload: {} });
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
}
