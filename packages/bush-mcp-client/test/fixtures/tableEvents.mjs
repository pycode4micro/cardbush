import assert from 'node:assert/strict';

export const extension = 'io.modelcontextprotocol/events';
export const eventName = 'game.turn';
const idKey = 'io.modelcontextprotocol/subscriptionId';

// Exercise the published SEP-3415 JSON-RPC frames independently of the client adapter.
export function tableEvents(state, options) {
  const history = new Map();
  const streams = new Map();
  const events = seat => {
    if (!history.has(seat)) history.set(seat, []);
    return history.get(seat);
  };
  state.streams = streams;
  state.opens = [];
  state.lists = 0;
  state.emit = async (...items) => {
    for (const item of items) {
      const entries = events(item.threadId);
      const frame = { name: eventName, timestamp: '2026-12-17T09:00:00Z', eventId: item.eventId,
        data: JSON.parse(item.text), cursor: String(entries.length + 1) };
      entries.push(frame);
      await streams.get(item.threadId)?.notify('event', frame);
    }
  };
  return async (message, send, signal) => {
    const { id, method, params } = message;
    if (method === 'notifications/cancelled') {
      for (const [seat, stream] of streams) if (stream.id === params.requestId) streams.delete(seat);
      return;
    }
    assert.ok(params._meta['io.modelcontextprotocol/clientCapabilities'].extensions[extension]);
    const reply = body => send({ id, jsonrpc: '2.0', result: { resultType: 'complete', ...body } });
    if (method === 'events/list') {
      state.lists++;
      return reply({ events: [{ name: eventName, delivery: [options.events],
        inputSchema: { type: 'object', required: ['seat'], properties: { seat: { type: 'string' } }, additionalProperties: false },
        payloadSchema: { type: 'object', required: ['actionType'], properties: { actionType: { type: 'string' } } } }] });
    }
    assert.equal(params.name, eventName);
    const seat = params.arguments.seat;
    state.opens.push({ seat, cursor: params.cursor, method });
    const entries = events(seat), start = params.cursor === null ? entries.length : Number(params.cursor);
    if (method === 'events/poll') {
      return reply({ events: entries.slice(start).map(({ cursor, ...event }) => event), hasMore: false,
        cursor: String(entries.length), nextPollMs: 1000, truncated: false });
    }
    assert.equal(method, 'events/stream');
    const stream = { id, notify: (kind, data, key = id) => send({ jsonrpc: '2.0', method: 'notifications/events/' + kind,
      params: { ...data, _meta: { [idKey]: key } } }) };
    streams.set(seat, stream);
    signal?.addEventListener('abort', () => { if (streams.get(seat) === stream) streams.delete(seat); }, { once: true });
    await stream.notify('active', { cursor: String(start), truncated: false, heartbeatMs: 30000 });
    for (const entry of entries.slice(start)) await stream.notify('event', entry);
  };
}
