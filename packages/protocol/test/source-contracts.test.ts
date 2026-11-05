import assert from "node:assert/strict";
import test from "node:test";
import { assertAnalysisAvailability, assertBytecodeLocation, assertQueryPage, assertSourceCoverage,
  assertSourceOrigin, assertSourceResult, assertSourceTextRange, assertSymbolOccurrence,
  classifySourceViewCache, createBaselineKey, createCodeCacheKey, createSourceUnitKey,
  createSourceViewCacheKey, createSourceViewId, ResultContractError,
  type SourceResultV1, type SourceViewIdentityV1 } from "../src/index.js";

const digest = (character: string): `sha256:${string}` => `sha256:${character.repeat(64)}`;
const identity: SourceViewIdentityV1 = {
  artifactId: digest("a"),
  sourceUnitKey: createSourceUnitKey({ artifactId: digest("a"), kind: "module", originalLocator: "module:1" }),
  baselineKey: createBaselineKey({ artifactId: digest("a"), profileBuildId: "profile@1", parserBuildId: "parser@1",
    catalogSchemaVersion: 1, indexSchemaVersion: 9, baselinePolicyVersion: 1 }),
  packageContextHash: digest("b"), coreBuildId: "core@1", semanticsBuildId: "semantics@1",
  recoveryRulesBuildId: "recovery@1", passConfigHash: digest("c"), printerBuildId: "printer@1",
  sourceMode: "readable-js", projectRevision: "revision:1", viewBuildId: "readable-view@1",
  overlayRevision: 0, overlayId: null,
};
const content = 'function f() { return "😀"; }\n';
const sourceId = createSourceViewId(identity, content);
const coverage: SourceResultV1["coverage"] = {
  totalFunctions: 1,
  counts: { "not-generated": 0, generating: 0, generated: 1, unsupported: 0, failed: 0, "no-body": 0 },
};
function sourceResult(): SourceResultV1 {
  return { schemaVersion: 1, kind: "source-view-result", identity, sourceId,
    logicalPath: "entry/f.ets", language: "javascript", text: content, syntax: "valid",
    functions: [{ entityKey: "entity:f", displayName: "f", state: "generated",
      bodyRange: { sourceId, start: content.indexOf("{"), end: content.lastIndexOf("}") + 1 }, diagnostics: [] }],
    coverage, diagnostics: [], symbols: [{ range: { sourceId, start: 9, end: 10 }, role: "definition",
      target: { resolution: "exact", entityKey: "entity:f" } }],
    origins: [{ precision: "function", sourceId, artifactId: digest("a"), functionEntityKey: "entity:f" }] };
}

test("directory/index readiness is independent from a complete partition of lazy source states", () => {
  assertAnalysisAvailability({ directory: "ready", index: "building", source: {
    totalFunctions: 6, counts: { "not-generated": 1, generating: 1, generated: 1, unsupported: 1, failed: 1, "no-body": 1 },
  } });
  assert.throws(() => assertSourceCoverage({ ...coverage, totalFunctions: 2 }), /partition/);
  assert.throws(() => assertSourceCoverage({ ...coverage, counts: { ...coverage.counts, generated: -1 } }), /non-negative/);
  assert.throws(() => assertSourceCoverage({ ...coverage, counts: { ...coverage.counts, placeholder: 1 } }), /declared states/);
});

test('0.2.3 function ownership requires current owners, acyclic ancestry and contained nested ranges',()=>{
 const base=sourceResult(),parent=base.functions[0]!,child={...parent,entityKey:'entity:child',displayName:'child',bodyRange:{sourceId,start:parent.bodyRange!.start+1,end:parent.bodyRange!.end-1},
  scope:{parentEntityKey:parent.entityKey,placement:'nested' as const,creationSites:[{ownerEntityKey:parent.entityKey,environmentId:null,offset:99,kind:'function' as const}],captures:[],reasons:[]}};
 const result={...base,functions:[parent,child],coverage:{totalFunctions:2,counts:{...coverage.counts,generated:2}}};assertSourceResult(result);
 assert.throws(()=>assertSourceResult({...result,functions:[parent,{...child,scope:{...child.scope,parentEntityKey:'absent'}}]}),/another source unit/);
 assert.throws(()=>assertSourceResult({...result,functions:[parent,{...child,bodyRange:parent.bodyRange}]}),/inside its parent/);
 assert.throws(()=>assertSourceResult({...result,functions:[{...parent,scope:{...child.scope,parentEntityKey:child.entityKey,placement:'independent'}},child]}),/cycle/);
 assert.throws(()=>assertSourceResult({...result,classNames:[{constructorEntityKey:'absent',originalName:'X',publicNames:[]}]}),/current constructor/);
 assertSourceResult({...result,classNames:[{constructorEntityKey:parent.entityKey,originalName:'X',publicNames:['Named']} ]});
});

