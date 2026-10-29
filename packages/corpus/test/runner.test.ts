import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runCorpusFixture, validateCorpusReport } from "../src/index.js";

const workspace = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../");
const compiler = resolve(workspace,
  "artifacts/toolchains/openharmony-7.0-release-p0/src/out/mac_arm64.release/arkcompiler/ets_frontend/es2abc");

test("rebuilds, decompiles, recompiles, and compares the controlled basic corpus", {
  skip: existsSync(compiler) ? false : "完整 OpenHarmony 编译器未安装；该闭环只在工具链验收环境运行",
}, async () => {
  const report = await runCorpusFixture(workspace, "basic-control-flow");
  assert.equal(report.verdict, "passed");
  assert.equal(report.runtimeEvidence, "node-vm-and-ark-runtime");
  assert.deepEqual(report.emittedFunctions, ["Counter", "sum", "increment"]);
  assert.deepEqual(report.mismatches, []);
  assert.equal(report.stages.length, 9);
  assert.ok(report.stages.every((stage) => stage.status === "passed"));
  assert.equal(report.originalTraces.length, 2);
  assert.deepEqual(report.originalTraces, report.recoveredTraces);
  assert.deepEqual(report.originalArkTraces, report.recoveredArkTraces);
  assert.deepEqual(report.originalArkTraces, report.originalTraces,
    "Ark runtime and Node host oracle must agree for the controlled dynamic fixture");
  assert.deepEqual(report.arkMismatches, []);
  assert.ok(report.functionResults !== null);
  assert.equal(report.functionResults.exportPlan.mode, "mixed");
  assert.deepEqual(report.functionResults.quality.sourceEmitted, { numerator: 3, denominator: 4 });
  assert.equal(report.functionResults.results.filter((item) => item.sourceKind === "analysis_only").length, 1);
  assert.equal(report.functionResults.results.filter((item) => item.sourceKind === "js")
    .every((item) => item.validation.every((validation) => validation.status === "passed")), true);
  assert.deepEqual(validateCorpusReport(report), []);
  assert.ok(validateCorpusReport({ ...report, verdict: "failed" }).includes("Corpus reportId differs from canonical content"));
});
