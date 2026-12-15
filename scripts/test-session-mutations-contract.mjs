import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { setImmediate as nextTask } from 'node:timers/promises';
import ts from 'typescript';
import { readUserPrompt, SESSION_RETENTION_DAYS } from '@cardbush/bush-protocol';
import { uiText } from '@cardbush/platform/i18n';

function evaluate(source, bindings) {
  const context = vm.createContext(bindings);
  vm.runInContext(ts.transpileModule(source, { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None,
  } }).outputText, context);
  return context;
}

const api = readFileSync('src/backend/api.ts', 'utf8');
const editStart = api.indexOf('export async function editMessage(');
const editSource = api.slice(editStart, api.indexOf('\nexport async function sendGuidance', editStart))
  .replace('export async function', 'async function');
const original = { revision: 7, supersededMessageIds: [], turns: [{ messages: [
  { messageId: 'u', turnId: 't', message: { role: 'user', content: 'original' } },
  { messageId: 'a', turnId: 't', message: { role: 'assistant', content: 'answer' } },
] }] };
let dispatched;
const edit = evaluate(`${editSource}\nglobalThis.run = editMessage;`, {
  crypto: globalThis.crypto,
  conversationRuntime: () => ({
    client: { getSession: async () => structuredClone(original),
      supersedeSessionMessages: () => { assert.fail('Preparation must never supersede durable messages'); } },
    dispose() {},
  }),
  isInternalRuntimeMessage: () => false,
  readUserPrompt, uiText,
  streamRuntimeChat: async (request, options) => {
    dispatched = { request, options };
    throw new Error('model configuration unavailable');
  },
});
await assert.rejects(edit.run({ sessionId: 's', messageId: 'u', content: 'edited' }),
  /model configuration unavailable/);
assert.deepEqual(JSON.parse(JSON.stringify(dispatched.options.supersession)), {
  expectedRevision: 7, messageIds: ['u', 'a'], reason: 'user_edit_regenerate',
});
assert.equal(dispatched.request.userInput, 'edited');
assert.match(dispatched.options.turnId, /^turn_/);

