import assert from "node:assert/strict";
import test from "node:test";
import { PluginError } from "@arkreverse/plugin-sdk";
import { assertAnalysisCapable, createChatModel, parseModelProfile } from "../src/index.js";

const profile = {
  id: "analysis-default",
  revision: 1,
  provider: "openai-compatible",
  endpoint: "https://example.invalid/v1",
  modelId: "model-a",
  credentialRef: "secret:model-a",
  contextWindow: 128_000,
  maxOutputTokens: 8_000,
  temperature: 0.2,
  capabilities: {
    tools: true,
    structuredOutput: true,
    streaming: true,
    usage: true,
    tokenCounting: false,
  },
  limits: { concurrency: 2, rpm: 60 },
};

test("model profiles parse with explicit capabilities and defaults", () => {
  const parsed = parseModelProfile(profile);
  assert.equal(parsed.provider, "openai-compatible");
  assert.equal(parsed.limits.concurrency, 2);
  assert.equal(parsed.limits.rpm, 60);
  assert.equal(parsed.capabilities.tools, true);
  const minimal = parseModelProfile({
    id: "minimal",
    revision: 1,
    provider: "anthropic",
    modelId: "claude",
    credentialRef: "secret:claude",
    contextWindow: 200_000,
    maxOutputTokens: 8_000,
  });
  assert.deepEqual(minimal.capabilities, {
    tools: false,
    structuredOutput: false,
    streaming: false,
    usage: false,
    tokenCounting: false,
  });
  assert.equal(minimal.limits.concurrency, 1);
});

test("invalid model configurations are rejected before use", () => {
  assert.throws(() => parseModelProfile({ ...profile, provider: "local" }), PluginError);
  assert.throws(() => parseModelProfile({ ...profile, maxOutputTokens: 200_000 }), PluginError);
  assert.throws(() => parseModelProfile({ ...profile, endpoint: "ftp://example.com" }), PluginError);
  assert.throws(() => parseModelProfile({ ...profile, temperature: 3 }), PluginError);
  assert.throws(() => parseModelProfile({ ...profile, contextWindow: 0 }), PluginError);
});

test("credentials are required and analysis capability is explicit", async () => {
  const parsed = parseModelProfile(profile);
  await assert.rejects(
    createChatModel(parsed, { resolve: async () => null }),
    (error: unknown) => error instanceof PluginError && error.code === "PROVIDER_AUTH",
  );
  const model = await createChatModel(parsed, { resolve: async () => "test-key" });
  assert.equal(model.getName(), "ChatOpenAI");
  assert.equal((model as unknown as { model?: string }).model, "model-a");
  assert.doesNotThrow(() => assertAnalysisCapable(parsed));
  assert.throws(
    () => assertAnalysisCapable({ ...parsed, capabilities: { ...parsed.capabilities, tools: false } }),
    (error: unknown) => error instanceof PluginError && error.code === "CAPABILITY_DENIED",
  );
});

test("anthropic profiles keep the configured endpoint", async () => {
  const parsed = parseModelProfile({
    ...profile,
    provider: "anthropic",
    endpoint: "https://anthropic.example/v1",
    modelId: "claude-test",
  });
  const model = await createChatModel(parsed, { resolve: async () => "test-key" });
  assert.equal(model.getName(), "ChatAnthropic");
  assert.equal((model as unknown as { apiUrl?: string }).apiUrl, "https://anthropic.example/v1");
});
