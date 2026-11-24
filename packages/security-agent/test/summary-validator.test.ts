import assert from "node:assert/strict";
import test from "node:test";
import { PluginError } from "@arkreverse/plugin-sdk";
import { assertValidSummary, validateSummary } from "../src/index.js";

const valid = {
  schemaVersion: 1,
  sourceRefs: ["msg:1-4", "evidence:config"],
  facts: [{ claim: "auth check precedes sink", evidenceIds: ["ev-1"], scope: "path p3" }],
  hypotheses: [{ claim: "other branch may bypass", requiredEvidence: ["cfg p4"] }],
  counterEvidence: [{ claim: "p3 returns on failure", evidenceIds: ["ev-2"], scope: "path p3" }],
  unresolved: [{ workId: "w-9", reason: "p4 not expanded" }],
  conditions: ["third-party caller without system permission"],
  retainedIds: ["risk-1", "w-9"],
};

const expectations = {
  availableSourceRefs: new Set(["msg:1-4", "evidence:config"]),
  knownEvidenceIds: new Set(["ev-1", "ev-2"]),
  requiredRetainedIds: new Set(["risk-1"]),
};

test("valid summaries pass and keep structured facts", () => {
  const result = validateSummary(valid, expectations);
  assert.equal(result.ok, true);
  assert.deepEqual(result.errors, []);
  assert.equal(result.summary?.facts[0]?.evidenceIds[0], "ev-1");
  assert.doesNotThrow(() => assertValidSummary(valid, expectations));
});

test("missing source refs, evidence ids and retained ids are rejected", () => {
  const missingRef = validateSummary({ ...valid, sourceRefs: ["msg:missing"] }, expectations);
  assert.equal(missingRef.ok, false);
  assert.equal(missingRef.errors.includes("source-ref-missing:msg:missing"), true);

  const missingEvidence = validateSummary({
    ...valid,
    facts: [{ claim: "x", evidenceIds: ["ev-unknown"], scope: "p" }],
  }, expectations);
  assert.equal(missingEvidence.ok, false);
  assert.equal(missingEvidence.errors.includes("evidence-id-missing:ev-unknown"), true);

  const missingRetained = validateSummary({ ...valid, retainedIds: [] }, expectations);
  assert.equal(missingRetained.ok, false);
  assert.equal(missingRetained.errors.includes("retained-id-missing:risk-1"), true);
});

test("empty evidence and schema failures never become valid summaries", () => {
  const empty = validateSummary({
    ...valid,
    facts: [{ claim: "x", evidenceIds: [], scope: "p" }],
  }, expectations);
  assert.equal(empty.ok, false);
  assert.equal(empty.errors.some(error => error.startsWith("fact-evidence-empty:")), true);

  assert.equal(validateSummary(null, expectations).ok, false);
  assert.equal(validateSummary({ ...valid, facts: "nope" }, expectations).ok, false);
  assert.equal(validateSummary({ ...valid, schemaVersion: 2 }, expectations).ok, false);
});

test("oversized summaries and assertion failures are explicit", () => {
  const result = validateSummary(valid, { ...expectations, maxBytes: 10 });
  assert.equal(result.ok, false);
  assert.equal(result.errors.some(error => error.startsWith("size-exceeded:")), true);
  assert.throws(
    () => assertValidSummary(valid, { ...expectations, maxBytes: 10 }),
    (error: unknown) => error instanceof PluginError && error.code === "INVALID_ARGUMENT",
  );
});

test("copying retained IDs does not excuse dropping work, snapshot references or adding unknown identities", () => {
  const strict = { ...expectations, requiredSourceRefs: new Set(["evidence:config"]), requiredWorkIds: new Set(["w-9"]),
    allowedRetainedIds: new Set(["risk-1", "w-9"]) };
  assert.equal(validateSummary(valid, strict).ok, true);
  assert.ok(validateSummary({ ...valid, unresolved: [] }, strict).errors.includes("unresolved-work-missing:w-9"));
  assert.ok(validateSummary({ ...valid, sourceRefs: ["msg:1-4"] }, strict).errors.includes("source-ref-required:evidence:config"));
  assert.ok(validateSummary({ ...valid, retainedIds: [...valid.retainedIds, "other-component-risk"] }, strict).errors.includes("retained-id-unknown:other-component-risk"));
});
