// Opt-in, paid integration test. Build Runtime first, then run with --run (or --run --ark).
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { unprotectConfiguration } from '@cardbush/platform/credentials';
import { createProductAgentTurnRequest } from '@cardbush/bush-product-agent';
import { createModelProvider, ModelProviderRegistry, toResponsesCreateParams } from '@cardbush/bush-provider-openai';
import { InMemoryRuntimeEventLog, InMemoryRuntimeHost, SessionStore, ToolRegistry } from '@cardbush/bush-runtime';

assert(process.argv.includes('--run'), 'Pass --run to make paid requests to DeepSeek.');
const path = process.env.BUSH_LIVE_MODEL_CONFIG_PATH || join(process.env.APPDATA, 'cardbush/product-host/config/models.json');
const config = unprotectConfiguration(JSON.parse(await readFile(path, 'utf8')));
const origin = process.argv.includes('--ark') ? 'https://ark.cn-beijing.volces.com' : 'https://api.deepseek.com';
const model = config.models.find(m => m.apiKey && /deepseek/i.test(m.model) &&
  (!process.env.BUSH_LIVE_MODEL_ID || m.id === process.env.BUSH_LIVE_MODEL_ID) &&
  new URL(m.baseURL || m.baseUrl).origin === origin);
assert(model, 'Configure a DeepSeek model on ' + origin);
const log = (...args) => console.log(new Date().toISOString().slice(11, 23), ...args);
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const wire = [], requests = [], usage = [], projections = [];
function checkExecutionCatalog(tools) {
  const names = tools.map(t => t.name ?? t.function?.name);
  for (const name of ['exec', 'wait']) assert.equal(names.filter(n => n === name).length, 1, name);
  for (const retired of ['run_tools', 'await']) assert.ok(!names.includes(retired), retired);
  const wait = tools.find(t => t.name === 'wait' || t.function?.name === 'wait');
  const schema = wait.inputSchema ?? wait.parameters ?? wait.function?.parameters;
  assert.deepEqual(Object.keys(schema.properties), ['task_ids']);
  assert.deepEqual(schema.required, ['task_ids']);
}
const providers = new ModelProviderRegistry({ createProvider: options => createModelProvider({
  ...options, timeoutMs: 90000,
  fetch: async (url, init) => {
    const endpoint = new URL(url instanceof Request ? url.url : url);
    assert.equal(endpoint.origin, origin);
    const response = await fetch(url, init);
    if (/\/(responses|chat\/completions)$/.test(endpoint.pathname)) {
      const { input, messages, previous_response_id, ...params } = JSON.parse(init.body);
      checkExecutionCatalog(params.tools);
      wire.push({ status: response.status, prefix: (input ?? messages).map(digest), params: digest(params),
        previous: previous_response_id });
      log('HTTP', endpoint.pathname, response.status, previous_response_id ? 'continuation' : 'full', wire.at(-1).prefix.length);
    }
    return response;
  },
}) });
const { binding } = providers.upsert({ protocol: 'bush.provider_binding_config.v1', bindingId: 'live-exec',
  adapter: model.apiProtocol, apiKey: model.apiKey, baseURL: model.baseURL || model.baseUrl, defaultHeaders: {} });
assert(binding);
const provider = {
  countInputTokens: (...args) => providers.countInputTokens(...args),
  estimateInputTokens: (...args) => providers.estimateInputTokens(...args),
  async *stream(request, options) {
    assert(requests.length < 20, 'Live request budget reached');
    const sent = toResponsesCreateParams(request, { baseURL: model.baseURL || model.baseUrl });
    const row = { turnId: request.turnId, wake: request.metadata.peerMessageWake === true,
      prefix: request.messages.map(digest), params: digest(request.tools), expected: sent.input.map(digest) };
    requests.push(row);
    checkExecutionCatalog(request.tools);
    log('request', requests.length, requests.at(-1).wake ? 'automatic' : 'foreground', request.messages.length);
    for (const name of ['conversation_preferences', 'source_preference', 'individuation_preference', 'delivery_guidance']) {
      const count = request.messages.filter(m => m.role === 'user' && m.visibility === 'internal' && m.name === name).length;
      assert.equal(count, 1, `Expected one ${name} on request ${requests.length}`);
    }
    if (requests.length === 1) log('tools', request.tools.map(t => t.name));
    for await (const event of providers.stream(request, { ...options, onInputProjection(input) {
      projections.push({ prefix: input.inputDigests, params: digest(input.parameterDigests), transport: input.transport });
      options?.onInputProjection?.(input);
    } })) {
      if (event.kind === 'response_started') row.responseId = event.providerResponseId;
      if (event.kind === 'usage') {
        usage.push(event);
        log('usage', JSON.stringify({ request: requests.length, wake: row.wake, continuation: !!wire.at(-1)?.previous,
          input: event.inputTokens, cached: event.cachedInputTokens ?? 0, output: event.outputTokens }));
      }
      if (event.kind === 'response_failed') log('provider error', event.code);
      yield event;
    }
  },
};

