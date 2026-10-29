import assert from "node:assert/strict";
import test from "node:test";
import { isUtilityMessage } from "../src/shared/protocol.js";

test("accepts only the utility service messages understood by main", () => {
  assert.equal(isUtilityMessage({ type: "ready", url: "http://127.0.0.1:1234/" }), true);
  assert.equal(isUtilityMessage({ type: "stopped" }), true);
  assert.equal(isUtilityMessage({ type: "error", message: "failed" }), true);
  assert.equal(isUtilityMessage({ type: "ready" }), false);
  assert.equal(isUtilityMessage({ type: "other" }), false);
  assert.equal(isUtilityMessage(null), false);
});
