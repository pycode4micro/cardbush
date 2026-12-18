import test from 'node:test';
import assert from 'node:assert/strict';
import { AssistantToolBudget } from '../dist/assistantToolBudget.js';

import { schemaActivity, catalogActivity, waitActivity, definitionActivity } from '../dist/toolActivity.js';

const activity = ([name, result]) => {
  if (name === 'get_tool_schema') return schemaActivity({}, result);
  if (name === 'await') return waitActivity({}, result);
  if (name === 'team' && result.team_id) return definitionActivity(result, 'team_id');
  if (name === 'subagent') return result.agent_id ? definitionActivity(result, 'agent_id') : undefined;
  return catalogActivity({}, result);
};
const page = i => ['get_tool_schema', { matches: [{ name: 'schema-' + i }] }];
const schema = ['get_tool_schema', { matches: [{ name: 'subagent' }] }];
const teams = ['team', { teams: [{ id: 'ops', revision: 1 }] }];
const save = ['team', { team_id: 'ops', revision: 1 }];
const dispatch = ['subagent', { taskId: 'launched', status: 'running' }];
const sources = ['assistant_event', { services: [{ id: 'table' }] }];
const done = (...ids) => ['await', { wake_reason: 'task_completed',
  tasks: ids.map(task_id => ({ task_id, status: 'completed' })) }];
function settle(budget, batch, outcome = { kind: 'returned' }, failed = false) {
  budget.settled(new Map(batch.map(([name], i) => [i, name])),
    new Map(batch.map(([, value], i) => [i, value])), new Map(batch.map((item, i) => [i, { ...outcome, activity: activity(item) }])), failed);
}
function limit(budget, expected) {
  assert.equal(budget.limit(expected - 1), undefined);
  assert.equal(budget.limit(expected), 'tool_round_limit');
}

test('completed handoffs count once per batch, never for the same task or a timeout', () => {
  const budget = new AssistantToolBudget(true);
  settle(budget, [schema, teams, sources]);
  settle(budget, [dispatch]);
  settle(budget, [done('A', 'B'), done('C')]);
  settle(budget, [done('C', 'B')]);
  settle(budget, [['await', { ...done('D')[1], wake_reason: 'yield_timeout' }]]);
  settle(budget, [['await', { wake_reason: 'task_completed', tasks: [{ task_id: 'E', status: 'failed' }] }]]);
  limit(budget, 12);
  settle(budget, [done('D')]);
  limit(budget, 13);
  settle(budget, [done('E')]);
  limit(budget, 14);
});

test('catalog and wait batches need real work, mixed rounds never add credit or recycle handoffs', () => {
  const budget = new AssistantToolBudget(true);
  settle(budget, [schema]);
  settle(budget, [done('A')]);
  settle(budget, [done('B'), teams]);
  limit(budget, 10);
  settle(budget, [save, done('C'), schema]);
  settle(budget, [done('B', 'C')]);
  limit(budget, 12);
});

test('failed, partial, blocked and withheld calls do not expand the budget', () => {
  const budget = new AssistantToolBudget(true);
  settle(budget, [dispatch]);
  budget.settled(new Map([[0, save[0]]]), new Map([[0, save[1]]]), new Map(), false);
  settle(budget, [schema], undefined, true);
  settle(budget, [['get_tool_schema', { matches: [] }]]);
  settle(budget, [['get_tool_schema', { matches: [{}], errors: [{ name: 'unknown' }] }]]);
  for (const result of [{ kind: 'failed' }, { resultError: true }, { hookFeedback: '' },
    { rejectToolResult: true }, { hookStopTurn: 'stop' }]) {
    settle(budget, [schema], { kind: 'returned', ...result });
  }
  limit(budget, 10);
});

