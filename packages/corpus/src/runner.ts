import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve, sep } from "node:path";
import { analyzeGraphAbcSnapshot } from "@arkreverse/abckit";
import { printJavaScriptSource, printLowLevelSource, type JavaScriptSourceV1, type LowLevelSourceV1 } from "@arkreverse/printer";
import { buildFunctionResultBundle, type FunctionResultBundleV1 } from "@arkreverse/result";
import { analyzeSir, buildSirAst, canonicalHash, graphSnapshotToSir, lowerSirWithDefaultCatalog, scheduleSir,
  structureSir, type SirAstV1, type SirProgramV1 } from "@arkreverse/sir";
import type { CaseTrace, CorpusManifestV1, CorpusReportV1, CorpusStage } from "./model.js";
import { runHostCases } from "./trace.js";
import { validateCorpusReport } from "./validate.js";
import { buildArkHarness, parseArkTrace } from "./ark-harness.js";

export async function runCorpusFixture(workspaceRoot: string, fixtureId: string): Promise<CorpusReportV1> {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(fixtureId)) throw new Error("Corpus fixture id contains unsupported characters.");
  const root = await realpath(workspaceRoot);
  const manifestPath = await controlledPath(root, `fixtures/corpus/${fixtureId}.json`);
  const manifestBytes = await readFile(manifestPath); const manifest = parseManifest(manifestBytes.toString("utf8"), fixtureId);
  const sourcePath = await controlledPath(root, manifest.source); const pinnedAbcPath = await controlledPath(root, manifest.pinnedAbc);
  const compilerPath = await controlledPath(root,
    `artifacts/toolchains/${manifest.profileId}/src/out/mac_arm64.release/arkcompiler/ets_frontend/es2abc`);
  const outputRoot = await controlledPath(root, `artifacts/toolchains/${manifest.profileId}/src/out/mac_arm64.release`);
  const runtimePath = await controlledPath(outputRoot, "arkcompiler/ets_runtime/ark_js_vm");
  const icuDataPath = await controlledPath(root, `artifacts/toolchains/${manifest.profileId}/src/third_party/icu/ohos_icu4j/data`);
  const runtimeLibraries = await Promise.all(["arkcompiler/ets_runtime", "third_party/icu", "thirdparty/zlib",
    "thirdparty/libuv", "thirdparty/bounds_checking_function"].map((path) => controlledPath(outputRoot, path)));
  const [source, pinnedAbc, compiler, arkRuntime] = await Promise.all([readFile(sourcePath, "utf8"),
    readFile(pinnedAbcPath), readFile(compilerPath), readFile(runtimePath)]);
  const stages: CorpusStage[] = []; const temp = await mkdtemp(join(tmpdir(), "arkreverse-corpus-"));
  let rebuiltAbcHash: string | null = null; let recoveredSourceHash: string | null = null;
  let rebuiltRecoveredAbcHash: string | null = null; let recoveredSource: string | null = null;
  let emittedFunctions: string[] = []; let unsupportedFunctions: { name: string; reasons: readonly string[] }[] = [];
  let originalTraces: readonly CaseTrace[] = []; let recoveredTraces: readonly CaseTrace[] = [];
  const mismatches: { caseId: string; message: string }[] = [];
  let originalArkTraces: readonly CaseTrace[] = []; let recoveredArkTraces: readonly CaseTrace[] = [];
  const arkMismatches: { caseId: string; message: string }[] = [];
  let originalArkHarnessHash: string | null = null; let recoveredArkHarnessHash: string | null = null;
  let resultProgram: SirProgramV1 | null = null; let resultAst: SirAstV1 | null = null;
  let resultJavaScript: JavaScriptSourceV1 | null = null; let resultLowLevel: LowLevelSourceV1 | null = null;
  let backendBuildId: string | null = null;
  try {
    const originalOutput = join(temp, `${fixtureId}.abc`);
    const sourceCompile = timed(() => compileJavaScript(compilerPath, sourcePath, originalOutput, fixtureId, temp));
    if (!sourceCompile.ok) stages.push(failed("source_compile", "toolchain", sourceCompile.message, sourceCompile.durationMs));
    else {
      rebuiltAbcHash = sha256(await readFile(originalOutput));
      const pinnedHash = sha256(pinnedAbc);
      if (rebuiltAbcHash !== pinnedHash) stages.push(failed("source_compile", "toolchain",
        `Rebuilt ABC ${rebuiltAbcHash} differs from pinned fixture ${pinnedHash}.`, sourceCompile.durationMs));
      else stages.push(passed("source_compile", "Pinned source rebuilt byte-for-byte with es2abc.", sourceCompile.durationMs));
    }

    if (!stagePassed(stages, "source_compile")) appendNotRun(stages, ["decompile", "target_compile", "original_host_run",
      "recovered_host_run", "trace_compare", "original_ark_run", "recovered_ark_run", "ark_trace_compare"],
    "Source compilation failed.");
    else {
      const decompileStart = performance.now();
      try {
        const graph = await analyzeGraphAbcSnapshot(originalOutput);
        const sir = await lowerSirWithDefaultCatalog(graphSnapshotToSir(graph));
        const facts = analyzeSir(sir); const schedule = scheduleSir(sir, facts); const structure = structureSir(sir, facts, schedule);
        const ast = buildSirAst(sir, facts, schedule, structure); const javascript = printJavaScriptSource(sir, ast);
        resultProgram = sir; resultAst = ast; resultJavaScript = javascript; resultLowLevel = printLowLevelSource(sir, ast);
        backendBuildId = graph.producer.graphWorkerBuildId;
        recoveredSource = javascript.text; recoveredSourceHash = sha256(Buffer.from(javascript.text, "utf8"));
        emittedFunctions = javascript.functions.filter((item) => item.status === "emitted").map((item) => item.displayName);
        unsupportedFunctions = javascript.functions.filter((item) => item.status === "unsupported")
          .map((item) => ({ name: item.displayName, reasons: item.reasons }));
        if (javascript.syntax.status !== "valid" || emittedFunctions.length === 0)
          stages.push(failed("decompile", "decompiler", "No parseable JavaScript function was recovered.",
            performance.now() - decompileStart));
        else stages.push(passed("decompile", `Recovered ${emittedFunctions.length}/${javascript.functions.length} functions.`,
          performance.now() - decompileStart));
      } catch (error) {
        stages.push(failed("decompile", "decompiler", message(error), performance.now() - decompileStart));
      }

      if (!stagePassed(stages, "decompile") || recoveredSource === null) appendNotRun(stages,
        ["target_compile", "original_host_run", "recovered_host_run", "trace_compare", "original_ark_run",
          "recovered_ark_run", "ark_trace_compare"], "Decompilation failed.");
      else {
        const recoveredPath = join(temp, `${fixtureId}-recovered.js`); await writeFile(recoveredPath, recoveredSource, "utf8");
        const recoveredOutput = join(temp, `${fixtureId}-recovered.abc`);
        const targetCompile = timed(() => compileJavaScript(compilerPath, recoveredPath, recoveredOutput,
          `${fixtureId}-recovered`, temp));
        if (!targetCompile.ok) stages.push(failed("target_compile", "decompiler", targetCompile.message, targetCompile.durationMs));
        else { rebuiltRecoveredAbcHash = sha256(await readFile(recoveredOutput));
          stages.push(passed("target_compile", "Recovered JavaScript compiled with the pinned es2abc.", targetCompile.durationMs)); }

        const originalRun = timed(() => runHostCases(source, manifest.originalExports, manifest.cases));
        if (!originalRun.ok) stages.push(failed("original_host_run", "host", originalRun.message, originalRun.durationMs));
        else { originalTraces = originalRun.value; stages.push(passed("original_host_run",
          `Captured ${originalTraces.length} controlled Node VM traces.`, originalRun.durationMs)); }
        const recoveredRun = timed(() => runHostCases(recoveredSource!, manifest.recoveredExports, manifest.cases));
        if (!recoveredRun.ok) stages.push(failed("recovered_host_run", "host", recoveredRun.message, recoveredRun.durationMs));
        else { recoveredTraces = recoveredRun.value; stages.push(passed("recovered_host_run",
          `Captured ${recoveredTraces.length} recovered Node VM traces.`, recoveredRun.durationMs)); }

        if (!stagePassed(stages, "target_compile") || !stagePassed(stages, "original_host_run") ||
            !stagePassed(stages, "recovered_host_run")) appendNotRun(stages, ["trace_compare"], "A prerequisite stage failed.");
        else {
          const compareStart = performance.now(); const recoveredByCase = new Map(recoveredTraces.map((item) => [item.caseId, item]));
          for (const original of originalTraces) {
            const recovered = recoveredByCase.get(original.caseId);
            if (recovered === undefined || canonicalHash(original.events) !== canonicalHash(recovered.events))
              mismatches.push({ caseId: original.caseId, message: recovered === undefined ? "Recovered trace is missing." :
                "Ordered trace events or encoded values differ." });
          }
          stages.push(mismatches.length === 0 ? passed("trace_compare", "All ordered traces are identical.",
            performance.now() - compareStart) : failed("trace_compare", "semantic_mismatch",
            `${mismatches.length} case traces differ.`, performance.now() - compareStart));
        }

        const originalArk = runArkHarness({ compilerPath, runtimePath, icuDataPath, runtimeLibraries, temp,
          moduleName: `${fixtureId}-original-ark`, source: buildArkHarness(source, manifest.originalExports, manifest.cases),
          compileFailureClass: "toolchain" });
        if (!originalArk.ok) stages.push(failed("original_ark_run", originalArk.failureClass, originalArk.message,
          originalArk.durationMs));
        else { originalArkTraces = originalArk.traces; originalArkHarnessHash = originalArk.abcHash;
          stages.push(passed("original_ark_run", `Captured ${originalArkTraces.length} original Ark runtime traces.`,
            originalArk.durationMs)); }
        const recoveredArk = runArkHarness({ compilerPath, runtimePath, icuDataPath, runtimeLibraries, temp,
          moduleName: `${fixtureId}-recovered-ark`,
          source: buildArkHarness(recoveredSource, manifest.recoveredExports, manifest.cases),
          compileFailureClass: "decompiler" });
        if (!recoveredArk.ok) stages.push(failed("recovered_ark_run", recoveredArk.failureClass, recoveredArk.message,
          recoveredArk.durationMs));
        else { recoveredArkTraces = recoveredArk.traces; recoveredArkHarnessHash = recoveredArk.abcHash;
          stages.push(passed("recovered_ark_run", `Captured ${recoveredArkTraces.length} recovered Ark runtime traces.`,
            recoveredArk.durationMs)); }
        if (!originalArk.ok || !recoveredArk.ok) appendNotRun(stages, ["ark_trace_compare"], "An Ark runtime stage failed.");
        else {
          const compareStart = performance.now();
          compareTraces(originalArkTraces, recoveredArkTraces, arkMismatches);
          stages.push(arkMismatches.length === 0 ? passed("ark_trace_compare", "All Ark runtime traces are identical.",
            performance.now() - compareStart) : failed("ark_trace_compare", "semantic_mismatch",
            `${arkMismatches.length} Ark case traces differ.`, performance.now() - compareStart));
        }
      }
    }
  } finally { await rm(temp, { recursive: true, force: true }); }
  let functionResults: FunctionResultBundleV1 | null = null;
  if (resultProgram !== null && resultAst !== null && resultJavaScript !== null && resultLowLevel !== null &&
      backendBuildId !== null) {
    const targetPassed = stagePassed(stages, "target_compile");
    const runtimePassed = stagePassed(stages, "trace_compare") && stagePassed(stages, "ark_trace_compare");
    functionResults = buildFunctionResultBundle(resultProgram, resultAst, resultJavaScript, resultLowLevel, {
      analysisRunKey: canonicalHash({ fixtureId, profileId: manifest.profileId, manifest: sha256(manifestBytes),
        source: sha256(Buffer.from(source)), compiler: sha256(compiler), arkRuntime: sha256(arkRuntime) }),
      backendBuildId,
      targetCompile: { status: targetPassed ? "passed" : "failed", checkedArtifactHash: resultJavaScript.sourceId,
        toolchainHash: sha256(compiler), contextHash: canonicalHash({ profileId: manifest.profileId,
          target: "javascript-es2022" }), caseSetHash: null,
        message: targetPassed ? "The emitted JavaScript compiled with the pinned es2abc." :
          "The target compilation stage did not pass." },
      runtimeCases: { status: runtimePassed ? "passed" : "failed", checkedArtifactHash: resultJavaScript.sourceId,
        toolchainHash: canonicalHash({ node: process.version, arkRuntime: sha256(arkRuntime) }),
        contextHash: canonicalHash({ nodeVm: "controlled-context", arkVm: "asm-interpreter", profileId: manifest.profileId }),
        caseSetHash: canonicalHash(manifest.cases), message: runtimePassed ?
          "Recovered source matched the original ordered traces in Node VM and Ark runtime." :
          "At least one runtime comparison stage did not pass." },
    });
  }
  const unsigned = { schemaVersion: 1 as const, kind: "corpus-verdict" as const,
    canonicalization: "canonical-json-v1" as const, fixtureId, profileId: manifest.profileId,
    verdict: stages.every((item) => item.status === "passed") ? "passed" as const : "failed" as const,
    runtimeEvidence: "node-vm-and-ark-runtime" as const,
    hashes: { manifest: sha256(manifestBytes), source: sha256(Buffer.from(source)), pinnedAbc: sha256(pinnedAbc),
      rebuiltAbc: rebuiltAbcHash, recoveredSource: recoveredSourceHash, rebuiltRecoveredAbc: rebuiltRecoveredAbcHash,
      compiler: sha256(compiler), arkRuntime: sha256(arkRuntime), originalArkHarnessAbc: originalArkHarnessHash,
      recoveredArkHarnessAbc: recoveredArkHarnessHash }, emittedFunctions, unsupportedFunctions, stages,
    originalTraces, recoveredTraces, mismatches, originalArkTraces, recoveredArkTraces, arkMismatches, functionResults };
  const report: CorpusReportV1 = { ...unsigned, reportId: canonicalHash(unsigned) };
  const errors = validateCorpusReport(report);
  if (errors.length > 0) throw new Error(`Corpus report invariant failure: ${errors.join("; ")}`);
  return report;
}

