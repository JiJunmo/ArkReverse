import assert from "node:assert/strict";
import test from "node:test";
import { getJavaScriptOperationCapability } from "../src/javascript-adapter.js";

test("JavaScript capability inventory distinguishes direct, contextual and application runtime support", () => {
  assert.equal(getJavaScriptOperationCapability("Dyn.Add").support, "direct");
  assert.equal(getJavaScriptOperationCapability("Control.If").support, "contextual");
  assert.equal(getJavaScriptOperationCapability("Dyn.Ldsuperbyname").support, "application-runtime");
  assert.equal(getJavaScriptOperationCapability("Dyn.BitwiseAnd").support, "unsupported");
  assert.equal(getJavaScriptOperationCapability("Dyn.Ldsuperbyname", false).support, "unsupported");
});
