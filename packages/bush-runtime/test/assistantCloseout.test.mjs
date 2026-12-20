import test from 'node:test';
import { createHash } from 'node:crypto';
import { PERSONAL_ASSISTANT_SESSION } from '@cardbush/bush-protocol';
import { synchronizeBuiltinSchemas } from '../dist/builtinToolDisclosure.js';
import assert from 'node:assert/strict';
import { AssistantCacheDiagnostics, assistantCacheState } from '../dist/assistantCacheDiagnostics.js';
import { assistantEventDefinition, assistantEventDisclosure } from '../dist/assistantEventContract.js';
import { closeoutDeclarations } from '../dist/assistantRoundContext.js';

test('wire retention never takes space needed by the final answer', () => {
  const request = { protocol: 'bush.model_request.v1', requestId: 'r', sessionId: 's', turnId: 't',
    tools: [], messages: [{ role: 'user', content: 'hi' }], metadata: { contextWindowTokens: 4096 },
    model: 'fixture', maxOutputTokens: 512 };
  const tools = [{ name: 'note', description: 'x'.repeat(50_000), inputSchema: { type: 'object' } }];
  assert.equal(closeoutDeclarations(request, tools), undefined);
  request.metadata.contextWindowTokens = 400_000;
  assert.deepEqual(closeoutDeclarations(request, tools), tools);
  assert.equal(closeoutDeclarations({ ...request, tools }, tools), undefined);
});

test('actual attempts stay bounded and separate routing, tool changes, missing usage and message rewrites', () => {
  const tracker = new AssistantCacheDiagnostics();
  const project = (inputDigests, tools, attempt = 1) => tracker.project({ format: 'fixture', transport: 'full',
    inputDigests, parameterDigests: { tools, ...(attempt === 2 ? { tool_choice: 'none' } : {}) },
    cacheRouting: { mode: 'session', keyDigest: tools } }, attempt, true);
  for (let i = 0; i < 40; i++) project(['unlogged'], 'private');
  project(['unlogged', 'additional'], 'private', 2);
  tracker.usage({ inputTokens: 55, cachedInputTokens: 0 });
  project(['rewrite'], 'changed');
  tracker.beginAttempt();
  tracker.usage({ inputTokens: 999 });
  const { recent } = assistantCacheState.parse(tracker.snapshot());
  assert.equal(recent.length, 32);
  assert.equal(recent.at(-3).inputTokens, undefined);
  assert.equal(recent.at(-2).cachedInputTokens, 0);
  assert.equal(recent.at(-2).prefix, 'preserved');
  assert.equal(recent.at(-2).toolsChanged, false);
  assert.equal(recent.at(-2).choiceChanged, true);
  assert.equal(recent.at(-1).prefix, 'changed');
  assert.equal(recent.at(-1).routingChanged, true);
  assert.equal(recent.at(-1).toolsChanged, true);
  assert.equal(recent.at(-1).inputTokens, undefined);
  assert.doesNotMatch(JSON.stringify(recent), /private|unlogged|additional/);
  for (const invalid of [undefined, 'bad']) assert.deepEqual(assistantCacheState.parse({ ...tracker.snapshot(), recent: invalid }).recent, []);
});

test('all recalled event schemas expand exactly to the original scoped fields and constraints', () => {
  const original = structuredClone(assistantEventDefinition);
  const variants = [original, ...Object.values(assistantEventDisclosure.project).map(project => project(original))];
  for (const definition of variants) {
    const expected = structuredClone(definition);
    const result = assistantEventDisclosure.projectReceipt(definition);
    assert.deepEqual(definition, expected);
    const { $defs, ...body } = result.inputSchema;
    function expand(value) {
      if (Array.isArray(value)) return value.map(expand);
      if (!value || typeof value !== 'object') return value;
      if (value.$ref) {
        assert.match(value.$ref, /^#\/\$defs\/\w+$/);
        const key = value.$ref.split('/').at(-1);
        assert.ok(Object.hasOwn($defs, key));
        return expand($defs[key]);
      }
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expand(v)]));
    }
    assert.deepEqual(expand(body), expected.inputSchema);
    if (JSON.stringify(definition).length > 20_000) assert.ok(JSON.stringify(result).length < JSON.stringify(definition).length * 0.75);
  }
  assert.deepEqual(assistantEventDefinition, original);
});

test('only exact delivered event schemas unlock invocation, including previously saved full receipts', () => {
  const definition = assistantEventDefinition;
  const registry = { hostToolName: name => name, resolve: name => name === definition.name ? { definition, disclosureActions: assistantEventDisclosure } : undefined };
  const revision = createHash('sha256').update(JSON.stringify(definition)).digest('hex');
  const loaded = (schema, { sessionId = PERSONAL_ASSISTANT_SESSION, digest = revision, paired = true } = {}) => {
    const request = { sessionId, tools: [definition], metadata: {} };
    const output = { protocol: 'bush.tool_schema.v1', action: 'load', sessionId,
      matches: [{ ...schema, source: 'native', revision: digest }] };
    synchronizeBuiltinSchemas(registry, request, [
      { role: 'assistant', toolCalls: [{ name: 'get_tool_schema', id: 'lookup' }] },
      { role: 'tool', toolCallId: paired ? 'lookup' : 'other', content: JSON.stringify(output) },
    ]);
    return request.metadata.builtinToolSchemas[definition.name];
  };
  const compact = assistantEventDisclosure.projectReceipt(definition);
  assert.equal(loaded(definition), revision);
  assert.equal(loaded(compact), revision);
  const previous = assistantEventDisclosure.previousReceipt(definition);
  assert.equal(loaded(previous), revision);
  assert.equal(loaded(previous, { sessionId: 'project' }), undefined);
  assert.equal(loaded(previous, { digest: 'expired' }), undefined);
  assert.deepEqual(compact.inputSchema.$defs.dateTime, definition.inputSchema.properties.at);
  assert.ok(JSON.stringify(compact).length + 800 < JSON.stringify(previous).length);
  const edited = structuredClone(compact);
  edited.inputSchema.$defs.dateTime.pattern = '.*';
  assert.equal(loaded(edited), undefined);
  previous.inputSchema.properties.at.pattern = '.*';
  assert.equal(loaded(previous), undefined);
  assert.equal(loaded(compact, { sessionId: 'project' }), undefined);
  assert.equal(loaded(compact, { paired: false }), undefined);
  assert.equal(loaded(compact, { digest: 'expired' }), undefined);
  compact.inputSchema.$defs.lifetime = { type: 'string' };
  assert.equal(loaded(compact), undefined);
});
