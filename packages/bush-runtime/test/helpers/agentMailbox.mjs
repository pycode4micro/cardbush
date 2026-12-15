import assert from 'node:assert/strict';
import { SubagentTaskStore, ToolRegistry } from '../../dist/index.js';
import { RuntimeConversations } from '../../dist/runtimeConversations.js';
import { RuntimeEnvironment } from '../../dist/runtimeEnvironment.js';
import { RuntimeTurnSignals } from '../../dist/turnSignals.js';

const body = message => JSON.parse(message.content.split('\n').at(-1));
function fixture() {
  const tasks = new SubagentTaskStore(), registry = new ToolRegistry();
  const signals = new RuntimeTurnSignals((id, turn) => bus.hasPending(id, turn) ? 'peer_message' : undefined);
  const bus = new RuntimeConversations({ busy: () => false, signal: (id, turn) => signals.wake(id, turn, 'peer_message'),
    run: async () => assert.fail('must not start another turn'), error: assert.fail });
  bus.mailbox.register(registry);
  const env = new RuntimeEnvironment({ get: bus.agents.get.bind(bus.agents), related: bus.agents.related.bind(bus.agents),
    presentPeers: bus.mailbox.present.bind(bus.mailbox), peerRequests: bus.mailbox.requests.bind(bus.mailbox) });
  const tool = registry.resolve('send_message');
  function child(sessionId, meta = {}, { queued, sessionMetadata = {}, originMessageIds, resumedFromTaskId, signal, tools, registered = true } = {}) {
    const turnId = meta.turnId ?? sessionId + '-turn';
    const metadata = { agentRole: 'child', parentSessionId: 'parent', parentTurnId: 'assignment',
      subagentTaskId: 'task-' + turnId, environmentContext: true, projectDir: '/shared', ...meta };
    const request = { sessionId, turnId, metadata, sessionMetadata, tools: tools ?? registry.definitions() };
    if (registered) tasks.start({ parentSessionId: metadata.parentSessionId, parentTurnId: metadata.parentTurnId,
      taskId: metadata.subagentTaskId, childSessionId: sessionId, childTurnId: turnId, agentName: sessionId,
      origin: metadata.teamRunId ? 'team' : 'subagent', originMessageIds, resumedFromTaskId, prompt: 'Work', inheritContext: false, inheritedMessageCount: 0 });
    bus.mailbox.open(request, tasks, registry, signal);
    if (queued) bus.agents.begin(request); else bus.begin(request);
    return request;
  }
  const send = (request, target, message, id = message) => tool.execute({ ...request, toolCall: { id }, turn: { request },
    input: tool.decodeInput({ target, message }) });
  const peers = async request => (await env.snapshot(request, undefined, true)).sections.agents.items.filter(agent => agent.canMessage);
  let next = 0;
  const call = (request, args, id = 'call-' + ++next) => tool.execute({ ...request, toolCall: { id }, turn: { request },
    input: tool.decodeInput(args) });
  const dispatch = request => {
    const messages = bus.take(request.sessionId, request.turnId).map(item => item.message);
    bus.mailbox.dispatched(request.sessionId, request.turnId, messages);
    return messages;
  };
  return { bus, signals, child, send, peers, tool, registry, call, dispatch, env };
}

const address = request => ({ target: request.sessionId, target_execution_id: request.turnId });
const invite = (call, from, to, action = 'request') => {
  call(from, { action: 'list' });
  return call(from, { action, ...address(to) });
};

function* response(request, text, calls = []) {
  const event = { protocol: 'bush.model_event.v1', requestId: request.requestId, createdAt: new Date().toISOString() };
  for (const [index, [name, args]] of calls.entries()) yield { ...event, sequence: index, kind: 'tool_call_delta', index,
    toolCallId: request.turnId + ':' + name + ':' + index, nameDelta: name, argumentsDelta: JSON.stringify(args) };
  if (!calls.length) yield { ...event, sequence: 0, kind: 'text_delta', delta: text };
  yield { ...event, sequence: calls.length || 1, kind: 'response_completed', finishReason: calls.length ? 'tool_calls' : 'stop' };
}

export { body, fixture, address, invite, response };
