import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { analyzeRawAbcFile } from "@arkreverse/abckit";
import { buildRecoveryContextV1 } from "@arkreverse/recover";
import { buildSourceUnitCatalog } from "@arkreverse/source";
import { canonicalHash } from "@arkreverse/sir";
import { DecompilerSessionService, type DecompilerSessionProgress } from "../src/index.js";

const workspace = fileURLToPath(new URL("../../../../", import.meta.url));
const fixture = resolve(workspace, "artifacts/fixtures/p1/basic-control-flow.abc");
const worker = resolve(workspace, "build/dev/native/arkr-raw-inspect");

test("decompiles one source unit from ABC without materialized Raw, CFG or SIR files", async (context) => {
  try { await Promise.all([access(fixture), access(worker)]); }
  catch { context.skip("native fixture or raw worker is unavailable"); return; }

  const raw = await analyzeRawAbcFile(fixture, { workerPath: worker });
  const artifactId = raw.artifact!.artifactId;
  const methods = raw.classes.flatMap((sourceClass) => sourceClass.methods.map((method) => ({ sourceClass, method })));
  const recovery = buildRecoveryContextV1(artifactId, [], methods.map(({ sourceClass, method }) => ({
    rawEntityKey: method.entityKey!,
    entityId: method.entityId,
    functionId: method.entityKey!,
    moduleName: sourceClass.name,
    name: method.name,
    role: sourceClass.module && method.name.includes("#*#") ? "top-level" as const : "method" as const,
    target: "dynamic" as const,
    parameterCount: method.code?.numArgs ?? 0,
    definitionSites: [],
    lexicalAccesses: [],
    environmentEvents: [],
  })), []);
  const rawSnapshotId = canonicalHash({ kind: "test-raw-snapshot", artifactId });
  const catalog = buildSourceUnitCatalog({
    artifactId,
    rawSnapshotId,
    recoveryContextId: recovery.contextId,
    classes: raw.classes.map((sourceClass) => ({ entityId: sourceClass.entityId,
      name: sourceClass.name, module: sourceClass.module })),
    functions: methods.map(({ method }) => ({ entityId: method.entityId, entityKey: method.entityKey!,
      classEntityId: method.classEntityId, name: method.name, hasBody: method.code !== null,
      instructionCount: method.code?.decode.instructions.length ?? 0,
      totalCodeBytes: method.code?.byteLength ?? "0",
      debug: { sourceFile: method.debug.sourceFile?.displayText ?? null, lineStart: method.debug.lineStart } })),
    context: recovery,
  });
  const sourceUnit = catalog.units.find((item) => item.functionCount > 0)!;
  const stages: DecompilerSessionProgress[] = [];
  const service = new DecompilerSessionService();
  const result = await service.decompileSourceUnit({ abcPath: fixture, catalog,
    sourceUnitKey: sourceUnit.sourceUnitKey, workerPath: worker,
    instructionPageSize: 3 }, (progress) => stages.push(progress));

  assert.equal(result.sourceUnitKey, sourceUnit.sourceUnitKey);
  assert.equal(result.coverage.functions, sourceUnit.functionCount);
  assert.equal(result.coverage.emittedFunctions + result.coverage.unsupportedFunctions +
    result.coverage.failedFunctions, sourceUnit.functionCount);
  assert.equal(result.syntax.status, "valid");
  assert.match(result.text, /ArkReverse 按需反编译/);
  for (const fn of result.functions.filter((item) => item.status === "emitted")) {
    assert.ok(fn.functionSpan!.start.offset > 0);
    assert.equal(canonicalHash(result.text.slice(fn.functionSpan!.start.offset, fn.functionSpan!.end.offset)),
      fn.functionSpan!.textHash);
  }
  assert.ok(result.metrics.rawInstructions > 0);
  assert.ok(result.metrics.peakWorksetFunctions <= sourceUnit.functionCount);
  assert.equal(stages.at(-1)?.stage, "release");
  assert.ok(stages.some((item) => item.stage === "cfg"));
  assert.ok(stages.some((item) => item.stage === "sir"));
  assert.ok(stages.some((item) => item.stage === "ast"));

  const abort = new AbortController();
  const cancelledStages: DecompilerSessionProgress[] = [];
  await assert.rejects(service.decompileSourceUnit({ abcPath: fixture, catalog,
    sourceUnitKey: sourceUnit.sourceUnitKey, workerPath: worker,
    signal: abort.signal }, (progress) => {
    cancelledStages.push(progress);
    if (progress.stage === "raw") abort.abort(new Error("controlled source-unit cancellation"));
  }), /controlled source-unit cancellation/);
  assert.equal(cancelledStages.at(-1)?.stage, "release");
});
