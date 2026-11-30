import assert from "node:assert/strict";
import test from "node:test";
import {
  createEntryNormalizationPolicy,
  normalizeComponentEntry,
  type EntryNormalizationPolicy,
} from "../src/index.js";

const policy: EntryNormalizationPolicy = createEntryNormalizationPolicy({
  id: "stage-component-exported",
  version: 1,
  platform: "openharmony",
  apiVersion: "api-12",
  exportedDefault: { value: false, basis: "module-config exported defaults to false" },
  permissionsDefault: null,
});

const base = {
  snapshotId: "snap-1",
  kind: "ability" as const,
  jsonPointer: "/module/abilities/0",
  contentDigest: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  scopeComplete: true,
  policy,
};

test("exported and declared permissions determine effective exposure", () => {
  const exposed = normalizeComponentEntry({
    ...base,
    source: "parsed",
    raw: { name: "EntryAbility", srcEntry: "./ets/EntryAbility.ts", exported: true, permissions: [] },
  });
  assert.equal(exposed.entry?.effectiveExposure, "public");
  assert.equal(exposed.entry?.declaredExported, true);
  assert.equal(exposed.entry?.exportedState, "declared");
  assert.equal(exposed.entry?.permissionState, "declared");
  assert.deepEqual(exposed.entry?.permissions, []);

  const restricted = normalizeComponentEntry({
    ...base,
    source: "parsed",
    raw: {
      name: "ShareAbility",
      srcEntry: "./ets/ShareAbility.ts",
      exported: true,
      permissions: ["ohos.permission.INTERNET", "ohos.permission.INTERNET"],
    },
  });
  assert.equal(restricted.entry?.effectiveExposure, "restricted");
  assert.deepEqual(restricted.entry?.permissions, ["ohos.permission.INTERNET"]);
});

test("missing exported uses the versioned policy default and records it", () => {
  const result = normalizeComponentEntry({
    ...base,
    source: "parsed",
    raw: { name: "InternalAbility", srcEntry: "./ets/InternalAbility.ts", permissions: [] },
  });
  assert.equal(result.entry?.declaredExported, false);
  assert.equal(result.entry?.exportedState, "defaulted");
  assert.equal(result.entry?.exportedBasis, "module-config exported defaults to false");
  assert.equal(result.entry?.effectiveExposure, "internal");
});

test("missing permissions stay unknown instead of becoming an empty array", () => {
  const result = normalizeComponentEntry({
    ...base,
    source: "parsed",
    raw: { name: "EntryAbility", srcEntry: "./ets/EntryAbility.ts", exported: true },
  });
  assert.equal(result.entry?.permissions, null);
  assert.equal(result.entry?.permissionState, "unknown");
  assert.equal(result.entry?.effectiveExposure, "unknown");
  assert.equal(result.gaps.includes("permissions-missing"), true);
});

test("requestPermissions is never merged into component permissions", () => {
  const result = normalizeComponentEntry({
    ...base,
    source: "parsed",
    raw: {
      name: "EntryAbility",
      srcEntry: "./ets/EntryAbility.ts",
      exported: true,
      requestPermissions: ["ohos.permission.CAMERA"],
    },
  });
  assert.equal(result.entry?.permissions, null);
  assert.equal(result.entry?.permissionState, "unknown");
  assert.equal(result.entry?.effectiveExposure, "unknown");
});

test("invalid permission and exported values degrade to unknown with gaps", () => {
  const invalidPermissions = normalizeComponentEntry({
    ...base,
    source: "parsed",
    raw: { name: "EntryAbility", srcEntry: "./ets/EntryAbility.ts", exported: true, permissions: "ohos.permission.X" },
  });
  assert.equal(invalidPermissions.entry?.permissionState, "unknown");
  assert.equal(invalidPermissions.entry?.permissions, null);
  assert.equal(invalidPermissions.gaps.includes("permissions-invalid"), true);

  const invalidExported = normalizeComponentEntry({
    ...base,
    source: "parsed",
    raw: { name: "EntryAbility", srcEntry: "./ets/EntryAbility.ts", exported: "true", permissions: [] },
  });
  assert.equal(invalidExported.entry?.declaredExported, null);
  assert.equal(invalidExported.entry?.exportedState, "unknown");
  assert.equal(invalidExported.entry?.effectiveExposure, "unknown");
  assert.equal(invalidExported.gaps.includes("exported-invalid"), true);
});

