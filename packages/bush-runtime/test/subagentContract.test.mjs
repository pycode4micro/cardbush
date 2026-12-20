import test from 'node:test';
import assert from 'node:assert/strict';
import Ajv from 'ajv';
import { ToolRegistry, SubagentTaskStore, registerSubagentTool } from '../dist/index.js';
import { decodeSubagentInput } from '../dist/subagentTool.js';
import { withToolDisplayTitle, stripToolDisplayTitle } from '../dist/toolDisplay.js';

const title = 'Continue review';
function schemas() {
  const registry = new ToolRegistry();
  registerSubagentTool(registry, new SubagentTaskStore(), async () => { throw Error('No execution permitted'); }, {
    agents: {}, guideChild: async () => {}, runBackground: async () => {}, remoteAgents: {}, loadPluginAgents: async () => [], onHandoff() {},
  });
  const registration = registry.resolve('subagent'), full = registration.definition;
  const compact = registration.projectModelDefinition(full, { canRecall: true });
  return { full, compact, actions: registration.disclosureActions.project };
}
test('portable full and projected declarations explain the recorded follow-up error and decoder rejects it before dispatch', () => {
  const { full, compact } = schemas();
  const ajv = new Ajv({ strict: false });
  for (const definition of [full, compact]) {
    assert.match(definition.inputSchema.properties.task_id.description, /Follow-up accepts only:.*prompt, task_id, run_in_background/);
    assert.match(definition.inputSchema.properties.name.description, /Omit when task_id or agent_id/);
    for (const keyword of ['allOf', 'anyOf', 'oneOf', 'if', 'then']) assert.equal(keyword in definition.inputSchema, false);
    const validate = ajv.compile(withToolDisplayTitle(definition).inputSchema);
    const followUp = { task_id: 'child-task', prompt: '请收尾', run_in_background: true };
    const input = { display_title: title, ...followUp };
    assert.equal(validate(input), true, JSON.stringify(validate.errors));
    assert.deepEqual(stripToolDisplayTitle({ ...followUp, _display_title: title }, definition),
      stripToolDisplayTitle(input, definition), 'saved legacy calls must decode to the same follow-up');
    assert.match(definition.inputSchema.properties.task_id.description, /recovery_mode/);
    for (const recovery_mode of ['resume', 'rebase', 'restart']) {
      const recovery = { ...input, recovery_mode };
      assert.equal(validate(recovery), true, JSON.stringify(validate.errors));
      assert.equal(decodeSubagentInput(stripToolDisplayTitle(recovery, definition)).recoveryMode, recovery_mode);
    }
    assert.equal(validate({ ...input, recovery_mode: 'unknown' }), false);
    for (const extra of [{ name: '安全与权限审核' }, { mode: 'fork' }, { agent_id: 'employee' }, { target_agent: 'remote' }, { agent_type: 'plugin:role' }]) {
      assert.throws(() => decodeSubagentInput(stripToolDisplayTitle({ ...input, ...extra }, definition)));
    }
    assert.throws(() => decodeSubagentInput({ ...stripToolDisplayTitle(input, definition), name: '安全与权限审核' }), /Remove name.*has not started or guided/);
    assert.equal(decodeSubagentInput(stripToolDisplayTitle(input, definition)).taskId, 'child-task');
  }
  assert.match(full.inputSchema.properties.action.description, /save.*only action, agent, expected_revision/);
  assert.throws(() => decodeSubagentInput({ action: 'save', agent: { id: 'a', name: 'A', system_prompt: 'role' }, expected_revision: 0, prompt: 'register' }), /No prompt/);
  const register = { action: 'save', agent: { id: 'a', name: 'A', system_prompt: 'role' }, expected_revision: 0 };
  assert.throws(() => decodeSubagentInput({ ...register, allowed_tools: [] }), /top-level allowed_tools.*agent\.allowed_tools/);
  assert.throws(() => decodeSubagentInput({ ...register, expected_revision: -1 }), /expected_revision/);
  assert.deepEqual(decodeSubagentInput({ ...register, agent: { ...register.agent, allowed_tools: [] } }).registration.agent.allowed_tools, []);
});
test('documented variants validate and invalid cross-field combinations fail before execution', () => {
  const { full } = schemas(), validate = new Ajv({ strict: false }).compile(withToolDisplayTitle(full).inputSchema);
  const cases = [
    [{ prompt: 'read', name: '审核' }, true], [{ prompt: 'read', mode: 'fork' }, true],
    [{ prompt: 'read', mode: 'clean', system_prompt: 'Independent review' }, true],
    [{ prompt: 'read', agent_id: 'employee', mode: 'clean' }, true],
    [{ prompt: 'read', target_agent: 'remote', name: '远程审核' }, true],
    [{ action: 'save', agent: { id: 'reviewer', name: 'Reviewer', system_prompt: 'Review' }, expected_revision: 0 }, true],
    [{ action: 'delete', agent_id: 'reviewer', expected_revision: 1 }, true],
    [{}, false], [{ prompt: '   ' }, false], [{ prompt: 'read', name: 'a\nb' }, false],
    [{ prompt: 'read', mode: 'clean' }, false], [{ prompt: 'read', settings: {} }, false],
    [{ prompt: 'read', system_prompt: 'wrong mode' }, false], [{ prompt: 'read', inherit_context: true }, false],
    [{ prompt: 'read', agent_id: 'employee', name: 'display label' }, true],
    [{ prompt: 'read', agent_id: 'employee', system_prompt: 'override' }, false],
    [{ prompt: 'read', wait_in_turn: true }, false],
    [{ prompt: 'read', agent_id: 'employee', wait_in_turn: 200 }, false],
    [{ prompt: 'read', target_agent: 'remote', run_in_background: true }, true],
    [{ prompt: 'read', target_agent: 'remote', run_in_background: 'true' }, false],
    [{ action: 'save', expected_revision: 0 }, false], [{ action: 'delete', agent_id: 'reviewer' }, false],
  ];
  for (const [input, expected] of cases) {
    if (expected) {
      assert.equal(validate({ display_title: title, ...input }), true, JSON.stringify({ input, errors: validate.errors }));
      assert.deepEqual(stripToolDisplayTitle({ ...input, _display_title: title }, full), input);
      assert.doesNotThrow(() => decodeSubagentInput(input));
    }
    else assert.throws(() => decodeSubagentInput(input), JSON.stringify(input));
  }
  assert.equal(decodeSubagentInput({ prompt: 'read', agent_id: 'employee', name: 'display label' }).name, undefined);
});

