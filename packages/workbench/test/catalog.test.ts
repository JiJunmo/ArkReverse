import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AnalysisCatalog } from "../src/catalog.js";
import { extractFunctionSource, extractFunctionSourceLocation, formatCfgFunction, formatRawFunction,
  formatRawFunctionWithLocations } from "../src/format.js";

test("extracts one recovered function without adjacent functions or body registrations", () => {
  const source = [
    "const helper = 1;",
    "function __ark_impl_10(a) {",
    "  return { value: a };",
    "}",
    "function __ark_impl_20() {",
    "  return 20;",
    "}",
    "__ark_functionBodies[\"id\"] = __ark_impl_20;",
  ].join("\n");
  assert.equal(extractFunctionSource(source, "__ark_impl_10"),
    "function __ark_impl_10(a) {\n  return { value: a };\n}");
  assert.equal(extractFunctionSource(source, "__ark_impl_20"),
    "function __ark_impl_20() {\n  return 20;\n}");
  assert.equal(extractFunctionSource(source, "missing"), null);
  assert.equal(extractFunctionSource("async function __ark_impl_30() {\n  return 30;\n}\n", "__ark_impl_30"),
    "async function __ark_impl_30() {\n  return 30;\n}");
  assert.deepEqual(extractFunctionSourceLocation("// header\nfunction __ark_impl_30() {\n  return 30;\n}\n", "__ark_impl_30"), {
    content: "function __ark_impl_30() {\n  return 30;\n}", start: 10, end: 51,
  });
  assert.equal(extractFunctionSource([
    "function __ark_unrecovered_1(...args) {",
    "  throw new Error(\"one\");",
    "}",
    "function __ark_unrecovered_2(...args) { return 2; }",
  ].join("\n"), "__ark_unrecovered_1"),
  "function __ark_unrecovered_1(...args) {\n  throw new Error(\"one\");\n}");
});

test("formats raw instructions into a compact bytecode listing", () => {
  const raw = { entityId: "12", name: "main", code: { byteLength: "4", decode: { instructions: [{
    pc: "0", opcode: { name: "LDA_V8", value: 96 }, operands: [{ kind: "vreg", value: "3" }], canThrow: false,
  }, { pc: "2", opcode: { name: "RETURN", value: 80 }, operands: [], terminator: true }] } } } as const;
  const output = formatRawFunction(raw); const formatted = formatRawFunctionWithLocations(raw);
  assert.match(output, /function main  entity=12/);
  assert.match(output, /000000  LDA_V8\s+vreg\(3\)/);
  assert.match(output, /000002  RETURN\s+; terminator/);
  assert.equal(formatted.content, output);
  assert.deepEqual(formatted.instructions.map((item) => [item.pc,
    formatted.content.slice(item.start, item.end).trim().split(/\s+/)[0]]), [["0", "000000"], ["2", "000002"]]);
});

test("derives non-overlapping evidence-backed CFG regions", () => {
  const block = (blockKey: string, reachable = true) => ({ blockKey, startPc: "0", endPcExclusive: "1",
    instructionKeys: [`${blockKey}:instruction`], reachable });
  const edge = (edgeKey: string, fromBlockKey: string, toBlockKey: string, kind = "fallthrough") =>
    ({ edgeKey, fromBlockKey, toBlockKey, kind });
  const view = formatCfgFunction({ functionEntityId: "region-fixture", entryBlockKey: "entry",
    blocks: [block("entry"), block("s1"), block("s2"), block("s3"), block("loop-a"), block("loop-b"),
      block("exit"), block("u1", false), block("u2", false), block("u3", false)],
    edges: [edge("e0", "entry", "s1"), edge("e1", "s1", "s2"), edge("e2", "s2", "s3"),
      edge("e3", "s3", "loop-a"), edge("e4", "loop-a", "loop-b", "branch"),
      edge("e5", "loop-b", "loop-a", "branch"), edge("e6", "loop-b", "exit", "branch"),
      edge("e7", "u1", "u2"), edge("e8", "u2", "u3")] });
  const regions = view.graph?.regions ?? [];
  assert.deepEqual(regions.map((region) => region.kind).sort(), ["cyclic", "sequence", "unreachable"]);
  const members = regions.flatMap((region) => region.nodeIds);
  assert.equal(new Set(members).size, members.length);
  assert.deepEqual(regions.find((region) => region.kind === "cyclic")?.nodeIds, ["loop-a", "loop-b"]);
  assert.equal(regions.find((region) => region.kind === "cyclic")?.evidence, "strongly-connected-component");
});

