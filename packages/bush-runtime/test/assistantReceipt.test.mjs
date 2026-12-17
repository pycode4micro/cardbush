import test from 'node:test';
import assert from 'node:assert/strict';
import { assistantReceipt } from '../dist/assistantReceipt.js';
const row = { name: 'lookup', source: 'native', revision: 'v1', description: 'x'.repeat(250), inputSchema: { type: 'object' } };
const schema = { sessionId: 'owner', protocol: 'bush.tool_schema.v1', action: 'load', matches: [row] };
function pair(name, output, id = 'anchor', args = {}) {
  return [{ role: 'assistant', content: '', toolCalls: [{ id, name, argumentsText: JSON.stringify(args) }] },
    { role: 'tool', toolCallId: id, content: JSON.stringify(output) }];
}

test('only a paired, full schema in this session can suppress unchanged fields', () => {
  const full = pair('get_tool_schema', schema);
  const project = history => assistantReceipt('get_tool_schema', schema, 'owner', history);
  const compact = project(full);
  assert.equal(compact.matches[0].unchanged_from, 'anchor');
  assert.equal(compact.matches[0].inputSchema, undefined);
  assert.deepEqual(JSON.parse(full[1].content), schema);
  for (const history of [[], full.slice(1), pair('get_tool_schema', compact), pair('other', schema),
    ...[{ archived: true }, { sessionId: 'other' }, { action: 'unload' }, { matches: [{ ...row, revision: 'v2' }] }]
      .map(change => pair('get_tool_schema', { ...schema, ...change }))]) {
    assert.deepEqual(project(history), schema);
  }
});

test('wrapped tool identities, live state and delivery payloads stay distinct', () => {
  const task = { task_id: 't', status: 'running', description: 'x'.repeat(250) };
  const current = { tasks: [task] };
  const history = pair('call_tool', current, 'wrapped', { name: 'tasks' });
  assert.equal(assistantReceipt('tasks', current, 'owner', history).tasks[0].unchanged_from, 'wrapped');
  assert.deepEqual(assistantReceipt('tasks', current, 'owner', pair('call_tool', current, 'wrong', { name: 'other' })), current);
  const changed = { tasks: [{ ...task, status: 'completed' }] };
  assert.deepEqual(assistantReceipt('tasks', changed, 'owner', history), changed);
  for (const key of ['result', 'submission', 'delivery']) {
    const receipt = { tasks: [{ ...task, [key]: 'delivered' }] };
    assert.deepEqual(assistantReceipt('tasks', receipt, 'owner', pair('tasks', receipt)), receipt);
  }
});

test('event source references preserve live routing facts and never mask revocation', () => {
  const source = { id: 's', connected: true, subscription_status: 'bound', routes: [{ route_id: 'a', expected_revision: 1 }],
    inputSchema: { description: 'x'.repeat(200) } };
  const before = { services: [source] };
  const project = service => assistantReceipt('assistant_event', { services: [service] }, 'owner',
    pair('call_tool', before, 'full', { name: 'assistant_event' })).services[0];
  const brief = project(source);
  assert.equal(brief.unchanged_from, 'full');
  assert.equal(brief.connected, true);
  assert.equal(brief.subscription_status, 'bound');
  assert.deepEqual(brief.routes, source.routes);
  const revoked = { ...source, subscription_status: 'unsubscribed', routes: [] };
  assert.deepEqual(project(revoked), revoked);
});
