import assert from "node:assert/strict";
import test from "node:test";
import { mergeFindings, type FindingCandidate } from "../src/index.js";

const base: FindingCandidate = {
  findingId: "finding-1",
  rootCauseLocation: "EntryAbility:onCreate@0x10",
  missingControl: "no caller permission check",
  impactBoundary: "reads private data of any caller",
  preconditions: ["exported=true"],
  traceIds: ["trace-1"],
};

test("findings sharing root cause, control and impact merge with all preconditions", () => {
  const result = mergeFindings([
    base,
    { ...base, findingId: "finding-2", preconditions: ["caller holds permission A"], traceIds: ["trace-2"] },
  ]);
  assert.equal(result.groups.length, 1);
  assert.deepEqual(result.groups[0]?.findingIds, ["finding-1", "finding-2"]);
  assert.deepEqual(result.groups[0]?.preconditions, ["caller holds permission A", "exported=true"]);
  assert.deepEqual(result.groups[0]?.traceIds, ["trace-1", "trace-2"]);
  assert.equal(result.mapping["finding-1"], result.groups[0]?.groupId);
  assert.equal(result.mapping["finding-2"], result.groups[0]?.groupId);
});

test("different root cause or impact boundary remains a separate finding", () => {
  const result = mergeFindings([
    base,
    { ...base, findingId: "finding-2", rootCauseLocation: "EntryAbility:onCreate@0x20" },
    { ...base, findingId: "finding-3", impactBoundary: "writes shared storage" },
  ]);
  assert.equal(result.groups.length, 3);
  assert.equal(new Set(Object.values(result.mapping)).size, 3);
});
