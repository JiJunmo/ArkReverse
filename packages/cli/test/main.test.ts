import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { HeadlessProjectSession, PROJECT_ANALYSIS_STAGES, ProjectExportService, ProjectService } from "@arkreverse/application";
import { getVersionInfo } from "../src/main.js";

const workspace = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../");
const corpusCompiler = resolve(workspace,
  "artifacts/toolchains/openharmony-7.0-release-p0/src/out/mac_arm64.release/arkcompiler/ets_frontend/es2abc");

function abcHeader(version: readonly number[] = [24, 0, 0, 0], size = 64): Buffer {
  const bytes = Buffer.alloc(size); bytes.set([0x50, 0x41, 0x4e, 0x44, 0x41, 0, 0, 0]); bytes.set(version, 12); return bytes;
}

test("reports the engineering baseline and protocol version", () => {
  assert.deepEqual(getVersionInfo(), {
    name: "ArkReverse",
    version: "0.3.4",
    protocol: "1.0",
    status: "engineering-baseline",
  });
});

test("runs the hello command through the built CLI entry point", () => {
  const entryPoint = fileURLToPath(new URL("../src/main.js", import.meta.url));
  const output = execFileSync(process.execPath, [entryPoint, "--", "hello"], {
    encoding: "utf8",
  });
  assert.deepEqual(JSON.parse(output), getVersionInfo());
});

test("lists formal backend profiles as machine-readable data", () => {
  const entryPoint = fileURLToPath(new URL("../src/main.js", import.meta.url));
  const output = execFileSync(process.execPath, [entryPoint, "profiles", "--format", "json"], { encoding: "utf8" });
  const result = JSON.parse(output) as { profiles: { id: string; abcVersions: string[];
    capabilityCounts: { verified: number } }[] };
  assert.deepEqual(result.profiles.map((profile) => profile.id),
    ["openharmony-7.0-release-p0-abc12", "openharmony-7.0-release-p0-abc13", "openharmony-7.0-release-p0"]);
  assert.deepEqual(result.profiles.map((profile) => profile.abcVersions),
    [["12.0.6.0"], ["13.0.1.0"], ["24.0.0.0"]]);
  assert.ok(result.profiles.every((profile) => profile.capabilityCounts.verified > 0));
});

