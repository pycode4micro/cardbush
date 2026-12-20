import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { AGENT_REGISTRY_COMMAND, TEAM_WORKFLOW_COMMAND, GET_RUNTIME_SESSION_COMMAND, developmentDesktop } from '@cardbush/bush-protocol';
import { InMemoryRuntimeHost } from '../dist/index.js';

test('development desk Team updates through real child tools after the parent finishes, preserving the fixed comparison and layout', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cardbush-desk-team-')), path = join(root, 'space.canvas.json');
  const document = developmentDesktop(root); document.team = { id: 'desk' };
  document.items[0].assignment = { teamId: 'desk', nodeId: 'changes' };
  document.items[3].fixed = { capturedAt: new Date().toISOString(), original: { kind: 'markdown', markdown: document.items[3].markdown } };
  await writeFile(path, JSON.stringify(document));
  let host, release; const gate = new Promise(done => { release = done; });
  t.after(async () => { release(); await host?.sendCommand({ kind: 'runtime.shutdown', payload: {} });
    assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep + 'cardbush-desk-team-')); await rm(root, { recursive: true, force: true }); });
  const rounds = new Map(), inspections = [];
  const provider = { async *stream(request) {
    const base = { protocol: 'bush.model_event.v1', requestId: request.requestId, createdAt: new Date().toISOString() };
    const round = (rounds.get(request.turnId) ?? 0) + 1; rounds.set(request.turnId, round);
    let call;
    if (request.metadata.registeredAgentId) {
      await gate;
      assert.match(JSON.stringify(request.messages), /own design\(action=inspect\)/);
      if (round === 1) call = request.metadata.teamMemberId === 'verify' ? ['read_file', { path }] : ['design', { action: 'inspect', path }];
      else if (round === 2) {
        const result = request.messages.filter(message => message.role === 'tool').at(-1).content;
        const receipt = request.metadata.teamMemberId === 'verify' ? { content: result } : JSON.parse(result);
        inspections.push(receipt);
        if (request.metadata.teamMemberId === 'changes') call = ['design', { action: 'update', path, expected_revision: receipt.revision,
          content: [{ id: 'changes', content: { kind: 'markdown', markdown: '## Actual changes\n\nUpdated through the existing Team child tools.' } }] }];
        else { assert.equal(request.metadata.registeredAgentReadOnly, true); assert.match(receipt.content, /Updated through/); }
      }
    } else if (round === 1 && !request.metadata.peerMessageWake) call = ['team', { action: 'run', team_id: 'desk', input: 'Update the development desk', canvas_path: path }];
    if (!call && request.metadata.registeredAgentId && !request.messages.some(message => message.role === 'tool' && message.content.includes('bush.team_submission.v1'))) call = ['team_submit', { status: 'submitted', summary: 'Desk result available.' }];
    if (call) {
      yield { ...base, sequence: 0, kind: 'tool_call_delta', index: 0, toolCallId: `${request.turnId}-${round}`, nameDelta: call[0], argumentsDelta: JSON.stringify(call[1]) };
      yield { ...base, sequence: 1, kind: 'response_completed', finishReason: 'tool_calls' }; return;
    }
    yield { ...base, sequence: 0, kind: 'text_delta', delta: 'Desk result available.' };
    yield { ...base, sequence: 1, kind: 'response_completed', finishReason: 'stop' };
  } };
  host = new InMemoryRuntimeHost({ dataRoot: root, provider });
  await host.sendCommand({ kind: AGENT_REGISTRY_COMMAND, payload: { action: 'save', expected_revision: 0, definition: {
    id: 'desk-worker', name: 'Desk worker', system_prompt: 'Update only assigned regions using verified evidence.', allowed_tools: ['design', 'read_file', 'edit_file'],
  } } });
  await host.sendCommand({ kind: AGENT_REGISTRY_COMMAND, payload: { action: 'save', expected_revision: 0, definition: {
    id: 'desk-reviewer', name: 'Desk reviewer', system_prompt: 'Read the current canvas and verify the result.', allowed_tools: ['read_file'], guards: ['read_only'],
  } } });
  await host.sendCommand({ kind: TEAM_WORKFLOW_COMMAND, payload: { action: 'save', expected_revision: 0, definition: {
    id: 'desk', name: 'Desk maintenance', nodes: [
      { id: 'changes', agent_id: 'desk-worker', prompt: 'Update the changes region.' },
      { id: 'verify', agent_id: 'desk-reviewer', prompt: 'Inspect the updated desk.', depends_on: ['changes'] },
    ],
  } } });
  const tools = await host.sendCommand({ kind: 'runtime.get_tool_catalog', payload: {} });
  const parent = new AbortController();
  const terminal = await host.runSessionTurn({ protocol: 'bush.session_turn_request.v1', requestId: 'desk-request', sessionId: 'desk-parent', turnId: 'desk-turn', model: 'fixture',
    prefixMessages: [], inputMessages: [{ messageId: 'user', message: { role: 'user', content: 'Update the desk.' } }], tools, permissionMode: 'all_free', metadata: { workspaceDir: root, individuation: { habits: false, predictions: false } } }, parent.signal);
  assert.equal(terminal.payload.status, 'completed', JSON.stringify(terminal)); parent.abort(); release();
  let run;
  for (let i = 0; i < 500; i++) { run = (await host.sendCommand({ kind: TEAM_WORKFLOW_COMMAND, payload: { action: 'list' } })).runs[0]; if (run?.status !== 'running') break; await new Promise(done => setTimeout(done, 10)); }
  assert.equal(run?.status, 'completed', JSON.stringify(run ?? [...host.events('desk-parent', 'desk-turn')].filter(event => event.kind === 'tool_failed'))); assert.equal(inspections.length, 2);
  const saved = JSON.parse(await readFile(path, 'utf8'));
  assert.match(saved.items[0].markdown, /Updated through/);
  assert.deepEqual(saved.items.map(item => item.frame), document.items.map(item => item.frame));
  assert.deepEqual(saved.items[3], document.items[3]);
});