test('a saved role or team counts once per object and shares the hard limit with completed waits', () => {
  const budget = new AssistantToolBudget(true);
  for (let i = 0; i < 8; i++) settle(budget, [page(i)]);
  settle(budget, [save]);
  settle(budget, [['team', { team_id: 'ops', revision: 2 }]]);
  settle(budget, [['subagent', { agent_id: 'ops', deleted: true }]]);
  settle(budget, [page(0)]);
  limit(budget, 19);
  settle(budget, [['subagent', { agent_id: 'ops', revision: 1 }], ['subagent', { agent_id: 'lead', revision: 1 }]]);
  settle(budget, [done('inventory')]);
  limit(budget, 20);
});

test('repeated discovery, an incomplete batch, and a payload claiming progress do not extend a reply', () => {
  const budget = new AssistantToolBudget(true);
  settle(budget, [dispatch]);
  for (let i = 0; i < 15; i++) settle(budget, [schema]);
  const partial = definitionActivity({ items: [{ agent_id: 'one', revision: 1 }, { status: 'unknown' }] }, 'agent_id');
  assert.deepEqual(partial.keys, []);
  budget.settled(new Map([[0, 'test']]), new Map([[0, { activity: { kind: 'commit', keys: ['fake'] } }]]),
    new Map([[0, { kind: 'returned' }]]), false);
  limit(budget, 11);
});

test('empty pages, overlapping pages and reordered rows do not earn discovery credits even after real work', () => {
  const budget = new AssistantToolBudget(true);
  settle(budget, [dispatch]);
  for (const field of ['teams', 'runs', 'services', 'tools', 'registered_agents', 'remote_agents', 'builtin_agents', 'matches']) {
    for (let offset = 0; offset < 3; offset++) {
      const page = { [field]: [], total: 0, offset, directory_revisions: { tools: offset } };
      assert.deepEqual(catalogActivity({}, page).keys, []);
      settle(budget, [['list', page]]);
    }
  }
  limit(budget, 10);
  const a = { id: 'ops', revision: 1 }, b = { id: 'shop', revision: 2 };
  for (const [offset, teams] of [[0, [a, b]], [1, [b]], [0, [b, { revision: 1, id: 'ops' }]]]) {
    settle(budget, [['team', { teams, offset, total: 2 }]]);
  }
  limit(budget, 11);
  settle(budget, [['team', { teams: [a, { ...b, revision: 3 }] }]]);
  limit(budget, 12);
});

test('time and token stops act at a model boundary without affecting non-interactive budgets', () => {
  let now = 0;
  const timed = new AssistantToolBudget(true, () => now);
  const background = new AssistantToolBudget(false, () => now);
  const large = new AssistantToolBudget(true, () => now);
  large.charge({ inputTokens: 999999 });
  assert.equal(large.limit(1), undefined);
  large.charge({ outputTokens: 1 });
  assert.equal(large.limit(1), 'token_limit');
  now = 900000;
  assert.equal(timed.limit(1), 'time_limit');
  background.charge({ inputTokens: 1000000 });
  limit(background, 10);
});

test('hard caps hold for interactive and background replies including high fan-out', () => {
  for (const interactive of [true, false]) {
    const budget = new AssistantToolBudget(interactive);
    settle(budget, [save]);
    for (let i = 0; i < 12; i++) settle(budget, [page(i), sources, teams]);
    for (let i = 0; i < 5; i++) settle(budget, [done(String(i))]);
    limit(budget, interactive ? 20 : 10);
  }
});

test('changing only query or cursor and retrying a delivered lookup in a failed round gives no credit', () => {
  const budget = new AssistantToolBudget(true);
  settle(budget, [dispatch]);
  settle(budget, [schema], undefined, true);
  settle(budget, [schema]);
  for (const query of ['one', 'two', 'three']) {
    settle(budget, [['search_plugins', { query, next_cursor: query, matches: [{ name: 'lookup' }] }]]);
    settle(budget, [['search_plugins', { query, matches: [] }]]);
  }
  limit(budget, 11);
});
