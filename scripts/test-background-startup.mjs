import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { PERSONAL_ASSISTANT_SESSION } from '@cardbush/bush-protocol';

const source = ts.createSourceFile('hook.tsx', readFileSync('src/hooks/useCardbushChat.ts', 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const hook = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'useCardbushChat');
const effect = hook.body.statements.find(node => ts.isExpressionStatement(node) && ts.isCallExpression(node.expression)
  && node.expression.expression.getText(source) === 'useEffect' && node.getText(source).includes('async function load()'));
assert.ok(effect);
const helpers = ['mergeLoadedConversationsPreservingLocalTitles', 'shouldAutoTitleConversation'].map(name =>
  source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name).getText(source));
const pruneAttention = hook.body.statements.find(node => ts.isVariableStatement(node) &&
  node.declarationList.declarations.some(declaration => declaration.name.getText(source) === 'pruneSessionAttention'));
assert.ok(pruneAttention);
const compiled = ts.transpileModule([...helpers, pruneAttention.getText(source), effect.getText(source)].join('\n'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;
const skillEffect = hook.body.statements.find(node => ts.isExpressionStatement(node) &&
  ts.isCallExpression(node.expression) && node.expression.expression.getText(source) === 'useCapabilityCatalogRefresh');
const skillCode = ts.transpileModule(skillEffect.getText(source), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const flush = () => new Promise(resolve => setImmediate(resolve));
const row = (id, title = id) => ({ id, title });
function fixture(initial = {}, prepared = {}, deferSkillDiscovery = false) {
  const state = { conversations: [], active: '', messages: {}, attention: {}, skills: [], error: null, loading: true, ...initial };
  const sessions = deferred(), skills = deferred();
  const context = {
    PERSONAL_ASSISTANT_SESSION, attentionByConversationRef: { current: state.attention },
    requestContext: { runtimeReady: true, deferSkillDiscovery }, initialListSettled: false, conversationsRef: { current: state.conversations },
    activeConversationIdRef: { current: state.active }, messagesByConversationRef: { current: state.messages },
    preparedConversationsRef: { current: prepared }, fetchConversations: () => sessions.promise,
    fetchSkills: () => { state.skillReads++; return skills.promise; },
    conversationListRevisionRef: { current: 0 },
    useEffect: fn => { context.cancel = fn(); }, errorMessage: String,
    useCallback: fn => fn,
    setInitialListSettled(value) { context.initialListSettled = value; vm.runInNewContext(skillCode, context); },
    useCapabilityCatalogRefresh(refresh, { enabled, initial }) {
      if (enabled && initial && !state.skillReads) void refresh(() => !state.cancelled);
    },
  };
  for (const [setter, field] of Object.entries({ setConversations: 'conversations', setActiveConversationId: 'active',
    setMessagesByConversation: 'messages', setAttentionByConversation: 'attention', setSkills: 'skills', setError: 'error', setLoading: 'loading' })) {
    context[setter] = value => { state[field] = typeof value === 'function' ? value(state[field]) : value; };
  }
  state.skillReads = 0;
  vm.runInNewContext(compiled, context);
  vm.runInNewContext(skillCode, context);
  return { state, sessions, skills,
    openComposer() { context.requestContext.deferSkillDiscovery = false; vm.runInNewContext(skillCode, context); },
    cancel: () => { state.cancelled = true; context.cancel(); } };
}

const independent = fixture();
assert.equal(independent.state.skillReads, 1, 'an open composer can load Skills immediately');
independent.sessions.resolve([row('history')]); await flush();
assert.equal(independent.state.loading, false, 'conversation readiness must not wait for Skills');
assert.equal(independent.state.conversations[0].id, 'history');
independent.skills.resolve([{ name: 'late-skill' }]); await flush();
assert.equal(independent.state.skills[0].name, 'late-skill');

const home = fixture({}, {}, true);
assert.equal(home.state.skillReads, 0, 'Home gives the initial list priority over Skills');
home.sessions.resolve([row('first')]); await flush();
assert.equal(home.state.conversations[0].id, 'first');
assert.equal(home.state.skillReads, 1, 'background discovery starts after the first list settles');

const opened = fixture({}, {}, true);
opened.openComposer();
assert.equal(opened.state.skillReads, 1, 'opening the composer promotes discovery while the session list is pending');
opened.sessions.resolve([]); await flush();

const old = row('old', 'Original'), removed = row('removed');
const draft = fixture({ active: 'writing', messages: { writing: [] },
  attention: { writing: {}, stale: {}, [PERSONAL_ASSISTANT_SESSION]: {} } }, { writing: row('writing') });
draft.sessions.resolve([]); await flush();
assert.equal(draft.state.active, 'writing', 'deferred editor remains selected while the persisted list is empty');
assert.deepEqual(draft.state.messages.writing, [], 'the prepared transcript remains loaded without reading a nonexistent runtime session');
assert.equal(draft.state.conversations.length, 0, 'a prepared editor never appears in persisted recents');
assert.deepEqual(Object.keys(draft.state.attention), ['writing', PERSONAL_ASSISTANT_SESSION], 'successful listing prunes stale attention and preserves prepared and Assistant sessions');

const concurrent = fixture({ conversations: [old, removed], active: 'old', messages: { old: ['original'] } });
const updated = row('old', 'Renamed while loading'), created = row('new', 'Created while loading');
concurrent.state.conversations = [created, updated]; concurrent.state.active = 'new';
concurrent.state.messages = { old: ['live message'], new: ['draft message'] };
concurrent.sessions.resolve([row('old', 'Stale title'), removed, row('remote')]); await flush();
assert.equal(JSON.stringify(concurrent.state.conversations.map(item => item.id)), JSON.stringify(['new', 'old', 'remote']));
assert.equal(concurrent.state.conversations[1].title, updated.title);
assert.equal(concurrent.state.active, 'new');
assert.equal(JSON.stringify(concurrent.state.messages), JSON.stringify({ old: ['live message'], new: ['draft message'] }));

const failed = fixture({ attention: { new: {} } });
failed.state.conversations = [created]; failed.state.active = 'new'; failed.state.messages = { new: ['keep'] };
failed.sessions.reject(new Error('fixture failure')); await flush();
assert.equal(failed.state.conversations[0], created);
assert.equal(failed.state.active, 'new'); assert.equal(failed.state.messages.new[0], 'keep');
assert.match(failed.state.error, /fixture failure/);
assert.deepEqual(Object.keys(failed.state.attention), ['new'], 'a failed listing cannot clear attention');

const cancelled = fixture(); cancelled.cancel();
cancelled.sessions.resolve([row('cancelled')]); cancelled.skills.resolve([{ name: 'cancelled' }]); await flush();
assert.equal(cancelled.state.conversations.length, 0); assert.equal(cancelled.state.skills.length, 0);
console.log('Background startup passed: independent requests, concurrent create/rename/delete, message and selection retention, failure and cancellation.');
