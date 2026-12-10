// Opt-in check against the configured APIs. All task facts are isolated fixtures.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { ModelProviderRegistry, createModelProvider } from '@cardbush/bush-provider-openai';
import { PERSONAL_ASSISTANT_SESSION as sessionId, assistantProfileSchema } from '@cardbush/bush-protocol';
import { unprotectConfiguration } from '@cardbush/platform/credentials';
import { AssistantConversation } from '../packages/bush-runtime/dist/assistantConversation.js';
import { ConversationJournal } from '../packages/bush-runtime/dist/conversationJournal.js';

if (!process.argv.includes('--run')) throw Error('Pass --run to call the configured model APIs.');
const configPath = resolve(process.env.BUSH_LIVE_MODEL_CONFIG_PATH ??
  join(process.env.APPDATA ?? '', 'cardbush/product-host/config/models.json'));
const configBytes = await readFile(configPath);
const config = unprotectConfiguration(JSON.parse(configBytes));
const quotaModel = config.models.find(model => process.env.BUSH_LIVE_QUOTA_MODEL_ID
  ? model.id === process.env.BUSH_LIVE_QUOTA_MODEL_ID : model.model === 'gpt-6.2-sol');
const availableModel = config.models.find(model => process.env.BUSH_LIVE_MODEL_ID
  ? model.id === process.env.BUSH_LIVE_MODEL_ID : model.id === config.defaultModelId && /deepseek/i.test(model.model))
  ?? config.models.find(model => !process.env.BUSH_LIVE_MODEL_ID && /deepseek/i.test(model.model));
assert.ok(quotaModel?.apiKey && availableModel?.apiKey && quotaModel.id !== availableModel.id, 'Configure two distinct models.');

const records = [];
const providers = new ModelProviderRegistry({ createProvider: providerConfig => createModelProvider({
  ...providerConfig,
  timeoutMs: 90_000,
  fetch: async (input, init) => {
    const record = records.at(-1);
    const response = await globalThis.fetch(input, init);
    record.httpStatuses.push(response.status);
    return response;
  },
}) });
function bind(model, bindingId) {
  return providers.upsert({ protocol: 'bush.provider_binding_config.v1', bindingId, adapter: model.apiProtocol,
    apiKey: model.apiKey, baseURL: model.baseURL || model.baseUrl, defaultHeaders: {} }).binding;
}
const depleted = bind(quotaModel, 'live-quota'), available = bind(availableModel, 'live-available');
const profile = assistantProfileSchema.parse({});
const base = { protocol: 'bush.session_turn_request.v1', requestId: 'fixture-initial', sessionId, turnId: 'fixture-turn',
  model: quotaModel.model, providerBinding: depleted, permissionMode: 'ask_for_approval', tools: [],
  prefixMessages: [], inputMessages: [], metadata: { uiLanguage: 'zh', individuation: { habits: false, predictions: false } } };
const directory = await mkdtemp(join(tmpdir(), 'cardbush-live-recovery-'));
const journal = new ConversationJournal(directory);
const createdAt = new Date().toISOString();
const cases = ['R38952', 'R74621'].map(token => ({
  token,
  entry: { id: `origin-${token}`, role: 'user', source: 'text', visibility: 'conversation',
    content: '任务已完成时，只回复验收编号，逐字保留英文和数字。', createdAt },
  taskId: `task-${token}`,
}));
const tasks = cases.map(({ entry, token, taskId }) => ({
  taskId, parentSessionId: sessionId, parentTurnId: base.turnId, childSessionId: `child-${token}`, childTurnId: `turn-${token}`,
  status: 'running', finalResponse: '', originMessageIds: [entry.id], createdAt, resultWatched: true,
}));
for (const { entry } of cases) journal.append(sessionId, entry);
journal.modelHistory(sessionId).append([], cases.map(({ entry }) => entry.id));

