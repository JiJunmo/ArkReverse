import assert from "node:assert/strict";
import test from "node:test";
import { PluginError } from "@arkreverse/plugin-sdk";
import { assertManifestRefs, buildContextManifest } from "../src/index.js";

const base = {
  contextId: "ctx-1",
  sessionId: "session-1",
  epoch: 0,
  snapshotId: "snap-1",
  modelProfileRevision: "profile-1",
  promptVersion: "prompt-1",
  contextWindow: 128_000,
  maxOutputTokens: 8_000,
  estimateMethod: "byte-upper-bound",
};

const hash = (letter: string) => `sha256:${letter.repeat(64)}`;

test("context budget follows the documented thresholds", () => {
  const built = buildContextManifest({
    ...base,
    anchors: [{ ref: "anchor:entry", hash: hash("a"), estimatedTokens: 1_000 }],
    items: [{ kind: "task", ref: "task:1", hash: hash("b"), estimatedTokens: 82_000 }],
  });
  assert.equal(built.inputBudget, 109_760);
  assert.equal(built.compactAt, 82_320);
  assert.equal(built.mustCompactAt, 98_784);
  assert.equal(built.estimatedInputTokens, 83_000);
  assert.equal(built.pressure, "precompact");
  assert.equal(built.fits, true);
  assert.deepEqual(built.manifest.anchors, [{ ref: "anchor:entry", hash: hash("a") }]);
  assert.equal(built.manifest.items[0]?.ref, "task:1");
});

test("pressure escalates at 75 and 90 percent", () => {
  const normal = buildContextManifest({ ...base, anchors: [], items: [] });
  assert.equal(normal.pressure, "normal");
  const must = buildContextManifest({
    ...base,
    anchors: [{ ref: "anchor:1", hash: hash("c"), estimatedTokens: 60_000 }],
    items: [{ kind: "evidence", ref: "ev:1", hash: hash("d"), estimatedTokens: 45_000 }],
  });
  assert.equal(must.pressure, "must-compact");
  assert.equal(must.fits, true);
});

test("fixed anchors that exceed the budget are rejected", () => {
  assert.throws(
    () => buildContextManifest({
      ...base,
      anchors: [{ ref: "anchor:1", hash: hash("e"), estimatedTokens: 200_000 }],
      items: [],
    }),
    (error: unknown) => error instanceof PluginError && error.code === "CONTEXT_OVERFLOW",
  );
  assert.throws(
    () => buildContextManifest({ ...base, contextWindow: 1_000, maxOutputTokens: 1_000, anchors: [], items: [] }),
    (error: unknown) => error instanceof PluginError && error.code === "CONTEXT_OVERFLOW",
  );
});

test("required anchors and items must remain in the manifest", () => {
  const built = buildContextManifest({
    ...base,
    anchors: [{ ref: "anchor:entry", hash: hash("f"), estimatedTokens: 10 }],
    items: [],
  });
  assert.doesNotThrow(() => assertManifestRefs(built.manifest, ["anchor:entry"]));
  assert.throws(
    () => assertManifestRefs(built.manifest, ["anchor:missing"]),
    (error: unknown) => error instanceof PluginError && error.code === "CONTEXT_OVERFLOW",
  );
});