test("raw-only JSON5 and invalid component objects never produce a guessed entry", () => {
  const rawOnly = normalizeComponentEntry({
    ...base,
    source: "json5-raw",
    raw: { name: "EntryAbility", exported: true },
  });
  assert.equal(rawOnly.entry, null);
  assert.equal(rawOnly.scopeComplete, false);
  assert.deepEqual(rawOnly.gaps, ["config-raw-only"]);

  const notObject = normalizeComponentEntry({ ...base, source: "parsed", raw: "name: EntryAbility" });
  assert.equal(notObject.entry, null);
  assert.equal(notObject.scopeComplete, false);
  assert.deepEqual(notObject.gaps, ["component-object-invalid"]);

  const unnamed = normalizeComponentEntry({ ...base, source: "parsed", raw: { exported: true } });
  assert.equal(unnamed.entry, null);
  assert.equal(unnamed.gaps.includes("component-name-missing"), true);
});

test("scopeComplete and prior gaps propagate to the normalized entry", () => {
  const result = normalizeComponentEntry({
    ...base,
    source: "parsed",
    scopeComplete: false,
    priorGaps: ["container-budget-exceeded"],
    raw: { name: "EntryAbility", srcEntry: "./ets/EntryAbility.ts", exported: true, permissions: [] },
  });
  assert.equal(result.scopeComplete, false);
  assert.equal(result.entry?.scopeComplete, false);
  assert.deepEqual(result.entry?.coverageGaps, ["container-budget-exceeded"]);
});

test("component ids are stable for identical config occurrences", () => {
  const raw = { name: "EntryAbility", srcEntry: "./ets/EntryAbility.ts", exported: true, permissions: [] };
  const first = normalizeComponentEntry({ ...base, source: "parsed", raw });
  const second = normalizeComponentEntry({ ...base, source: "parsed", raw });
  assert.equal(first.entry?.componentId, second.entry?.componentId);
  const other = normalizeComponentEntry({
    ...base,
    source: "parsed",
    jsonPointer: "/module/abilities/1",
    raw,
  });
  assert.notEqual(first.entry?.componentId, other.entry?.componentId);
  assert.equal(first.entry?.policyHash, policy.hash);
});

test("extension readPermission and writePermission normalize exposure accurately", () => {
  const bothGuarded = normalizeComponentEntry({
    ...base,
    kind: "extension",
    extensionType: "dataShare",
    jsonPointer: "/module/extensionAbilities/0",
    source: "parsed",
    raw: {
      name: "SharedDataExt",
      srcEntry: "./ets/SharedDataExt.ts",
      exported: true,
      readPermission: "ohos.permission.READ_DATA",
      writePermission: "ohos.permission.WRITE_DATA",
    },
  });
  assert.equal(bothGuarded.entry?.effectiveExposure, "restricted");
  assert.equal(bothGuarded.entry?.extensionType, "dataShare");
  assert.equal(bothGuarded.entry?.readPermission, "ohos.permission.READ_DATA");
  assert.equal(bothGuarded.entry?.writePermission, "ohos.permission.WRITE_DATA");
  assert.deepEqual(bothGuarded.entry?.permissions, ["ohos.permission.READ_DATA", "ohos.permission.WRITE_DATA"]);

  const readOnlyGuarded = normalizeComponentEntry({
    ...base,
    kind: "extension",
    extensionType: "dataShare",
    jsonPointer: "/module/extensionAbilities/1",
    source: "parsed",
    raw: {
      name: "HalfGuardedExt",
      srcEntry: "./ets/HalfGuardedExt.ts",
      exported: true,
      readPermission: "ohos.permission.READ_DATA",
    },
  });
  assert.equal(readOnlyGuarded.entry?.effectiveExposure, "public");
  assert.match(readOnlyGuarded.entry?.permissionsBasis ?? "", /writePermission is missing/i);
});