interface ArkRunOptions {
  readonly compilerPath: string; readonly runtimePath: string; readonly icuDataPath: string;
  readonly runtimeLibraries: readonly string[]; readonly temp: string; readonly moduleName: string;
  readonly source: string; readonly compileFailureClass: "toolchain" | "decompiler";
}
type ArkRunResult = { readonly ok: true; readonly traces: readonly CaseTrace[]; readonly abcHash: string;
  readonly durationMs: number } | { readonly ok: false; readonly failureClass: "toolchain" | "decompiler" | "host";
  readonly message: string; readonly durationMs: number };

function runArkHarness(options: ArkRunOptions): ArkRunResult {
  const start = performance.now(); const sourcePath = join(options.temp, `${options.moduleName}.js`);
  const abcPath = join(options.temp, `${options.moduleName}.abc`); writeFileSync(sourcePath, options.source, "utf8");
  try { compileJavaScript(options.compilerPath, sourcePath, abcPath, options.moduleName, options.temp); }
  catch (error) { return { ok: false, failureClass: options.compileFailureClass, message: message(error),
    durationMs: performance.now() - start }; }
  const existingLibraries = process.env.DYLD_LIBRARY_PATH;
  const libraryPath = [...options.runtimeLibraries, ...(existingLibraries === undefined ? [] : [existingLibraries])].join(":");
  const result = spawnSync(options.runtimePath, ["--merge-abc=true", "--asm-interpreter=true",
    `--entry-point=${options.moduleName}`, `--icu-data-path=${options.icuDataPath}`, abcPath], {
    cwd: options.temp, encoding: "utf8", timeout: 30_000, maxBuffer: 4 * 1024 * 1024,
    env: { ...process.env, DYLD_LIBRARY_PATH: libraryPath },
  });
  if (result.error !== undefined || result.status !== 0) return { ok: false, failureClass: "host",
    message: result.error?.message ?? `ark_js_vm exited ${result.status}: ${(result.stderr || result.stdout).trim()}`,
    durationMs: performance.now() - start };
  try { return { ok: true, traces: parseArkTrace(result.stdout), abcHash: sha256(readFileSync(abcPath)),
    durationMs: performance.now() - start }; }
  catch (error) { return { ok: false, failureClass: "host", message: message(error),
    durationMs: performance.now() - start }; }
}