test("marks multi-entry cycles and bounds otherwise unstructured large CFGs", () => {
  const block = (blockKey: string) => ({ blockKey, startPc: "0", endPcExclusive: "1",
    instructionKeys: [] as string[], reachable: true });
  const edge = (edgeKey: string, fromBlockKey: string, toBlockKey: string) =>
    ({ edgeKey, fromBlockKey, toBlockKey, kind: "branch" });
  const irreducible = formatCfgFunction({ functionEntityId: "multi-entry", entryBlockKey: "entry",
    blocks: ["entry", "a", "b", "c", "exit"].map(block), edges: [edge("e0", "entry", "a"),
      edge("e1", "entry", "b"), edge("e2", "a", "c"), edge("e3", "b", "c"),
      edge("e4", "c", "a"), edge("e5", "c", "b"), edge("e6", "c", "exit")] });
  assert.deepEqual(irreducible.graph?.regions?.map((region) => [region.kind, region.nodeIds.length]),
    [["irreducible", 3]]);

  const ids = Array.from({ length: 81 }, (_, index) => `block-${index}`);
  const large = formatCfgFunction({ functionEntityId: "large", entryBlockKey: ids[0]!,
    blocks: ids.map(block), edges: [] });
  const chunks = large.graph?.regions?.filter((region) => region.kind === "chunk") ?? [];
  assert.deepEqual(chunks.map((region) => region.nodeIds.length), [24, 24, 24, 9]);
  assert.ok(chunks.every((region) => region.evidence === "display-limit" && region.collapsedByDefault));
});

