#!/usr/bin/env node
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runControlledCorpusSuite } from "../packages/corpus/dist/src/index.js";

const workspace = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const report = await runControlledCorpusSuite(workspace);
const output = resolve(workspace, "artifacts/fixtures/corpus/recovery-verdict.json");
await mkdir(dirname(output), { recursive: true, mode: 0o700 });
const temporary = `${output}.tmp-${process.pid}`;
await writeFile(temporary, `${JSON.stringify(report, null, 2)}\n`, "utf8");
await rename(temporary, output);
for (const item of report.results) {
  process.stdout.write(`${item.fixtureId}: ${item.actualRecovery} (${item.failureStage ?? "verified"})` +
    ` ${item.recoveredFunctions}/${item.discoveredFunctions} functions; expected=${item.expectedRecovery}` +
    `${item.expectedFailureStage === null ? "" : `/${item.expectedFailureStage}`}\n`);
}
process.stdout.write(`suite ${report.verdict}: ${report.verifiedCount} verified, ${report.knownGapCount} known gaps; ${report.reportId}\n`);
if (report.verdict !== "passed") process.exitCode = 4;