test("prints a machine-readable package inventory", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-cli-"));
  try {
    await mkdir(join(root, "ets"));
    await mkdir(join(root, "libs/arm64-v8a"), { recursive: true });
    await writeFile(join(root, "module.json"), JSON.stringify({ module: { name: "entry", type: "entry" } }));
    await writeFile(join(root, "ets/modules.abc"), abcHeader());
    await writeFile(join(root, "libs/arm64-v8a/libentry.so"), "native");
    const entryPoint = fileURLToPath(new URL("../src/main.js", import.meta.url));
    const output = execFileSync(process.execPath, [entryPoint, "inspect", root, "--format", "json"], {
      encoding: "utf8",
    });
    const result = JSON.parse(output) as {
      schemaVersion: number;
      package: { kind: string; modules: { name?: string }[]; artifacts: { kind: string }[] };
    };
    assert.equal(result.schemaVersion, 1);
    assert.equal(result.package.kind, "directory");
    assert.equal(result.package.modules[0]?.name, "entry");
    assert.deepEqual(result.package.artifacts.map((artifact) => artifact.kind), ["abc", "native-library", "configuration"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("imports a HAP as a lightweight project and serves files, source, and disassembly on demand", async context => {
  const fixture = resolve(workspace, "artifacts/fixtures/p1/basic-control-flow.hap");
  const rawWorker = resolve(workspace, "build/dev/native/arkr-raw-inspect");
  if (!existsSync(fixture) || !existsSync(rawWorker)) { context.skip("native fixture or raw worker unavailable"); return; }
  const root = await mkdtemp(join(tmpdir(), "arkreverse-cli-project-"));
  try {
    const project = join(root, "sample.arkr");
    const entryPoint = fileURLToPath(new URL("../src/main.js", import.meta.url));
    const imported = JSON.parse(execFileSync(process.execPath,
      [entryPoint, "import", fixture, "--project", project, "--worker", rawWorker, "--format", "json"],
      { encoding: "utf8" })) as {
        kind: string; directoryReadyBeforeIndex: boolean;
        artifacts: { functions: number; baseline: { totalFunctions: number } }[];
      };
    assert.equal(imported.kind, "lightweight-project-preparation");
    assert.equal(imported.directoryReadyBeforeIndex, true);
    assert.equal(imported.artifacts.length, 1);
    assert.equal(imported.artifacts[0]?.baseline.totalFunctions, imported.artifacts[0]?.functions);

    const files = JSON.parse(execFileSync(process.execPath,
      [entryPoint, "files", "--project", project, "--worker", rawWorker, "--json"],
      { encoding: "utf8" })) as { items: { sourceUnitKey: string; logicalPath: string }[] };
    assert.ok(files.items.length > 0);
    const selected = files.items[0]!;
    const source = JSON.parse(execFileSync(process.execPath,
      [entryPoint, "source", selected.logicalPath, "--project", project, "--worker", rawWorker, "--json"],
      { encoding: "utf8" })) as {
        cacheStatus: string; result: { text: string; functions: { rawFunctionEntityKey: string | null }[] };
      };
    assert.match(source.result.text, /function|class|return/);
    assert.equal(source.cacheStatus, "generated");
    const directSession = await HeadlessProjectSession.open(project, { readOnly: true, workerPath: rawWorker });
    try {
      const direct = await directSession.getSource({ sourceUnitKey: selected.sourceUnitKey });
      assert.equal(source.result.text, direct.view.text);
      const low = JSON.parse(execFileSync(process.execPath, [entryPoint, "source", selected.logicalPath,
        "--project", project, "--worker", rawWorker, "--source-mode", "low-level-js", "--json"], { encoding: "utf8" }));
      assert.equal(low.view.identity.sourceMode, "low-level-js");
      assert.notEqual(low.view.sourceId, direct.view.sourceId);
    } finally { await directSession.close(); }
    const functionKey = source.result.functions.find(item => item.rawFunctionEntityKey !== null)?.rawFunctionEntityKey;
    assert.ok(functionKey);
    const search = JSON.parse(execFileSync(process.execPath, [entryPoint, "search", "", "--project", project,
      "--limit", "1", "--json"], { encoding: "utf8" }));
    const completeSearch = JSON.parse(execFileSync(process.execPath, [entryPoint, "search", "", "--project", project,
      "--limit", "500", "--json"], { encoding: "utf8" }));
    assert.equal(completeSearch.nextCursor, null);
    assert.equal(search.items.length, 1);
    assert.equal(search.total, completeSearch.items.length);
    assert.ok(search.nextCursor);
    const next = JSON.parse(execFileSync(process.execPath, [entryPoint, "search", "", "--project", project,
      "--limit", "1", "--cursor", search.nextCursor, "--json"], { encoding: "utf8" }));
    assert.equal(next.total, completeSearch.items.length);
    assert.notEqual(search.items[0].entityKey, next.items[0].entityKey);
    const references = JSON.parse(execFileSync(process.execPath, [entryPoint, "xref", functionKey!,
      "--project", project, "--json"], { encoding: "utf8" }));
    assert.equal(references.kind, "query-page"); assert.equal(references.truncated, false);
    const disassembly = JSON.parse(execFileSync(process.execPath,
      [entryPoint, "disasm", functionKey!, "--project", project, "--worker", rawWorker, "--limit", "5", "--json"],
      { encoding: "utf8" })) as { kind: string; page: { returned: number; limit: number } };
    assert.equal(disassembly.kind, "panda-instruction-page");
    assert.equal(disassembly.page.limit, 5);
    assert.ok(disassembly.page.returned <= 5);
    const streamed = JSON.parse(execFileSync(process.execPath,
      [entryPoint, "export", "--project", project, "--out", join(root, "streamed"), "--stream",
        "--worker", rawWorker, "--concurrency", "2", "--json"], { encoding: "utf8" })) as {
        kind: string; status: string; totalUnits: number; completedUnits: number;
      };
    assert.equal(streamed.kind, "streaming-source-export-result");
    assert.equal(streamed.status, "complete");
    assert.equal(streamed.completedUnits, streamed.totalUnits);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("queries project functions, search pages, and cross-references through the CLI", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-cli-query-"));
  const projectPath = join(root, "query.arkr");
  try {
    const service = await ProjectService.create(projectPath, { name: "CLI Query" });
    const index = await service.openIndex();
    index.upsertArtifact({ artifactId: "sha256:artifact", objectHash: "sha256:artifact", byteSize: 1,
      mediaKind: "application/vnd.ark.abc" });
    index.resetRawSnapshot({ snapshotId: "snapshot-cli", artifactId: "sha256:artifact", parserBuildId: "parser",
      profileId: "profile", schemaVersion: 1, manifestObject: "manifest", status: "indexing" });
    index.upsertEntities([
      { snapshotId: "snapshot-cli", entityKey: "function-main", artifactId: "sha256:artifact", kind: "function",
        originalEntityId: "1", parentKey: null, displayName: "onCreate", sourcePath: "Ability/MainAbility.ets",
        codeSize: 10, hasBody: true, status: "decoded" },
      { snapshotId: "snapshot-cli", entityKey: "function-target", artifactId: "sha256:artifact", kind: "function",
        originalEntityId: "2", parentKey: null, displayName: "launch", sourcePath: "service/Launch.ets",
        codeSize: 4, hasBody: true, status: "decoded" },
    ]);
    index.upsertReferences([{ referenceId: "ref-cli", revisionKey: "snapshot-cli", sourceKey: "function-main",
      siteId: "pc:4", targetKey: "function-target", targetText: null, relation: "call", certainty: "exact",
      pc: "4", evidence: { opcode: "call" } }]);
    index.completeRawSnapshot("snapshot-cli");
    index.close(); await service.close();

    const entryPoint = fileURLToPath(new URL("../src/main.js", import.meta.url));
    const search = JSON.parse(execFileSync(process.execPath,
      [entryPoint, "search", "onCre", "--project", projectPath, "--mode", "prefix", "--format", "json"],
      { encoding: "utf8" })) as { kind: string; items: { entityKey: string }[] };
    assert.equal(search.kind, "project-search-page");
    assert.equal(search.items[0]?.entityKey, "function-main");

    const fn = JSON.parse(execFileSync(process.execPath,
      [entryPoint, "function", "onCreate", "--project", projectPath, "--format", "json"],
      { encoding: "utf8" })) as { resolution: string; function: { references: { outgoing: number } } };
    assert.equal(fn.resolution, "found");
    assert.equal(fn.function.references.outgoing, 1);

    const xref = JSON.parse(execFileSync(process.execPath,
      [entryPoint, "xref", "function-target", "--project", projectPath, "--direction", "incoming",
        "--format", "json"], { encoding: "utf8" })) as { resolution: string; total: number;
          items: { certainty: string }[] };
    assert.equal(xref.resolution, "found");
    assert.equal(xref.total, 1);
    assert.equal(xref.items[0]?.certainty, "exact");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("exports and verifies a project snapshot through the CLI", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-cli-export-"));
  const projectPath = join(root, "sample.arkr"); const output = join(root, "exported");
  try {
    const service = await ProjectService.create(projectPath, { name: "CLI Export" });
    const imported = await service.importBytes(Buffer.from("abc"), join(root, "sample.abc"), {
      mediaKind: "application/vnd.ark.abc",
    });
    const pipelineId = "33333333-3333-3333-3333-333333333333";
    const occurrenceId = imported.occurrence.occurrenceId;
    const abcRoot = join(projectPath, "analyses", pipelineId, "abc", occurrenceId);
    await mkdir(join(abcRoot, "source-project/source/demo"), { recursive: true });
    await mkdir(join(abcRoot, "source-project/reports"), { recursive: true });
    await mkdir(join(abcRoot, "source-project/results"), { recursive: true });
    await writeFile(join(abcRoot, "source-project/source/demo/Main.js"), "function main() {}\n");
    await writeFile(join(abcRoot, "source-project/reports/1.json"), "{}\n");
    await writeFile(join(abcRoot, "source-project/results/1.json"), "{}\n");
    await writeFile(join(abcRoot, "source-project/manifest.json"), JSON.stringify({
      schemaVersion: 2, kind: "javascript-source-project", status: "complete",
      coverage: { functions: 1, emittedFunctions: 1, unsupportedFunctions: 0, failedFunctions: 0,
        operations: 1, representedOperations: 1 }, files: [{ sourcePath: "source/demo/Main.js" }],
    }));
    const now = new Date().toISOString();
    await mkdir(join(projectPath, "analyses", pipelineId), { recursive: true });
    await writeFile(join(projectPath, "analyses", pipelineId, "pipeline.json"), JSON.stringify({
      schemaVersion: 1, kind: "project-analysis-pipeline", pipelineId, projectId: service.manifest.projectId,
      state: "completed", root: { occurrenceId, artifactId: imported.artifact.artifactId,
        byteSize: imported.artifact.byteSize, sourcePath: join(root, "sample.abc"), sourceName: "sample.abc",
        inputKind: "abc", mediaKind: "application/vnd.ark.abc" }, packageKind: "abc",
      abcArtifacts: [{ occurrenceId, occurrencePath: "sample.abc", artifactId: imported.artifact.artifactId,
        byteSize: imported.artifact.byteSize, abcVersion: "24.0.0.0", profileId: "test" }],
      stages: PROJECT_ANALYSIS_STAGES.map((name) => ({ name, state: "completed" })),
      createdAt: now, updatedAt: now,
    }));
    await service.close();

    const entryPoint = fileURLToPath(new URL("../src/main.js", import.meta.url));
    const exported = JSON.parse(execFileSync(process.execPath, [entryPoint, "export", "--project", projectPath,
      "--out", output, "--format", "mixed", "--json"], { encoding: "utf8" })) as {
        kind: string; snapshotId: string; contents: string; files: number;
      };
    assert.equal(exported.kind, "project-export-result");
    assert.equal(exported.contents, "mixed");
    assert.match(exported.snapshotId, /^sha256:[0-9a-f]{64}$/);
    assert.ok(exported.files >= 6);

    const guiEquivalentPath = join(root, "gui-equivalent");
    const reopened = await ProjectService.open(projectPath);
    try {
      const guiEquivalent = await new ProjectExportService(reopened).export({ outputDirectory: guiEquivalentPath,
        pipelineId, contents: "mixed" });
      assert.equal(guiEquivalent.manifest.snapshotId, exported.snapshotId,
        "CLI and workbench service must produce the same stable snapshot identity");
    } finally { await reopened.close(); }

    const verified = JSON.parse(execFileSync(process.execPath,
      [entryPoint, "verify", output, "--json"], { encoding: "utf8" })) as {
        valid: boolean; checkedFiles: number; snapshotId: string;
      };
    assert.equal(verified.valid, true);
    assert.equal(verified.snapshotId, exported.snapshotId);
    assert.equal(verified.checkedFiles, exported.files);

    await writeFile(join(output, "report.md"), "tampered\n");
    const invalid = spawnSync(process.execPath, [entryPoint, "verify", output, "--json"], { encoding: "utf8" });
    assert.equal(invalid.status, 4);
    assert.equal((JSON.parse(invalid.stdout) as { valid: boolean }).valid, false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("previews and explicitly executes a verified legacy project migration through the CLI", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-cli-migration-"));
  const projectPath = join(root, "legacy.arkr");
  const pipelineId = "44444444-4444-4444-4444-444444444444";
  const abcOccurrenceId = "55555555-5555-5555-5555-555555555555";
  try {
    const service = await ProjectService.create(projectPath, { name: "CLI migration" });
    const imported = await service.importBytes(Buffer.from("recoverable HAP input"), join(root, "legacy.hap"),
      { mediaKind: "application/vnd.harmony.hap" });
    const index = await service.openIndex(); index.close();
    const abcRoot = join(projectPath, "analyses", pipelineId, "abc", abcOccurrenceId);
    const put = async (path: string, value: string): Promise<void> => {
      await mkdir(dirname(path), { recursive: true }); await writeFile(path, value);
    };
    await Promise.all([
      put(join(abcRoot, "raw/manifest.json"), "raw\n"),
      put(join(abcRoot, "graph/manifest.json"), "graph\n"),
      put(join(abcRoot, "cfg/manifest.json"), "cfg\n"),
      put(join(abcRoot, "sir/manifest.json"), "sir\n"),
      put(join(abcRoot, ".attempts/partial.json"), "partial\n"),
      put(join(abcRoot, "source-units.json"), "{}\n"),
      put(join(abcRoot, "source-project/manifest.json"), "{}\n"),
      put(join(abcRoot, "source-project/source/Main.js"), "export function main() {}\n"),
    ]);
    const now = new Date().toISOString();
    await put(join(projectPath, "analyses", pipelineId, "pipeline.json"), JSON.stringify({ schemaVersion: 1,
      kind: "project-analysis-pipeline", pipelineId, projectId: service.manifest.projectId, state: "completed",
      root: { occurrenceId: imported.occurrence.occurrenceId, artifactId: imported.artifact.artifactId,
        byteSize: imported.artifact.byteSize, sourcePath: join(root, "legacy.hap"), sourceName: "legacy.hap",
        inputKind: "hap", mediaKind: "application/vnd.harmony.hap" }, packageKind: "hap",
      abcArtifacts: [{ occurrenceId: abcOccurrenceId, occurrencePath: "entry/modules.abc",
        artifactId: imported.artifact.artifactId, byteSize: imported.artifact.byteSize }],
      stages: PROJECT_ANALYSIS_STAGES.map(name => ({ name, state: "completed", completedAt: now })),
      createdAt: now, updatedAt: now }));
    await service.close();

    const entryPoint = fileURLToPath(new URL("../src/main.js", import.meta.url));
    const preview = JSON.parse(execFileSync(process.execPath,
      [entryPoint, "migrate", "plan", "--project", projectPath, "--json"],
      { encoding: "utf8" })) as { allowed: boolean; planId: string; reclaimableBytes: number;
        preservedDigest: string };
    assert.equal(preview.allowed, true); assert.ok(preview.reclaimableBytes > 0);
    const stale = spawnSync(process.execPath,
      [entryPoint, "migrate", "execute", "--project", projectPath, "--plan", "sha256:stale", "--json"],
      { encoding: "utf8" });
    assert.equal(stale.status, 3); assert.match(stale.stderr, /MIGRATION_PLAN_STALE/);
    assert.equal(existsSync(join(abcRoot, "sir/manifest.json")), true);

    const executed = JSON.parse(execFileSync(process.execPath,
      [entryPoint, "migrate", "execute", "--project", projectPath, "--plan", preview.planId, "--json"],
      { encoding: "utf8" })) as { verified: boolean; preservedDigestAfter: string; reportPath: string;
        metadataBackupPath: string };
    assert.equal(executed.verified, true);
    assert.equal(executed.preservedDigestAfter, preview.preservedDigest);
    assert.equal(existsSync(executed.reportPath), true);
    assert.equal(existsSync(executed.metadataBackupPath), true);
    assert.equal(existsSync(join(abcRoot, "raw/manifest.json")), true);
    assert.equal(existsSync(join(abcRoot, "source-project/source/Main.js")), true);
    assert.equal(existsSync(join(abcRoot, "graph")), false);
    assert.equal(existsSync(join(abcRoot, "cfg")), false);
    assert.equal(existsSync(join(abcRoot, "sir")), false);
    assert.equal(existsSync(join(abcRoot, ".attempts")), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("passes a discovered package ABC to the configured worker", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-cli-abc-"));
  try {
    await mkdir(join(root, "ets"));
    await writeFile(join(root, "ets/modules.abc"), abcHeader());
    const worker = join(root, "worker");
    await writeFile(worker, `#!${process.execPath}
const path = process.argv[2];
process.stdout.write(JSON.stringify({
  schemaVersion: 1, apiVersion: 0, filePath: path, fileVersion: [24, 0, 0, 0], diagnostics: [],
  modules: [{ name: "entry", target: "js", targetId: 4, external: false, classes: [], functions: [{
    name: "main", backendRawName: "entry.main", role: "top-level", scope: "entry", graphStatus: "decoded", status: 0, isa: "dynamic",
    declaredBlockCount: 1, entryBlockId: 0, endBlockId: 0, parameterIds: [], edges: [],
    validation: { status: "valid", errors: [] },
    basicBlocks: [{ id: 0, rpoIndex: 0, immediateDominatorId: null, declaredInstructionCount: 1,
      predecessors: [], successors: [],
      flags: { start: true, end: true, loopHead: false, loopPreheader: false, tryBegin: false,
        tryBody: false, tryEnd: false, catchBegin: false, catchBody: false },
      instructions: [{ id: 1, opcode: 80, opcodeName: "RETURN", conditionCode: null, typeId: 1,
        bytecodePc: "0", inputs: [], phiInputs: [], users: [], immediates: [], immediateBitWidths: [],
        payload: { stringValue: null, functionBackendRawName: null, literalArray: false,
          className: null, constantBitsHex: null } }] }]
  }] }]
}));
`, { mode: 0o700 });
    await chmod(worker, 0o700);
    const entryPoint = fileURLToPath(new URL("../src/main.js", import.meta.url));
    const output = execFileSync(process.execPath, [entryPoint, "inspect", root, "--abc", "--format", "json"], {
      encoding: "utf8",
      env: { ...process.env, ARKREVERSE_ABCKIT_INSPECTOR: worker },
    });
    const result = JSON.parse(output) as {
      abcAnalyses: { artifact: { path: string }; analysis: { modules: { functions: { name: string }[] }[] } }[];
    };
    assert.equal(result.abcAnalyses[0]?.artifact.path, "ets/modules.abc");
    assert.equal(result.abcAnalyses[0]?.analysis.modules[0]?.functions[0]?.name, "main");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("prints raw ABC offsets through the raw worker command", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-cli-raw-"));
  try {
    const worker = join(root, "worker");
    const abc = join(root, "fixture.abc");
    await writeFile(abc, abcHeader());
    await writeFile(worker, `#!${process.execPath}
process.stdout.write(JSON.stringify({
  schemaVersion: 1, kind: "raw-analysis", filePath: process.argv[2], fileSize: "64", diagnostics: [], classes: [],
  strings: [], literalArrays: [],
  header: { magicBase64: "UEFOREEAAA==", checksum: "0", version: [24, 0, 0, 0], declaredFileSize: "64",
    foreign: { offset: "0", size: "0" }, classIndex: { count: 0, offset: "60" },
    lineNumberProgramIndex: { count: 0, offset: "0" }, literalArrayIndex: { count: 0, offset: "0" },
    indexSection: { count: 0, offset: "0" } }
}));
`, { mode: 0o700 });
    await chmod(worker, 0o700);
    const entryPoint = fileURLToPath(new URL("../src/main.js", import.meta.url));
    const output = execFileSync(process.execPath, [entryPoint, "abc", "raw", abc], {
      encoding: "utf8",
      env: { ...process.env, ARKREVERSE_RAW_INSPECTOR: worker },
    });
    assert.match(output, /Raw ABC bytes: 64/);
    assert.match(output, /ABC version: 24\.0\.0\.0/);
    const snapshotOutput = execFileSync(process.execPath,
      [entryPoint, "abc", "snapshot", abc, "--format", "json"], {
        encoding: "utf8",
        env: { ...process.env, ARKREVERSE_RAW_INSPECTOR: worker },
      });
    const snapshot = JSON.parse(snapshotOutput) as {
      kind: string; snapshotId: string; status: { result: string }; coverage: { enumerationComplete: boolean };
    };
    assert.equal(snapshot.kind, "raw-snapshot");
    assert.match(snapshot.snapshotId, /^sha256:[0-9a-f]{64}$/);
    assert.equal(snapshot.status.result, "complete");
    assert.equal(snapshot.coverage.enumerationComplete, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("returns an expected unsupported-input exit code before launching a worker for an unknown ABC profile", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-cli-profile-"));
  try {
    const abc = join(root, "unregistered.abc"); await writeFile(abc, abcHeader([9, 0, 0, 0]));
    const entryPoint = fileURLToPath(new URL("../src/main.js", import.meta.url));
    const result = spawnSync(process.execPath, [entryPoint, "abc", "raw", abc], { encoding: "utf8",
      env: { ...process.env, ARKREVERSE_RAW_INSPECTOR: "/path/that/must/not/run" } });
    assert.equal(result.status, 4);
    assert.match(result.stderr, /PROFILE_UNAVAILABLE: ABC 9\.0\.0\.0/);
    assert.doesNotMatch(result.stderr, /worker failed|ENOENT/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("runs a repository-controlled corpus fixture", {
  skip: existsSync(corpusCompiler) ? false : "完整 OpenHarmony 编译器未安装；CLI 编译闭环在工具链环境运行",
}, () => {
  const entryPoint = fileURLToPath(new URL("../src/main.js", import.meta.url));
  const output = execFileSync(process.execPath,
    [entryPoint, "corpus", "run", "basic-control-flow", "--format", "json"], { encoding: "utf8" });
  const report = JSON.parse(output) as { kind: string; verdict: string; runtimeEvidence: string;
    emittedFunctions: string[]; mismatches: unknown[] };
  assert.equal(report.kind, "corpus-verdict");
  assert.equal(report.verdict, "passed");
  assert.equal(report.runtimeEvidence, "node-vm-and-ark-runtime");
  assert.deepEqual(report.emittedFunctions, ["Counter", "sum", "increment"]);
  assert.deepEqual(report.mismatches, []);
});
