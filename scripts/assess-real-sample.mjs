import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, relative, resolve, sep } from "node:path";
import { analyzeGraphAbcSnapshot, analyzeRawAbcSnapshot, classifyAbcCompatibility,
  loadBytecodeSemanticsCatalog, probeAbcHeader,
  registeredBytecodeAnalysisEpochs } from "../packages/abckit/dist/src/index.js";
import { inspectPackage, readArtifact } from "../packages/ingest/dist/src/index.js";
import { printJavaScriptSource } from "../packages/printer/dist/src/index.js";
import { analyzeSir, buildSirAst, graphSnapshotToSir, lowerSirWithDefaultCatalog, scheduleSir,
  structureSir } from "../packages/sir/dist/src/index.js";

const { input, output, sampleId } = parseArgs(process.argv.slice(2));
const workspace = await realpath(resolve(new URL("../", import.meta.url).pathname));
const outputPath = resolve(output);
const outputRelative = relative(workspace, outputPath);
if (outputRelative === "" || outputRelative === ".." || outputRelative.startsWith(`..${sep}`))
  throw new Error("Assessment output must be inside the ArkReverse workspace.");

const catalog = await loadBytecodeSemanticsCatalog();
const registeredEpochs = await registeredBytecodeAnalysisEpochs();
const inspectionStart = performance.now();
const session = await inspectPackage(input);
const inspectionDurationMs = performance.now() - inspectionStart;
const temporary = await mkdtemp(`${tmpdir()}${sep}arkreverse-real-sample-`);
const abcArtifacts = [];
try {
  for (const artifact of session.package.artifacts.filter((item) => item.kind === "abc")) {
    const bytes = await readArtifact(input, artifact);
    const header = probeAbcHeader(bytes);
    const compatibility = classifyAbcCompatibility(header, registeredEpochs);
    const compatible = compatibility.registeredAnalysisProfileId !== null;
    const base = { path: artifact.path, size: artifact.size, sha256: sha256(bytes), abcVersion: header.versionText,
      runtimeCompatibility: compatibility.runtime, abcEpoch: compatibility.epoch,
      analysisProfile: compatible ? compatibility.registeredAnalysisProfileId : "unavailable",
      profileCompatibility: compatible ? "compatible" : "unavailable",
      diagnostics: compatible ? [] : [{ code: "PROFILE_UNAVAILABLE", severity: "error", stage: "profile",
        message: `ABC ${header.versionText} is ${compatibility.runtime} in the official runtime, but its analysis epoch is not registered; registered epochs are ${Object.keys(registeredEpochs).join(", ")}.`,
        recoveryAction: `Register versioned format/opcode semantics and validated Raw/AbcKit capabilities for epoch ${header.versionText}.` }] };
    if (!compatible) {
      abcArtifacts.push({ ...base, stages: notRunStages("No compatible profile is registered."), evidence: null });
      continue;
    }
    const abcPath = resolve(temporary, basename(artifact.path)); await writeFile(abcPath, bytes, { mode: 0o600 });
    abcArtifacts.push({ ...base, ...await analyzeCompatible(abcPath) });
  }
} finally { await rm(temporary, { recursive: true, force: true }); }

const unsigned = { schemaVersion: 1, kind: "real-sample-assessment", canonicalization: "canonical-json-v1",
  sampleId, provenance: "user-provided-local-sample", semanticOracle: false,
  input: { fileName: basename(input), kind: session.package.kind, size: session.package.size,
    sha256: prefixed(session.package.sha256) }, profile: { defaultProfileId: catalog.profileId,
    registeredAnalysisEpochs: registeredEpochs }, packageInspection: { status: "passed", durationMs: inspectionDurationMs,
    entryCount: session.package.entryCount, totalUncompressedSize: session.package.totalUncompressedSize,
    modules: session.package.modules, diagnostics: session.package.diagnostics,
    artifactCounts: counts(session.package.artifacts) }, abcArtifacts,
  verdict: assessmentVerdict(abcArtifacts),
  conclusionBoundary: "This sample measures package compatibility, inventory, coverage, diagnostics, and readability only; it is not semantic-equivalence evidence." };