test('native Team passes dependency results between independent sessions without holding its parent turn open', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cardbush-native-team-host-'));
  let release, host;
  const gate = new Promise(done => { release = done; });
  t.after(async () => {
    release(); await host?.sendCommand({ kind: 'runtime.shutdown', payload: {} });
    assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep + 'cardbush-native-team-host-'));
    await rm(root, { recursive: true, force: true });
  });
  const rounds = new Map(), childRequests = [];
  const provider = { async *stream(request) {
    const base = { protocol: 'bush.model_event.v1', requestId: request.requestId, createdAt: new Date().toISOString() };
    const round = (rounds.get(request.turnId) ?? 0) + 1; rounds.set(request.turnId, round);
    const tool = (name, args) => ({ ...base, sequence: 0, kind: 'tool_call_delta', index: 0, toolCallId: `${request.turnId}-${round}`, nameDelta: name, argumentsDelta: JSON.stringify(args) });
    if (request.metadata.registeredAgentId) {
      childRequests.push(structuredClone(request)); await gate;
      if (round === 1) {
        yield tool('team_submit', { status: 'submitted', summary: request.metadata.teamMemberId === 'prepare' ? 'Warehouse dispatch requires a verified order number.' : 'Order checked.' });
        yield { ...base, sequence: 1, kind: 'response_completed', finishReason: 'tool_calls' }; return;
      }
    } else if (round === 1 && !request.metadata.peerMessageWake) {
      yield tool('team', { action: 'run', team_id: 'warehouse', input: 'Order 42' });
      yield { ...base, sequence: 1, kind: 'response_completed', finishReason: 'tool_calls' }; return;
    }
    yield { ...base, sequence: 0, kind: 'text_delta', delta: request.metadata.teamMemberId === 'prepare' ? 'Warehouse dispatch requires a verified order number.' : request.metadata.registeredAgentId ? 'Order checked.' : 'The team is running independently.' };
    yield { ...base, sequence: 1, kind: 'response_completed', finishReason: 'stop' };
  } };
  host = new InMemoryRuntimeHost({ dataRoot: root, provider });
  await host.sendCommand({ kind: AGENT_REGISTRY_COMMAND, payload: { action: 'save', expected_revision: 0, definition: {
    id: 'clerk', name: 'Warehouse clerk', system_prompt: 'Use verified inventory records.', allowed_tools: [],
  } } });
  await host.sendCommand({ kind: TEAM_WORKFLOW_COMMAND, payload: { action: 'save', expected_revision: 0, definition: {
    id: 'warehouse', name: 'Warehouse', nodes: [
      { id: 'prepare', agent_id: 'clerk', prompt: 'Check the warehouse rule.' },
      { id: 'verify', agent_id: 'clerk', prompt: 'Check the order.', depends_on: ['prepare'] },
    ],
  } } });
  const overviews = (session_id, since) => host.sendCommand({ kind: TEAM_WORKFLOW_COMMAND, payload: { action: 'run_overviews', session_id, since } });
  assert.deepEqual(await overviews('parent'), [], 'saving a workflow does not start a run');
  const tools = await host.sendCommand({ kind: 'runtime.get_tool_catalog', payload: {} });
  const terminal = await Promise.race([
    host.runSessionTurn({ protocol: 'bush.session_turn_request.v1', requestId: 'parent-request', sessionId: 'parent', turnId: 'parent-turn', model: 'fixture',
      prefixMessages: [{ role: 'system', content: 'PRIVATE PARENT ROLE' }], inputMessages: [{ messageId: 'user', message: { role: 'user', content: 'Start the warehouse team.' } }],
      tools, permissionMode: 'all_free', metadata: { individuation: { habits: false, predictions: false } } }),
    new Promise((_, reject) => { const timer = setTimeout(() => reject(Error('Parent was incorrectly joined to the independent Team')), 4000); timer.unref(); }),
  ]);
  assert.equal(terminal.payload.status, 'completed', JSON.stringify(terminal));
  assert.equal(host.hasActiveSession('parent'), true, 'Team keeps the session in use after the turn ends');
  for (let attempt = 0; attempt < 400 && !childRequests.length; attempt++) await new Promise(done => setTimeout(done, 10));
  assert.ok(childRequests.length > 0);
  const active = (await host.sendCommand({ kind: TEAM_WORKFLOW_COMMAND, payload: { action: 'list' } })).runs[0];
  assert.equal(active.nodes[0].sessionId, childRequests[0].sessionId, 'persist the child identity before model execution, not only after its result');
  const [activeView] = await overviews('parent');
  assert.equal(activeView.status, 'running');
  assert.deepEqual(activeView.nodes.map(({id,dependsOn})=>[id,dependsOn]), [['prepare',[]],['verify',['prepare']]]);
  assert.equal(activeView.nodes[1].status,'pending');
  assert.deepEqual(await overviews('other-parent'),[]);
  assert.deepEqual(await overviews('parent','2099-01-01T00:00:00.000Z'),[]);
  release();
  let run;
  for (let attempt = 0; attempt < 400; attempt++) {
    run = (await host.sendCommand({ kind: TEAM_WORKFLOW_COMMAND, payload: { action: 'list' } })).runs[0];
    if (run?.status !== 'running') break;
    await new Promise(done => setTimeout(done, 10));
  }
  assert.equal(run?.status, 'completed', JSON.stringify(run));
  const [settledView] = await overviews('parent',run.createdAt);
  assert.deepEqual(settledView.nodes.map(n=>[n.sessionId,n.status]),run.nodes.map(n=>[n.sessionId,n.status]));
  assert.equal(settledView.name,'Warehouse');
  assert.doesNotMatch(JSON.stringify(settledView),/system_prompt|Check the order|finalResponse|PRIVATE PARENT ROLE/);
  assert.doesNotMatch(JSON.stringify(childRequests.map(request => request.messages)), /PRIVATE PARENT ROLE/);
  const verify = childRequests.find(request => request.metadata.teamMemberId === 'verify');
  assert.match(JSON.stringify(verify.messages), /Warehouse dispatch requires a verified order number/);
  assert.notEqual(run.nodes[0].sessionId, run.nodes[1].sessionId);
  const child = await host.sendCommand({ kind: GET_RUNTIME_SESSION_COMMAND, payload: { sessionId: run.nodes[1].sessionId } });
  assert.equal(child.turns.length, 1);
  await host.sendCommand({ kind: 'runtime.shutdown', payload: {} });
  host = new InMemoryRuntimeHost({ dataRoot: root, provider });
  const restored = await host.sendCommand({ kind: TEAM_WORKFLOW_COMMAND, payload: { action: 'status', run_id: run.id } });
  assert.equal(restored.status, 'completed');
  assert.deepEqual(restored.nodes, run.nodes);
});