test('six independent clean calls use dispatch fields and reject mixed registration arguments', () => {
  const { full, actions } = schemas();
  const ajv = new Ajv({ strict: false });
  const dispatch = ajv.compile(actions.run(full).inputSchema);
  const save = ajv.compile(actions.save(full).inputSchema);
  const remove = ajv.compile(actions.delete(full).inputSchema);
  for (let number = 1; number <= 6; number++) {
    const clean = { mode: 'clean', name: `Player ${number}`, system_prompt: 'Play your assigned role.', prompt: 'Take your turn.' };
    const agent = { id: `player-${number}`, name: clean.name, system_prompt: clean.system_prompt };
    assert.equal(dispatch({ prompt: clean.prompt, agent }), false);
    assert.equal(dispatch(clean), true, JSON.stringify(dispatch.errors));
    assert.equal(decodeSubagentInput(clean).mode, 'clean');
    assert.equal(save({ action: 'save', agent, expected_revision: 0 }), true);
    const flat = { ...agent, expected_revision: 0 };
    assert.equal(save({ action: 'save', ...flat }), true);
    assert.equal(save({ action: 'save', agents: [flat] }), true);
    assert.equal(save({ action: 'save', agents: [flat], ...flat }), false);
    assert.equal(save({ action: 'save', agents: [agent] }), false);
    assert.equal(save({ action: 'save', agents: Array(17).fill(flat) }), false);
    assert.equal(dispatch({ ...clean, agents: [flat] }), false);
    assert.equal(save({ action: 'save', agent, expected_revision: 0, prompt: clean.prompt }), false);
    assert.equal(remove({ action: 'delete', agent_id: agent.id, expected_revision: 1 }), true);
    assert.equal(remove({ action: 'save', agent_id: agent.id, expected_revision: 1 }), false);
  }
});
