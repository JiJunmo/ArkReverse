import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AbcHeaderError, analyzeAbcBytes, classifyAbcCompatibility, probeAbcHeader,
  requireAbcProfile } from "../src/index.js";

function supportedAbc(payload = ""): Buffer {
  return Buffer.concat([Buffer.from([0x50, 0x41, 0x4e, 0x44, 0x41, 0, 0, 0, 0, 0, 0, 0, 24, 0, 0, 0]),
    Buffer.from(payload)]);
}

async function createWorker(root: string, body: string): Promise<string> {
  const worker = join(root, "worker");
  await writeFile(worker, `#!${process.execPath}\n${body}\n`, { mode: 0o700 });
  await chmod(worker, 0o700);
  return worker;
}

test("analyzes temporary ABC bytes through the native-worker contract", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-abckit-"));
  try {
    const worker = await createWorker(root, `
const fs = require("node:fs");
const path = process.argv[2];
if (fs.readFileSync(path).subarray(16).toString("utf8") !== "abc-bytes") process.exit(8);
process.stdout.write(JSON.stringify({
  schemaVersion: 1,
  apiVersion: 0,
  filePath: path,
  fileVersion: [24, 0, 0, 0],
  modules: [],
  diagnostics: []
}));`);
    const analysis = await analyzeAbcBytes(supportedAbc("abc-bytes"), { workerPath: worker });
    assert.equal(analysis.schemaVersion, 1);
    assert.deepEqual(analysis.fileVersion, [24, 0, 0, 0]);
    assert.deepEqual(analysis.modules, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects malformed native-worker output", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-abckit-invalid-"));
  try {
    const worker = await createWorker(root, "process.stdout.write(\"not-json\");");
    await assert.rejects(
      analyzeAbcBytes(supportedAbc(), { workerPath: worker }),
      /returned invalid JSON/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects a decoded graph whose copied CFG is inconsistent", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-abckit-graph-invalid-"));
  try {
    const worker = await createWorker(root, `
process.stdout.write(JSON.stringify({
  schemaVersion: 1, apiVersion: 0, filePath: process.argv[2], fileVersion: [24, 0, 0, 0], diagnostics: [],
  modules: [{ name: "entry", target: "js", targetId: 4, external: false, classes: [], functions: [{
    name: "main", backendRawName: "entry.main", role: "top-level", scope: "entry", graphStatus: "decoded", status: 0, isa: "dynamic",
    declaredBlockCount: 1, entryBlockId: 0, endBlockId: 0, parameterIds: [], edges: [],
    validation: { status: "valid", errors: [] },
    basicBlocks: [{ id: 0, rpoIndex: 0, immediateDominatorId: null, declaredInstructionCount: 0,
      predecessors: [], successors: [99],
      flags: { start: true, end: true, loopHead: false, loopPreheader: false, tryBegin: false,
        tryBody: false, tryEnd: false, catchBegin: false, catchBody: false }, instructions: [] }]
  }] }]
}));`);
    await assert.rejects(
      analyzeAbcBytes(supportedAbc(), { workerPath: worker }),
      /successor references an unknown block|successor slot has no edge/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("preserves a structurally closed partial graph with incomplete RPO coverage", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-abckit-partial-"));
  try {
    const worker = await createWorker(root, `
process.stdout.write(JSON.stringify({
  schemaVersion: 1, apiVersion: 0, filePath: process.argv[2], fileVersion: [24, 0, 0, 0], diagnostics: [],
  modules: [{ name: "entry", target: "js", targetId: 4, external: false, classes: [], functions: [{
    name: "main", backendRawName: "entry.main", role: "top-level", scope: "entry", graphStatus: "partial", status: 0, isa: "dynamic",
    declaredBlockCount: 2, entryBlockId: 0, endBlockId: 0, parameterIds: [], edges: [],
    validation: { status: "invalid", errors: ["RPO block count differs"] },
    basicBlocks: [{ id: 0, rpoIndex: 0, immediateDominatorId: null, declaredInstructionCount: 0,
      predecessors: [], successors: [],
      flags: { start: true, end: true, loopHead: false, loopPreheader: false, tryBegin: false,
        tryBody: false, tryEnd: false, catchBegin: false, catchBody: false }, instructions: [] }]
  }] }]
}));`);
    const analysis = await analyzeAbcBytes(supportedAbc(), { workerPath: worker });
    assert.equal(analysis.modules[0]?.functions[0]?.graphStatus, "partial");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("probes registered and unregistered ABC epochs before native analysis", async () => {
  const supported = probeAbcHeader(supportedAbc());
  assert.equal(supported.versionText, "24.0.0.0");
  const old = supportedAbc(); old.set([12, 0, 6, 0], 12);
  assert.deepEqual(classifyAbcCompatibility(probeAbcHeader(old)), { runtime: "compatible",
    epoch: { version: "12.0.6.0", apiMin: 12, apiMax: 17 },
    registeredAnalysisProfileId: "openharmony-7.0-release-p0-abc12" });
  assert.throws(() => requireAbcProfile(probeAbcHeader(old), "openharmony-7.0-release-p0", "24.0.0.0"),
    (error) => error instanceof AbcHeaderError && error.code === "PROFILE_UNAVAILABLE" &&
      /ABC 12\.0\.6\.0.*runtime compatibility range.*no matching decoder\/semantics/.test(error.message));
  const unregistered = supportedAbc(); unregistered.set([13, 0, 1, 0], 12);
  assert.deepEqual(classifyAbcCompatibility(probeAbcHeader(unregistered)), { runtime: "compatible",
    epoch: { version: "13.0.1.0", apiMin: 18, apiMax: 23 },
    registeredAnalysisProfileId: "openharmony-7.0-release-p0-abc13" });
  unregistered.set([9, 0, 0, 0], 12);
  assert.deepEqual(classifyAbcCompatibility(probeAbcHeader(unregistered)), { runtime: "compatible",
    epoch: { version: "9.0.0.0", apiMin: 9, apiMax: 10 }, registeredAnalysisProfileId: null });
  await assert.rejects(analyzeAbcBytes(unregistered, { workerPath: "/path/that/must/not/run" }),
    /PROFILE_UNAVAILABLE/);
});
