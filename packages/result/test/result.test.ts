import assert from "node:assert/strict";
import test from "node:test";
import { printJavaScriptSource, printLowLevelSource, type JavaScriptApplicationSourceV1 } from "@arkreverse/printer";
import { canonicalHash, type SirAstV1, type SirFunction, type SirProgramV1 } from "@arkreverse/sir";
import { buildFunctionResultBundle, buildProductionFunctionResultShard,
  validateFunctionResultBundle } from "../src/index.js";

test("result bundle keeps unsupported functions analysis-only and makes mixed export denominators explicit", () => {
  const program = fixtureProgram(); const ast = fixtureAst(program);
  const lowLevel = printLowLevelSource(program, ast); const javascript = printJavaScriptSource(program, ast);
  const bundle = buildFunctionResultBundle(program, ast, javascript, lowLevel,
    { analysisRunKey: "run:fixture", backendBuildId: "backend:fixture",
      skippedFunctions: [{ functionKey: "fn:declaration", reason: "The external declaration has no code body." }] });

  assert.deepEqual(validateFunctionResultBundle(bundle), []);
  assert.equal(bundle.exportPlan.mode, "mixed");
  assert.equal(bundle.quality.discoveredFunctions, 3);
  assert.equal(bundle.quality.bodyFunctions, 2);
  assert.equal(bundle.quality.excludedNoBodyFunctions, 1);
  assert.deepEqual(bundle.quality.sourceEmitted, { numerator: 1, denominator: 2 });
  assert.deepEqual(bundle.quality.operationsRepresented, { numerator: 0, denominator: 0 });
  const supported = bundle.results.find((item) => item.functionKey === "fn:supported")!;
  assert.equal(supported.sourceKind, "js");
  assert.equal(supported.validation[0]?.status, "passed");
  const unsupported = bundle.results.find((item) => item.functionKey === "fn:unsupported")!;
  assert.equal(unsupported.sourceKind, "analysis_only");
  assert.equal(unsupported.artifacts.source, undefined);
  assert.equal(unsupported.validation.every((item) => item.status === "not_run"), true);
  assert.equal(unsupported.diagnostics[0]?.code, "PRINT_UNREPRESENTABLE");
  assert.deepEqual(bundle.exportPlan.files.find((item) => item.kind === "analysis")?.functionKeys,
    ["fn:unsupported"]);
  assert.equal(bundle.exportPlan.files.some((item) => item.kind === "analysis" &&
    item.functionKeys.includes("fn:declaration")), false);
  assert.doesNotMatch(javascript.text, /unsupported|throw new Error/);
});

test("validator rejects a source claim added to an analysis-only function", () => {
  const program = fixtureProgram(); const ast = fixtureAst(program);
  const lowLevel = printLowLevelSource(program, ast); const javascript = printJavaScriptSource(program, ast);
  const bundle = buildFunctionResultBundle(program, ast, javascript, lowLevel,
    { analysisRunKey: "run:fixture", backendBuildId: "backend:fixture" });
  const changed = bundle.results.map((item) => item.functionKey === "fn:unsupported" ?
    { ...item, artifacts: { ...item.artifacts, source: javascript.sourceId } } : item);
  const corrupted = { ...bundle, results: changed };
  assert.ok(validateFunctionResultBundle(corrupted).some((item) => item.includes("analysis-only")));
  const inflated = { ...bundle, quality: { ...bundle.quality,
    sourceEmitted: { numerator: 2, denominator: bundle.quality.sourceEmitted.denominator } } };
  assert.ok(validateFunctionResultBundle(inflated).includes("bundleId does not match canonical content"));
  assert.ok(validateFunctionResultBundle(inflated).includes("function quality metric numerator differs"));
});