test("discovers application render reports and joins function shard metrics", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-workbench-"));
  try {
    const project = join(root, "sample-app");
    await mkdir(join(project, "entry-raw/functions/000"), { recursive: true });
    await mkdir(join(project, "entry-cfg/functions/000"), { recursive: true });
    await mkdir(join(project, "entry-sir/functions/000"), { recursive: true });
    const key = "sha256:abc";
    await writeFile(join(project, "entry-application.js"), "function __ark_impl_7() {\n  return 7;\n}\n");
    await writeFile(join(project, "entry-application-report.json"), JSON.stringify({ status: "complete",
      syntax: { status: "valid" }, coverage: { functions: 1, emittedFunctions: 1, unsupportedFunctions: 0,
        operations: 3, representedOperations: 3 }, functions: [{ functionId: key, rawFunctionEntityKey: key,
          displayName: "main", emittedName: "__ark_impl_7", status: "emitted", reasons: [] }] }));
    await writeFile(join(project, "entry-raw/manifest.json"), JSON.stringify({ functions: [{ entityId: "7", entityKey: key,
      name: "main", path: "functions/000/7.json", instructionCount: 2 }] }));
    await writeFile(join(project, "entry-cfg/manifest.json"), JSON.stringify({ functions: [{ functionEntityId: "7",
      functionEntityKey: key, path: "functions/000/7.json", blocks: 1 }] }));
    await writeFile(join(project, "entry-sir/manifest.json"), JSON.stringify({ functions: [{ functionEntityId: "7",
      functionEntityKey: key, path: "functions/000/7.json", blocks: 1, operations: 3, opaqueOperations: 0 }] }));
    await writeFile(join(project, "entry-raw/functions/000/7.json"), JSON.stringify({ entityId: "7", name: "main",
      debug: { lineStart: 8, sourceFile: { displayText: "entry|demo|1.0.0|src/main/ets/Main.ts" } },
      code: { byteLength: "1", decode: { instructions: [] } } }));
    await writeFile(join(project, "entry-recovery-context.json"), JSON.stringify({ functions: [{ rawEntityKey: key,
      entityId: "7", functionId: key, moduleName: "L&demo/src/main/ets/Main&1.0.0;", name: "main", role: "top-level",
      definitionSites: [] }], classBuffers: [], modules: [{ moduleName: "L&demo/src/main/ets/Main&1.0.0;",
        imports: [], exports: [{ exportedName: "main", localName: "main", moduleRequest: null,
          resolvedModuleName: null }] }] }));
    await writeFile(join(project, "entry-cfg/functions/000/7.json"), JSON.stringify({ functionEntityId: "7",
      entryBlockKey: "block:0", blocks: [{ blockKey: "block:0", startPc: "0", endPcExclusive: "1", reachable: true,
        instructionKeys: [] }], edges: [], coverage: {}, diagnostics: [] }));
    const catalog = new AnalysisCatalog({ analysesRoot: root });
    await catalog.refresh();
    assert.deepEqual(catalog.listProjects().map((item) => item.id), ["sample-app"]);
    const page = catalog.listFunctions("sample-app", "entry", "MAIN", 0, 20);
    assert.equal(page.total, 1);
    assert.deepEqual(page.functions[0], { id: key, entityId: "7", displayName: "main", emittedName: "__ark_impl_7",
      status: "emitted", reasons: [], blocks: 1, operations: 3, instructions: 2, opaqueOperations: 0 });
    const source = await catalog.getFunctionView("sample-app", "entry", key, "source");
    assert.equal(source.content, "function __ark_impl_7() {\n  return 7;\n}\n");
    const bytecode = await catalog.getFunctionView("sample-app", "entry", key, "bytecode");
    assert.match(bytecode.content, /function main/);
    const cfg = await catalog.getFunctionView("sample-app", "entry", key, "cfg");
    assert.equal(cfg.graph?.nodes.length, 1);
    const tree = await catalog.getSourceTree("sample-app", "entry");
    assert.equal(tree.files[0]?.path, "demo/src/main/ets/Main.ts");
    assert.equal(tree.files[0]?.functions[0]?.sourceLine, 8);
    const fileView = await catalog.getSourceFileView("sample-app", "entry", tree.files[0]!.id);
    assert.match(fileView.content, /反编译文件：demo\/src\/main\/ets\/Main\.ts/);
    assert.match(fileView.content, /function __ark_impl_7/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("opens a full source project with lazy per-file navigation", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-source-project-"));
  try {
    const project = join(root, "wallet");
    const sourceProject = join(project, "modules-source");
    await mkdir(join(sourceProject, "source/demo"), { recursive: true });
    await mkdir(join(sourceProject, "reports"), { recursive: true });
    await mkdir(join(sourceProject, "results"), { recursive: true });
    const key = "sha256:lazy";
    const descriptor = { classEntityId: "17", moduleName: "L&demo/Main&1.0.0;", module: true,
      sourcePath: "source/demo/Main.js", reportPath: "reports/17.json", resultPath: "results/17.json",
      sourceId: "sha256:source", functionKeys: [key], status: "complete",
      syntaxStatus: "valid", coverage: { functions: 1, emittedFunctions: 1, unsupportedFunctions: 0,
        failedFunctions: 0, operations: 2, representedOperations: 2 } };
    await writeFile(join(sourceProject, "manifest.json"), JSON.stringify({ schemaVersion: 2,
      kind: "javascript-source-project", status: "complete", recoveryContextId: "sha256:context",
      analysis: { runKey: "sha256:run" }, coverage: descriptor.coverage, files: [descriptor] }));
    await writeFile(join(sourceProject, "source/demo/Main.js"),
      "function __ark_impl_17() {\n  return 17;\n}\n");
    await writeFile(join(sourceProject, "reports/17.json"), JSON.stringify({ status: "complete",
      syntax: { status: "valid" }, coverage: descriptor.coverage,
      functions: [{ functionId: key, rawFunctionEntityKey: key, displayName: "main",
        emittedName: "__ark_impl_17", status: "emitted", reasons: [], representedOperationIds: ["a", "b"] }],
      navigation: { functions: [{ rawEntityKey: key, entityId: "17", functionId: key,
        moduleName: descriptor.moduleName, name: "main", role: "top-level", definitionSites: [] }],
        classBuffers: [], modules: [{ moduleName: descriptor.moduleName, imports: [], exports: [] }] } }));
    await writeFile(join(sourceProject, "results/17.json"), JSON.stringify({ results: [{ functionKey: key,
      diagnostics: [{ code: "UNRESOLVED_PHI", stage: "structure", severity: "warning", functionKey: key,
        originalPc: "0", message: "merge remains", recoveryAction: "kept temporary", backendBuildId: "test" }] }],
      origins: { originSets: [{ originSetId: "origin:0", functionEntityKey: key,
        precision: "instruction_exact", instructionEntityKeys: ["instruction:0"],
        pcRanges: [{ startPc: "0", endPcExclusive: "3" }] }], generatedRanges: [{ functionKey: key,
          spanId: "span:0", sourceEntityId: "operation:0", sourceStart: 0, sourceEnd: 32,
          originSetIds: ["origin:0"] }] } }));
    const catalog = new AnalysisCatalog({ analysesRoot: root });
    await catalog.refresh();
    const tree = await catalog.getSourceTree("wallet", "modules");
    assert.equal(tree.lazyFiles, true);
    assert.equal(tree.files[0]?.path, "demo/Main.js");
    assert.equal(tree.files[0]?.lazy, true);
    assert.equal(catalog.listFunctions("wallet", "modules", "", 0, 20).total, 0);
    const file = await catalog.getSourceFile("wallet", "modules", tree.files[0]!.id);
    assert.equal(file.lazy, false);
    assert.equal(file.functions[0]?.symbolName, "main");
    assert.equal(catalog.listFunctions("wallet", "modules", "main", 0, 20).total, 1);
    const fileView = await catalog.getSourceFileView("wallet", "modules", file.id);
    assert.match(fileView.content, /function main\(\)/);
    assert.match(fileView.content, /return 17/);
    assert.doesNotMatch(fileView.content, /function __ark_impl_17/);
    const runtimeView = await catalog.getSourceFileView("wallet", "modules", file.id, "runtime");
    assert.equal(runtimeView.content, "function __ark_impl_17() {\n  return 17;\n}\n");
    assert.deepEqual(runtimeView.mapping?.source, { fileId: file.id, contentOffset: 0, exact: true });
    assert.deepEqual(fileView.mapping?.source, { fileId: file.id, contentOffset: null, exact: false });
    const functionView = await catalog.getFunctionView("wallet", "modules", key, "source");
    assert.equal(functionView.content, "function main() {\n    return 17;\n}\n");
    assert.deepEqual(functionView.mapping?.source, { fileId: file.id, contentOffset: null, exact: false });
    const functionRuntime = await catalog.getFunctionView("wallet", "modules", key, "runtime");
    assert.equal(functionRuntime.content, "function __ark_impl_17() {\n  return 17;\n}\n");
    assert.deepEqual(functionRuntime.mapping?.source, { fileId: file.id, contentOffset: 0, exact: true });
    assert.equal((await catalog.getSourceOrigins("wallet", "modules", file.id, 5))[0]?.instructionEntityKeys[0],
      "instruction:0");
    assert.equal((await catalog.getGeneratedRanges("wallet", "modules", key, "0"))[0]?.sourcePath,
      "source/demo/Main.js");
    assert.equal((await catalog.getFunctionDiagnostics("wallet", "modules", key))[0]?.code, "UNRESOLVED_PHI");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("discovers source projects inside a durable .arkr pipeline and locates indexed functions", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-workbench-project-"));
  try {
    const project = join(root, "wallet.arkr"); const pipelineId = "11111111-1111-1111-1111-111111111111";
    const occurrenceId = "22222222-2222-2222-2222-222222222222";
    const pipeline = join(project, "analyses", pipelineId); const abc = join(pipeline, "abc", occurrenceId);
    const source = join(abc, "source-project"); const functionKey = "sha256:function";
    await mkdir(join(source, "source/phone"), { recursive: true });
    await mkdir(join(source, "reports"), { recursive: true });
    await writeFile(join(pipeline, "pipeline.json"), JSON.stringify({ kind: "project-analysis-pipeline",
      pipelineId, state: "completed", root: { sourceName: "Wallet.hap" }, abcArtifacts: [{ occurrenceId,
        occurrencePath: "phone/ets/modules.abc", artifactId: "sha256:artifact" }] }));
    const coverage = { functions: 1, emittedFunctions: 1, unsupportedFunctions: 0,
      operations: 1, representedOperations: 1 };
    await writeFile(join(source, "manifest.json"), JSON.stringify({ schemaVersion: 2,
      kind: "javascript-source-project", status: "complete", analysis: { runKey: "run-1" }, coverage,
      files: [{ classEntityId: "1", moduleName: "L&phone/Main&;", sourcePath: "source/phone/Main.js",
        reportPath: "reports/1.json", resultPath: "results/1.json", sourceId: "sha256:source",
        functionKeys: [functionKey], status: "complete", syntaxStatus: "valid", coverage }] }));
    await writeFile(join(source, "source/phone/Main.js"), "function __ark_impl_1() { return 1; }\n");
    await writeFile(join(source, "reports/1.json"), JSON.stringify({ status: "complete", coverage,
      functions: [{ functionId: functionKey, rawFunctionEntityKey: functionKey, displayName: "onCreate",
        emittedName: "__ark_impl_1", status: "emitted", reasons: [] }], navigation: { functions: [{
          rawEntityKey: functionKey, entityId: "1", functionId: functionKey, moduleName: "L&phone/Main&;",
          name: "onCreate", role: "top-level", definitionSites: [] }], classBuffers: [], modules: [] } }));
    const catalog = new AnalysisCatalog({ analysesRoot: join(project, "analyses") }); await catalog.refresh();
    assert.deepEqual(catalog.listProjects().map((item) => [item.id, item.name]), [[pipelineId, "Wallet.hap"]]);
    const location = await catalog.locateFunction(functionKey, pipelineId);
    assert.equal(location.unitId, occurrenceId);
    assert.equal(location.file.path, "phone/Main.js");
    assert.equal(location.function.symbolName, "onCreate");
  } finally { await rm(root, { recursive: true, force: true }); }
});
