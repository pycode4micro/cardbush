import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ProductHost, PRODUCT_HOST_IPC_PROTOCOL, ProductModelConfigStore } from "../dist/index.js";

if (process.platform !== 'win32') {
  const keys = ['CARDBUSH_CREDENTIAL_KEY', 'CARDBUSH_CREDENTIAL_KEY_FILE'];
  test.before(t => {
    const original = keys.map(key => [key, process.env[key]]);
    t.after(() => {
      for (const [key, value] of original) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
    delete process.env.CARDBUSH_CREDENTIAL_KEY_FILE;
    process.env.CARDBUSH_CREDENTIAL_KEY = randomBytes(32).toString('hex');
  });
}

test('revision-aware Product Host clients cannot replace a newer catalogue or reasoning patch', async () => {
  const path = join(await mkdtemp(join(tmpdir(), 'cardbush-model-revisions-')), 'models.json');
  await writeFile(path, JSON.stringify({ version: 1, defaultModelId: 'a', models: [{ id: 'a', provider: 'custom', model: 'original', apiKey: '' }] }));
  const connect = () => {
    const store = new ProductModelConfigStore(path);
    const host = new ProductHost({
      get: async () => store.publicPayload(await store.read()),
      update: async config => store.publicPayload(await store.write(config)),
      resolve: async () => ({}),
      updateReasoning: async (modelId, effort) => store.publicPayload(await store.updateReasoning(modelId, effort)),
    });
    return command => host.execute({ protocol: PRODUCT_HOST_IPC_PROTOCOL, ...command });
  };
  const first = connect(), second = connect();
  const [a, b] = await Promise.all([first({ kind: 'models.get' }), second({ kind: 'models.get' })]).then(results => results.map(result => result.value));
  assert.equal(a.revision, b.revision);
  const outcomes = await Promise.all([
    first({ kind: 'models.update', config: { ...a, expectedRevision: a.revision, models: [{ ...a.models[0], modelName: 'first update' }] } }),
    second({ kind: 'models.update', config: { ...b, expectedRevision: b.revision, models: [{ ...b.models[0], modelName: 'second update' }] } }),
  ]);
  assert.equal(outcomes.filter(result => result.ok).length, 1);
  const winner = outcomes.find(result => result.ok);
  const stale = outcomes.find(result => !result.ok);
  assert.notEqual(winner.value.revision, a.revision);
  assert.equal(stale.error.code, 'model_config_revision_conflict');
  const latest = await first({ kind: 'model.reasoning.update', modelId: 'a', reasoningEffort: 'high' });
  const staleAfterPatch = await second({ kind: 'models.update', config: { ...winner.value, expectedRevision: winner.value.revision } });
  assert.equal(staleAfterPatch.error.code, 'model_config_revision_conflict');
  const reloaded = await connect()({ kind: 'models.get' });
  assert.equal(reloaded.value.revision, latest.value.revision);
  assert.equal(reloaded.value.models[0].reasoningEffort, 'high');
  assert.equal(reloaded.value.models[0].modelName, winner.value.models[0].modelName);
});

test('reasoning belongs to each configuration, survives restart, and clears explicitly to provider default', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cardbush-model-reasoning-'));
  const path = join(root, 'models.json'), store = new ProductModelConfigStore(path);
  await store.write({ defaultModelId: 'a', models: [
    { id: 'a', provider: 'custom', model: 'same-name', apiKey: 'secret-a', reasoningEffort: 'max' },
    { id: 'b', provider: 'custom', model: 'same-name', apiKey: 'secret-b', reasoningEffort: 'low', apiProtocol: 'openai_chat_completions' },
    { id: 'c', provider: 'custom', model: 'third-model', apiKey: 'secret-c' },
  ] });
  assert.deepEqual((await new ProductModelConfigStore(path).read()).models.map(model => model.reasoningEffort), ['max', 'low', undefined]);
  // Independent quick edits must not overwrite another model or change the default model.
  await Promise.all([store.updateReasoning('a', 'medium'), store.updateReasoning('b', 'max')]);
  let snapshot = await store.read();
  assert.deepEqual(snapshot.models.map(model => model.reasoningEffort), ['medium', 'high', undefined]);
  assert.equal(snapshot.defaultModelId, 'a');
  assert.deepEqual(snapshot.models.map(model => model.apiKey), ['secret-a', 'secret-b', 'secret-c']);
  const publicValue = store.publicPayload(snapshot);
  publicValue.models[0].reasoningEffort = null;
  snapshot = await store.write(publicValue);
  assert.equal(snapshot.models[0].reasoningEffort, undefined);
  assert.equal(store.publicPayload(await new ProductModelConfigStore(path).read()).models[0].reasoningEffort, null);
  await store.updateReasoning('b', null);
  const before = await readFile(path, 'utf8');
  await assert.rejects(store.updateReasoning('c', 'invalid'));
  await assert.rejects(store.updateReasoning('missing', 'high'));
  assert.equal(await readFile(path, 'utf8'), before, 'invalid updates leave all model settings intact');
});

test('protocol and custom headers round-trip through public editing, preserving saved credentials', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cardbush-model-protocol-'));
  const store = new ProductModelConfigStore(join(root, 'models.json'));
  const original = { id: 'gateway', provider: 'openai', model: 'model', apiKey: 'saved-secret', baseURL: 'https://opencode.ai/zen/go/v1' };
  let saved = await store.write({ models: [original] });
  assert.equal(saved.models[0].apiProtocol, 'openai_responses');
  for (const apiProtocol of ['openai_chat_completions', 'anthropic_messages', 'openai_responses']) {
    const publicValue = store.publicPayload(saved);
    publicValue.models[0].apiProtocol = apiProtocol;
    publicValue.models[0].defaultHeaders = { 'x-session-id': '{{sessionId}}' };
    saved = await store.write(publicValue);
    assert.equal(saved.models[0].apiKey, 'saved-secret');
    assert.equal((await store.read()).models[0].apiProtocol, apiProtocol);
    assert.deepEqual(store.publicPayload(saved).models[0].defaultHeaders, { 'x-session-id': '{{sessionId}}' });
  }
  const publicValue = store.publicPayload(saved);
  publicValue.models[0].defaultHeaders = {};
  assert.deepEqual((await store.write(publicValue)).models[0].defaultHeaders, {});
  publicValue.models[0].apiProtocol = 'unknown';
  await assert.rejects(store.write(publicValue));
  publicValue.models[0].apiProtocol = 'openai_responses';
  publicValue.models[0].defaultHeaders = { 'x-bad': 'value\r\nnew-header: injected' };
  await assert.rejects(store.write(publicValue));
});