function compareTraces(original: readonly CaseTrace[], recovered: readonly CaseTrace[],
                       mismatches: { caseId: string; message: string }[]): void {
  const recoveredByCase = new Map(recovered.map((item) => [item.caseId, item]));
  for (const trace of original) {
    const candidate = recoveredByCase.get(trace.caseId);
    if (candidate === undefined || canonicalHash(trace.events) !== canonicalHash(candidate.events))
      mismatches.push({ caseId: trace.caseId, message: candidate === undefined ? "Recovered trace is missing." :
        "Ordered trace events or encoded values differ." });
  }
}

function compileJavaScript(compiler: string, source: string, output: string, moduleName: string, directory: string): void {
  const merge = join(directory, `${basename(output)}.merge.txt`);
  const sourceName = `${moduleName}.js`; requireNoLineBreak(source); requireNoLineBreak(moduleName);
  const line = `${source};${moduleName};esm;${sourceName};entry;false;js\n`;
  writeFileSync(merge, line, "utf8");
  const result = spawnSync(compiler, ["--module", "--merge-abc", "--target-api-sub-version=beta3", `--output=${output}`, `@${merge}`],
    { cwd: directory, encoding: "utf8", timeout: 30_000, maxBuffer: 4 * 1024 * 1024 });
  if (result.error !== undefined) throw result.error;
  if (result.status !== 0) throw new Error(`es2abc exited ${result.status}: ${(result.stderr || result.stdout).trim()}`);
}