const unexpectedTools = [];
const assistant = new AssistantConversation(journal, {
  exists: () => true, tasks: () => tasks, checkpoint: () => ({}),
  delegate: async (...args) => { unexpectedTools.push(args.length); throw Error('Completed test tasks must not be dispatched.'); },
  provider: {
    async *stream(request, options) {
      const record = { model: request.model, httpStatuses: [], errors: [], completion: undefined };
      records.push(record);
      for await (const event of providers.stream(request, options)) {
        if (event.kind === 'response_failed') record.errors.push({ code: event.code, retryable: event.retryable });
        if (event.kind === 'response_completed') record.completion = event.finishReason;
        yield event;
      }
    },
  },
});
const read = () => assistant.command({ action: 'read', sessionId });
const replies = () => journal.read(sessionId).filter(entry => entry.role === 'assistant');
async function until(label, predicate) {
  const deadline = Date.now() + 110_000;
  for (;;) {
    const snapshot = read();
    if (predicate(snapshot)) return snapshot;
    if (Date.now() >= deadline) throw Error(`${label}: ${snapshot.error || 'timed out'}`);
    await sleep(30);
  }
}

try {
  assistant.restore(base, profile);
  const foreground = { id: 'fixture-foreground', role: 'user', source: 'text', visibility: 'conversation',
    content: '请只回复 FOREGROUND-OK。', createdAt };
  const inputMessages = [{ messageId: foreground.id, message: { role: 'user', content: foreground.content } }];
  assistant.command({ action: 'turn', sessionId, profile, entry: foreground, parent: { ...base, inputMessages } });
  const failed = await until('foreground quota failure', snapshot => !snapshot.busy && records.length > 0);
  assert.ok(failed.canRetry, 'The configured quota fixture must have an exhausted credit balance.');
  tasks.forEach((task, index) => {
    task.status = 'completed';
    task.finalResponse = `The verification code is ${cases[index].token}.`;
  });
  const state = await until('preserve two task results', snapshot => !snapshot.busy && snapshot.reportIssues.length === 2);
  assert.deepEqual(records.map(({ model, httpStatuses, errors }) => ({ model, httpStatuses, errors })), [{
    model: quotaModel.model, httpStatuses: [200], errors: [{ code: 'credit_balance_exhausted', retryable: false }],
  }]);
  assert.deepEqual(replies(), []);
  assert.equal(state.error, failed.error);
  assert.ok(state.canRetry);
  assert.ok(state.reportIssues.every(issue => issue.failureCategory === 'quota_exhausted'));
  assert.deepEqual(new ConversationJournal(directory).modelHistory(sessionId).pendingReports()
    .map(report => report.failureCategory), ['quota_exhausted', 'quota_exhausted']);
  for (const [index, { token, entry, taskId }] of cases.entries()) {
    const issue = read().reportIssues.find(report => report.taskIds.includes(taskId));
    assert.deepEqual(issue.messageIds, [entry.id]);
    assistant.command({ action: 'retry', sessionId, profile, reportId: issue.id,
      parent: { ...base, model: availableModel.model, providerBinding: available, requestId: `fixture-retry-${token}`,
        inputMessages: [{ messageId: entry.id, message: { role: 'user', content: entry.content } }] } });
    await until(`report ${token}`, snapshot => !snapshot.busy && snapshot.reportIssues.length === cases.length - index - 1);
    assert.equal(replies().length, index + 1);
    assert.deepEqual(replies().at(-1).responseTo, [entry.id]);
    assert.ok(replies().at(-1).content.includes(token), 'The report includes the matching task fact.');
    assert.equal(read().error, failed.error);
  }
  assistant.command({ action: 'retry', sessionId, profile, parent: { ...base, model: availableModel.model,
    providerBinding: available, requestId: 'fixture-foreground-retry', inputMessages } });
  await until('recover foreground reply', snapshot => !snapshot.busy && !snapshot.error && replies().length === cases.length + 1);
  assert.deepEqual(replies().at(-1).responseTo, [foreground.id]);
  assert.match(replies().at(-1).content, /FOREGROUND-OK/);
  assert.deepEqual(records.slice(1).map(({ model, httpStatuses, errors }) => ({ model, httpStatuses, errors })),
    [...cases, foreground].map(() => ({ model: availableModel.model, httpStatuses: [200], errors: [] })));
  assert.deepEqual(unexpectedTools, []);
  assert.ok((await readFile(configPath)).equals(configBytes));
  console.log(JSON.stringify({ requests: records, savedReports: cases.length, recoveredReports: cases.length, foregroundRecovered: true,
    repeatedTasks: unexpectedTools.length, configurationUnchanged: true }, null, 2));
} finally {
  assistant.close();
  await rm(directory, { recursive: true, force: true });
}