for (const finishBeforeWait of [false, true]) test(`Team reads a real file and delivers its final result once (${finishBeforeWait ? 'settled before wait' : 'wait during execution'})`, async t => {
  const root = await mkdtemp(join(tmpdir(), 'cardbush-native-team-host-'));
  const inventory = join(root, 'inventory.txt');
  await writeFile(inventory, 'SKU_42_AVAILABLE=7');
  let host;
  t.after(async () => {
    await host?.sendCommand({ kind: 'runtime.shutdown', payload: {} });
    assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep + 'cardbush-native-team-host-'));
    await rm(root, { recursive: true, force: true });
  });
  const rounds = new Map(), parents = [], children = [];
  const provider = { async *stream(request) {
    const base = { protocol: 'bush.model_event.v1', requestId: request.requestId, createdAt: new Date().toISOString() };
    const round = (rounds.get(request.turnId) ?? 0) + 1; rounds.set(request.turnId, round);
    const call = (name, args) => ({ ...base, sequence: 0, kind: 'tool_call_delta', index: 0,
      toolCallId: `${request.turnId}-${round}`, nameDelta: name, argumentsDelta: JSON.stringify(args) });
    let text;
    if (request.metadata.registeredAgentId) {
      children.push(structuredClone(request));
      if (request.metadata.teamMemberId === 'stock') {
        if (round === 1) {
          yield call('read_file', { path: inventory });
          yield { ...base, sequence: 1, kind: 'response_completed', finishReason: 'tool_calls' }; return;
        }
        assert.match(request.messages.filter(message => message.role === 'tool').map(message => message.content).join('\n'), /SKU_42_AVAILABLE=7/);
        text = 'INVENTORY_EVIDENCE: SKU 42 has 7 units.';
      } else {
        assert.match(JSON.stringify(request.messages), /INVENTORY_EVIDENCE: SKU 42 has 7 units/);
        text = 'FINAL_DELIVERABLE: Order 42 can use the 7 available units.';
      }
    } else {
      parents.push(structuredClone(request));
      if (round === 1) {
        yield call('team', { action: 'run', team_id: 'inventory', input: 'Check order 42 against the inventory file.' });
        yield { ...base, sequence: 1, kind: 'response_completed', finishReason: 'tool_calls' }; return;
      }
      const receipt = JSON.parse(request.messages.filter(message => message.role === 'tool').at(-1).content);
      if (round === 2) {
        if (finishBeforeWait) {
          for (let attempt = 0; attempt < 400; attempt++) {
            const run = await host.sendCommand({ kind: TEAM_WORKFLOW_COMMAND, payload: { action: 'status', run_id: receipt.task_id } });
            if (run.status === 'completed') break;
            await new Promise(done => setTimeout(done, 10));
            assert.ok(attempt < 399, 'Team completion timed out');
          }
        }
        yield call('wait', { task_ids: [receipt.task_id] });
        yield { ...base, sequence: 1, kind: 'response_completed', finishReason: 'tool_calls' }; return;
      }
      assert.equal(receipt.tasks[0].status, 'completed', JSON.stringify(receipt));
      assert.equal(receipt.tasks[0].result, undefined);
      const notices = request.messages.filter(message => message.name === 'subagent_result');
      assert.equal(notices.length, 1);
      const delivered = JSON.parse(notices[0].content);
      assert.equal(delivered.nodes[0].output, undefined);
      assert.match(delivered.nodes[1].output, /FINAL_DELIVERABLE/);
      assert.equal(request.messages.filter(message => message.content.includes('FINAL_DELIVERABLE')).length, 1);
      assert.doesNotMatch(JSON.stringify(request.messages), /INVENTORY_EVIDENCE/);
      text = 'Order checked from inventory.';
    }
    if (request.metadata.registeredAgentId && !request.messages.some(message => message.role === 'tool' && message.content.includes('bush.team_submission.v1'))) {
      yield call('team_submit', { status: 'submitted', summary: text });
      yield { ...base, sequence: 1, kind: 'response_completed', finishReason: 'tool_calls' }; return;
    }
    yield { ...base, sequence: 0, kind: 'text_delta', delta: text };
    yield { ...base, sequence: 1, kind: 'response_completed', finishReason: 'stop' };
  } };
  host = new InMemoryRuntimeHost({ dataRoot: root, provider });
  for (const [id, allowed_tools] of [['clerk', ['read_file']], ['reviewer', []]]) {
    await host.sendCommand({ kind: AGENT_REGISTRY_COMMAND, payload: { action: 'save', expected_revision: 0,
      definition: { id, name: id, system_prompt: 'Use verified records and the requested output format.', allowed_tools, guards: ['read_only'] } } });
  }
  await host.sendCommand({ kind: TEAM_WORKFLOW_COMMAND, payload: { action: 'save', expected_revision: 0, definition: {
    id: 'inventory', name: 'Inventory', nodes: [
      { id: 'stock', agent_id: 'clerk', prompt: 'Read the inventory file.' },
      { id: 'final', agent_id: 'reviewer', prompt: 'Assess availability from the stock evidence.', depends_on: ['stock'] },
    ],
  } } });
  const tools = await host.sendCommand({ kind: 'runtime.get_tool_catalog', payload: {} });
  const terminal = await host.runSessionTurn({ protocol: 'bush.session_turn_request.v1', requestId: 'parent-request', sessionId: 'parent', turnId: 'parent-turn',
    model: 'fixture', prefixMessages: [{ role: 'system', content: 'PRIVATE PARENT CONTEXT' }],
    inputMessages: [{ messageId: 'user', message: { role: 'user', content: 'Check inventory with the team.' } }], tools,
    permissionMode: 'all_free', metadata: { workspaceDir: root, individuation: { habits: false, predictions: false } } });
  assert.equal(terminal.payload.status, 'completed', JSON.stringify({ terminal, lastChildResults: children.at(-1)?.messages.filter(message => message.role === 'tool') }));
  assert.equal(parents.length, 3, 'run, wait, final reply; no redundant model round');
  const session = await host.sendCommand({ kind: GET_RUNTIME_SESSION_COMMAND, payload: { sessionId: 'parent' } });
  const references = session.turns[0].messages.flatMap(message => message.metadata?.taskResultReferences ?? []);
  const receipt = JSON.parse(parents[2].messages.find(message => message.name === 'subagent_result').content);
  assert.deepEqual(references, [{ sessionId: 'parent', taskId: receipt.run_id, attempt: receipt.result_version }]);
  assert.equal(children.length, 5, 'stock reads, both children submit explicitly, then end their turns');
  assert.doesNotMatch(JSON.stringify(children), /PRIVATE PARENT CONTEXT/);
});

