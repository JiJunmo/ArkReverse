import assert from "node:assert/strict";
import test from "node:test";
import { encodeTraceValue, runApiCases, runHostCases } from "../src/index.js";

test("encodes numeric edge cases without JSON information loss", () => {
  assert.deepEqual(encodeTraceValue(-0), { kind: "number", value: "-0" });
  assert.deepEqual(encodeTraceValue(Number.NaN), { kind: "number", value: "NaN" });
  assert.deepEqual(encodeTraceValue(Infinity), { kind: "number", value: "Infinity" });
  assert.deepEqual(encodeTraceValue(-Infinity), { kind: "number", value: "-Infinity" });
  assert.deepEqual(encodeTraceValue(12n), { kind: "bigint", value: "12" });
});

test("normalizes errors thrown from an isolated VM realm", () => {
  const traces = runHostCases("function fail() { throw new Error('controlled'); }", "({ fail })", [{
    caseId: "throw", steps: [{ stepId: "fail", kind: "call", exportName: "fail", args: [] }],
  }]);
  assert.deepEqual(traces[0]?.events[0], { stepId: "fail", kind: "throw", value: {
    kind: "object", id: "o1", tag: "Object", properties: [
      { key: "message", value: { kind: "string", value: "controlled" } },
      { key: "name", value: { kind: "string", value: "Error" } },
    ],
  } });
});

test("runs the controlled case DSL against an ESM namespace-like API", () => {
  const traces = runApiCases({ add: (left: number, right: number) => left + right }, [{
    caseId: "api", steps: [{ stepId: "add", kind: "call", exportName: "add", args: [2, 3] }],
  }]);
  assert.deepEqual(traces[0]?.events[0], {
    stepId: "add", kind: "return", value: { kind: "number", value: "5" },
  });
});

test("preserves object identity, state snapshots, and event order", () => {
  const traces = runHostCases("function Box(value) { this.value = value; return this; }\n" +
    "function add(step) { this.value += step; return this.value; }", "({ Box, add })", [{
      caseId: "state", steps: [
        { stepId: "new", kind: "construct", exportName: "Box", args: [1], saveAs: "box" },
        { stepId: "same", kind: "same-identity", left: "box", right: "box" },
        { stepId: "add", kind: "call", exportName: "add", receiver: "box", args: [2] },
        { stepId: "observe", kind: "observe", binding: "box" },
      ],
    }]);
  assert.deepEqual(traces[0]?.events.map((item) => [item.stepId, item.kind]), [
    ["new", "return"], ["same", "same-identity"], ["add", "return"], ["observe", "observe"],
  ]);
  assert.deepEqual(traces[0]?.events[1]?.value, { kind: "boolean", value: true });
  assert.deepEqual(traces[0]?.events[3]?.value, { kind: "object", id: "o1", tag: "Box",
    properties: [{ key: "value", value: { kind: "number", value: "3" } }] });
});
