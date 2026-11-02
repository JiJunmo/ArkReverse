import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { analyzeRawAbcFile } from "@arkreverse/abckit";
import { LightweightCatalogService } from "../src/index.js";

const workspace = fileURLToPath(new URL("../../../../", import.meta.url));
const fixture = resolve(workspace, "artifacts/fixtures/p1/basic-control-flow.abc");
const worker = resolve(workspace, "build/dev/native/arkr-raw-inspect");

test("lightweight catalog enumerates every function without materialized analysis layers", async context => {
  try { await Promise.all([access(fixture), access(worker)]); }
  catch { context.skip("native fixture or raw worker is unavailable"); return; }
  const expected = await analyzeRawAbcFile(fixture, { workerPath: worker });
  const progress: number[] = [];
  const result = await new LightweightCatalogService().build(fixture,
    { workerPath: worker, recordPageSize: 1 }, value => progress.push(value.completedRecords));
  const functions = expected.classes.flatMap(record => record.methods);
  assert.equal(result.records, expected.classes.length);
  assert.equal(result.functions, functions.length);
  assert.equal(result.catalog.counts.functions, functions.length);
  assert.equal(result.catalog.counts.assignedFunctions, functions.length);
  assert.equal(result.catalog.enumerationComplete, true);
  assert.equal(result.catalog.status, "complete");
  assert.equal(result.recoveryContext.functions.length, functions.length);
  assert.deepEqual(progress.at(-1), expected.classes.length);
  assert.ok(result.catalog.units.every(unit => unit.logicalPath.length > 0));
  assert.equal(JSON.stringify(result.catalog).includes('"instructions"'), false);
  assert.equal(JSON.stringify(result.catalog).includes('"operations"'), false);
});