test("persists model secrets in the Product Host and only exposes masked facts", async () => {
  const root = await mkdtemp(join(tmpdir(), "cardbush-model-config-"));
  const path = join(root, "models.json");
  const store = new ProductModelConfigStore(path);
  const created = await store.write({
    defaultModelId: "vision",
    models: [{
      id: "vision",
      provider: "volcengine",
      modelName: "deepseek-v4-vision-exp",
      apiKey: "secret-provider-key",
      baseUrl: "https://example.test/v1",
    }],
  });
  assert.equal(created.models[0].apiKey, "secret-provider-key");
  const publicPayload = store.publicPayload(created);
  assert.equal(publicPayload.models[0].apiKey, "");
  assert.equal(publicPayload.models[0].hasApiKey, true);
  assert.equal(JSON.stringify(publicPayload).includes("secret-provider-key"), false);
  assert.equal((await readFile(path, "utf8")).includes("secret-provider-key"), false);
  assert.equal((await new ProductModelConfigStore(path).read()).models[0].apiKey, 'secret-provider-key');

  const preserved = await store.write({
    defaultModelId: "vision",
    models: [{
      id: "vision",
      provider: "volcengine",
      modelName: "deepseek-v4-vision-exp",
      apiKey: "",
      baseUrl: "https://example.test/v1",
    }],
  });
  assert.equal(preserved.models[0].apiKey, "secret-provider-key");
});

test("imports only missing credentials from an identity-matched legacy snapshot", async () => {
  const root = await mkdtemp(join(tmpdir(), "cardbush-model-migration-"));
  const path = join(root, "models.json");
  const store = new ProductModelConfigStore(path);
  await store.write({
    defaultModelId: "vision",
    models: [{
      id: "vision",
      provider: "deepseek",
      modelName: "deepseek-v4-flash-vision-exp",
      apiKey: "",
      baseUrl: "https://api.deepseek.com",
    }, {
      id: "existing",
      provider: "volcengine",
      modelName: "glm-5.3",
      apiKey: "current-secret",
      baseUrl: "https://ark.example.test/v1",
    }, {
      id: "different-endpoint",
      provider: "deepseek",
      modelName: "deepseek-v4-flash-vision-exp",
      apiKey: "",
      baseUrl: "https://untrusted.example.test/v1",
    }],
  });

  const imported = await store.migrateMissingCredentials({
    version: 1,
    default_model_id: "vision",
    models: [{
      id: "vision",
      provider: "deepseek",
      model: "deepseek-v4-flash-vision-exp",
      api_key: "legacy-vision-secret",
      base_url: "https://api.deepseek.com/",
    }, {
      id: "existing",
      provider: "volcengine",
      model: "glm-5.3",
      api_key: "stale-secret",
      base_url: "https://ark.example.test/v1",
    }],
  });

  assert.equal(imported, 1);
  const snapshot = await store.read();
  assert.equal(snapshot.models[0].apiKey, "legacy-vision-secret");
  assert.equal(snapshot.models[1].apiKey, "current-secret");
  assert.equal(snapshot.models[2].apiKey, "");
  assert.equal(JSON.stringify(store.publicPayload(snapshot)).includes("legacy-vision-secret"), false);
});

test("rejects impossible token limits in updates and stored snapshots", async () => {
  const root = await mkdtemp(join(tmpdir(), "cardbush-model-token-limits-"));
  const path = join(root, "models.json");
  const store = new ProductModelConfigStore(path);
  await assert.rejects(() => store.write({
    defaultModelId: "invalid",
    models: [{
      id: "invalid",
      provider: "deepseek",
      modelName: "deepseek-v4-flash-vision-exp",
      apiKey: "secret",
      maxContextTokens: 256000,
      maxCompletionTokens: 384000,
    }],
  }), /Model invalid: maxOutputTokens \(384000\) must be less than maxContextTokens \(256000\)/);

  await writeFile(path, JSON.stringify({
    version: 1,
    defaultModelId: "legacy",
    models: [{
      id: "legacy",
      provider: "deepseek",
      model: "deepseek-v4-flash-vision-exp",
      apiKey: "secret",
      maxContextTokens: 256000,
      maxOutputTokens: 384000,
    }],
  }));
  await assert.rejects(
    () => store.read(),
    /Model legacy: maxOutputTokens \(384000\) must be less than maxContextTokens \(256000\)/,
  );
});
