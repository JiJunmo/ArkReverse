import assert from "node:assert/strict";
import test from "node:test";
import {
  MAX_INLINE_PAYLOAD_BYTES,
  PluginError,
  RPC_PROTOCOL_MAJOR,
  assertInlinePayloadSize,
  assertRpcProtocolMajor,
  parseRpcMessage,
  pluginErrorBody,
} from "../src/index.js";

test("RPC request parses at the protocol boundary", () => {
  const message = parseRpcMessage({
    type: "request",
    protocolMajor: RPC_PROTOCOL_MAJOR,
    requestId: "req-1",
    pluginId: "arkreverse.security-agent",
    method: "runs.create",
    attachmentEpoch: "epoch-1",
    payload: { hello: "world" },
  });
  assert.equal(message.type, "request");
  if (message.type === "request") assert.equal(message.method, "runs.create");
});

test("RPC rejects unknown error codes and malformed envelopes", () => {
  assert.throws(
    () =>
      parseRpcMessage({
        type: "response",
        protocolMajor: 1,
        requestId: "req-1",
        ok: false,
        error: { schemaVersion: 1, kind: "arkreverse-plugin-error", code: "MADE_UP", message: "x", retryable: false },
      }),
    (error: unknown) => error instanceof PluginError && error.code === "PROTOCOL_ERROR",
  );
  assert.throws(
    () => parseRpcMessage({ type: "request", protocolMajor: 1 }),
    (error: unknown) => error instanceof PluginError && error.code === "PROTOCOL_ERROR",
  );
});

test("protocol major is enforced", () => {
  assert.doesNotThrow(() => assertRpcProtocolMajor(RPC_PROTOCOL_MAJOR));
  assert.throws(
    () => assertRpcProtocolMajor(RPC_PROTOCOL_MAJOR + 1),
    (error: unknown) => error instanceof PluginError && error.code === "PROTOCOL_ERROR",
  );
});

test("inline payload limit counts UTF-8 bytes", () => {
  assert.doesNotThrow(() => assertInlinePayloadSize({ text: "安全分析" }));
  assert.throws(
    () => assertInlinePayloadSize({ text: "安".repeat(MAX_INLINE_PAYLOAD_BYTES) }),
    (error: unknown) => error instanceof PluginError && error.code === "PAYLOAD_TOO_LARGE",
  );
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  assert.throws(
    () => assertInlinePayloadSize(circular),
    (error: unknown) => error instanceof PluginError && error.code === "PROTOCOL_ERROR",
  );
});

test("error bodies stay wire-compatible", () => {
  const body = pluginErrorBody(
    new PluginError("CAPABILITY_DENIED", "missing capability", { details: { capability: "models.invoke" } }),
    "req-9",
  );
  assert.deepEqual(body, {
    schemaVersion: 1,
    kind: "arkreverse-plugin-error",
    code: "CAPABILITY_DENIED",
    message: "missing capability",
    retryable: false,
    requestId: "req-9",
    details: { capability: "models.invoke" },
  });
});