function requireNoLineBreak(value: string): void { if (/\r|\n|;/.test(value)) throw new Error("Compiler merge field is unsafe."); }
function timed<T>(run: () => T): { ok: true; value: T; durationMs: number } | { ok: false; message: string; durationMs: number } {
  const start = performance.now(); try { return { ok: true, value: run(), durationMs: performance.now() - start }; }
  catch (error) { return { ok: false, message: message(error), durationMs: performance.now() - start }; }
}
function passed(stage: CorpusStage["stage"], messageText: string, durationMs: number): CorpusStage {
  return { stage, status: "passed", failureClass: null, message: messageText, durationMs };
}
function failed(stage: CorpusStage["stage"], failureClass: NonNullable<CorpusStage["failureClass"]>,
                messageText: string, durationMs: number): CorpusStage {
  return { stage, status: "failed", failureClass, message: messageText, durationMs };
}
function appendNotRun(stages: CorpusStage[], names: readonly CorpusStage["stage"][], reason: string): void {
  for (const stage of names) if (!stages.some((item) => item.stage === stage))
    stages.push({ stage, status: "not_run", failureClass: null, message: reason, durationMs: 0 });
}
function stagePassed(stages: readonly CorpusStage[], stage: CorpusStage["stage"]): boolean {
  return stages.find((item) => item.stage === stage)?.status === "passed";
}
async function controlledPath(root: string, path: string): Promise<string> {
  const candidate = await realpath(resolve(root, path)); const rel = relative(root, candidate);
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`)) throw new Error(`Corpus path escapes workspace: ${path}`);
  return candidate;
}
function parseManifest(text: string, fixtureId: string): CorpusManifestV1 {
  const value = JSON.parse(text) as Partial<CorpusManifestV1>;
  if (value.schemaVersion !== 1 || value.fixtureId !== fixtureId || value.trust !== "repository-controlled" ||
      value.profileId !== "openharmony-7.0-release-p0" || typeof value.source !== "string" ||
      typeof value.pinnedAbc !== "string" || typeof value.originalExports !== "string" ||
      typeof value.recoveredExports !== "string" || !Array.isArray(value.cases)) throw new Error("Corpus manifest is invalid.");
  return value as CorpusManifestV1;
}
function sha256(value: Uint8Array): string { return `sha256:${createHash("sha256").update(value).digest("hex")}`; }
function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }
