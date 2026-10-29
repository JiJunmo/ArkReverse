import assert from "node:assert/strict";
import test from "node:test";
import { createEntityKey } from "../src/index.js";

const base = {
  artifactId: `sha256:${"a".repeat(64)}`,
  formatNamespace: "panda-abc:dynamic:24.0.0.0",
  entityKind: "string" as const,
  rawEntityId: "128",
};

test("creates deterministic domain-separated entity keys", () => {
  const key = createEntityKey(base);
  assert.match(key, /^sha256:[0-9a-f]{64}$/);
  assert.equal(createEntityKey(base), key);
  assert.notEqual(createEntityKey({ ...base, entityKind: "function" }), key);
  assert.notEqual(createEntityKey({ ...base, rawEntityId: "129" }), key);
});

test("rejects non-canonical raw entity ids", () => {
  assert.throws(() => createEntityKey({ ...base, rawEntityId: "0128" }), /Invalid raw entity id/);
});
