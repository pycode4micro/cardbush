import assert from 'node:assert/strict';
import test from 'node:test';
import { toResponsesCreateParams } from '../dist/responses.js';
import { toChatCompletionsParams } from '../dist/chatCompletions.js';
import { strictToolSchema } from '../dist/toolSchemas.js';

const field = { type: 'string', description: 'Reference' };
const object = properties => ({ type: 'object', additionalProperties: false, properties, required: Object.keys(properties) });
const closed = object({ roles: { type: 'array', items: object({ id: field }) } });
const request = { model: 'gpt-4.1', sessionId: 'parent', metadata: {}, messages: [{ role: 'user', content: 'test' }],
  tools: [closed, { ...closed, required: [] }, object({ args: { type: 'object' } })].map((inputSchema, i) =>
    ({ name: 'lookup_' + i, description: 'Lookup', inputSchema })) };

test('strict mode applies only to already closed functions on direct OpenAI endpoints', () => {
  const original = structuredClone(request);
  const responses = options => toResponsesCreateParams(request, options).tools.map(t => t.strict);
  const chat = url => toChatCompletionsParams(request, url).tools.map(t => t.function.strict);
  const eligible = [true, false, false], off = [false, false, false];
  assert.deepEqual(responses(), eligible);
  assert.deepEqual(chat('https://api.openai.com/v1'), eligible);
  assert.deepEqual(responses({ compatibilityMode: true }), off);
  const plan = toResponsesCreateParams(request, { chatGpt: true });
  assert.deepEqual(plan.input.find(item => item.type === 'additional_tools').tools.map(t => t.strict), off);
  for (const baseURL of ['https://api.openai.com.example.org/v1', 'https://gateway.example.com/v1']) {
    assert.deepEqual(responses({ baseURL }), off);
    assert.deepEqual(chat(baseURL), off);
  }
  assert.deepEqual(request, original);
});

test('unsupported constraints, nested open records and excessive depth stay non-strict', () => {
  for (const value of [{ ...field, minLength: 2 }, { ...field, default: 'x' }, { type: 'array' },
    { ...object({ a: field }), additionalProperties: true }, { ...object({ a: field }), required: [] }]) {
    assert.equal(strictToolSchema(object({ item: value })), false);
  }
  let nested = field;
  for (let i = 0; i < 12; i++) nested = object({ nested });
  assert.equal(strictToolSchema(nested), false);
});
