import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runControlledCorpusSuite } from "../src/index.js";

const workspace = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../");
const compiler = resolve(workspace,
  "artifacts/toolchains/openharmony-7.0-release-p0/src/out/mac_arm64.release/arkcompiler/ets_frontend/es2abc");

test("keeps every planned T04 feature in either the verified set or an explicit known gap", {
  skip: existsSync(compiler) ? false : "完整 OpenHarmony 编译器未安装；固定 ABC 由轻量测试覆盖",
}, async () => {
  const report = await runControlledCorpusSuite(workspace);
  assert.equal(report.verdict, "passed");
  assert.equal(report.fixtureCount, 12);
  assert.equal(report.verifiedCount, 5);
  assert.equal(report.knownGapCount, 7);
  assert.ok(report.results.every((item) => item.expectationMatched));
  assert.deepEqual(report.results.filter((item) => item.actualRecovery === "passed").map((item) => item.fixtureId), [
    "01-values-arithmetic",
    "02-branch-phi",
    "03-loop-multi-exit",
    "07-closure-shared-mutable",
    "09-try-catch",
  ]);
});