for (const status of ['submitted', 'blocked']) test(`an explicit ${status} declaration permits a silent child finish without host recovery instructions`, async t => {
  const root = await mkdtemp(join(tmpdir(), 'cardbush-team-declaration-')); let host, rounds = 0;
  t.after(async () => { await host?.sendCommand({ kind: 'runtime.shutdown', payload: {} });
    assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep + 'cardbush-team-declaration-')); await rm(root, { recursive: true, force: true }); });
  host = new InMemoryRuntimeHost({ dataRoot: root, provider: { async *stream(request) {
    const base = { protocol: 'bush.model_event.v1', requestId: request.requestId, createdAt: new Date().toISOString() };
    assert.doesNotMatch(JSON.stringify(request.messages), /empty_stop_recovery/);
    if (++rounds === 1) {
      yield { ...base, sequence: 0, kind: 'tool_call_delta', index: 0, toolCallId: 'submission', nameDelta: 'team_submit', argumentsDelta: JSON.stringify({ status, summary: 'My explicit declaration', artifacts: ['missing://artifact'] }) };
      yield { ...base, sequence: 1, kind: 'response_completed', finishReason: 'tool_calls' };
    } else yield { ...base, sequence: 0, kind: 'response_completed', finishReason: 'stop' };
  } } });
  const tools = await host.sendCommand({ kind: 'runtime.get_tool_catalog', payload: {} });
  const terminal = await host.runSessionTurn({ protocol: 'bush.session_turn_request.v1', requestId: 'r', sessionId: 'child', turnId: 't', model: 'fixture',
    inputMessages: [{ messageId: 'u', message: { role: 'user', content: 'Submit your decision.' } }], tools, permissionMode: 'all_free', metadata: { agentRole: 'child', individuation: { habits: false, predictions: false } } });
  assert.equal(rounds, 2); assert.equal(terminal.payload.status, 'completed'); assert.equal(terminal.payload.reason, 'child_delivery_declared');
});