const report = { ...unsigned, reportId: canonicalHash(unsigned) };
await mkdir(dirname(outputPath), { recursive: true });
await writeFile(outputPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
process.stdout.write(`${JSON.stringify({ output: outputRelative, reportId: report.reportId, verdict: report.verdict,
  abc: report.abcArtifacts.map((item) => ({ path: item.path, version: item.abcVersion,
    compatibility: item.profileCompatibility })) }, null, 2)}\n`);

async function analyzeCompatible(path) {
  const stages = []; let raw; let graph; let sir; let javascript;
  ({ value: raw } = await stage(stages, "raw_snapshot", () => analyzeRawAbcSnapshot(path)));
  if (raw !== undefined) ({ value: graph } = await stage(stages, "graph_snapshot", () => analyzeGraphAbcSnapshot(path)));
  else stages.push(notRun("graph_snapshot", "Raw snapshot failed."));
  if (graph !== undefined) ({ value: sir } = await stage(stages, "sir", async () =>
    lowerSirWithDefaultCatalog(graphSnapshotToSir(graph))));
  else stages.push(notRun("sir", "Graph snapshot failed."));
  if (sir !== undefined) ({ value: javascript } = await stage(stages, "javascript", async () => {
    const facts = analyzeSir(sir); const schedule = scheduleSir(sir, facts);
    const structure = structureSir(sir, facts, schedule); const ast = buildSirAst(sir, facts, schedule, structure);
    return printJavaScriptSource(sir, ast);
  }));
  else stages.push(notRun("javascript", "SIR construction failed."));
  return { stages, evidence: { rawCoverage: raw?.coverage ?? null, graphCoverage: graph?.coverage ?? null,
    sirCoverage: sir?.coverage ?? null, javascriptCoverage: javascript?.coverage ?? null,
    javascriptStatus: javascript?.status ?? null } };
}

async function stage(stages, name, action) {
  const start = performance.now();
  try { const value = await action(); stages.push({ stage: name, status: "passed", durationMs: performance.now() - start,
    message: `${name} completed.` }); return { value }; }
  catch (error) { stages.push({ stage: name, status: "failed", durationMs: performance.now() - start,
    message: error instanceof Error ? error.message : String(error) }); return {}; }
}
function notRunStages(reason) { return ["raw_snapshot", "graph_snapshot", "sir", "javascript"].map((name) => notRun(name, reason)); }
function notRun(stage, message) { return { stage, status: "not_run", durationMs: 0, message }; }
function assessmentVerdict(artifacts) {
  if (artifacts.some((item) => item.profileCompatibility !== "compatible")) return "profile_blocked";
  if (artifacts.every((item) => item.stages.every((stage) => stage.status === "passed"))) return "analyzed";
  if (artifacts.some((item) => item.stages.some((stage) => stage.status === "passed"))) return "partially_analyzed";
  return "analysis_failed";
}
function counts(artifacts) { const result = {}; for (const item of artifacts) result[item.kind] = (result[item.kind] ?? 0) + 1; return result; }
function prefixed(value) { return value === undefined ? null : value.startsWith("sha256:") ? value : `sha256:${value}`; }
function sha256(value) { return `sha256:${createHash("sha256").update(value).digest("hex")}`; }
function canonicalHash(value) { return sha256(Buffer.from(canonicalJson(value))); }
function canonicalJson(value) {
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") { if (!Number.isFinite(value)) throw new Error("Non-finite report number."); return JSON.stringify(value); }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object") return `{${Object.keys(value).sort().filter((key) => value[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  throw new Error(`Unsupported report value ${typeof value}.`);
}
function parseArgs(args) {
  let input; let output; let sampleId;
  for (let i = 0; i < args.length; i++) {
    const value = args[i];
    if (value === "--output") output = args[++i];
    else if (value === "--id") sampleId = args[++i];
    else if (value?.startsWith("-")) throw new Error(`Unknown option ${value}.`);
    else if (input === undefined) input = value;
    else throw new Error(`Unexpected argument ${value}.`);
  }
  if (input === undefined || output === undefined || sampleId === undefined || !/^[a-z0-9][a-z0-9_-]*$/.test(sampleId))
    throw new Error("usage: node scripts/assess-real-sample.mjs <package> --id <sample-id> --output <workspace-report.json>");
  return { input, output, sampleId };
}