const root = await mkdtemp(join(tmpdir(), 'cardbush-live-exec-'));
const work = join(root, 'fixture'), sessionId = randomUUID();
const registry = new ToolRegistry(), sessions = new SessionStore(), eventLog = new InMemoryRuntimeEventLog();
const host = new InMemoryRuntimeHost({ dataRoot: root, toolRegistry: registry, sessionStore: sessions, eventLog, provider, maxAttempts: 1 });
const tools = registry.definitions().filter(t => ['read_file', 'terminal_exec', 'exec', 'wait', 'summary_for_user'].includes(t.name));
const shell = process.platform === 'win32' ? 'powershell' : 'posix';
const token = () => randomUUID().slice(0, 8);
const left = token(), right = token(), waited = token(), late = token();
const turns = () => sessions.snapshot(sessionId)?.turns ?? [];
const calls = turn => turn.messages.flatMap(({ message }) => message.toolCalls ?? []);
const replies = turn => turn.messages.filter(({ message: m }) => m.role === 'assistant' && m.content).map(x => x.message.content);
const notifications = turn => turn.messages.filter(({ message: m }) => m.name === 'background_tool_result');
const receipt = (turn, call) => JSON.parse(turn.messages.find(({ message: m }) => m.toolCallId === call.id).message.content.split('\n\n')[0]);
async function turn(userText) {
  const request = createProductAgentTurnRequest({ sessionId, turnId: randomUUID(), requestId: randomUUID(), messageId: randomUUID(),
    createdAt: new Date().toISOString(), model: model.model, providerBinding: binding, timeZone: 'Asia/Shanghai', uiLanguage: 'en',
    desktopConversation: true, workspaceDir: work, tools, permissionMode: 'all_free', planEnabled: false,
    individuation: { habits: false, predictions: false }, maxContextTokens: model.maxContextTokens ?? 100000,
    maxOutputTokens: 4096, userText });
  const result = await host.runSessionTurn(request, { signal: AbortSignal.timeout(120000) });
  assert.equal(result.payload.status, 'completed', String(result.payload.reason));
  const saved = turns().find(t => t.turnId === request.turnId);
  log('committed', calls(saved).map(c => c.name), 'notices', notifications(saved).length);
  return saved;
}
function checkChain(records) {
  for (const [i, record] of records.entries()) if (i) {
    const previous = records[i - 1];
    assert.equal(record.params, previous.params, 'Parameter change at request ' + (i + 1));
    assert.deepEqual(record.prefix.slice(0, previous.prefix.length), previous.prefix, 'Prefix break at request ' + (i + 1));
  }
  return records.length - 1;
}