test("production result shard shifts printer spans into the final source file", () => {
  const base = fixtureProgram(); const functionOnly = base.functions[0]!;
  const origin = { artifactId: base.artifactId, functionEntityKey: functionOnly.functionId,
    instructionEntityKeys: ["instruction:16"], originSetId: `sha256:${"3".repeat(64)}`,
    parentOriginSetIds: [], pass: "import-raw-cfg-v1" as const,
    pcRanges: [{ startPc: "16", endPcExclusive: "20" }],
    precision: "instruction_exact" as const, reason: "fixture", transform: "lowered" as const };
  const program: SirProgramV1 = { ...base, functions: [functionOnly], originSets: [origin],
    coverage: { ...base.coverage, functions: 1, completeFunctions: 1 } };
  const ast = fixtureAst(program); const text = "function __ark_impl_1() {\n}\n";
  const functionSpan = { spanId: "span:javascript:function:fn:supported", kind: "function" as const,
    sourceEntityId: functionOnly.functionId, parentSpanId: null,
    start: { offset: 0, line: 1, column: 0 }, end: { offset: text.length - 1, line: 2, column: 1 },
    textHash: canonicalHash(text.slice(0, -1)), originSetIds: [] };
  const operationSpan = { ...functionSpan, spanId: "span:javascript:operation:fixture", kind: "operation" as const,
    sourceEntityId: "operation:fixture", parentSpanId: functionSpan.spanId, originSetIds: [origin.originSetId] };
  const unsigned = { schemaVersion: 1 as const, kind: "javascript-application-source" as const,
    canonicalization: "canonical-json-v1" as const, language: "javascript" as const,
    languageVersion: "es2022" as const, artifactId: program.artifactId, recoveryContextId: "context",
    sourceSirIds: [program.sirId], status: "complete" as const,
    syntax: { status: "valid" as const, diagnostics: [] }, text,
    functions: [{ functionId: functionOnly.functionId, rawFunctionEntityKey: functionOnly.functionId,
      displayName: functionOnly.name, emittedName: "__ark_impl_1", status: "emitted" as const, reasons: [],
      functionSpan, operationSpans: [operationSpan], representedOperationIds: [] }],
    coverage: { functions: 1, emittedFunctions: 1, unsupportedFunctions: 0, operations: 0,
      representedOperations: 0 } };
  const javascript: JavaScriptApplicationSourceV1 = { ...unsigned, sourceId: canonicalHash(unsigned) };
  const header = "// generated\n"; const sourceText = header + text; const sourceId = canonicalHash(sourceText);
  const shard = buildProductionFunctionResultShard([{ program, ast }], javascript, {
    artifactId: program.artifactId, analysisRunKey: "run", backendBuildId: "backend", classEntityId: "1", sourceId,
    sourcePath: "source/a.js", sourceText, spanOffset: header.length,
  });
  assert.equal(shard.origins.generatedRanges[0]?.sourceStart, header.length);
  assert.equal(shard.origins.originSets[0]?.pcRanges[0]?.startPc, "16");
  assert.equal(shard.results[0]?.artifacts.source, sourceId);
});

function fixtureProgram(): SirProgramV1 {
  const functions = [fn("fn:supported", "dynamic"), fn("fn:unsupported", "static")];
  return { schemaVersion: 1, kind: "sir-program", canonicalization: "canonical-json-v1",
    sirId: `sha256:${"1".repeat(64)}`, artifactId: `sha256:${"2".repeat(64)}`,
    sourceKind: "abckit-graph", sourceGraphSnapshotId: "graph", sourceBytecodeCfgSnapshotId: null,
    sourceRawSnapshotId: "raw", importedGraphId: "imported", profileId: "fixture",
    status: "complete", semantics: "complete", functions, originSets: [], coverage: { functions: 2,
      completeFunctions: 2, partialFunctions: 0, blocks: 2, edges: 0, operations: 0, values: 0,
      exactOrigins: 0, boundPhiOperands: 0, totalPhiOperands: 0, loweredOperations: 0,
      opaqueOperations: 0, unloweredOperations: 0 } };
}

function fn(functionId: string, target: SirFunction["target"]): SirFunction {
  const blockId = `block:${functionId}`;
  return { functionId, graphRevision: 1, rawFunctionEntityKey: functionId, moduleName: "entry",
    name: functionId.split(":")[1]!, role: "method", target, importStatus: "complete", semantics: "complete",
    entryBlockId: blockId, endBlockId: blockId, parameterValueIds: [], blocks: [{ blockId, rpoIndex: 0,
      immediateDominatorBlockId: null, flags: { start: true, end: true, loopHead: false, loopPreheader: false,
        tryBegin: false, tryBody: false, tryEnd: false, catchBegin: false, catchBody: false },
      predecessorEdgeIds: [], successorEdgeIds: [], operationIds: [] }], edges: [], operations: [], values: [] };
}

function fixtureAst(program: SirProgramV1): SirAstV1 {
  return { schemaVersion: 1, kind: "sir-ast", canonicalization: "canonical-json-v1", astId: "ast",
    sirId: program.sirId, analysisId: "analysis", scheduleId: "schedule", structureId: "structure",
    sirStatus: "complete", sirSemantics: "complete", functions: program.functions.map((item) => ({
      functionId: item.functionId, graphRevision: 1, sourceOperationCount: 0,
      functionScopeId: `scope:${item.functionId}`, rootItems: [], rootNodeIds: [], scopes: [], bindings: [],
      blockNodes: [], regionNodes: [], operationNodes: [], transfers: [], edgeCopies: [], unresolvedPhiOperands: [] })),
    coverage: { functions: 2, blocks: 2, regions: 0, sourceOperations: 0, operationNodes: 0, bindings: 0,
      phiBindings: 0, edgeCopyPlans: 0, parallelCopies: 0, criticalEdgeBlocks: 0, scratchBindings: 0,
      unresolvedPhiOperands: 0, degradedRegions: 0, unclassifiedTransfers: 0 } };
}