const hook = readFileSync('src/hooks/useCardbushChat.ts', 'utf8');
const deleteStart = hook.indexOf('  const deleteConversation = useCallback(');
const deletion = hook.slice(deleteStart, hook.indexOf('\n  const renameConversation', deleteStart));
assert.ok(deletion.length > 0);
const confirmationBindings = {
  uiText, SESSION_RETENTION_DAYS, backend: { scope:'local' },
  transcriptVisitsRef: {current: new Map()},
};
for (const rejected of [true, false]) for (const keep of [true, false]) {
  let conversations = [{ id: 's', title: 'Source conversation' }, { id: 'other' }];
  let messages = { s: ['original'], other: ['other'] };
  let active = 's';
  let error = 'Previous deletion failed';
  let settle;
  let clearedAttention = 0;
  const confirmations = [];
  const invalidatedReads = [];
  const receipt = new Promise((resolve, reject) => { settle = () => rejected
    ? reject(new Error('An active Session cannot be deleted.')) : resolve(true); });
  const ctx = evaluate(`${deletion}\nglobalThis.run = deleteConversation;`, {
    useCallback: (callback) => callback,
    ...confirmationBindings, languageRef: { current:'en' },
    conversationsRef: { current: conversations },
    confirmWithOption: async options => { confirmations.push(options); return keep ? 'checked' : 'unchecked'; },
    notifyConversationDeleted: (id, scope) => { assert.equal(id, 's'); assert.equal(scope, 'local'); },
    selectConversationModel: (_, id) => { assert.equal(keep, false); assert.equal(id, 's'); },
    historyReadsRef: { current: { invalidate: id => invalidatedReads.push(['history', id]) } },
    contextUsageReadsRef: { current: { invalidate: id => invalidatedReads.push(['usage', id]) } },
    clearSessionAttention: () => { clearedAttention++; }, setMessageHistoryLoading() {},
    setConversations: (update) => { conversations = update(conversations); },
    setMessagesByConversation: (update) => { messages = update(messages); },
    setActiveConversationId: (update) => { active = update(active); },
    deleteConversationApi: (id, mode) => {
      assert.equal(id, 's');
      assert.equal(mode, keep ? 'trash' : 'permanent');
      return receipt;
    },
    setError: (value) => { error = value; }, errorMessage: (value) => value.message,
  });
  const pending = ctx.run('s');
  await nextTask();
  const t = uiText('en'), title = 'Source conversation';
  assert.deepEqual(JSON.parse(JSON.stringify(confirmations)), [{
    title: t('useCardbushChat.deleteConversation'), message: t('useCardbushChat.deleteScheduledTasksAreUnaffected', { title }),
    confirmLabel: t('sessionTrash.move'), cancelLabel: t('agentConnectionForm.cancel'),
    option: { label: t('sessionTrash.retain', {days:30}), uncheckedMessage:t('sessionTrash.warn',{title}),
      uncheckedConfirmLabel:t('sessionTrash.permanent') },
  }]);
  assert.equal(error, null, 'retrying deletion clears the previous visible error');
  assert.equal(conversations.length, 2, 'The pending delete stays visible');
  assert.deepEqual(messages.s, ['original']);
  active = 'other'; // A late deletion must not switch away from another task.
  settle();
  await pending;
  assert.equal(active, 'other');
  assert.equal(conversations.length, rejected ? 2 : 1);
  assert.equal(clearedAttention, rejected ? 0 : 1);
  assert.equal('s' in messages, rejected);
  assert.deepEqual(invalidatedReads, rejected ? [] : [['history','s'],['usage','s']],
    'Only a confirmed deletion invalidates pending reads for that exact session');
  if (rejected) assert.match(error, /active Session/);
}
const cancelled = evaluate(`${deletion}\nglobalThis.run = deleteConversation;`, {
  useCallback: callback => callback, conversationsRef: { current: [{ id: 's', title: '待删除的会话' }] },
  ...confirmationBindings, languageRef: {current:'zh'},
  confirmWithOption: async options => {
    assert.equal(options.message, uiText('zh')('useCardbushChat.deleteScheduledTasksAreUnaffected',{title:'待删除的会话'}));
    return false;
  },
  clearSessionAttention: () => assert.fail('Cancel must not alter attention'), setMessageHistoryLoading() {},
  deleteConversationApi: () => assert.fail('Cancel must not send a deletion command'),
  setError: () => assert.fail('Cancel must not alter local state'),
});
await cancelled.run('s');

const openStart = hook.indexOf('  const openStoredConversation = useCallback(');
const opening = hook.slice(openStart, deleteStart);
for (const exists of [true, false]) {
  let selected, error, loaded = [], requests = [];
  const ctx = evaluate(`${opening}\nglobalThis.run = openStoredConversation;`, {
    useCallback: callback => callback,
    navigationRevisionRef: { current: 0 }, conversationsRef: { current: [] },
    updateConversation: async request => {
      requests.push(request); if (!exists) throw Error('Conversation does not exist');
      return { id: request.sessionId, title: 'Temporary execution', metadata: { hidden: false } };
    },
    messagesByConversationRef: { current: {} }, setMessageHistoryLoading() {}, clearSessionAttention() {},
    setConversations: update => { loaded = update(loaded); }, setActiveConversationId: id => { selected = id; },
    setError: value => { error = value; }, errorMessage: value => value.message,
  });
  assert.equal(await ctx.run('execution'), exists);
  assert.deepEqual(JSON.parse(JSON.stringify(requests)), [{ sessionId: 'execution', metadata: { hidden: false } }]);
  assert.equal(selected, exists ? 'execution' : undefined);
  assert.equal(loaded.length, exists ? 1 : 0, 'a missing session never becomes a phantom conversation');
  assert.equal(error, exists ? null : 'Conversation does not exist');
}
console.log('Session mutation regressions passed: confirmation, cancel without mutation, rejected delete, late receipt and explicit temporary-session promotion.');