try {
  await mkdir(work);
  await writeFile(join(work, 'left.txt'), left);
  await writeFile(join(work, 'right.txt'), right);
  for (const [name, marker] of [['waited', waited], ['late', late]]) {
    await writeFile(join(work, name + '.cjs'), `
      const timer = setInterval(() => {
        if (!require('node:fs').existsSync('${name}.release')) return;
        console.log('${marker}');
        clearInterval(timer);
      }, 50);
      setTimeout(() => process.exit(2), 100000).unref();
    `);
  }
  // Restrict the provider to two fixture reads and two prewritten local commands.
  const allowed = new Set(['left.txt', 'right.txt'].map(file => join(work, file)));
  const commands = new Set(['node waited.cjs', 'node late.cjs']);
  const executed = [];
  for (const name of ['read_file', 'terminal_exec']) {
    const tool = registry.resolve(name), decode = tool.decodeInput, execute = tool.execute;
    tool.decodeInput = args => {
      const input = decode(args);
      if (name === 'read_file') assert.ok(allowed.has(resolve(work, input.path)));
      else {
        assert.ok(commands.has(input.command));
        assert.equal(resolve(work, input.cwd), work);
        assert.equal(input.shell, shell);
        assert.ok(!input.writePaths && !input.additionalPermissions);
      }
      return input;
    };
    tool.execute = context => {
      executed.push(name === 'read_file' ? context.input.path : context.input.command);
      return execute(context);
    };
  }
  let releaseWait;
  eventLog.observe(event => {
    if (event.kind === 'tool_running') {
      log('running', event.payload.toolName);
      if (event.payload.toolName === 'wait') {
        releaseWait ??= delay(500).then(() => writeFile(join(work, 'waited.release'), ''));
      }
    }
  });
  log('model', model.model);
  const first = await turn('In this isolated test workspace, use one exec call to read left.txt and right.txt using tools.read_file. ' +
    'Return both file contents from the script. Omit the background option. Reply with both exact values.');
  const batch = calls(first).filter(c => c.name === 'exec');
  assert.equal(batch.length, 1);
  assert.equal(JSON.parse(batch[0].argumentsText).background, undefined);
  const aggregate = receipt(first, batch[0]);
  assert.equal(aggregate.calls, 2);
  assert.equal(aggregate.failed_calls, 0);
  assert.equal(aggregate.task_id, undefined);
  assert.equal(notifications(first).length, 0);
  assert.ok(!calls(first).some(c => c.name === 'wait'));
  for (const value of [left, right]) {
    assert.ok(JSON.stringify(aggregate.result).includes(value));
    assert.ok(replies(first).at(-1).includes(value));
  }

  const second = await turn('Run the next fixture via one exec with background:true. Inside exec return the result of awaiting ' +
    `tools.exec_command with command "node waited.cjs", cwd ".", shell "${shell}", yield_time_ms 30000. ` +
    'Immediately call wait once with the outer task_id. The fixture emits its random token after wait starts. Reply with the exact token.');
  const job = calls(second).filter(c => c.name === 'exec'), wait = calls(second).filter(c => c.name === 'wait');
  assert.equal(job.length, 1);
  assert.equal(JSON.parse(job[0].argumentsText).background, true);
  assert.equal(wait.length, 1);
  assert.ok(releaseWait);
  await releaseWait;
  const id = receipt(second, job[0]).task_id;
  assert.ok(id);
  assert.deepEqual(JSON.parse(wait[0].argumentsText).task_ids, [id]);
  assert.equal(receipt(second, wait[0]).wake_reason, 'task_completed');
  const [observed] = receipt(second, wait[0]).tasks;
  assert.equal(observed.task_id, id);
  assert.equal(observed.status, 'completed');
  assert.ok(!Object.hasOwn(observed, 'result'));
  assert.equal(notifications(second).length, 1);
  assert.equal(JSON.parse(notifications(second)[0].message.content).task_id, id);
  assert.ok(replies(second).at(-1).includes(waited));

  const launch = await turn(`Call exec_command directly once with command "node late.cjs", cwd ".", shell "${shell}", yield_time_ms 1. ` +
    'Keep the default exit notification. Reply STARTED as soon as it is running, without waiting. ' +
    'A later user turn releases the fixture. When a completion notification arrives, report its exact token without running the command again.');
  const start = calls(launch).filter(c => c.name === 'exec_command');
  assert.equal(start.length, 1);
  const running = receipt(launch, start[0]);
  assert.equal(running.state, 'running');
  assert.equal(running.result_delivery, 'automatic');
  assert.ok(running.completion_task_id);
  assert.ok(!calls(launch).some(c => c.name === 'wait'));
  assert.ok(replies(launch).at(-1).includes('STARTED'));
  assert.equal(notifications(launch).length, 0);
  const next = await turn('Reply only READY to confirm you can accept this separate user turn. Do not call tools or wait. Report the exit token when the pending notification arrives later.');
  assert.ok(replies(next).at(-1).includes('READY'));
  assert.notEqual(next.turnId, launch.turnId);
  assert.equal(turns().length, 4);
  assert.equal(notifications(next).length, 0);
  log('releasing process after new user turn');
  await writeFile(join(work, 'late.release'), '');
  for (let i = 0; i < 900 && turns().length < 5; i++) await delay(100);
  await delay(300);
  const history = turns();
  assert.equal(history.length, 5);
  const wake = history.at(-1);
  assert.equal(wake.status, 'completed');
  assert.ok(requests.some(r => r.turnId === wake.turnId && r.wake));
  assert.equal(new Set(requests.filter(r => r.wake).map(r => r.turnId)).size, 1);
  assert.equal(notifications(wake).length, 1);
  assert.deepEqual(notifications(wake)[0].metadata.taskResultReferences,
    [{ sessionId, taskId: running.completion_task_id, attempt: launch.turnId }]);
  assert.ok(notifications(wake)[0].message.content.includes(late));
  assert.ok(replies(wake).at(-1).includes(late));
  assert.deepEqual(history[2], launch);
  const toolNames = history.flatMap(calls).map(c => c.name);
  assert.ok(!toolNames.some(n => n === 'run_tools' || n === 'await'));
  assert.deepEqual(toolNames.filter(n => n === 'exec' || n === 'wait'), ['exec', 'exec', 'wait']);
  assert.equal(history.flatMap(notifications).length, 2);
  assert.deepEqual(calls(wake).filter(c => c.name !== 'summary_for_user').map(c => c.name), []);
  assert.equal(executed.length, 4);
  assert.deepEqual(executed.slice(2), ['node waited.cjs', 'node late.cjs']);
  const events = history.flatMap(t => host.events(sessionId, t.turnId));
  const observations = events.filter(e => ['cache_chain_observed', 'provider_input_observed'].includes(e.kind));
  const broken = observations.filter(({ payload: p }) => p.frozenPrefixBreak || p.parametersChanged || p.sharedPrefixMessages !== p.previousMessageCount);
  const sum = key => usage.reduce((n, u) => n + (u[key] ?? 0), 0);
  log('tokens', { input: sum('inputTokens'), cached: sum('cachedInputTokens'), output: sum('outputTokens') });
  log('delivery', { requests: requests.length, http: wire.length, turns: history.length, notices: history.flatMap(notifications).length,
    observations: observations.length, breaks: broken.length });
  assert.equal(wire.length, requests.length);
  assert.equal(usage.length, requests.length);
  assert.ok(wire.every(r => r.status === 200));
  assert.equal(observations.length, requests.length * 2);
  assert.equal(broken.length, 0);
  // Responses sends only the suffix when the provider holds the preceding response.
  // Check each complete projection, the exact transmitted items and the real anchor separately.
  assert.equal(projections.length, wire.length);
  const runtimePrefixChecks = checkChain(requests), providerPrefixChecks = checkChain(projections);
  for (const [i, sent] of wire.entries()) {
    assert.equal(sent.params, wire[0].params, 'Wire parameters changed at request ' + (i + 1));
    assert.deepEqual(sent.prefix, requests[i].expected, 'Unexpected transmitted items at request ' + (i + 1));
    assert.equal(projections[i].transport, sent.previous ? 'continuation' : 'full');
    if (sent.previous) {
      assert.equal(sent.previous, requests[i - 1].responseId, 'Wrong continuation anchor');
      assert.equal(requests[i].turnId, requests[i - 1].turnId);
    } else assert.deepEqual(sent.prefix, projections[i].prefix, 'Full wire prefix mismatch');
  }
  log('passed', { runtimePrefixChecks, providerPrefixChecks, continuations: wire.filter(r => r.previous).length });
} catch (error) {
  console.error(String(error.stack || error).replaceAll(model.apiKey, '[redacted]').slice(0, 1200));
  process.exitCode = 1;
} finally {
  await host.sendCommand({ kind: 'runtime.shutdown', payload: {} });
  await rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
}