test("source identity invalidates positions and cache keys on mode, rendering and overlay changes", () => {
  const key = createSourceViewCacheKey(identity);
  const legacyKey = createCodeCacheKey(identity);
  assert.notEqual(key as string, legacyKey as string);
  assert.equal(key, createSourceViewCacheKey({ ...identity }));
  const changes: Partial<SourceViewIdentityV1>[] = [
    { artifactId: digest("d") }, { baselineKey: `baseline:v1:sha256:${"e".repeat(64)}` },
    { packageContextHash: digest("d") }, { coreBuildId: "core@2" }, { semanticsBuildId: "semantics@2" },
    { recoveryRulesBuildId: "rules@2" }, { passConfigHash: digest("d") }, { printerBuildId: "printer@2" },
    { sourceMode: "low-level-js" }, { projectRevision: "revision:2" }, { viewBuildId: "readable-view@2" },
    { overlayId: digest("d") }, { overlayRevision: 1 },
    { sourceUnitKey: createSourceUnitKey({ artifactId: digest("a"), kind: "module", originalLocator: "module:2" }) },
  ];
  for (const change of changes) {
    const changed = { ...identity, ...change };
    assert.notEqual(createSourceViewCacheKey(changed), key);
    assert.notEqual(createSourceViewId(changed, content), sourceId);
  }
  assert.notEqual(createSourceViewId(identity, `${content}// changed`), sourceId);
  assert.notEqual(createSourceViewId(identity, "\ud800"), createSourceViewId(identity, "\ufffd"));
});

test("UTF-16 source positions and decimal bytecode PCs have distinct validation", () => {
  const start = content.indexOf("😀");
  assertSourceTextRange({ sourceId, start, end: start + 2 }, sourceId, content);
  assert.throws(() => assertSourceTextRange({ sourceId, start, end: start + 1 }, sourceId, content), /surrogate/);
  assert.throws(() => assertSourceTextRange({ sourceId: digest("e"), start: 0, end: 1 }, sourceId, content), /another sourceId/);
  assert.throws(() => assertSourceTextRange({ sourceId, start: 0, end: 1000 }, sourceId, content), /outside/);
  const location = { artifactId: digest("a"), functionEntityKey: "entity:f",
    startPc: "9007199254740993", endPcExclusive: "9007199254740994" };
  assertBytecodeLocation(location);
  for (const startPc of [1, "01", "0x10", "-1", location.endPcExclusive])
    assert.throws(() => assertBytecodeLocation({ ...location, startPc }), ResultContractError);
  assertSourceOrigin({ precision: "function", sourceId, artifactId: digest("a"), functionEntityKey: "entity:f" }, sourceId, content);
  assert.throws(() => assertSourceOrigin({ precision: "function", sourceId, artifactId: digest("a"),
    functionEntityKey: "entity:f", range: { sourceId, start: 0, end: 1 } }, sourceId, content), /cannot claim exact/);
  assert.throws(() => assertSourceOrigin({ precision: "instruction", range: { sourceId, start: 0, end: 1 },
    locations: [] }, sourceId, content), /require bytecode evidence/);
});

