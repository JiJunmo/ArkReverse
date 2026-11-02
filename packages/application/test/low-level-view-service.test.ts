import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { analyzeRawAbcFile } from "@arkreverse/abckit";
import { buildRecoveryContextV1 } from "@arkreverse/recover";
import { canonicalHash } from "@arkreverse/sir";
import { buildSourceUnitCatalog } from "@arkreverse/source";
import { LowLevelViewService, type LowLevelDebugArtifact, type LowLevelDebugStore } from "../src/index.js";

const workspace = fileURLToPath(new URL("../../../../", import.meta.url));
const fixture = resolve(workspace, "artifacts/fixtures/p1/basic-control-flow.abc");
const worker = resolve(workspace, "build/dev/native/arkr-raw-inspect");

test("serves bounded Panda and CFG views without persistence unless debug is explicit", async (context) => {
  try { await Promise.all([access(fixture), access(worker)]); }
  catch { context.skip("native fixture or raw worker is unavailable"); return; }
  const raw = await analyzeRawAbcFile(fixture, { workerPath: worker });
  const artifactId = raw.artifact!.artifactId;
  const methods = raw.classes.flatMap((sourceClass) => sourceClass.methods.map((method) => ({ sourceClass, method })));
  const recovery = buildRecoveryContextV1(artifactId, [], methods.map(({ sourceClass, method }) => ({
    rawEntityKey: method.entityKey!, entityId: method.entityId, functionId: method.entityKey!,
    moduleName: sourceClass.name, name: method.name,
    role: sourceClass.module && method.name.includes("#*#") ? "top-level" as const : "method" as const,
    target: "dynamic" as const, parameterCount: method.code?.numArgs ?? 0, definitionSites: [],
    lexicalAccesses: [], environmentEvents: [],
  })), []);
  const catalog = buildSourceUnitCatalog({ artifactId,
    rawSnapshotId: canonicalHash({ kind: "low-level-test-raw", artifactId }),
    recoveryContextId: recovery.contextId,
    classes: raw.classes.map((sourceClass) => ({ entityId: sourceClass.entityId,
      name: sourceClass.name, module: sourceClass.module })),
    functions: methods.map(({ method }) => ({ entityId: method.entityId, entityKey: method.entityKey!,
      classEntityId: method.classEntityId, name: method.name, hasBody: method.code !== null,
      instructionCount: method.code?.decode.instructions.length ?? 0,
      totalCodeBytes: method.code?.byteLength ?? "0",
      debug: { sourceFile: method.debug.sourceFile?.displayText ?? null, lineStart: method.debug.lineStart } })),
    context: recovery });
  const target = methods.find((item) => (item.method.code?.decode.instructions.length ?? 0) > 2)!.method;
  const input = { abcPath: fixture, catalog, functionEntityKey: target.entityKey!, workerPath: worker };
  const service = new LowLevelViewService();

  const panda = await service.pandaPage({ ...input, instructionOffset: 1, instructionLimit: 2 });
  assert.equal(panda.page.offset, 1);
  assert.equal(panda.page.returned, 2);
  assert.equal(panda.instructions.length, 2);
  assert.equal(panda.persistedDebugArtifact, null);
  assert.deepEqual(panda.instructions.map((item) => item.pc),
    target.code!.decode.instructions.slice(1, 3).map((item) => item.pc));

  const cfg = await service.cfgSlice({ ...input, maxBlocks: 1, maxEdges: 1 });
  assert.ok(cfg.blocks.length <= 1);
  assert.ok(cfg.edges.length <= 1);
  assert.equal(cfg.coverage.decodedInstructions, target.code!.decode.instructions.length);
  assert.equal(cfg.persistedDebugArtifact, null);
  assert.equal(cfg.omittedBlocks, cfg.coverage.blocks - cfg.blocks.length);
  await assert.rejects(service.pandaPage({ ...input, executionMode: "interactive", persistDebug: true }),
    /requires explicit debug execution mode/);
  await assert.rejects(service.cfgSlice({ ...input, executionMode: "debug", persistDebug: true }),
    /requires a configured debug store/);

  const store = new MemoryDebugStore(); const debugService = new LowLevelViewService(store);
  const captured = await debugService.cfgSlice({ ...input, executionMode: "debug", persistDebug: true,
    maxBlocks: 1 });
  assert.ok(captured.persistedDebugArtifact);
  assert.equal(store.values.length, 1);
  assert.equal(store.values[0]?.kind, "bytecode-cfg-function");
  assert.equal((store.values[0]?.value as { kind?: string }).kind, "bytecode-cfg-function");
});

class MemoryDebugStore implements LowLevelDebugStore {
  readonly values: Array<{ readonly kind: string; readonly functionEntityKey: string; readonly value: unknown }> = [];

  async put(kind: "raw-function-page" | "bytecode-cfg-function", functionEntityKey: string,
            value: unknown): Promise<LowLevelDebugArtifact> {
    this.values.push({ kind, functionEntityKey, value });
    return { artifactId: `sha256:${"d".repeat(64)}`, byteSize: JSON.stringify(value).length,
      mediaKind: kind === "raw-function-page" ? "application/vnd.arkreverse.raw-function-page+json" :
        "application/vnd.arkreverse.bytecode-cfg+json" };
  }
}
