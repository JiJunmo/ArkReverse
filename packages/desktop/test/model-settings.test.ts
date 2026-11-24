import assert from "node:assert/strict";
import { copyFile, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { ModelSettingsStore } from "../src/main/model-settings.js";
import type { SecurityModelSave } from "@arkreverse/plugin-sdk";

const input: SecurityModelSave = {
  provider: { id: "local-gateway", name: "Local gateway", type: "openai-compatible", baseUrl: "http://127.0.0.1:9999/v1/", timeoutMs: 60_000, apiKey: "not-a-real-secret" },
  model: { id: "analysis", providerId: "local-gateway", name: "Analysis", modelId: "mock-agent", contextWindow: 128_000,
    maxOutputTokens: 8192, temperature: 0.2, concurrency: 2 }, makeDefault: true,
};
test("model settings persist provider/model identities and keep secrets out of public responses", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ark-model-settings-"));
  try {
    const path = join(dir, "models.json");
    const store = new ModelSettingsStore(path);
    const settings = await store.save(input);
    assert.equal(settings.defaultModelId, "analysis");
    assert.equal(settings.providers[0]?.baseUrl, "http://127.0.0.1:9999/v1");
    assert.equal(JSON.stringify(settings).includes("not-a-real-secret"), false);
    assert.equal(JSON.parse(await readFile(path, "utf8")).providers[0].apiKey, "not-a-real-secret");
    assert.equal(settings.credentialStorage, "local-file");
    if (process.platform !== "win32") assert.equal((await stat(path)).mode & 0o777, 0o600);
    const reopened = new ModelSettingsStore(path);
    const ref = String((await reopened.profile("analysis")).credentialRef);
    assert.equal(await reopened.secret(ref), "not-a-real-secret");
    const { apiKey: _key, ...provider } = input.provider;
    await reopened.save({ ...input, provider, model: { ...input.model, modelId: "updated-agent" } });
    assert.equal(await reopened.secret(ref), "not-a-real-secret");
    assert.equal((await reopened.profile("analysis")).modelId, "updated-agent");
    assert.equal((await reopened.list()).models[0]?.revision, 2);
    const portablePath = join(dir, "copied-to-another-platform.json");
    await copyFile(path, portablePath);
    const portable = new ModelSettingsStore(portablePath);
    assert.equal(await portable.secret(ref), "not-a-real-secret");
    assert.deepEqual(await portable.list(), await reopened.list());
    await assert.rejects(reopened.save({ ...input, provider: { ...provider, baseUrl: "https://other.invalid/v1" } }), /重新填写 API Key/);
    const removed = await reopened.remove("analysis");
    assert.deepEqual(removed.models, []);
    assert.deepEqual(removed.providers, []);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("settings reject invalid endpoints and parameter ranges without creating a configuration", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ark-model-settings-errors-"));
  try {
    const store = new ModelSettingsStore(join(dir, "models.json"));
    await assert.rejects(store.save({ ...input, provider: { ...input.provider, baseUrl: "https://user:secret@example.com/v1" } }), /Base URL/);
    await assert.rejects(store.save({ ...input, model: { ...input.model, maxOutputTokens: 256_000 } }), /最大输出/);
    await assert.rejects(store.save({ ...input, provider: { ...input.provider, apiKey: "" } }), /请填写 API Key/);
    assert.deepEqual((await store.list()).models, []);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("legacy keychain settings preserve model metadata, require re-entry, and back up the original ciphertext", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ark-model-settings-legacy-"));
  try {
    const path = join(dir, "models.json");
    const { apiKey: _key, ...provider } = input.provider;
    const original = JSON.stringify({ version: 1, providers: [{ ...provider, hasApiKey: true, sealedKey: "legacy-os-ciphertext" }],
      models: [{ ...input.model, revision: 3 }], defaultModelId: input.model.id });
    await writeFile(path, original);
    const store = new ModelSettingsStore(path);
    const initial = await store.list();
    assert.equal(initial.providers[0]?.hasApiKey, false);
    assert.equal(initial.models[0]?.revision, 4);
    assert.equal(JSON.stringify(initial).includes("legacy-os-ciphertext"), false);
    await assert.rejects(store.profile(input.model.id), /重新填写 API Key/);
    await assert.rejects(store.save({ ...input, provider }), /请填写 API Key/);
    assert.equal(await readFile(path, "utf8"), original);
    await store.save(input);
    assert.equal(await readFile(`${path}.v1.bak`, "utf8"), original);
    assert.equal(JSON.parse(await readFile(path, "utf8")).version, 3);
    assert.equal((await store.list()).models[0]?.revision, 5);
    const ref = String((await store.profile(input.model.id)).credentialRef);
    assert.equal(await store.secret(ref), input.provider.apiKey);
    await store.save({ ...input, provider: { ...input.provider, apiKey: "replacement-key" } });
    assert.equal(await readFile(`${path}.v1.bak`, "utf8"), original);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("old mandatory output limits migrate to provider defaults and new overrides are optional", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ark-model-output-policy-"));
  try {
    const path = join(dir, "models.json");
    const original = JSON.stringify({ version: 2, providers: [input.provider], models: [{ ...input.model, revision: 1 }], defaultModelId: input.model.id });
    await writeFile(path, original);
    const store = new ModelSettingsStore(path);
    assert.equal((await store.profile(input.model.id)).maxOutputTokens, undefined);
    assert.equal((await store.list()).models[0]?.revision, 2);
    assert.equal(await readFile(path, "utf8"), original, "Reading should not rewrite credentials");
    const { maxOutputTokens: _oldLimit, ...model } = input.model;
    await store.save({ ...input, model });
    assert.equal((await store.profile(input.model.id)).maxOutputTokens, undefined);
    await store.save(input);
    assert.equal((await new ModelSettingsStore(path).profile(input.model.id)).maxOutputTokens, 8192, "New manual overrides should survive reopening");
    await store.save({ ...input, model });
    assert.equal((await new ModelSettingsStore(path).profile(input.model.id)).maxOutputTokens, undefined);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("failed configuration writes preserve the prior connection and remove no shared credentials", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ark-model-settings-shared-"));
  try {
    const path = join(dir, "models.json"), store = new ModelSettingsStore(path);
    await Promise.all([store.save(input), store.save({ ...input, model: { ...input.model, id: "second" } })]);
    assert.equal((await store.list()).models.length, 2);
    const before = await readFile(path, "utf8");
    const { apiKey: _key, ...provider } = input.provider;
    await assert.rejects(store.save({ ...input, provider: { ...provider, baseUrl: "https://other.invalid/v1" } }), /重新填写 API Key/);
    assert.equal(await readFile(path, "utf8"), before);
    await store.remove("second");
    assert.equal((await store.list()).providers[0]?.hasApiKey, true);
    const ref = String((await store.profile(input.model.id)).credentialRef);
    await store.save({ ...input, provider: { ...input.provider, baseUrl: "https://other.invalid/v1" } });
    await assert.rejects(store.secret(ref), /连接地址已变化/);
    await writeFile(path, '{"version":2,"providers":');
    await assert.rejects(store.save(input), /无法读取/);
    assert.equal(await readFile(path, "utf8"), '{"version":2,"providers":');
  } finally { await rm(dir, { recursive: true, force: true }); }
});