test("source results reject stale spans, duplicate functions and placeholders counted as success", () => {
  assertSourceResult(sourceResult());
  assert.throws(() => assertSourceResult({ ...sourceResult(), text: `${content}// changed` }), /sourceId/);
  assert.throws(() => assertSourceResult({ ...sourceResult(), syntax: "not-checked" }), /checked valid syntax/);
  assert.throws(() => assertSourceResult({ ...sourceResult(), functions: [
    ...sourceResult().functions, ...sourceResult().functions,
  ] }), /duplicate/);
  assert.throws(() => assertSourceResult({ ...sourceResult(), functions: [{
    ...sourceResult().functions[0], bodyRange: null,
  }] }), ResultContractError);
  assert.throws(() => assertSourceResult({ ...sourceResult(), coverage: {
    totalFunctions: 1, counts: { ...coverage.counts, generated: 0, unsupported: 1 },
  } }), /disagrees/);
  const unsupported = { ...sourceResult(), functions: [{ ...sourceResult().functions[0], state: "unsupported",
    bodyRange: null }], coverage: { totalFunctions: 1, counts: { ...coverage.counts, generated: 0, unsupported: 1 } } };
  assert.throws(() => assertSourceResult(unsupported), /require a diagnostic/);
  assertSourceResult({ ...unsupported, functions: [{ ...unsupported.functions[0], diagnostics: [{
    code: "MISSING_CLASS_CONTEXT", category: "context", stage: "recovery", severity: "warning",
    message: "Class definition facts are missing", functionEntityKey: "entity:f", location: null,
  }] }] });
  assert.throws(() => assertSourceResult({ ...sourceResult(), origins: [{ precision: "function", sourceId,
    artifactId: digest("a"), functionEntityKey: "another-function" }] }), /another artifact or source unit/);
});

test("ambiguous symbols keep candidates and cannot advertise a unique target", () => {
  const occurrence = { range: { sourceId, start: 9, end: 10 }, role: "reference",
    target: { resolution: "candidate", entityKeys: ["entity:a", "entity:b"], reason: "dynamic call" } };
  assertSymbolOccurrence(occurrence, sourceId, content);
  assert.throws(() => assertSymbolOccurrence({ ...occurrence, target: {
    ...occurrence.target, entityKey: "entity:a",
  } }, sourceId, content), /cannot claim a unique/);
  assert.throws(() => assertSymbolOccurrence({ ...occurrence, target: {
    resolution: "unresolved", reason: "dynamic call", entityKey: "guessed-target",
  } }, sourceId, content), /cannot claim entity keys/);
  assert.throws(() => assertSymbolOccurrence({ ...occurrence, target: {
    resolution: "exact", entityKey: "entity:a", entityKeys: ["entity:a", "entity:b"],
  } }, sourceId, content), /ambiguous candidate/);
});

test("pages preserve continuation, hard truncation, unknown totals and incomplete scopes", () => {
  const assertNumber = (value: unknown): asserts value is number => { assert.equal(typeof value, "number"); };
  const page = { schemaVersion: 1, kind: "query-page", queryId: "filtered-query:1", snapshotRevision: "snapshot:1",
    items: [1, 2], returned: 2, total: null, hasMore: true, nextCursor: "opaque:next",
    truncated: false, truncationReason: null, scopeComplete: false };
  assertQueryPage(page, assertNumber, { queryId: "filtered-query:1", snapshotRevision: "snapshot:1" });
  assertQueryPage({ ...page, hasMore: false, nextCursor: null, truncated: true, truncationReason: "budget" }, assertNumber);
  for (const change of [{ nextCursor: null }, { returned: 3 }, { total: 1 }, { items: ["bad", 2] },
    { items: [], returned: 0 }, { truncated: true }])
    assert.throws(() => assertQueryPage({ ...page, ...change }, assertNumber));
  assert.throws(() => assertQueryPage(page, assertNumber, { queryId: "other-filter", snapshotRevision: "snapshot:1" }), /another query/);
  assert.throws(() => assertQueryPage(page, assertNumber, { queryId: "filtered-query:1", snapshotRevision: "snapshot:2" }), /another query/);
});

test("legacy runtime JS is never a source-view cache hit, including a low-level request", () => {
  const old = { schemaVersion: 1, kind: "decompiled-source-unit-cache-metadata", sourceMode: "readable-js" };
  for (const sourceMode of ["readable-js", "low-level-js"] as const)
    assert.equal(classifySourceViewCache(old, { ...identity, sourceMode }).decision, "legacy-input-only");
  assert.equal(classifySourceViewCache(sourceResult(), identity).decision, "hit");
  assert.deepEqual(classifySourceViewCache(sourceResult(), { ...identity, viewBuildId: "view@2" }), {
    decision: "miss", reason: "identity-mismatch",
  });
  assert.deepEqual(classifySourceViewCache({ ...sourceResult(), text: "stale" }, identity), {
    decision: "miss", reason: "invalid-result",
  });
  assert.deepEqual(classifySourceViewCache({ ...sourceResult(), schemaVersion: 2 }, identity), {
    decision: "miss", reason: "unknown-format",
  });
});
