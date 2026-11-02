import assert from "node:assert/strict";
import test from "node:test";
import {
  EXECUTION_MODES,
  ProtocolIdentityError,
  assertCodeCacheKey,
  assertExecutionMode,
  createBaselineKey,
  createCodeCacheKey,
  createSourceUnitKey,
  isBaselineKey,
  isCodeCacheKey,
  isExecutionMode,
  isSourceUnitKey,
} from "../src/index.js";

const digest = (hex: string): string => `sha256:${hex.repeat(64)}`;

const sourceInput = {
  artifactId: digest("a"),
  kind: "function" as const,
  originalLocator: "Lphone/src/main/ets/Ability/MainAbility;#onCreate@0x1234",
};

const baselineInput = {
  artifactId: digest("a"),
  profileBuildId: "openharmony-7.0-release-p0-abc13@1",
  parserBuildId: "native-raw-inspect@abc123",
  catalogSchemaVersion: 1,
  indexSchemaVersion: 10,
  baselinePolicyVersion: 1,
};

test("execution modes are closed and validated at the protocol boundary", () => {
  assert.deepEqual(EXECUTION_MODES, ["interactive", "batch-export", "debug"]);
  for (const mode of EXECUTION_MODES) {
    assert.equal(isExecutionMode(mode), true);
    assert.doesNotThrow(() => assertExecutionMode(mode));
  }
  assert.equal(isExecutionMode("gui"), false);
  assert.throws(() => assertExecutionMode("gui"), ProtocolIdentityError);
});

test("source unit keys are deterministic, framed and namespace-specific", () => {
  const key = createSourceUnitKey(sourceInput);
  assert.equal(key, createSourceUnitKey({ ...sourceInput }));
  assert.equal(isSourceUnitKey(key), true);
  assert.equal(isBaselineKey(key), false);
  assert.notEqual(
    key,
    createSourceUnitKey({ ...sourceInput, originalLocator: `${sourceInput.originalLocator}:nested` }),
  );
  assert.notEqual(
    createSourceUnitKey({ ...sourceInput, originalLocator: "ab", kind: "module" }),
    createSourceUnitKey({ ...sourceInput, originalLocator: "b", kind: "record" }),
  );
});

test("baseline keys invalidate on every compatibility input", () => {
  const key = createBaselineKey(baselineInput);
  assert.equal(isBaselineKey(key), true);
  const mutations = [
    { profileBuildId: "profile@2" },
    { parserBuildId: "parser@2" },
    { catalogSchemaVersion: 2 },
    { indexSchemaVersion: 11 },
    { baselinePolicyVersion: 2 },
  ] as const;
  for (const mutation of mutations) {
    assert.notEqual(key, createBaselineKey({ ...baselineInput, ...mutation }));
  }
});

test("code cache keys include all semantic and printer dependencies", () => {
  const sourceUnitKey = createSourceUnitKey(sourceInput);
  const baselineKey = createBaselineKey(baselineInput);
  const input = {
    sourceUnitKey,
    baselineKey,
    packageContextHash: digest("b"),
    coreBuildId: "core@1",
    semanticsBuildId: "semantics@1",
    recoveryRulesBuildId: "recovery@1",
    passConfigHash: digest("c"),
    printerBuildId: "printer@1",
    sourceMode: "readable-js" as const,
  };
  const key = createCodeCacheKey(input);
  assert.equal(isCodeCacheKey(key), true);
  assert.doesNotThrow(() => assertCodeCacheKey(key));
  assert.notEqual(key, createCodeCacheKey({ ...input, coreBuildId: "core@2" }));
  assert.notEqual(key, createCodeCacheKey({ ...input, sourceMode: "low-level-js" }));
  assert.notEqual(key, createCodeCacheKey({ ...input, packageContextHash: digest("d") }));
});

test("identity constructors reject malformed and ambiguous input", () => {
  assert.throws(
    () => createSourceUnitKey({ ...sourceInput, artifactId: "sha256:ABC" }),
    /artifactId must be a lowercase sha256 digest/,
  );
  assert.throws(
    () => createSourceUnitKey({ ...sourceInput, originalLocator: "" }),
    /originalLocator must be a non-empty string/,
  );
  assert.throws(
    () => createBaselineKey({ ...baselineInput, indexSchemaVersion: 0 }),
    /indexSchemaVersion must be a positive safe integer/,
  );
  assert.throws(
    () => createCodeCacheKey({
      sourceUnitKey: "source-unit:v1:sha256:bad",
      baselineKey: createBaselineKey(baselineInput),
      packageContextHash: digest("b"),
      coreBuildId: "core@1",
      semanticsBuildId: "semantics@1",
      recoveryRulesBuildId: "recovery@1",
      passConfigHash: digest("c"),
      printerBuildId: "printer@1",
      sourceMode: "readable-js",
    }),
    /sourceUnitKey must be a source-unit:v1:sha256 key/,
  );
});
